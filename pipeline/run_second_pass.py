#!/usr/bin/env python3
"""
Second-pass VLM validation for urban art detections.

Loops over all images in a first-pass results JSON, crops detections,
runs validation on each crop, and writes an augmented output JSON.

Supports running multiple instances concurrently against the same input
and output files. Coordination is handled via a shared claims file
(<output>.claims) so each image is processed by exactly one instance.

Usage:
    python run_second_pass.py \
        --results results.json \
        --image-map image_map.json \
        --prompt prompt.md \
        --output validated_results.json

    # Resume after a crash (skips already-processed images,
    # retries detections that had errors):
    python run_second_pass.py \
        --results results.json \
        --image-map image_map.json \
        --prompt prompt.md \
        --output validated_results.json \
        --resume

    # Limit to 500 images per instance:
    python run_second_pass.py \
        --results results.json \
        --image-map image_map.json \
        --prompt prompt.md \
        --output validated_results.json \
        --max-images 500
"""

import os
import sys
import json
import argparse
import time
import uuid
from pathlib import Path

from tqdm import tqdm
from dotenv import load_dotenv
from google import genai
from google.genai import types

from work_claims import FileLock, ImageClaimer
from cropped_inspection import crop_detections_w_metadata, validate_detections, save_crops

THINKING_LEVELS = {
    "low": types.ThinkingLevel.LOW,
    "medium": types.ThinkingLevel.MEDIUM,
    "high": types.ThinkingLevel.HIGH,
}

def parse_args():
    parser = argparse.ArgumentParser(
        description="Run second-pass VLM validation on all detections.",
    )
    parser.add_argument(
        "--results", required=True,
        help="Path to first-pass results JSON (image_id -> list of detections).",
    )
    parser.add_argument(
        "--image-map", required=True,
        help="Path to JSON mapping image IDs to file paths on disk.",
    )
    parser.add_argument(
        "--prompt", required=True,
        help="Path to the prompt template file (.md or .txt).",
    )
    parser.add_argument(
        "--output", required=True,
        help="Path to write the validated output JSON.",
    )
    parser.add_argument(
        "--model", default="gemini-3-pro-preview",
        help="Gemini model name (default: gemini-3-pro-preview, as used for the Seattle dataset).",
    )
    parser.add_argument(
        "--thinking", default="low", choices=THINKING_LEVELS.keys(),
        help="Thinking level for the model (default: low).",
    )
    parser.add_argument(
        "--bbox-format", default="y1x1y2x2", choices=["y1x1y2x2", "x1y1x2y2"],
        help="Bounding box coordinate format (default: y1x1y2x2).",
    )
    parser.add_argument(
        "--crop-scale", type=float, default=2.0,
        help="Scale factor for crop region around detection (default: 2.0).",
    )
    parser.add_argument(
        "--retry-limit", type=int, default=3,
        help="Number of retries per API call (default: 3).",
    )
    parser.add_argument(
        "--retry-delay", type=float, default=2.0,
        help="Base retry delay in seconds, doubles each attempt (default: 2.0).",
    )
    parser.add_argument(
        "--resume", action="store_true",
        help="Resume from existing output file, skipping already-processed images "
             "and retrying detections that previously errored.",
    )
    parser.add_argument(
        "--max-images", "-n", type=int, default=None,
        help="Max number of images to actually process (claimed + validated). "
             "Skipped/unclaimed images don't count toward this limit.",
    )
    parser.add_argument(
        "--verbose", action="store_true",
        help="Print per-detection progress.",
    )
    parser.add_argument(
        "--env-file", default=None,
        help="Path to .env file (default: auto-discover).",
    )
    return parser.parse_args()

def load_existing_results(output_path: str) -> dict:
    """Load previously saved results for --resume."""
    if Path(output_path).exists():
        with open(output_path, "r") as f:
            return json.load(f)
    return {}

