import os
import re
import json
import argparse
import logging
import uuid
from pathlib import Path
from tqdm import tqdm
from vlm_prompting import gemini_urbanart
from vlm_prompt_on_slices import process_pano_sliced
from work_claims import FileLock, ImageClaimer


def extract_image_id(filename: str) -> str | None:
    """Extract the ID from the filename (everything before '_processed', or the file stem)."""
    if "_processed" in filename:
        return filename.split("_processed")[0]
    return Path(filename).stem

def setup_logging(log_path: Path) -> logging.Logger:
    """Configure logger: verbose output to file, errors-only to stderr."""
    logger = logging.getLogger("batch_vlm")
    logger.setLevel(logging.DEBUG)

    # File handler — all messages
    fh = logging.FileHandler(log_path, mode="a")
    fh.setLevel(logging.DEBUG)
    fh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
    logger.addHandler(fh)

    # Console handler — errors only (tqdm handles progress)
    ch = logging.StreamHandler()
    ch.setLevel(logging.ERROR)
    ch.setFormatter(logging.Formatter("[%(levelname)s] %(message)s"))
    logger.addHandler(ch)

    return logger


def save_result(results_path: Path, lock: FileLock, image_id: str, vlm_output):
    """Append a single result as a JSON line (append-only, no full rewrite)."""
    line = json.dumps({"id": image_id, "result": vlm_output}) + "\n"
    with lock:
        with open(results_path, "a") as f:
            f.write(line)


def load_lookup(lookup_path: Path) -> dict:
    """Load the lookup JSON mapping image IDs to their actual file paths."""
    with open(lookup_path) as f:
        return json.load(f)


