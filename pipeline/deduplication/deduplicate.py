#!/usr/bin/env python3
"""
Step 2: Spatial deduplication using precomputed embeddings and SuperPoint features.

This script:
1. Loads precomputed embeddings, SuperPoint features, and metadata.
2. Projects lat/lon to local Cartesian coordinates.
3. Builds a spatial grid and generates candidate pairs within distance R.
4. For each candidate pair:
   a. If both detections are in GEOMETRIC_ONLY_CATEGORIES: skip DINO, use
      LightGlue only (with precomputed SuperPoint features). The set is empty,
      so this branch is unused by default.
   b. Otherwise: compute cosine similarity from cached embeddings (fast).
   c. If ambiguous, runs LightGlue on precomputed features (fast).
5. Merges matching pairs via Union-Find.
6. Saves the Union-Find state and match log.

Resumability:
- The pair processing is checkpointed periodically.
- On restart, already-processed pairs are skipped.
"""

import argparse
import json
import logging
import math
import os
import random
import sys
import time
from pathlib import Path

import numpy as np
import torch
from tqdm import tqdm

from config import PipelineConfig
from cropper import crop_detection_safe
from dsu import DSU
from spatial import build_grid, generate_candidate_pairs, project_to_cartesian
from vision_cascade import VisionCascade

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)

CHECKPOINT_INTERVAL = 5000  # Save every N pairs processed

# Categories that bypass DINO embeddings and use only geometric verification.
# Empty: every category goes through the standard cascade.
GEOMETRIC_ONLY_CATEGORIES = {}


def load_embeddings(output_dir: str) -> tuple[np.ndarray, list[dict]]:
    """Load precomputed embeddings and metadata."""
    emb_path = os.path.join(output_dir, "embeddings.npy")
    meta_path = os.path.join(output_dir, "metadata.json")
    progress_path = os.path.join(output_dir, "embedding_progress.json")

    # Verify embeddings are complete
    with open(progress_path, "r") as f:
        progress = json.load(f)
    if progress.get("status") != "done":
        logger.error("Embeddings are incomplete. Run precompute_embeddings.py first.")
        sys.exit(1)

    embeddings = np.load(emb_path)
    with open(meta_path, "r") as f:
        metadata = json.load(f)

    logger.info(f"Loaded {len(metadata)} embeddings (dim={embeddings.shape[1]})")
    return embeddings, metadata


class SuperPointFeatureStore:
    """
    Holds precomputed SuperPoint features as consolidated numpy arrays.
    Constructs torch tensors on-demand for individual detections.
    """

    def __init__(self, keypoints: np.ndarray, descriptors: np.ndarray,
                 counts: np.ndarray, image_sizes: np.ndarray):
        """
        Args:
            keypoints: (N, max_kp, 2) float32, padded
            descriptors: (N, max_kp, 256) float32, padded
            counts: (N,) int32, actual keypoint count per detection
            image_sizes: (N, 2) int32, [height, width]
        """
        self.keypoints = keypoints
        self.descriptors = descriptors
        self.counts = counts
        self.image_sizes = image_sizes

    def has_features(self, idx: int) -> bool:
        return self.counts[idx] > 0

    def get_features(self, idx: int) -> dict | None:
        """
        Get features for detection idx as a dict of torch tensors
        shaped for LightGlue: each value has a batch dim of 1.
        Returns None if no features available.
        """
        k = int(self.counts[idx])
        if k == 0:
            return None

        return {
            "keypoints": torch.from_numpy(self.keypoints[idx, :k]).unsqueeze(0),
            "descriptors": torch.from_numpy(self.descriptors[idx, :k]).unsqueeze(0),
            "image_size": torch.from_numpy(self.image_sizes[idx]).unsqueeze(0),
        }

    @staticmethod
    def load(output_dir: str) -> "SuperPointFeatureStore | None":
        """Load from consolidated .npz file."""
        sp_path = os.path.join(output_dir, "superpoint_features.npz")
        if not os.path.exists(sp_path):
            logger.warning(f"No SuperPoint features found at {sp_path}")
            return None

        logger.info(f"Loading SuperPoint features from {sp_path}...")
        data = np.load(sp_path)
        store = SuperPointFeatureStore(
            keypoints=data["keypoints"],
            descriptors=data["descriptors"],
            counts=data["counts"],
            image_sizes=data["image_sizes"],
        )
        valid = int((store.counts > 0).sum())
        logger.info(f"Loaded SuperPoint features: {valid}/{len(store.counts)} detections have features")
        return store


