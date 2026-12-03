import os
import json
import logging
from pathlib import Path
from typing import List, Optional

from slice_pano import crop_panorama
from vlm_prompting import gemini_urbanart
from vlm_prompting_batch import gemini_urbanart_batch

log = logging.getLogger("batch_vlm")


def process_pano_sliced(
    image_path: str,
    prompt_md: str,
    n_slices: int = 3,
    trim_pct: float = 25.0,
    project_id: Optional[str] = None,
    location: str = "global",
    verbose: bool = False,
    batch_call: bool = False,
    batch_prompt_md: Optional[str] = None,
    batch_size: Optional[int] = None,
    model: str = "gemini-3-pro-preview",
) -> list:
    """
    Process a 360° panorama by slicing it into 2*n overlapping crops,
    running gemini_urbanart on each slice, and aggregating the results.

    When ``batch_call=True``, all slices are sent in a single API call
    using ``gemini_urbanart_batch`` and the multi-image prompt specified
    by ``batch_prompt_md``.  When ``batch_call=False`` (default), each
    slice is sent independently.

    Aggregation steps:
      1. Filter: only keep detections whose centroid falls in the middle
         vertical half of the crop (25%-75% of crop width).
      2. Remap bounding boxes from crop-local pixel coords to full
         panorama pixel coords (with wraparound handling).
      3. Return a flat list of detections with global IDs.

    Args:
        image_path: Path to the full equirectangular panorama.
        prompt_md: Path to the markdown prompt file (used for per-slice calls).
        n_slices: Number of primary divisions (produces 2*n_slices crops).
                  n=3 → 6 crops of ~120° each.
        trim_pct: Percentage to trim from top/bottom.
        project_id: GCP project ID.
        location: Vertex AI location.
        verbose: Print debug info.
        batch_call: If True, send all slices in one API call instead of
                    calling the API once per slice.
        batch_prompt_md: Path to the multi-image prompt file. Required when
                         ``batch_call=True``. If None, falls back to
                         ``prompt_md``.
        batch_size: When set with ``batch_call=True``, send slices in
                    chunks of this size rather than all at once.  E.g.
                    with 6 slices and ``batch_size=3``, two API calls are
                    made (slices 0-2 and slices 3-5) and results are
                    combined before aggregation.  If None (default), all
                    slices are sent in a single call.
        model: Gemini model name.

    Returns:
        list: Aggregated detections with bounding boxes in full pano coords.
    """
    # ── 1. Slice the panorama ──────────────────────────────────────────
    crops, crop_meta = crop_panorama(image_path, n_slices, trim_pct=trim_pct)

    total_crops = len(crops)  # should be 2 * n_slices
    if verbose:
        print(f"Sliced {image_path} into {total_crops} crops")
        for i, m in enumerate(crop_meta):
            print(f"  Crop {i}: {m['deg_start']:.0f}°–{m['deg_end']:.0f}°  "
                  f"x_offset={m['x_offset']}px")

    # ── 2. Call Gemini ────────────────────────────────────────────────
    all_slice_results: List[dict] = []

    if batch_call:
        # ── Batch API call(s) — optionally chunked ────────────────────
        if not batch_prompt_md:
            raise ValueError(
                "batch_prompt_md is required when batch_call=True. "
                "Provide the path to the multi-image prompt."
            )

        # Decide chunk boundaries
        if batch_size is not None and batch_size < total_crops:
            # Split into chunks of batch_size
            chunk_ranges = [
                range(start, min(start + batch_size, total_crops))
                for start in range(0, total_crops, batch_size)
            ]
        else:
            # Single chunk containing all slices
            chunk_ranges = [range(total_crops)]

        if verbose:
            n_chunks = len(chunk_ranges)
            print(f"Batch mode: {total_crops} slices in {n_chunks} chunk(s) "
                  f"(batch_size={batch_size or total_crops})")

        for chunk_idx, idx_range in enumerate(chunk_ranges):
            chunk_crops = [crops[i] for i in idx_range]
            chunk_meta = [crop_meta[i] for i in idx_range]

            if verbose:
                print(f"  Chunk {chunk_idx}: slices {list(idx_range)}")

            chunk_detections = gemini_urbanart_batch(
                    prompt_md_path=batch_prompt_md,
                    images=chunk_crops,
                    project_id=project_id,
                    location=location,
                    verbose=verbose,
                    model=model,
                )
            for local_j, global_i in enumerate(idx_range):
                detections = chunk_detections[local_j]
                log.info(f"  Slice {global_i} (chunk {chunk_idx}): "
                         f"{len(detections)} detections")
                all_slice_results.append({
                    "slice_idx": global_i,
                    "crop_size": list(crops[global_i].size),
                    "meta": crop_meta[global_i],
                    "detections": detections,
                })

    else:
        # ── One API call per slice ────────────────────────────────────

        for slice_idx, (crop_img, meta) in enumerate(zip(crops, crop_meta)):
            if verbose:
                print(f"  Slice {slice_idx}/{total_crops}: {crop_img.size}  "
                      f"({meta['deg_start']:.0f}°–{meta['deg_end']:.0f}°)")

            raw = gemini_urbanart(
                prompt_md,
                image=crop_img,
                project_id=project_id,
                location=location,
                verbose=verbose,
                model=model,
            )
            detections = json.loads(raw)
            log.info(f"  Slice {slice_idx}: {len(detections)} detections")

            all_slice_results.append({
                "slice_idx": slice_idx,
                "crop_size": list(crop_img.size),
                "meta": meta,
                "detections": detections,
            })

        log.info(f"All slices done: {total_crops}/{total_crops} succeeded")

    # ── 3. Aggregate ──────────────────────────────────────────────────
    aggregated = aggregate_slice_results(all_slice_results)

    if verbose:
        print(f"Aggregated: {len(aggregated)} detections after filtering & remapping")

    return aggregated


