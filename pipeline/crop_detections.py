"""
Crop detections from 360 panoramic images using bounding boxes.

- Expands bbox by 20% in each direction as a buffer
- Enforces minimum crop dimensions (default 450x240)
- Fits the result into a 1.87:1 aspect ratio using real panorama pixels
- Handles seam-wrapping bboxes (xmin > xmax)
- Resizes to target resolution only if crop is larger than target

Usage:
    python crop_detections.py --detections detections.json --image-map image_map.json --output-dir crops/
"""

import argparse
import json
import os

import numpy as np
from PIL import Image
from tqdm import tqdm


TARGET_ASPECT = 1.87  # width / height
MIN_CROP_WIDTH = 450
MIN_CROP_HEIGHT = 240


def crop_equirect_bbox(
    pano: np.ndarray,
    ymin: int,
    xmin: int,
    ymax: int,
    xmax: int,
    expand: float = 0.20,
    target_aspect: float = TARGET_ASPECT,
    min_width: int = MIN_CROP_WIDTH,
    min_height: int = MIN_CROP_HEIGHT,
) -> np.ndarray:
    """
    Crop a region from an equirectangular panorama by bounding box.

    Handles:
      - 20% expansion buffer
      - Minimum crop dimensions (grown symmetrically from center if needed)
      - Fitting to target aspect ratio with real panorama pixels
      - Seam wrapping (xmin > xmax)
      - Vertical clamping at image boundaries

    Parameters:
        pano:          HxWxC numpy array
        ymin, xmin, ymax, xmax: bounding box (can wrap horizontally)
        expand:        fractional expansion buffer (0.20 = 20%)
        target_aspect: desired width/height ratio
        min_width:     minimum crop width in pixels (default: 450)
        min_height:    minimum crop height in pixels (default: 240)

    Returns:
        Cropped numpy array
    """
    pano_h, pano_w = pano.shape[:2]

    # Compute bbox dimensions, handling seam wrap for width
    bbox_h = ymax - ymin
    if xmax >= xmin:
        bbox_w = xmax - xmin
    else:
        bbox_w = (pano_w - xmin) + xmax  # wraps around

    # Expand by 20%
    expand_x = int(bbox_w * expand / 2)
    expand_y = int(bbox_h * expand / 2)

    # Expanded dimensions
    exp_w = bbox_w + 2 * expand_x
    exp_h = bbox_h + 2 * expand_y

    # Enforce minimum crop dimensions, growing symmetrically from center
    if exp_w < min_width:
        extra = min_width - exp_w
        expand_x += extra // 2
        exp_w = min_width
    if exp_h < min_height:
        extra = min_height - exp_h
        expand_y += extra // 2
        exp_h = min_height

    # Fit to target aspect ratio by growing the smaller dimension
    current_aspect = exp_w / exp_h if exp_h > 0 else target_aspect
    if current_aspect < target_aspect:
        # Too tall — widen
        new_w = int(exp_h * target_aspect)
        extra = new_w - exp_w
        expand_x += extra // 2
        exp_w = new_w
    elif current_aspect > target_aspect:
        # Too wide — heighten
        new_h = int(exp_w / target_aspect)
        extra = new_h - exp_h
        expand_y += extra // 2
        exp_h = new_h

    # Compute the top-left corner of the crop region
    # Horizontal: center of bbox (handling wrap), then offset by half crop width
    if xmax >= xmin:
        cx = (xmin + xmax) / 2.0
    else:
        # Wrapped: center is offset from xmin into the wrapped region
        cx = (xmin + bbox_w / 2.0) % pano_w

    crop_x_start = cx - exp_w / 2.0  # can be negative (wraps)

    # Vertical: center of bbox, then offset
    cy = (ymin + ymax) / 2.0
    crop_y_start = cy - exp_h / 2.0

    # Clamp vertical — shift if we go out of bounds
    if crop_y_start < 0:
        crop_y_start = 0
    if crop_y_start + exp_h > pano_h:
        crop_y_start = pano_h - exp_h
    # If exp_h > pano_h, clamp to full height
    if crop_y_start < 0:
        crop_y_start = 0
        exp_h = pano_h

    crop_y_start = int(round(crop_y_start))
    crop_x_start_f = crop_x_start

    # Build the crop using column indices that wrap horizontally
    x_indices = np.arange(exp_w) + crop_x_start_f
    x_indices = np.round(x_indices).astype(np.int64) % pano_w

    y_end = min(crop_y_start + exp_h, pano_h)
    crop = pano[crop_y_start:y_end][:, x_indices]

    return crop


