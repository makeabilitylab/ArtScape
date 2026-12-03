#!/usr/bin/env python3
"""
Step 3: Extract deduplicated groups from Union-Find results.

Reads the DSU state and metadata to produce:
1. A groups JSON showing which detections were clustered together.
2. A filtered copy of the original detections JSON with duplicate
   detections removed (keeping the largest by bounding box area).
"""

import argparse
import copy
import json
import logging
import os
import sys
from collections import defaultdict

from dsu import DSU

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)


def bbox_area(bbox: list[int], pano_width: int = 6656) -> int:
    """
    Compute the area of a bounding box.
    bbox is [ymin, xmin, ymax, xmax]. Handles seam-wrapping (xmin > xmax).
    """
    ymin, xmin, ymax, xmax = bbox
    height = max(0, ymax - ymin)

    if xmin <= xmax:
        width = xmax - xmin
    else:
        # Seam-wrapped: width spans from xmin to right edge + left edge to xmax
        width = (pano_width - xmin) + xmax

    return max(0, width) * height


def choose_representative(
    member_indices: list[int],
    metadata: list[dict],
    pano_width: int = 6656,
) -> int:
    """
    From a group of duplicate detections, choose the one to keep.
    Strategy: pick the detection with the largest bounding box area.
    """
    best_idx = member_indices[0]
    best_area = bbox_area(metadata[best_idx]["bbox"], pano_width)

    for idx in member_indices[1:]:
        area = bbox_area(metadata[idx]["bbox"], pano_width)
        if area > best_area:
            best_area = area
            best_idx = idx

    return best_idx


def build_filtered_json(
    original_data: dict,
    indices_to_remove: set[tuple[str, int]],
) -> dict:
    """
    Produce a copy of the original detections JSON with duplicate detections
    removed. Panoramas that end up with zero detections are also removed.

    Args:
        original_data: The raw detections JSON (same shape as input).
        indices_to_remove: Set of (panorama_id, detection_id) tuples to remove.

    Returns:
        Filtered JSON with the same structure as the original.
    """
    filtered = {}
    removed_count = 0
    empty_pano_count = 0

    for pano_id, pano_data in original_data.items():
        filtered_detections = []
        for det in pano_data.get("detections", []):
            key = (pano_id, det["detection_id"])
            if key in indices_to_remove:
                removed_count += 1
                continue
            filtered_detections.append(det)

        if filtered_detections:
            filtered_pano = copy.deepcopy(pano_data)
            filtered_pano["detections"] = filtered_detections
            filtered[pano_id] = filtered_pano
        else:
            empty_pano_count += 1

    logger.info(
        f"Filtered JSON: removed {removed_count} duplicate detections, "
        f"dropped {empty_pano_count} now-empty panoramas"
    )
    return filtered