def save_dedup_checkpoint(
    output_dir: str,
    dsu: DSU,
    pairs_processed: int,
    match_log: list[dict],
    stats: dict,
):
    """Save deduplication progress."""
    # DSU state
    dsu_path = os.path.join(output_dir, "dsu_state.json")
    with open(dsu_path, "w") as f:
        json.dump({"parent": dsu.parent, "rank": dsu.rank}, f)

    # Match log
    log_path = os.path.join(output_dir, "match_log.json")
    with open(log_path, "w") as f:
        json.dump(match_log, f)

    # Progress
    progress_path = os.path.join(output_dir, "dedup_progress.json")
    with open(progress_path, "w") as f:
        json.dump({"pairs_processed": pairs_processed, "stats": stats}, f)


def load_dedup_checkpoint(output_dir: str, n: int) -> tuple[DSU | None, int, list[dict], dict]:
    """Load existing dedup checkpoint if available."""
    progress_path = os.path.join(output_dir, "dedup_progress.json")
    dsu_path = os.path.join(output_dir, "dsu_state.json")
    log_path = os.path.join(output_dir, "match_log.json")

    if not all(os.path.exists(p) for p in [progress_path, dsu_path, log_path]):
        return None, 0, [], {}

    with open(progress_path, "r") as f:
        progress = json.load(f)

    pairs_processed = progress.get("pairs_processed", 0)
    stats = progress.get("stats", {})

    with open(dsu_path, "r") as f:
        dsu_data = json.load(f)

    dsu = DSU(n)
    dsu.parent = dsu_data["parent"]
    dsu.rank = dsu_data["rank"]

    with open(log_path, "r") as f:
        match_log = json.load(f)

    logger.info(f"Loaded dedup checkpoint: {pairs_processed} pairs already processed")
    return dsu, pairs_processed, match_log, stats


class TestSampler:
    """
    Randomly samples N matched pairs and saves their crops + result
    to a test directory for manual inspection.

    Uses reservoir sampling so it works in a single pass without
    knowing the total number of matches upfront.
    """

    def __init__(self, n: int, test_dir: str, metadata: list[dict], pano_width: int, pano_height: int):
        self.n = n
        self.test_dir = test_dir
        self.metadata = metadata
        self.pano_width = pano_width
        self.pano_height = pano_height
        self.reservoir: list[dict] = []  # Stores sample records
        self.seen = 0  # Total matches seen so far

    def maybe_sample(self, i: int, j: int, similarity: float, stage: str, distance_m: float):
        """
        Reservoir sampling over matches only.
        Call this for every pair that was decided as a match.
        """
        self.seen += 1
        record = {
            "i": int(i),
            "j": int(j),
            "similarity": round(similarity, 4),
            "stage": stage,
            "is_match": True,
            "distance_m": round(distance_m, 2),
            "meta_i": self.metadata[i],
            "meta_j": self.metadata[j],
        }

        if len(self.reservoir) < self.n:
            self.reservoir.append(record)
        else:
            # Replace with decreasing probability
            slot = random.randint(0, self.seen - 1)
            if slot < self.n:
                self.reservoir[slot] = record

    def save(self):
        """Save all sampled pairs: crops side-by-side + metadata JSON."""
        if not self.reservoir:
            logger.info("No test samples to save.")
            return

        os.makedirs(self.test_dir, exist_ok=True)
        manifest = []

        for idx, record in enumerate(self.reservoir):
            i, j = record["i"], record["j"]
            meta_i = record["meta_i"]
            meta_j = record["meta_j"]
            label = "MATCH" if record["is_match"] else "NO_MATCH"
            prefix = f"{idx:04d}_{label}"

            # Save individual crops
            img_i = crop_detection_safe(
                meta_i["panorama_path"],
                tuple(meta_i["bbox"]),
                self.pano_width,
                self.pano_height,
            )
            img_j = crop_detection_safe(
                meta_j["panorama_path"],
                tuple(meta_j["bbox"]),
                self.pano_width,
                self.pano_height,
            )

            if img_i is not None:
                img_i.save(os.path.join(self.test_dir, f"{prefix}_A.jpg"))
            if img_j is not None:
                img_j.save(os.path.join(self.test_dir, f"{prefix}_B.jpg"))

            # Side-by-side composite
            if img_i is not None and img_j is not None:
                from PIL import Image
                # Resize both to same height for clean comparison
                target_h = 256
                w_i = int(img_i.width * target_h / img_i.height)
                w_j = int(img_j.width * target_h / img_j.height)
                img_i_resized = img_i.resize((w_i, target_h))
                img_j_resized = img_j.resize((w_j, target_h))

                gap = 10
                composite = Image.new("RGB", (w_i + gap + w_j, target_h), (40, 40, 40))
                composite.paste(img_i_resized, (0, 0))
                composite.paste(img_j_resized, (w_i + gap, 0))
                composite.save(os.path.join(self.test_dir, f"{prefix}_pair.jpg"))

            manifest.append({
                "sample_idx": idx,
                "files": {
                    "crop_a": f"{prefix}_A.jpg",
                    "crop_b": f"{prefix}_B.jpg",
                    "pair": f"{prefix}_pair.jpg",
                },
                "result": {
                    "is_match": record["is_match"],
                    "similarity": record["similarity"],
                    "stage": record["stage"],
                    "distance_m": record["distance_m"],
                },
                "detection_a": {
                    "panorama_id": meta_i["panorama_id"],
                    "detection_id": meta_i["detection_id"],
                    "category": meta_i["category"],
                    "title": meta_i.get("title"),
                    "description": meta_i["description"],
                },
                "detection_b": {
                    "panorama_id": meta_j["panorama_id"],
                    "detection_id": meta_j["detection_id"],
                    "category": meta_j["category"],
                    "title": meta_j.get("title"),
                    "description": meta_j["description"],
                },
            })

        # Save manifest
        with open(os.path.join(self.test_dir, "manifest.json"), "w") as f:
            json.dump(manifest, f, indent=2)

        # Summary counts
        logger.info(
            f"Saved {len(self.reservoir)} test samples to {self.test_dir} "
            f"(all matches, sampled from {self.seen} total matches)"
        )


