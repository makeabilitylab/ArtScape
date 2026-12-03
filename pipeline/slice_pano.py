import os
import math
from PIL import Image
from typing import List, Tuple


def crop_panorama(
    filepath: str, n: int, trim_pct: float = 0.0
) -> Tuple[List[Image.Image], List[dict]]:
    """
    Crop a 360° panoramic image into 2*n overlapping crops, returned in
    order of ascending left-edge degree position.

    For n=3 the order is:
        0-120, 60-180, 120-240, 180-300, 240-360, 300-60(wrap)

    Args:
        filepath: Path to the equirectangular panorama.
        n: Number of primary divisions (produces 2*n crops total).
        trim_pct: Percentage (0-50) to trim from both top and bottom.

    Returns:
        crops: List of PIL Images in degree-sorted order.
        crop_meta: List of dicts, one per crop, with keys:
            - x_offset: pixel offset of the crop's left edge in the pano
            - deg_start: degree position of the left edge (0-360)
            - deg_end: degree position of the right edge (may exceed 360 for wrap)
            - trim_pixels: pixels trimmed from top (and bottom)
            - pano_width: full panorama width
            - pano_height: full panorama height
    """
    img = Image.open(filepath)
    width, height = img.size
    step = math.ceil(width / n)
    offset = step // 2

    trim_pixels = int(height * (trim_pct / 100.0))
    y_top = trim_pixels
    y_bottom = height - trim_pixels
    trimmed_height = y_bottom - y_top

    deg_per_pixel = 360.0 / width

    # Build (x_offset, crop_image) pairs for all 2*n crops
    # Primary starts: 0, step, 2*step, ...
    # Offset starts:  offset, offset+step, offset+2*step, ...
    entries = []  # list of (x_start_px, Image)

    all_starts = sorted(
        list(range(0, width, step)) + list(range(offset, width, step))
    )

    for x in all_starts:
        end = x + step
        if end <= width:
            crop = img.crop((x, y_top, end, y_bottom))
        else:
            # Wraparound crop
            right_part = img.crop((x, y_top, width, y_bottom))
            left_part = img.crop((0, y_top, end - width, y_bottom))
            crop = Image.new(img.mode, (step, trimmed_height))
            crop.paste(right_part, (0, 0))
            crop.paste(left_part, (width - x, 0))
        entries.append((x, crop))

    # Build outputs sorted by left-edge pixel position (already sorted above)
    crops = []
    crop_meta = []
    for x_start, crop in entries:
        deg_start = x_start * deg_per_pixel
        deg_end = deg_start + step * deg_per_pixel
        crops.append(crop)
        crop_meta.append({
            "x_offset": x_start,
            "deg_start": round(deg_start, 2),
            "deg_end": round(deg_end, 2),
            "trim_pixels": trim_pixels,
            "pano_width": width,
            "pano_height": height,
        })

    return crops, crop_meta


def save_crops(crops: List[Image.Image], output_dir: str, prefix: str = "crop") -> List[str]:
    """
    Save a list of image crops to a directory on disk.
    
    Returns the list of saved file paths.
    """
    os.makedirs(output_dir, exist_ok=True)

    saved_paths = []
    for i, crop in enumerate(crops):
        path = os.path.join(output_dir, f"{prefix}_{i:03d}.png")
        crop.save(path)
        saved_paths.append(path)

    return saved_paths
