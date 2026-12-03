"""
Calculate heading, pitch, and FOV for detections in 360° panoramic images.

For each detection bbox in an equirectangular panorama, this script computes:
  - centroid_heading: absolute compass heading of the detection center (degrees)
  - centroid_pitch:   absolute pitch of the detection center (degrees, + is up)
  - fov_horizontal:   horizontal FOV needed to frame the bbox + buffer (degrees)
  - fov_vertical:     vertical FOV needed to frame the bbox + buffer (degrees)

Handles bounding boxes that wrap across the image seam (xmin > xmax).

Usage:
    python compute_view_angles.py input.json output.json [--buffer 0.2]
    python compute_view_angles.py input.json output.json --buffer 0.3 --image-width 6656 --image-height 3328
"""

import json
import math
import argparse


def calculate_detection_geometry(
    metadata, detection, image_width=6656, image_height=3328, buffer=0.2
):
    """
    Calculate absolute heading, pitch, and required FOV for a detection
    in a 360° equirectangular panoramic image.

    In an equirectangular projection:
      - The full image width maps to 360° of heading.
      - The full image height maps to 180° of pitch (-90° to +90°).
      - The image center corresponds to the camera's heading and pitch.

    Args:
        metadata: dict with 'heading' and 'pitch' in **degrees**
                  (heading: clockwise from north; pitch: positive = up)
        detection: dict with 'location' as [ymin, xmin, ymax, xmax] in pixels
        image_width: panorama width in pixels (default 6656)
        image_height: panorama height in pixels (default 3328)
        buffer: fractional buffer around the bbox.
                0.2 = 20% of bbox size added as padding on EACH side,
                so total framed area is 1.4x the bbox in each dimension.

    Returns:
        dict with 'heading', 'pitch', 'fov_horizontal', 'fov_vertical' in degrees
    """
    ymin, xmin, ymax, xmax = detection["location"]

    # --- Centroid calculation ---
    # Handle seam-wrapping for x: if xmin > xmax, bbox crosses the 0/width boundary
    if xmin <= xmax:
        cx = (xmin + xmax) / 2.0
        bbox_width_px = xmax - xmin
    else:
        # Wrapping case: conceptually xmax is at (xmax + image_width)
        cx = (xmin + (xmax + image_width)) / 2.0
        cx = cx % image_width  # wrap back into [0, width)
        bbox_width_px = (image_width - xmin) + xmax

    # Vertical axis doesn't wrap in standard equirectangular images
    cy = (ymin + ymax) / 2.0
    bbox_height_px = ymax - ymin

    # --- Convert pixel position to angular offset from image center ---
    # Horizontal: pixel 0 is left edge, pixel width is right edge → 360° total
    offset_heading = ((cx / image_width) - 0.5) * 360.0

    # Vertical: pixel 0 is top (+90°), pixel height is bottom (-90°) → 180° total
    offset_pitch = (0.5 - (cy / image_height)) * 180.0

    # --- Absolute heading and pitch ---
    absolute_heading = (metadata["heading"] + offset_heading) % 360.0
    absolute_pitch = metadata["pitch"] + offset_pitch

    # --- FOV required to capture the bbox plus buffer ---
    # Angular extent of the bbox itself
    bbox_fov_h = (bbox_width_px / image_width) * 360.0
    bbox_fov_v = (bbox_height_px / image_height) * 180.0

    # Apply buffer on each side: buffer=0.2 adds 20% per side → 1.4x total
    fov_h = bbox_fov_h * (1.0 + 2.0 * buffer)
    fov_v = bbox_fov_v * (1.0 + 2.0 * buffer)

    return {
        "heading": round(absolute_heading, 4),
        "pitch": round(absolute_pitch, 4),
        "fov_horizontal": round(fov_h, 4),
        "fov_vertical": round(fov_v, 4),
    }


def process_data(data, buffer=0.2, image_width=6656, image_height=3328):
    """
    Process all panoramas and their detections, adding computed geometry
    fields to each detection in-place.

    Metadata heading and pitch are expected in radians (as provided by
    Google Street View) and are converted to degrees before computation.

    Args:
        data: dict of {pano_id: {metadata: {...}, detections: [...]}}
        buffer: fractional FOV buffer (see calculate_detection_geometry)
        image_width: panorama width in pixels
        image_height: panorama height in pixels

    Returns:
        The same data dict, with new fields added to each detection.
    """
    for pano_id, pano_data in data.items():
        meta = pano_data["metadata"]

        # Convert heading and pitch from radians to degrees
        meta_degrees = {
            **meta,
            "heading": math.degrees(meta["heading"]),
            "pitch": math.degrees(meta["pitch"]),
        }

        for det_idx, det in enumerate(pano_data.get("detections", [])):
            det["detection_id"] = det_idx

            geom = calculate_detection_geometry(
                meta_degrees,
                det,
                image_width=image_width,
                image_height=image_height,
                buffer=buffer,
            )
            det["centroid_heading"] = geom["heading"]
            det["centroid_pitch"] = geom["pitch"]
            det["fov_horizontal"] = geom["fov_horizontal"]
            det["fov_vertical"] = geom["fov_vertical"]

    return data


def main():
    parser = argparse.ArgumentParser(
        description="Calculate heading, pitch, and FOV for detections in 360° panoramic images."
    )
    parser.add_argument("input", help="Input JSON file path")
    parser.add_argument("output", help="Output JSON file path")
    parser.add_argument(
        "--buffer",
        type=float,
        default=0.2,
        help="Fractional buffer around bbox (default: 0.2 = 20%% padding per side)",
    )
    parser.add_argument(
        "--image-width",
        type=int,
        default=6656,
        help="Panorama image width in pixels (default: 6656)",
    )
    parser.add_argument(
        "--image-height",
        type=int,
        default=3328,
        help="Panorama image height in pixels (default: 3328)",
    )
    args = parser.parse_args()

    with open(args.input, "r") as f:
        data = json.load(f)

    data = process_data(
        data,
        buffer=args.buffer,
        image_width=args.image_width,
        image_height=args.image_height,
    )

    with open(args.output, "w") as f:
        json.dump(data, f, indent=2)

    # Print summary
    total_detections = sum(
        len(p.get("detections", [])) for p in data.values()
    )
    print(f"Processed {len(data)} panoramas, {total_detections} detections → {args.output}")


if __name__ == "__main__":
    main()