def process_detections(
    detections_path: str,
    image_map_path: str,
    output_dir: str,
    target_width: int = 1344,
    target_height: int = 720,
    min_crop_width: int = MIN_CROP_WIDTH,
    min_crop_height: int = MIN_CROP_HEIGHT,
) -> None:
    """Process all detections and save crops."""

    with open(detections_path, "r") as f:
        detections_data = json.load(f)

    with open(image_map_path, "r") as f:
        image_map = json.load(f)

    os.makedirs(output_dir, exist_ok=True)

    total = sum(len(v.get("detections", [])) for v in detections_data.values())
    processed = 0
    errors = 0

    for pano_id, pano_data in tqdm(detections_data.items()):
        image_path = image_map.get(pano_id)
        if image_path is None:
            print(f"WARNING: No image path for pano_id={pano_id}, skipping.")
            errors += len(pano_data.get("detections", []))
            continue

        if not os.path.isfile(image_path):
            print(f"WARNING: Image not found at {image_path}, skipping pano_id={pano_id}.")
            errors += len(pano_data.get("detections", []))
            continue

        pano_img = None

        for det in pano_data.get("detections", []):
            det_id = det["detection_id"]
            bbox = det.get("location")
            if bbox is None or len(bbox) != 4:
                print(f"WARNING: Invalid bbox for pano_id={pano_id}, det_id={det_id}, skipping.")
                errors += 1
                continue

            ymin, xmin, ymax, xmax = bbox

            # Lazy-load panorama
            if pano_img is None:
                try:
                    pano_img = np.array(Image.open(image_path))
                except Exception as e:
                    print(f"ERROR: Failed to load {image_path}: {e}")
                    errors += len(pano_data.get("detections", []))
                    break

            try:
                crop = crop_equirect_bbox(
                    pano_img, ymin, xmin, ymax, xmax,
                    min_width=min_crop_width, min_height=min_crop_height,
                )
            except Exception as e:
                print(f"ERROR: Failed to crop pano_id={pano_id}, det_id={det_id}: {e}")
                errors += 1
                continue

            # Resize only if crop is larger than target
            crop_pil = Image.fromarray(crop)
            ch, cw = crop.shape[:2]
            if cw > target_width or ch > target_height:
                scale = min(target_width / cw, target_height / ch)
                new_w = int(cw * scale)
                new_h = int(ch * scale)
                crop_pil = crop_pil.resize((new_w, new_h), Image.LANCZOS)

            out_filename = f"{pano_id}_{det_id}.jpg"
            out_path = os.path.join(output_dir, out_filename)
            crop_pil.save(out_path, quality=95)

            processed += 1
            if processed % 100 == 0:
                print(f"  Processed {processed}/{total} detections...")

    print(f"\nDone! Processed: {processed}, Errors/Skipped: {errors}, Total: {total}")


def main():
    parser = argparse.ArgumentParser(
        description="Crop detections from 360 panoramic images using bounding boxes."
    )
    parser.add_argument(
        "--detections", required=True,
        help="Path to detections JSON file (keyed by pano_id)",
    )
    parser.add_argument(
        "--image-map", required=True,
        help="Path to JSON file mapping pano_id -> image file path on disk",
    )
    parser.add_argument(
        "--output-dir", required=True,
        help="Directory to save cropped images",
    )
    parser.add_argument(
        "--width", type=int, default=1344,
        help="Max crop width (default: 1344)",
    )
    parser.add_argument(
        "--height", type=int, default=720,
        help="Max crop height (default: 720)",
    )
    parser.add_argument(
        "--min-width", type=int, default=MIN_CROP_WIDTH,
        help=f"Minimum crop width in pixels (default: {MIN_CROP_WIDTH})",
    )
    parser.add_argument(
        "--min-height", type=int, default=MIN_CROP_HEIGHT,
        help=f"Minimum crop height in pixels (default: {MIN_CROP_HEIGHT})",
    )
    args = parser.parse_args()

    process_detections(
        detections_path=args.detections,
        image_map_path=args.image_map,
        output_dir=args.output_dir,
        target_width=args.width,
        target_height=args.height,
        min_crop_width=args.min_width,
        min_crop_height=args.min_height,
    )


if __name__ == "__main__":
    main()