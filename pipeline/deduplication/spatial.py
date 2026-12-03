"""
Spatial hashing for efficient candidate pair generation.
Projects lat/lon to local Cartesian coordinates and bins into grid cells.
"""

import math
import logging
from collections import defaultdict
from typing import Iterator

import numpy as np

logger = logging.getLogger(__name__)

# Neighboring cell offsets (self + 8 neighbors)
NEIGHBOR_OFFSETS = [
    (dx, dy)
    for dx in (-1, 0, 1)
    for dy in (-1, 0, 1)
]


def project_to_cartesian(
    lats: np.ndarray,
    lons: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    """
    Project lat/lon arrays to local Cartesian (X, Y) in meters.
    Uses first point as reference for the flat-earth approximation.

    Args:
        lats: Array of latitudes.
        lons: Array of longitudes.

    Returns:
        (X, Y) arrays in meters relative to the first point.
    """
    ref_lat = lats[0]
    ref_lon = lons[0]

    scale_y = 111_111.0  # meters per degree latitude
    scale_x = 111_111.0 * math.cos(math.radians(ref_lat))

    y = (lats - ref_lat) * scale_y
    x = (lons - ref_lon) * scale_x

    return x, y


def build_grid(
    x: np.ndarray,
    y: np.ndarray,
    cell_size: float,
) -> dict[tuple[int, int], list[int]]:
    """
    Bin point indices into a spatial grid.

    Args:
        x: X coordinates in meters.
        y: Y coordinates in meters.
        cell_size: Grid cell size in meters (should equal distance threshold R).

    Returns:
        Dict mapping (cell_x, cell_y) -> list of point indices.
    """
    grid: dict[tuple[int, int], list[int]] = defaultdict(list)

    cell_x = np.floor(x / cell_size).astype(int)
    cell_y = np.floor(y / cell_size).astype(int)

    for i in range(len(x)):
        key = (int(cell_x[i]), int(cell_y[i]))
        grid[key].append(i)

    logger.info(
        f"Built spatial grid: {len(grid)} cells for {len(x)} points "
        f"(cell_size={cell_size}m)"
    )
    return dict(grid)


def generate_candidate_pairs(
    grid: dict[tuple[int, int], list[int]],
    x: np.ndarray,
    y: np.ndarray,
    max_distance: float,
) -> Iterator[tuple[int, int, float]]:
    """
    Yield candidate pairs (i, j, squared_distance) where i < j and
    the Euclidean distance is within max_distance.

    Args:
        grid: Spatial grid from build_grid().
        x, y: Cartesian coordinates.
        max_distance: Distance threshold in meters.

    Yields:
        (i, j, dist_sq) tuples for valid candidate pairs.
    """
    max_dist_sq = max_distance * max_distance
    pair_count = 0

    for cell_key, indices in grid.items():
        cx, cy = cell_key

        # Collect all candidate indices from this cell + neighbors
        neighbor_indices = []
        for dx, dy in NEIGHBOR_OFFSETS:
            nkey = (cx + dx, cy + dy)
            if nkey in grid:
                neighbor_indices.extend(grid[nkey])

        for i in indices:
            for j in neighbor_indices:
                if i >= j:
                    continue  # Process each pair exactly once

                dx_val = x[i] - x[j]
                dy_val = y[i] - y[j]
                dist_sq = dx_val * dx_val + dy_val * dy_val

                if dist_sq <= max_dist_sq:
                    pair_count += 1
                    yield (i, j, dist_sq)

    logger.info(f"Generated {pair_count} candidate pairs within {max_distance}m")
