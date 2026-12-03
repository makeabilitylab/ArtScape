"""
Geolocate detected objects using panorama metadata, bbox positions, and depth maps.

For each detection in an equirectangular 360° panorama, this script:
1. Computes the bearing from the bbox centroid's horizontal position + camera heading
2. Reads the estimated depth (distance) from a depth map
3. Projects a new lat/lon from the panorama's position along that bearing/distance
4. Adds 'estimated_lat', 'estimated_lon', and 'distance_from_camera' fields to each annotation

Usage:
    python geolocate_detections.py \
        --detections detections.json \
        --metadata metadata.csv \
        --exr_dir /path/to/depthmaps \
        --output geolocated_detections.json \
        --depth_scale 2.54
"""

import os
import json
import csv
import math
import argparse
from tqdm import tqdm
from depth_lookup import DepthLookup


def load_metadata(csv_path):
    """Load panorama metadata CSV into a dict keyed by image_id.

    Heading is converted from radians (as provided by Google Street View)
    to degrees for use in downstream bearing calculations.

    Returns:
        dict of image_id -> { 'lat': float, 'lon': float, 'heading': float, ... }
    """
    metadata = {}
    with open(csv_path, "r") as f:
        reader = csv.DictReader(f)
        for row in reader:
            image_id = row["image_id"]
            metadata[image_id] = {
                "lat": float(row["lat"]),
                "lon": float(row["lon"]),
                "heading": math.degrees(float(row["heading"])),
            }
    return metadata


def bbox_centroid(bbox, image_width):
    """Compute the centroid of a bounding box, handling panoramic wrap-around.

    Args:
        bbox: [xmin, ymin, xmax, ymax] in pixel coordinates.
        image_width: Width of the full-resolution panorama.

    Returns:
        (cx, cy) pixel coordinates of the centroid.
    """
    xmin, ymin, xmax, ymax = bbox
    cy = (ymin + ymax) / 2.0

    if xmax < xmin:
        # Wrap-around: box crosses the 360°->0° seam
        w = (image_width - xmin) + xmax
        cx = (xmin + w / 2.0) % image_width
    else:
        cx = (xmin + xmax) / 2.0

    return cx, cy


def pixel_to_bearing(cx, image_width, heading_deg):
    """Convert a horizontal pixel position in an equirectangular panorama to a compass bearing.

    In an equirectangular 360° panorama:
    - The center column (image_width / 2) corresponds to the camera heading.
    - The leftmost column (0) is heading - 180°.
    - The rightmost column (image_width) is heading + 180°.

    Args:
        cx: Horizontal pixel coordinate of the point.
        image_width: Width of the panorama in pixels.
        heading_deg: Camera heading in degrees (0=North, clockwise).

    Returns:
        Bearing in degrees [0, 360).
    """
    # Fraction across the image [0, 1)
    frac = cx / image_width
    # Azimuth offset from heading: left edge = -180°, center = 0°, right edge = +180°
    azimuth_offset = frac * 360.0 - 180.0
    bearing = (heading_deg + azimuth_offset) % 360.0
    return bearing


def pixel_to_elevation(cy, image_height):
    """Convert a vertical pixel position to an elevation angle.

    In an equirectangular panorama:
    - Top row (0) = +90° (zenith)
    - Center row = 0° (horizon)
    - Bottom row = -90° (nadir)

    Args:
        cy: Vertical pixel coordinate.
        image_height: Height of the panorama in pixels.

    Returns:
        Elevation angle in degrees (positive = above horizon).
    """
    frac = cy / image_height
    elevation = 90.0 - frac * 180.0
    return elevation


def project_point(lat, lon, bearing_deg, distance_m):
    """Project a point from (lat, lon) along a bearing for a given distance.

    Uses a simple spherical Earth approximation (Vincenty-like forward formula
    on a sphere), which is accurate to < 1m for distances under ~100m.

    Args:
        lat: Origin latitude in degrees.
        lon: Origin longitude in degrees.
        bearing_deg: Bearing in degrees (0=North, clockwise).
        distance_m: Distance in meters.

    Returns:
        (new_lat, new_lon) in degrees.
    """
    R = 6_378_137.0  # Earth radius in meters (WGS84 semi-major axis)

    lat_r = math.radians(lat)
    lon_r = math.radians(lon)
    bearing_r = math.radians(bearing_deg)
    d_over_R = distance_m / R

    new_lat_r = math.asin(
        math.sin(lat_r) * math.cos(d_over_R)
        + math.cos(lat_r) * math.sin(d_over_R) * math.cos(bearing_r)
    )
    new_lon_r = lon_r + math.atan2(
        math.sin(bearing_r) * math.sin(d_over_R) * math.cos(lat_r),
        math.cos(d_over_R) - math.sin(lat_r) * math.sin(new_lat_r),
    )

    return math.degrees(new_lat_r), math.degrees(new_lon_r)