def _is_geometric_only_pair(metadata: list[dict], i: int, j: int) -> bool:
    """Check if both detections belong to a category that requires geometric-only matching."""
    cat_i = metadata[i].get("category", "")
    cat_j = metadata[j].get("category", "")
    return cat_i in GEOMETRIC_ONLY_CATEGORIES and cat_j in GEOMETRIC_ONLY_CATEGORIES


def _do_geometric_verification(
    cascade: VisionCascade,
    sp_store: "SuperPointFeatureStore | None",
    metadata: list[dict],
    i: int,
    j: int,
    pano_width: int,
    pano_height: int,
) -> tuple[str, bool]:
    """
    Run geometric verification for a pair, preferring precomputed features
    and falling back to on-the-fly extraction if needed.

    Returns:
        (stage, is_match) tuple
    """
    feats_i = sp_store.get_features(i) if sp_store else None
    feats_j = sp_store.get_features(j) if sp_store else None

    if feats_i is not None and feats_j is not None:
        # Fast path: use precomputed features
        result = cascade.verify_geometry_from_features(feats_i, feats_j)
    else:
        # Fallback: crop and extract on the fly
        meta_i = metadata[i]
        meta_j = metadata[j]
        img_i = crop_detection_safe(
            meta_i["panorama_path"],
            tuple(meta_i["bbox"]),
            pano_width,
            pano_height,
        )
        img_j = crop_detection_safe(
            meta_j["panorama_path"],
            tuple(meta_j["bbox"]),
            pano_width,
            pano_height,
        )
        if img_i is not None and img_j is not None:
            result = cascade.verify_geometry(img_i, img_j)
        else:
            return "no_images", False

    return result.stage, result.is_match