def main():
    parser = argparse.ArgumentParser(description="Batch VLM processing of images")
    parser.add_argument("image_dir", help="Directory containing images (used to extract IDs)")
    parser.add_argument("prompt_md", help="Path to the markdown prompt file")
    parser.add_argument("--lookup", required=True, help="Path to JSON mapping image IDs to actual image paths")
    parser.add_argument("--results-dir", "-d", required=True, help="Directory for all outputs (gemini_results.jsonl, logfile.log)")
    parser.add_argument("--location", default="global", help="Vertex AI location (default: global)")
    parser.add_argument("--project-id", default=None, help="GCP project ID (or set GOOGLE_CLOUD_PROJECT)")
    parser.add_argument("--max-images", "-n", type=int, default=None, help="Max number of images to process (default: all)")
    parser.add_argument("--model", default="gemini-3-pro-preview",
                        help="Gemini model name (default: gemini-3-pro-preview, as used for the Seattle dataset)")

    # ── Mode selection: full pano vs sliced ────────────────────────────
    parser.add_argument(
        "--mode", choices=["full", "slices"], default="full",
        help="Processing mode: 'full' sends the whole image to Gemini, "
             "'slices' splits the 360 pano into overlapping crops first (default: full)"
    )

    # ── Slicing-specific options (only used when --mode slices) ────────
    parser.add_argument("--n-slices", type=int, default=3,
                        help="Number of primary slice divisions (produces 2×n crops). Only used with --mode slices (default: 3)")
    parser.add_argument("--trim-pct", type=float, default=25.0,
                        help="Percentage to trim from top/bottom of pano. Only used with --mode slices (default: 25.0)")

    # ── Batch call option (only used when --mode slices) ───────────────
    parser.add_argument("--batch", action="store_true",
                        help="Send all slices in one API call instead of one call per slice. "
                             "Only used with --mode slices. Requires --batch-prompt-md.")
    parser.add_argument("--batch-prompt-md", default=None,
                        help="Path to the multi-image prompt file. Required when --batch is set.")
    parser.add_argument("--batch-size", type=int, default=None,
                        help="When using --batch, send slices in chunks of this size "
                             "(e.g. 3 for two calls of 3). Default: all slices in one call.")

    args = parser.parse_args()

    # ── Validate flag combinations ─────────────────────────────────────
    if args.batch and args.mode != "slices":
        parser.error("--batch can only be used with --mode slices")
    if args.batch and not args.batch_prompt_md:
        parser.error("--batch-prompt-md is required when --batch is set")

    image_dir = Path(args.image_dir)
    results_dir = Path(args.results_dir)
    results_dir.mkdir(parents=True, exist_ok=True)

    results_path = results_dir / "gemini_results.jsonl"
    log_path = results_dir / "logfile.log"
    log = setup_logging(log_path)

    # ── Concurrency setup ──────────────────────────────────────────────
    worker_id = uuid.uuid4().hex[:8]
    claim_file = str(results_path) + ".claims"
    claimer = ImageClaimer(claim_file)
    already_done = claimer.seed_from_results(str(results_path))
    result_lock = FileLock(str(results_path) + ".lock")

    log.info(f"Worker {worker_id} starting")
    log.info(f"Mode: {args.mode}, model: {args.model}")
    if args.mode == "slices":
        log.info(f"Slice params: n_slices={args.n_slices}, trim_pct={args.trim_pct}, batch={args.batch}, batch_size={args.batch_size}")

    # Load lookup table
    lookup = load_lookup(Path(args.lookup))
    log.info(f"Loaded lookup with {len(lookup)} entries from {args.lookup}")

    # Gather all valid image IDs from the directory filenames
    image_extensions = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"}
    image_ids = []
    for f in sorted(image_dir.iterdir()):
        if f.suffix.lower() in image_extensions or "." in f.name:
            image_id = extract_image_id(f.name)
            if image_id:
                image_ids.append(image_id)

    log.info(f"Found {len(image_ids)} image IDs in {image_dir}")

    # Resolve IDs to actual paths via lookup, warn on missing entries
    resolved = {}
    missing = 0
    for image_id in image_ids:
        if image_id in lookup:
            resolved[image_id] = Path(lookup[image_id])
        else:
            missing += 1
            log.warning(f"ID {image_id} not found in lookup, skipping")

    if missing:
        log.warning(f"{missing} IDs not found in lookup")
    log.info(f"Resolved {len(resolved)} image paths via lookup")

    # ── Pre-filter: only iterate over images not yet claimed/done ──────
    claimed_ids = claimer.get_claimed_ids()
    todo = {k: v for k, v in resolved.items() if k not in claimed_ids}
    log.info(f"Already completed/claimed: {len(claimed_ids)}, remaining: {len(todo)}")

    max_images = args.max_images
    effective_total = min(len(todo), max_images) if max_images else len(todo)
    if max_images is not None:
        log.info(f"Limiting to {max_images} images")

    errors = 0
    processed = 0
    skipped = 0
    pbar = tqdm(desc=f"Worker {worker_id}", unit="img",
                total=effective_total)

    for image_id, image_path in todo.items():
        if max_images is not None and processed >= max_images:
            log.info(f"Reached max image limit ({max_images}), stopping")
            break

        # Atomically claim — may fail if a concurrent worker grabbed it since startup
        if not claimer.try_claim(image_id, worker_id):
            log.debug(f"{image_id} — claimed by another instance, skipping")
            skipped += 1
            pbar.set_postfix(errors=errors, skipped=skipped)
            continue

        if not image_path.exists():
            log.error(f"Lookup path does not exist for {image_id}: {image_path}")
            errors += 1
            save_result(results_path, result_lock, image_id, {"error": f"File not found: {image_path}"})
            claimer.mark_done(image_id)
            processed += 1
            pbar.update(1)
            pbar.set_postfix(errors=errors, skipped=skipped)
            continue

        log.info(f"Processing {image_id} ({image_path}) [mode={args.mode}, batch={args.batch}]")
        try:
            if args.mode == "slices":
                vlm_output = process_pano_sliced(
                    image_path=str(image_path),
                    prompt_md=str(args.prompt_md),
                    n_slices=args.n_slices,
                    trim_pct=args.trim_pct,
                    project_id=args.project_id,
                    location=args.location,
                    verbose=False,
                    batch_call=args.batch,
                    batch_prompt_md=args.batch_prompt_md,
                    batch_size=args.batch_size,
                    model=args.model,
                )
                suffix = "batch" if args.batch else "sliced"
                log.info(f"Success: {image_id} — {len(vlm_output)} aggregated detections ({suffix})")
            else:
                raw = gemini_urbanart(
                    str(args.prompt_md),
                    image_path=str(image_path),
                    project_id=args.project_id,
                    location=args.location,
                    verbose=False,
                    model=args.model,
                )
                vlm_output = json.loads(raw)
                log.info(f"Success: {image_id} — {len(vlm_output)} detections")
        except Exception as e:
            errors += 1
            log.error(f"ERROR on {image_id}: {e}")
            vlm_output = {"error": str(e)}

        save_result(results_path, result_lock, image_id, vlm_output)
        claimer.mark_done(image_id)
        log.debug(f"Saved result for {image_id}")
        processed += 1
        pbar.update(1)

        pbar.set_postfix(errors=errors, skipped=skipped)

    pbar.close()
    log.info(f"Worker {worker_id} done. {processed - errors} succeeded, {errors} errors. Results in {results_path}")
    tqdm.write(f"\n[{worker_id}] Done. {processed - errors} succeeded, {errors} errors. Results in {results_path}")


if __name__ == "__main__":
    from dotenv import load_dotenv
    load_dotenv()
    main()