def main():
    parser = argparse.ArgumentParser(description="Extract deduplicated groups and filter original JSON.")
    parser.add_argument("--dedup_dir", required=True, help="Directory with dedup results.")
    parser.add_argument("--detections", default=None,
                        help="Path to original detections JSON. Required to produce the filtered output.")
    parser.add_argument("--output", default=None, help="Output groups JSON path (default: dedup_dir/groups.json).")
    parser.add_argument("--output_filtered", default=None,
                        help="Output filtered detections JSON (default: dedup_dir/detections_deduplicated.json).")
    parser.add_argument("--min_group_size", type=int, default=2, help="Minimum group size to include in groups output.")
    parser.add_argument("--include_singletons", action="store_true", help="Include single-detection groups.")
    parser.add_argument("--pano_width", type=int, default=6656, help="Panorama width for seam-wrap bbox area calc.")
    args = parser.parse_args()

    output_path = args.output or os.path.join(args.dedup_dir, "groups.json")
    filtered_path = args.output_filtered or os.path.join(args.dedup_dir, "detections_deduplicated.json")
    min_size = 1 if args.include_singletons else args.min_group_size

    # Load metadata
    meta_path = os.path.join(args.dedup_dir, "metadata.json")
    with open(meta_path, "r") as f:
        metadata = json.load(f)
    n = len(metadata)

    # Load DSU state
    dsu_path = os.path.join(args.dedup_dir, "dsu_state.json")
    with open(dsu_path, "r") as f:
        dsu_data = json.load(f)

    dsu = DSU(n)
    dsu.parent = dsu_data["parent"]
    dsu.rank = dsu_data["rank"]

    # Extract groups
    raw_groups = dsu.groups()

    # === Determine which detections to keep/remove ===
    indices_to_keep = set()
    indices_to_remove_flat = set()

    for root, member_indices in raw_groups.items():
        if len(member_indices) == 1:
            indices_to_keep.add(member_indices[0])
        else:
            rep_idx = choose_representative(member_indices, metadata, args.pano_width)
            indices_to_keep.add(rep_idx)
            for idx in member_indices:
                if idx != rep_idx:
                    indices_to_remove_flat.add(idx)

    logger.info(
        f"Dedup decision: keeping {len(indices_to_keep)}, "
        f"removing {len(indices_to_remove_flat)} duplicates"
    )

    # === Build groups output ===
    output_groups = []
    for root, member_indices in raw_groups.items():
        if len(member_indices) < min_size:
            continue

        rep_idx = choose_representative(member_indices, metadata, args.pano_width)

        members = []
        for idx in member_indices:
            m = metadata[idx]
            area = bbox_area(m["bbox"], args.pano_width)
            members.append({
                "index": idx,
                "panorama_id": m["panorama_id"],
                "detection_id": m["detection_id"],
                "global_id": m["global_id"],
                "estimated_lat": m["estimated_lat"],
                "estimated_lon": m["estimated_lon"],
                "category": m["category"],
                "title": m.get("title"),
                "description": m["description"],
                "bbox_area": area,
                "is_representative": idx == rep_idx,
            })

        members.sort(key=lambda x: x["bbox_area"], reverse=True)
        rep_meta = metadata[rep_idx]

        group = {
            "group_id": int(root),
            "size": len(members),
            "representative": {
                "panorama_id": rep_meta["panorama_id"],
                "detection_id": rep_meta["detection_id"],
                "title": rep_meta.get("title"),
                "category": rep_meta["category"],
                "estimated_lat": rep_meta["estimated_lat"],
                "estimated_lon": rep_meta["estimated_lon"],
                "bbox_area": bbox_area(rep_meta["bbox"], args.pano_width),
            },
            "members": members,
        }
        output_groups.append(group)

    output_groups.sort(key=lambda g: g["size"], reverse=True)

    # Load stats if available
    progress_path = os.path.join(args.dedup_dir, "dedup_progress.json")
    stats = {}
    if os.path.exists(progress_path):
        with open(progress_path, "r") as f:
            progress = json.load(f)
            stats = progress.get("stats", {})

    multi_member_groups = sum(1 for g in output_groups if g["size"] > 1)
    singletons = sum(1 for _, v in raw_groups.items() if len(v) == 1)

    output = {
        "summary": {
            "total_detections": n,
            "total_groups": len(output_groups),
            "multi_member_groups": multi_member_groups,
            "singletons": singletons,
            "detections_kept": len(indices_to_keep),
            "detections_removed": len(indices_to_remove_flat),
            "dedup_stats": stats,
        },
        "groups": output_groups,
    }

    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    with open(output_path, "w") as f:
        json.dump(output, f, indent=2)

    logger.info(f"Wrote {len(output_groups)} groups to {output_path}")
    logger.info(f"Summary: {json.dumps(output['summary'], indent=2)}")

    # === Build filtered detections JSON ===
    detections_path = args.detections
    if detections_path is None:
        # Try to find it from the config saved during embedding step
        config_path = os.path.join(args.dedup_dir, "config.json")
        if os.path.exists(config_path):
            with open(config_path, "r") as f:
                cfg = json.load(f)
            detections_path = cfg.get("detections_path")

    if detections_path and os.path.exists(detections_path):
        logger.info(f"Loading original detections from {detections_path}")
        with open(detections_path, "r") as f:
            original_data = json.load(f)

        # Build the (panorama_id, detection_id) removal set
        removal_keys: set[tuple[str, int]] = set()
        for idx in indices_to_remove_flat:
            m = metadata[idx]
            removal_keys.add((m["panorama_id"], m["detection_id"]))

        filtered_data = build_filtered_json(original_data, removal_keys)

        # Count totals for summary
        original_det_count = sum(
            len(p.get("detections", [])) for p in original_data.values()
        )
        filtered_det_count = sum(
            len(p.get("detections", [])) for p in filtered_data.values()
        )

        with open(filtered_path, "w") as f:
            json.dump(filtered_data, f, indent=2)

        logger.info(
            f"Wrote filtered JSON to {filtered_path}: "
            f"{original_det_count} -> {filtered_det_count} detections "
            f"({original_det_count - filtered_det_count} removed)"
        )
    else:
        if detections_path:
            logger.warning(f"Original detections file not found: {detections_path}")
        else:
            logger.info(
                "No --detections path provided. Skipping filtered JSON output. "
                "Pass --detections to generate a deduplicated copy of the original JSON."
            )


if __name__ == "__main__":
    main()