def aggregate_slice_results(all_slice_results: List[dict]) -> list:
    """
    Aggregate per-slice detections:
      1. Keep only detections whose centroid x lies in the middle 50% of
         the crop width (between 25% and 75%).  This deduplicates across
         the 50%-overlapping slices — each point on the panorama is
         "owned" by exactly one slice's middle band.
      2. Remap bounding boxes from crop-local pixel coords to full
         panorama coords, handling wraparound.
      3. Assign sequential global IDs.

    Detection bbox format throughout: [ymin, xmin, ymax, xmax] in pixels.
    """
    aggregated = []
    global_id = 1

    for slice_result in all_slice_results:
        slice_idx = slice_result["slice_idx"]
        crop_w, crop_h = slice_result["crop_size"]
        meta = slice_result["meta"]
        detections = slice_result["detections"]

        if isinstance(detections, dict):
            # Error case stored as {"error": ...} — skip
            continue

        x_offset = meta["x_offset"]
        trim_pixels = meta["trim_pixels"]
        pano_w = meta["pano_width"]

        # Middle-half bounds in crop-local x coords
        x_lo = crop_w * 0.25
        x_hi = crop_w * 0.75

        for det in detections:
            loc = det.get("location")
            if not loc or len(loc) != 4:
                continue

            ymin, xmin, ymax, xmax = loc

            # ── Step 1: centroid filter ─────────────────────────────
            centroid_x = (xmin + xmax) / 2.0
            if centroid_x < x_lo or centroid_x >= x_hi:
                continue  # Outside the middle band → skip

            # ── Step 2: remap to panorama coordinates ───────────────
            pano_xmin = (x_offset + xmin) % pano_w
            pano_xmax = (x_offset + xmax) % pano_w
            pano_ymin = trim_pixels + ymin
            pano_ymax = trim_pixels + ymax

            det["location"] = [
                round(pano_ymin),
                round(pano_xmin),
                round(pano_ymax),
                round(pano_xmax),
            ]

            # ── Step 3: annotate & assign global ID ─────────────────
            det["global_id"] = global_id
            det["slice_idx"] = slice_idx
            det["slice_deg_start"] = meta["deg_start"]
            det["slice_deg_end"] = meta["deg_end"]
            aggregated.append(det)
            global_id += 1

    return aggregated


# ──────────────────────────────────────────────────────────────────────────
# Command-line entry point: run the sliced pipeline on a single panorama
# ──────────────────────────────────────────────────────────────────────────
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Test sliced pano processing")
    parser.add_argument("image_path", help="Path to a 360 panorama")
    parser.add_argument("prompt_md", help="Path to the markdown prompt file")
    parser.add_argument("--n-slices", type=int, default=3)
    parser.add_argument("--trim-pct", type=float, default=25.0)
    parser.add_argument("--project-id", default=None)
    parser.add_argument("--location", default="global")
    parser.add_argument("--batch", action="store_true",
                        help="Send all slices in one API call")
    parser.add_argument("--batch-prompt-md", default=None,
                        help="Path to the multi-image prompt (required for --batch)")
    parser.add_argument("--batch-size", type=int, default=None,
                        help="Send slices in chunks of this size (e.g. 3 for two calls of 3). "
                             "Default: all slices in one call.")
    parser.add_argument("--model", default="gemini-3-pro-preview",
                        help="Gemini model name (default: gemini-3-pro-preview)")
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args()

    results = process_pano_sliced(
        image_path=args.image_path,
        prompt_md=args.prompt_md,
        n_slices=args.n_slices,
        trim_pct=args.trim_pct,
        project_id=args.project_id,
        location=args.location,
        verbose=args.verbose,
        batch_call=args.batch,
        batch_prompt_md=args.batch_prompt_md,
        batch_size=args.batch_size,
        model=args.model,
    )

    print(json.dumps(results, indent=2))
    print(f"\nTotal aggregated detections: {len(results)}")