def main():
    parser = argparse.ArgumentParser(description="Deduplicate detections using spatial hashing + vision cascade.")
    parser.add_argument("--embeddings_dir", required=True, help="Directory with precomputed embeddings.")
    parser.add_argument("--output_dir", default=None, help="Output directory (default: same as embeddings_dir).")
    parser.add_argument("--distance_threshold", type=float, default=50.0, help="Max distance in meters for candidates (R).")
    parser.add_argument("--high_confidence", type=float, default=0.88, help="High confidence threshold for embeddings.")
    parser.add_argument("--low_confidence", type=float, default=0.70, help="Low confidence threshold for embeddings.")
    parser.add_argument("--min_keypoints", type=int, default=15, help="Min LightGlue keypoint matches.")
    parser.add_argument("--pano_width", type=int, default=6656, help="Panorama image width.")
    parser.add_argument("--pano_height", type=int, default=3328, help="Panorama image height.")
    parser.add_argument("--skip_geometric", action="store_true", help="Skip LightGlue verification for ambiguous pairs.")
    parser.add_argument("--fresh", action="store_true", help="Ignore existing checkpoint.")
    parser.add_argument("--save_test_samples", type=int, default=0, metavar="N",
                        help="Randomly save N matched pairs (crops + results) to a test directory for inspection.")
    parser.add_argument("--test_dir", default=None, help="Directory for test samples (default: output_dir/test).")
    parser.add_argument("--seed", type=int, default=42, help="Random seed for test sampling.")
    args = parser.parse_args()

    output_dir = args.output_dir or args.embeddings_dir
    os.makedirs(output_dir, exist_ok=True)

    # Load embeddings
    embeddings, metadata = load_embeddings(args.embeddings_dir)
    n = len(metadata)

    # Load precomputed SuperPoint features (single file, fast)
    sp_store = SuperPointFeatureStore.load(args.embeddings_dir)

    # Extract coordinates
    lats = np.array([m["estimated_lat"] for m in metadata])
    lons = np.array([m["estimated_lon"] for m in metadata])

    # Project to Cartesian
    x, y = project_to_cartesian(lats, lons)

    # Build spatial grid
    grid = build_grid(x, y, cell_size=args.distance_threshold)

    # Generate all candidate pairs (materialize for resumability)
    logger.info("Generating candidate pairs...")
    all_pairs = list(generate_candidate_pairs(grid, x, y, args.distance_threshold))
    total_pairs = len(all_pairs)
    logger.info(f"Total candidate pairs: {total_pairs}")

    if total_pairs == 0:
        logger.info("No candidate pairs found. Nothing to deduplicate.")
        # Save empty results
        dsu = DSU(n)
        save_dedup_checkpoint(output_dir, dsu, 0, [], {"total_pairs": 0})
        with open(os.path.join(output_dir, "dedup_progress.json"), "w") as f:
            json.dump({"pairs_processed": 0, "status": "done", "stats": {"total_pairs": 0}}, f)
        return

    # Check for checkpoint
    start_pair_idx = 0
    dsu = None
    match_log = []
    stats = {
        "total_pairs": total_pairs,
        "embedding_high": 0,
        "embedding_low": 0,
        "geometric_pass": 0,
        "geometric_fail": 0,
        "geometric_unavailable": 0,
        "ambiguous_no_images": 0,
        "geometric_error": 0,
        "graffiti_geometric_pass": 0,
        "graffiti_geometric_fail": 0,
        "graffiti_geometric_error": 0,
        "graffiti_geometric_unavailable": 0,
        "graffiti_no_images": 0,
    }

    if not args.fresh:
        loaded_dsu, start_pair_idx, match_log, loaded_stats = load_dedup_checkpoint(output_dir, n)
        if loaded_dsu is not None:
            dsu = loaded_dsu
            stats.update(loaded_stats)

    if dsu is None:
        dsu = DSU(n)

    # Initialize vision cascade
    cascade = VisionCascade(
        high_confidence_threshold=args.high_confidence,
        low_confidence_threshold=args.low_confidence,
        min_matched_keypoints=args.min_keypoints,
    )

    # Initialize test sampler
    test_sampler = None
    if args.save_test_samples > 0:
        random.seed(args.seed)
        test_dir = args.test_dir or os.path.join(output_dir, "test")
        test_sampler = TestSampler(
            n=args.save_test_samples,
            test_dir=test_dir,
            metadata=metadata,
            pano_width=args.pano_width,
            pano_height=args.pano_height,
        )
        logger.info(f"Will randomly sample {args.save_test_samples} matched pairs to {test_dir}")

    # Count graffiti pairs for logging
    graffiti_pair_count = 0

    # Process pairs
    pairs_since_checkpoint = 0
    pbar = tqdm(
        range(start_pair_idx, total_pairs),
        desc="Processing pairs",
        initial=start_pair_idx,
        total=total_pairs,
    )

    for pair_idx in pbar:
        i, j, dist_sq = all_pairs[pair_idx]

        # Skip if already in the same cluster
        if dsu.connected(i, j):
            continue

        distance_m = math.sqrt(dist_sq)

        # Check if this is a graffiti-graffiti pair (bypass DINO, use LightGlue only)
        if _is_geometric_only_pair(metadata, i, j):
            graffiti_pair_count += 1

            if args.skip_geometric:
                stats["graffiti_no_images"] += 1
            else:
                stage, is_match = _do_geometric_verification(
                    cascade, sp_store, metadata, i, j,
                    args.pano_width, args.pano_height,
                )
                graffiti_stage = f"graffiti_{stage}"
                stats[graffiti_stage] = stats.get(graffiti_stage, 0) + 1

                if is_match:
                    dsu.union(i, j)
                    match_log.append({
                        "i": int(i), "j": int(j),
                        "similarity": 0.0,
                        "stage": graffiti_stage,
                        "distance_m": round(distance_m, 2),
                    })
                    if test_sampler:
                        test_sampler.maybe_sample(i, j, 0.0, graffiti_stage, distance_m)

        else:
            # Standard cascade: DINO embedding similarity -> LightGlue if ambiguous
            sim, decision = cascade.classify_pair(embeddings[i], embeddings[j])

            if decision == "match":
                dsu.union(i, j)
                stats["embedding_high"] += 1
                match_log.append({
                    "i": int(i), "j": int(j),
                    "similarity": round(sim, 4),
                    "stage": "embedding_high",
                    "distance_m": round(distance_m, 2),
                })
                if test_sampler:
                    test_sampler.maybe_sample(i, j, sim, "embedding_high", distance_m)

            elif decision == "no_match":
                stats["embedding_low"] += 1

            else:
                # Ambiguous: geometric verification using precomputed features
                if args.skip_geometric:
                    stats["ambiguous_no_images"] += 1
                else:
                    stage, is_match = _do_geometric_verification(
                        cascade, sp_store, metadata, i, j,
                        args.pano_width, args.pano_height,
                    )
                    stats[stage] = stats.get(stage, 0) + 1

                    if is_match:
                        dsu.union(i, j)
                        match_log.append({
                            "i": int(i), "j": int(j),
                            "similarity": round(sim, 4),
                            "stage": stage,
                            "distance_m": round(distance_m, 2),
                        })
                        if test_sampler:
                            test_sampler.maybe_sample(i, j, sim, stage, distance_m)

        pairs_since_checkpoint += 1

        # Update progress bar
        if pair_idx % 100 == 0:
            pbar.set_postfix({
                "matches": stats.get("embedding_high", 0) + stats.get("geometric_pass", 0) + stats.get("graffiti_geometric_pass", 0),
                "graffiti_matches": stats.get("graffiti_geometric_pass", 0),
            })

        # Periodic checkpoint
        if pairs_since_checkpoint >= CHECKPOINT_INTERVAL:
            save_dedup_checkpoint(output_dir, dsu, pair_idx + 1, match_log, stats)
            pairs_since_checkpoint = 0

    # Final save
    save_dedup_checkpoint(output_dir, dsu, total_pairs, match_log, stats)

    # Save test samples
    if test_sampler:
        test_sampler.save()

    # Mark as done
    progress_path = os.path.join(output_dir, "dedup_progress.json")
    with open(progress_path, "w") as f:
        json.dump({
            "pairs_processed": total_pairs,
            "status": "done",
            "stats": stats,
        }, f, indent=2)

    # Print summary
    groups = dsu.groups()
    multi_groups = {k: v for k, v in groups.items() if len(v) > 1}
    logger.info(f"\n{'='*50}")
    logger.info(f"Deduplication complete.")
    logger.info(f"Total pairs evaluated: {total_pairs}")
    logger.info(f"  Graffiti pairs (geometric-only): {graffiti_pair_count}")
    logger.info(f"Stage results: {json.dumps(stats, indent=2)}")
    logger.info(f"Clusters with >1 member: {len(multi_groups)}")
    logger.info(f"Total detections in multi-clusters: {sum(len(v) for v in multi_groups.values())}")
    logger.info(f"Unique entities (singletons + cluster representatives): {len(groups)}")


if __name__ == "__main__":
    main()