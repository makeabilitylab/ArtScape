"""
Image cropping utilities for panoramic images.
Handles the seam-wrapping case where xmin > xmax.
"""

import logging
from PIL import Image
import numpy as np

logger = logging.getLogger(__name__)


def crop_detection(
    panorama_path: str,
    bbox: tuple[int, int, int, int],
    pano_width: int = 6656,
    pano_height: int = 3328,
) -> Image.Image:
    """
    Crop a detection from a panoramic image.

    Args:
        panorama_path: Path to the panoramic image file.
        bbox: (ymin, xmin, ymax, xmax) bounding box coordinates.
        pano_width: Expected panorama width (for seam wrapping validation).
        pano_height: Expected panorama height.

    Returns:
        Cropped PIL Image.

    Note:
        When xmin > xmax, the bounding box wraps around the panorama seam.
        We take two slices and concatenate them horizontally:
        [xmin -> pano_width] + [0 -> xmax]
    """
    ymin, xmin, ymax, xmax = bbox

    img = Image.open(panorama_path)
    actual_w, actual_h = img.size

    # Clamp y coordinates
    ymin = max(0, ymin)
    ymax = min(actual_h, ymax)

    if xmin <= xmax:
        # Normal case: no seam wrapping
        xmin = max(0, xmin)
        xmax = min(actual_w, xmax)
        crop = img.crop((xmin, ymin, xmax, ymax))
    else:
        # Seam-wrapping case: xmin > xmax
        # Left slice: xmin to right edge
        xmin = max(0, xmin)
        left_slice = img.crop((xmin, ymin, actual_w, ymax))

        # Right slice: left edge to xmax
        xmax = min(actual_w, xmax)
        right_slice = img.crop((0, ymin, xmax, ymax))

        # Concatenate horizontally
        total_width = left_slice.width + right_slice.width
        height = left_slice.height
        crop = Image.new("RGB", (total_width, height))
        crop.paste(left_slice, (0, 0))
        crop.paste(right_slice, (left_slice.width, 0))

    return crop


def crop_detection_safe(
    panorama_path: str,
    bbox: tuple[int, int, int, int],
    pano_width: int = 6656,
    pano_height: int = 3328,
) -> Image.Image | None:
    """
    Safe wrapper around crop_detection that catches errors.
    Returns None on failure.
    """
    try:
        return crop_detection(panorama_path, bbox, pano_width, pano_height)
    except Exception as e:
        logger.warning(f"Failed to crop {panorama_path} with bbox {bbox}: {e}")
        return None
