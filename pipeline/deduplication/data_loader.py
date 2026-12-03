"""
Data loading, filtering, and detection flattening utilities.
"""

import json
import logging
from dataclasses import dataclass
from typing import Optional

logger = logging.getLogger(__name__)


@dataclass
class FlatDetection:
    """A single detection flattened from the nested JSON structure."""
    # Identity
    panorama_id: str
    detection_id: int
    global_id: int

    # Geospatial
    estimated_lat: float
    estimated_lon: float

    # Image crop coordinates (ymin, xmin, ymax, xmax)
    bbox: tuple[int, int, int, int]

    # Metadata (kept for output)
    category: str
    description: str
    alt_text: str
    title: Optional[str]
    confidence: float

    # Original panorama path (resolved later)
    panorama_path: Optional[str] = None


def load_detections(detections_path: str) -> dict:
    """Load the raw detections JSON."""
    logger.info(f"Loading detections from {detections_path}")
    with open(detections_path, "r") as f:
        return json.load(f)


def load_image_lookup(lookup_path: str) -> dict[str, str]:
    """Load the panorama_id -> image_path lookup JSON."""
    logger.info(f"Loading image lookup from {lookup_path}")
    with open(lookup_path, "r") as f:
        return json.load(f)


def flatten_and_filter(
    raw_data: dict,
    image_lookup: dict[str, str],
    exclude_not_art: bool = True,
    exclude_commercial: bool = True,
) -> list[FlatDetection]:
    """
    Flatten the nested detection JSON into a list of FlatDetection objects,
    applying filters and resolving panorama paths.
    """
    detections = []
    skipped_not_art = 0
    skipped_commercial = 0
    skipped_no_image = 0

    for pano_id, pano_data in raw_data.items():
        pano_path = image_lookup.get(pano_id)
        if pano_path is None:
            skipped_no_image += len(pano_data.get("detections", []))
            continue

        for det in pano_data.get("detections", []):
            validation = det.get("validation", {})

            # Filter: is_not_art
            if exclude_not_art and validation.get("is_not_art", False):
                skipped_not_art += 1
                continue

            # Filter: commercial
            if exclude_commercial and validation.get("commercial", False):
                skipped_commercial += 1
                continue

            bbox = tuple(det["location"])  # (ymin, xmin, ymax, xmax)

            flat = FlatDetection(
                panorama_id=pano_id,
                detection_id=det["detection_id"],
                global_id=det.get("global_id", det["detection_id"]),
                estimated_lat=det["estimated_lat"],
                estimated_lon=det["estimated_lon"],
                bbox=bbox,
                category=det.get("category", ""),
                description=det.get("description", ""),
                alt_text=det.get("alt_text", ""),
                title=validation.get("title"),
                confidence=det.get("confidence", 0.0),
                panorama_path=pano_path,
            )
            detections.append(flat)

    logger.info(
        f"Loaded {len(detections)} detections "
        f"(filtered: {skipped_not_art} not_art, "
        f"{skipped_commercial} commercial, "
        f"{skipped_no_image} missing images)"
    )
    return detections