def geolocate_detections(
    detections, metadata, exr_dir, image_width=8320, image_height=3328, max_distance=None, depth_scale=1.0
):
    """Geolocate each detection and add lat/lon fields.

    Args:
        detections: Dict of image_id -> list of annotation dicts.
        metadata: Dict of image_id -> { 'lat', 'lon', 'heading' }.
        exr_dir: Path to folder of EXR depth maps.
        image_width: Panorama width in pixels.
        image_height: Panorama height in pixels.
        max_distance: If set, filter out detections farther than this (meters).

    Returns:
        New detections dict with 'estimated_lat', 'estimated_lon',
        'distance_from_camera', and 'bearing' added to each kept annotation.
    """
    depth_lookup = DepthLookup(exr_dir, image_width=image_width, image_height=image_height)

    new_detections = {}
    skipped_no_meta = 0
    skipped_no_depth = 0
    skipped_too_far = 0
    total_kept = 0

    for key, anns in tqdm(detections.items(), desc="Geolocating"):
        if "error" in anns:
            continue

        if key not in metadata:
            skipped_no_meta += 1
            continue

        meta = metadata[key]
        cam_lat = meta["lat"]
        cam_lon = meta["lon"]
        heading = meta["heading"]

        new_labels = []
        for ann in anns:
            # Convert from [ymin, xmin, ymax, xmax] to [xmin, ymin, xmax, ymax]
            ymin, xmin, ymax, xmax = ann["location"]
            bbox_xminyminxmaxymax = (xmin, ymin, xmax, ymax)

            # Get depth at bbox centroid
            depth = depth_lookup.get_depth_at_bbox_centroid(key, bbox_xminyminxmaxymax)
            if depth is None:
                skipped_no_depth += 1
                continue

            # Convert relative/affine depth to metric depth
            depth = depth * depth_scale

            if max_distance is not None and depth > max_distance:
                skipped_too_far += 1
                continue

            # Compute centroid in pixel coords
            cx, cy = bbox_centroid(bbox_xminyminxmaxymax, image_width)

            # Compute bearing from horizontal pixel position + heading
            bearing = pixel_to_bearing(cx, image_width, heading)

            # Compute elevation angle from vertical pixel position
            elevation = pixel_to_elevation(cy, image_height)

            # Ground-plane distance: project depth onto horizontal plane
            # depth is the ray distance; horizontal distance = depth * cos(elevation)
            horizontal_distance = depth * math.cos(math.radians(elevation))

            # Project to get estimated lat/lon
            est_lat, est_lon = project_point(cam_lat, cam_lon, bearing, horizontal_distance)

            ann["distance_from_camera"] = depth
            ann["horizontal_distance"] = round(horizontal_distance, 3)
            ann["bearing"] = round(bearing, 2)
            ann["estimated_lat"] = round(est_lat, 8)
            ann["estimated_lon"] = round(est_lon, 8)
            new_labels.append(ann)
            total_kept += 1

        new_detections[key] = new_labels

    print(f"\nSummary:")
    print(f"  Total geolocated: {total_kept}")
    print(f"  Skipped (no metadata): {skipped_no_meta}")
    print(f"  Skipped (no depth): {skipped_no_depth}")
    if max_distance is not None:
        print(f"  Skipped (too far, >{max_distance}m): {skipped_too_far}")

    return new_detections


def main():
    parser = argparse.ArgumentParser(
        description="Geolocate detections using panorama metadata and depth maps"
    )
    parser.add_argument("--detections", required=True, help="Path to detections JSON")
    parser.add_argument("--metadata", required=True, help="Path to metadata CSV")
    parser.add_argument("--exr_dir", required=True, help="Path to EXR depth map folder")
    parser.add_argument("--output", required=True, help="Path to output JSON")
    parser.add_argument(
        "--max_distance", default=None, type=float,
        help="Max distance in meters (filter out farther detections)"
    )
    parser.add_argument(
        "--image_width", default=6656, type=int, help="Panorama width in pixels"
    )
    parser.add_argument(
        "--image_height", default=3328, type=int, help="Panorama height in pixels"
    )
    parser.add_argument(
        "--depth_scale", default=2.54, type=float,
        help="Scaling factor to convert relative DA360 depth to metres (default: 2.54, calibrated for our run)"
    )
    args = parser.parse_args()

    with open(args.detections, "r") as f:
        detections = json.load(f)

    metadata = load_metadata(args.metadata)

    new_detections = geolocate_detections(
        detections,
        metadata,
        args.exr_dir,
        image_width=args.image_width,
        image_height=args.image_height,
        max_distance=args.max_distance,
        depth_scale=args.depth_scale,
    )

    with open(args.output, "w") as f:
        json.dump(new_detections, f, indent=4)

    print(f"Saved to {args.output}")


if __name__ == "__main__":
    main()