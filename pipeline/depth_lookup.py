"""
Utility to query depth from a downsampled EXR depth map at full-resolution image pixel coordinates.
Usage:
    from depth_lookup import DepthLookup
    lookup = DepthLookup("path/to/exr_folder", image_width=13312, image_height=6656)
    depth = lookup.get_depth("some_id", pixel_x=5000, pixel_y=3000)
    bbox_depth = lookup.get_depth_at_bbox_centroid("some_id", [100, 200, 400, 600])
"""
import os
os.environ["OPENCV_IO_ENABLE_OPENEXR"] = "1"
import cv2
from tqdm import tqdm
import numpy as np
import glob


class DepthLookup:
    def __init__(self, exr_folder, image_width=8320, image_height=3328):
        """
        Args:
            exr_folder: Path to folder containing .exr depth maps named {id}_depth_pred_DA360.exr
                (or {id}.exr).
            image_width: Width of the full-resolution image in pixels.
            image_height: Height of the full-resolution image in pixels.
        """
        self.exr_folder = exr_folder
        self.image_width = image_width
        self.image_height = image_height

        # Build a mapping from id -> exr file path
        self._id_to_path = {}
        for path in glob.glob(os.path.join(exr_folder, "*.exr")):
            filename = os.path.basename(path)

            file_id = os.path.splitext(filename)[0]
            suffix = "_depth_pred_DA360"
            if file_id.endswith(suffix):
                file_id = file_id[:-len(suffix)]
            self._id_to_path[file_id] = path

        # Cache loaded depth maps
        self._cache = {}

    def _load_depth_map(self, exr_id):
        """Load and cache a depth map by its ID."""
        if exr_id in self._cache:
            return self._cache[exr_id]

        if exr_id not in self._id_to_path:
            raise ValueError(f"No EXR file found for ID '{exr_id}' in {self.exr_folder}")

        depth_map = cv2.imread(self._id_to_path[exr_id], cv2.IMREAD_UNCHANGED)
        if depth_map is None:
            raise ValueError(f"Could not read EXR file: {self._id_to_path[exr_id]}")

        depth_height, depth_width = depth_map.shape[:2]
        scale_x = depth_width / self.image_width
        scale_y = depth_height / self.image_height

        entry = {
            "depth_map": depth_map,
            "depth_width": depth_width,
            "depth_height": depth_height,
            "scale_x": scale_x,
            "scale_y": scale_y,
        }
        self._cache[exr_id] = entry
        return entry

    def get_depth(self, exr_id, pixel_x, pixel_y):
        """Get the depth value at a given full-resolution image pixel.

        Args:
            exr_id: The ID prefix of the EXR file to look up.
            pixel_x: X coordinate (column) in the full-resolution image.
            pixel_y: Y coordinate (row) in the full-resolution image.

        Returns:
            Depth value as a float, or None if out of bounds.
        """
        entry = self._load_depth_map(exr_id)
        depth_x = int(pixel_x * entry["scale_x"])
        depth_y = int(pixel_y * entry["scale_y"])

        if not (0 <= depth_x < entry["depth_width"] and 0 <= depth_y < entry["depth_height"]):
            return None

        value = entry["depth_map"][depth_y, depth_x]
        if isinstance(value, np.ndarray):
            value = value[0]
        return float(value)

    def get_depth_at_bbox_centroid(self, exr_id, bbox):
        """Get the depth value at the centroid of a bounding box.

        Handles wrap-around bounding boxes where xmax < xmin (box crosses
        the 360°→0° seam in a panoramic image).

        Args:
            exr_id: The ID prefix of the EXR file to look up.
            bbox: Bounding box as [xmin, ymin, xmax, ymax] in full-resolution pixel coordinates.

        Returns:
            Depth value as a float, or None if out of bounds.
        """
        xmin, ymin, xmax, ymax = bbox
        cy = (ymin + ymax) / 2.0

        if xmax < xmin:
            # Wrapping box: centroid is midpoint of the wrapped interval
            w = (self.image_width - xmin) + xmax
            cx = (xmin + w / 2.0) % self.image_width
        else:
            cx = (xmin + xmax) / 2.0

        return self.get_depth(exr_id, cx, cy)