def save_results(output_path: str, results: dict):
    """Atomically write results JSON (write to tmp then rename)."""
    tmp_path = output_path + ".tmp"
    with open(tmp_path, "w") as f:
        json.dump(results, f, indent=2)
    os.replace(tmp_path, output_path)


def _image_has_errors(existing_detections: list[dict]) -> bool:
    """Check if any detections in an already-processed image have errors."""
    for det in existing_detections:
        val = det.get("validation")
        if isinstance(val, dict) and "error" in val:
            return True
    return False


def _get_errored_indices(existing_detections: list[dict]) -> set[int]:
    """Return the indices of detections that have error validations."""
    errored = set()
    for i, det in enumerate(existing_detections):
        val = det.get("validation")
        if isinstance(val, dict) and "error" in val:
            errored.add(i)
    return errored


def main():
    args = parse_args()

    # Load environment
    load_dotenv(args.env_file)

    # Load inputs
    with open(args.results, "r") as f:
        all_results = json.load(f)

    with open(args.image_map, "r") as f:
        image_map = json.load(f)

    # Init client
    client = genai.Client(
        vertexai=True,
        project=os.getenv("GOOGLE_CLOUD_PROJECT"),
        location="global",
    )
    thinking_level = THINKING_LEVELS[args.thinking]

    # Concurrency setup
    worker_id = uuid.uuid4().hex[:8]
    claim_file = args.output + ".claims"
    claimer = ImageClaimer(claim_file)
    output_lock = FileLock(args.output + ".lock")

    # Pre-load output for resume mode
    already_done = set()        # images fully done (no errors)
    needs_retry = set()         # images with at least one errored detection
    if args.resume:
        existing = load_existing_results(args.output)
        for img_id, dets in existing.items():
            if _image_has_errors(dets):
                needs_retry.add(img_id)
            else:
                already_done.add(img_id)
        if already_done or needs_retry:
            print(
                f"[{worker_id}] Resuming: {len(already_done)} images complete, "
                f"{len(needs_retry)} images have errored detections to retry."
            )

    image_ids = list(all_results.keys())
    total_images = len(image_ids)
    skipped = 0
    failed = 0
    retried = 0
    processed = 0               # only images this worker actually validated
    total_detections = 0

    # Progress bar: only counts actually-processed images (not skips).
    # total = max_images if set, else best-effort estimate of remaining work.
    remaining = total_images - len(already_done)
    if args.max_images is not None:
        effective_total = min(args.max_images, remaining)
    else:
        effective_total = remaining

    pbar = tqdm(desc=f"Worker {worker_id}", unit="img", total=effective_total)

    for image_id in image_ids:
        # ── Max-images gate: check BEFORE claiming or doing any work ───
        if args.max_images is not None and processed >= args.max_images:
            break

        # Skip if fully done (resume mode — cheap local check)
        if image_id in already_done:
            skipped += 1
            continue

        is_retry = image_id in needs_retry

        # Try to claim this image; skip if another instance got it.
        # For retry images, the claim file already has them marked "done"
        # from the previous run, so we need to re-claim them.
        if not is_retry and not claimer.try_claim(image_id, worker_id):
            skipped += 1
            continue
        elif is_retry:
            # Force re-claim for retry images
            if not claimer.try_claim(image_id, worker_id + "-retry"):
                # Another instance is already retrying this one
                skipped += 1
                continue

        detections = all_results[image_id]
        if not detections:
            # Still write empty list so other resumers/instances see it
            with output_lock:
                current = load_existing_results(args.output)
                current[image_id] = []
                save_results(args.output, current)
            claimer.mark_done(image_id)
            processed += 1
            pbar.update(1)
            pbar.set_postfix(processed=processed, fail=failed)
            continue

        # Resolve image path
        image_path = image_map.get(image_id)
        if image_path is None:
            tqdm.write(f"WARNING: No image path for '{image_id}', skipping.")
            failed += 1
            claimer.mark_done(image_id)
            processed += 1
            pbar.update(1)
            pbar.set_postfix(processed=processed, fail=failed)
            continue

        if not Path(image_path).exists():
            tqdm.write(f"WARNING: File not found '{image_path}', skipping.")
            failed += 1
            claimer.mark_done(image_id)
            processed += 1
            pbar.update(1)
            pbar.set_postfix(processed=processed, fail=failed)
            continue

        # Determine which detections need processing
        if is_retry:
            with output_lock:
                existing_results = load_existing_results(args.output)
            previous_dets = existing_results.get(image_id, [])
            errored_indices = _get_errored_indices(previous_dets)
            pbar.set_postfix(
                processed=processed, dets=len(errored_indices), retry=True,
                fail=failed,
            )
        else:
            errored_indices = None  # process all
            pbar.set_postfix(
                processed=processed, dets=len(detections),
                fail=failed,
            )

        # Crop all detections (we need crops even for retry to get the right
        # subset — cropping is cheap compared to API calls)
        try:
            all_crops = crop_detections_w_metadata(
                image_path, detections,
                fmt=args.bbox_format, scale=args.crop_scale,
            )
        except Exception as e:
            tqdm.write(f"ERROR cropping {image_id}: {e}")
            failed += 1
            claimer.mark_done(image_id)
            processed += 1
            pbar.update(1)
            pbar.set_postfix(processed=processed, fail=failed)
            continue

        # Filter to only the detections that need (re-)validation
        if errored_indices is not None:
            crops_to_validate = [all_crops[i] for i in sorted(errored_indices)]
            indices_to_validate = sorted(errored_indices)
        else:
            crops_to_validate = all_crops
            indices_to_validate = list(range(len(all_crops)))

        # Validate (the expensive part — no locks held)
        try:
            validated = validate_detections(
                client=client,
                detections=crops_to_validate,
                prompt_path=args.prompt,
                model=args.model,
                thinking_level=thinking_level,
                verbose=args.verbose,
                retry_limit=args.retry_limit,
                retry_delay=args.retry_delay,
            )
        except Exception as e:
            tqdm.write(f"ERROR processing {image_id}: {e}")
            failed += 1
            error_results = [
                dict(det, validation={"error": str(e)})
                for det in detections
            ]
            with output_lock:
                current = load_existing_results(args.output)
                current[image_id] = error_results
                save_results(args.output, current)
            claimer.mark_done(image_id)
            processed += 1
            pbar.update(1)
            pbar.set_postfix(processed=processed, fail=failed)
            continue

        # Build the final merged list for this image
        if is_retry:
            # Start from previous results, overwrite only the retried indices
            merged = list(previous_dets)  # copy
            for list_pos, det_idx in enumerate(indices_to_validate):
                entry = dict(detections[det_idx])
                entry["validation"] = validated[list_pos].get("validation")
                merged[det_idx] = entry
            retried += len(indices_to_validate)
        else:
            # Fresh processing: merge all
            merged = []
            for orig_det, val in zip(detections, validated):
                entry = dict(orig_det)
                entry["validation"] = val.get("validation")
                merged.append(entry)

        # Write result under lock (re-read to merge with other instances)
        with output_lock:
            current = load_existing_results(args.output)
            current[image_id] = merged
            save_results(args.output, current)

        claimer.mark_done(image_id)
        total_detections += len(indices_to_validate)
        processed += 1
        pbar.update(1)
        pbar.set_postfix(processed=processed, dets=len(indices_to_validate), fail=failed)

    pbar.close()
    print(
        f"\n[{worker_id}] Done. "
        f"Processed: {processed}, Skipped: {skipped}, Failed: {failed}. "
        f"Retried detections: {retried}. "
        f"Total detections validated: {total_detections}. "
        f"Output: {args.output}"
    )


if __name__ == "__main__":
    main()