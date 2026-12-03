#!/usr/bin/env python3
"""
Step 1: Precompute DINOv2/DINOv3 embeddings AND SuperPoint features for all valid detections.

This script:
1. Loads the detections JSON and image lookup.
2. Filters out is_not_art and commercial detections.
3. Crops each detection from its panorama (handling seam wrapping).
4. Computes DINO embeddings in batches.
5. Extracts SuperPoint keypoints/descriptors per crop.
6. Saves embeddings, features, and metadata to disk.

SuperPoint features are stored as padded arrays in a single .npz file:
  - sp_keypoints: (N, max_keypoints, 2) float32
  - sp_descriptors: (N, max_keypoints, 256) float32
  - sp_counts: (N,) int32 — actual keypoint count per detection
  - sp_image_sizes: (N, 2) int32 — [height, width] per detection

Resumability:
- Progress is checkpointed every N batches.
- On restart, already-computed embeddings are loaded and skipped.
"""

import argparse
import json
import logging
import os
import sys
import time
from pathlib import Path

import numpy as np
import torch
from tqdm import tqdm

from config import PipelineConfig
from cropper import crop_detection_safe
from data_loader import FlatDetection, flatten_and_filter, load_detections, load_image_lookup
from embedding_model import EmbeddingModel

from dotenv import load_dotenv
load_dotenv()

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)

CHECKPOINT_INTERVAL = 50  # Save checkpoint every N batches


class SuperPointExtractor:
    """Wraps SuperPoint for keypoint/descriptor extraction."""

    def __init__(self, device: str = "cuda", max_keypoints: int = 2048):
        self.device = device
        self.max_keypoints = max_keypoints
        self.model = None

    def load(self):
        from lightglue import SuperPoint
        logger.info(f"Loading SuperPoint (max_keypoints={self.max_keypoints})")
        self.model = SuperPoint(max_num_keypoints=self.max_keypoints).eval().to(self.device)

    @torch.inference_mode()
    def extract(self, image) -> dict:
        """
        Extract SuperPoint features from a single PIL image.

        Returns dict with:
            - keypoints: np.ndarray (K, 2) where K <= max_keypoints
            - descriptors: np.ndarray (K, 256)
            - image_size: [height, width]
        """
        from lightglue.utils import numpy_image_to_torch

        img_tensor = numpy_image_to_torch(np.array(image.convert("RGB")))
        img_tensor = img_tensor.to(self.device)

        feats = self.model.extract(img_tensor)

        return {
            "keypoints": feats["keypoints"][0].cpu().numpy(),
            "descriptors": feats["descriptors"][0].cpu().numpy(),
            "image_size": feats["image_size"][0].cpu().tolist(),
        }


def save_checkpoint(
    output_dir: str,
    embeddings: np.ndarray,
    metadata: list[dict],
    completed_count: int,
    sp_keypoints: np.ndarray | None = None,
    sp_descriptors: np.ndarray | None = None,
    sp_counts: np.ndarray | None = None,
    sp_image_sizes: np.ndarray | None = None,
):
    """Save current progress to disk."""
    os.makedirs(output_dir, exist_ok=True)

    emb_path = os.path.join(output_dir, "embeddings.npy")
    meta_path = os.path.join(output_dir, "metadata.json")
    progress_path = os.path.join(output_dir, "embedding_progress.json")

    np.save(emb_path, embeddings[:completed_count])

    with open(meta_path, "w") as f:
        json.dump(metadata[:completed_count], f)

    with open(progress_path, "w") as f:
        json.dump({"completed": completed_count}, f)

    # Save consolidated SuperPoint features
    if sp_keypoints is not None:
        sp_path = os.path.join(output_dir, "superpoint_features.npz")
        np.savez(
            sp_path,
            keypoints=sp_keypoints[:completed_count],
            descriptors=sp_descriptors[:completed_count],
            counts=sp_counts[:completed_count],
            image_sizes=sp_image_sizes[:completed_count],
        )

    logger.info(f"Checkpoint saved: {completed_count} embeddings")


def load_checkpoint(output_dir: str) -> tuple[np.ndarray | None, list[dict] | None, int]:
    """Load existing checkpoint if available."""
    emb_path = os.path.join(output_dir, "embeddings.npy")
    meta_path = os.path.join(output_dir, "metadata.json")
    progress_path = os.path.join(output_dir, "embedding_progress.json")

    if not all(os.path.exists(p) for p in [emb_path, meta_path, progress_path]):
        return None, None, 0

    with open(progress_path, "r") as f:
        progress = json.load(f)

    completed = progress.get("completed", 0)
    if completed == 0:
        return None, None, 0

    embeddings = np.load(emb_path)
    with open(meta_path, "r") as f:
        metadata = json.load(f)

    logger.info(f"Loaded checkpoint: {completed} embeddings already computed")
    return embeddings, metadata, completed


def load_sp_checkpoint(output_dir: str) -> tuple[np.ndarray | None, np.ndarray | None, np.ndarray | None, np.ndarray | None]:
    """Load existing SuperPoint checkpoint arrays if available."""
    sp_path = os.path.join(output_dir, "superpoint_features.npz")
    if not os.path.exists(sp_path):
        return None, None, None, None

    data = np.load(sp_path)
    return data["keypoints"], data["descriptors"], data["counts"], data["image_sizes"]


def detection_to_meta(det: FlatDetection) -> dict:
    """Convert a FlatDetection to a serializable metadata dict."""
    return {
        "panorama_id": det.panorama_id,
        "detection_id": det.detection_id,
        "global_id": det.global_id,
        "estimated_lat": det.estimated_lat,
        "estimated_lon": det.estimated_lon,
        "bbox": list(det.bbox),
        "category": det.category,
        "description": det.description,
        "alt_text": det.alt_text,
        "title": det.title,
        "confidence": det.confidence,
        "panorama_path": det.panorama_path,
    }


def main():
    parser = argparse.ArgumentParser(description="Precompute DINO embeddings and SuperPoint features for urban art detections.")
    parser.add_argument("--detections", required=True, help="Path to detections JSON.")
    parser.add_argument("--image_lookup", required=True, help="Path to image lookup JSON.")
    parser.add_argument("--output_dir", default="output", help="Output directory.")
    parser.add_argument("--model", default="dinov3", choices=["dinov2", "dinov3"], help="Model backend.")
    parser.add_argument("--model_name", default=None, help="Override HuggingFace model ID.")
    parser.add_argument("--batch_size", type=int, default=32, help="Batch size for embedding computation.")
    parser.add_argument("--device", default="cuda", help="Device (cuda/cpu).")
    parser.add_argument("--no_filter_not_art", action="store_true", help="Don't filter is_not_art detections.")
    parser.add_argument("--no_filter_commercial", action="store_true", help="Don't filter commercial detections.")
    parser.add_argument("--pano_width", type=int, default=6656, help="Panorama image width.")
    parser.add_argument("--pano_height", type=int, default=3328, help="Panorama image height.")
    parser.add_argument("--fresh", action="store_true", help="Ignore existing checkpoints and start fresh.")
    parser.add_argument("--skip_superpoint", action="store_true", help="Skip SuperPoint feature extraction.")
    parser.add_argument("--max_keypoints", type=int, default=2048, help="Max SuperPoint keypoints per crop.")
    args = parser.parse_args()

    config = PipelineConfig(
        detections_path=args.detections,
        image_lookup_path=args.image_lookup,
        output_dir=args.output_dir,
        model_backend=args.model,
        model_name=args.model_name,
        batch_size=args.batch_size,
        device=args.device,
        exclude_not_art=not args.no_filter_not_art,
        exclude_commercial=not args.no_filter_commercial,
        panorama_width=args.pano_width,
        panorama_height=args.pano_height,
    )

    os.makedirs(config.output_dir, exist_ok=True)

    # Save config for downstream steps
    with open(os.path.join(config.output_dir, "config.json"), "w") as f:
        json.dump({
            "model_name": config.resolved_model_name,
            "model_backend": config.model_backend,
            "panorama_width": config.panorama_width,
            "panorama_height": config.panorama_height,
            "superpoint_extracted": not args.skip_superpoint,
            "max_keypoints": args.max_keypoints,
        }, f, indent=2)

    # Load data
    raw_data = load_detections(config.detections_path)
    image_lookup = load_image_lookup(config.image_lookup_path)

    detections = flatten_and_filter(
        raw_data,
        image_lookup,
        exclude_not_art=config.exclude_not_art,
        exclude_commercial=config.exclude_commercial,
    )

    if not detections:
        logger.error("No detections after filtering. Exiting.")
        sys.exit(1)

    total = len(detections)
    max_kp = args.max_keypoints
    logger.info(f"Total detections to process: {total}")

    # Check for existing checkpoint
    start_idx = 0
    existing_embeddings = None
    existing_metadata = None

    if not args.fresh:
        existing_embeddings, existing_metadata, start_idx = load_checkpoint(config.output_dir)

    # Load DINO model
    model = EmbeddingModel(
        model_name=config.resolved_model_name,
        device=config.device,
    )
    model.load()

    # Load SuperPoint model
    sp_extractor = None
    if not args.skip_superpoint:
        sp_extractor = SuperPointExtractor(
            device=config.device,
            max_keypoints=max_kp,
        )
        sp_extractor.load()

    # Allocate arrays
    emb_dim = model.embedding_dim
    all_embeddings = np.zeros((total, emb_dim), dtype=np.float32)
    all_metadata = [None] * total

    # Allocate padded SuperPoint arrays
    sp_keypoints = None
    sp_descriptors = None
    sp_counts = None
    sp_image_sizes = None

    if sp_extractor is not None:
        sp_keypoints = np.zeros((total, max_kp, 2), dtype=np.float32)
        sp_descriptors = np.zeros((total, max_kp, 256), dtype=np.float32)
        sp_counts = np.zeros(total, dtype=np.int32)
        sp_image_sizes = np.zeros((total, 2), dtype=np.int32)

    # Copy existing checkpoint data
    if existing_embeddings is not None and start_idx > 0:
        all_embeddings[:start_idx] = existing_embeddings[:start_idx]
        all_metadata[:start_idx] = existing_metadata[:start_idx]

        # Load SuperPoint checkpoint
        if sp_extractor is not None:
            sp_ckpt = load_sp_checkpoint(config.output_dir)
            if sp_ckpt[0] is not None:
                n_sp = sp_ckpt[0].shape[0]
                sp_keypoints[:n_sp] = sp_ckpt[0]
                sp_descriptors[:n_sp] = sp_ckpt[1]
                sp_counts[:n_sp] = sp_ckpt[2]
                sp_image_sizes[:n_sp] = sp_ckpt[3]

        logger.info(f"Resuming from index {start_idx}/{total}")

    # Process in batches
    batch_images = []
    batch_indices = []
    batches_since_checkpoint = 0

    pbar = tqdm(range(start_idx, total), desc="Computing embeddings + features", initial=start_idx, total=total)

    for idx in pbar:
        det = detections[idx]

        # Crop image
        crop = crop_detection_safe(
            det.panorama_path,
            det.bbox,
            config.panorama_width,
            config.panorama_height,
        )

        if crop is None:
            from PIL import Image
            crop = Image.new("RGB", (224, 224), (128, 128, 128))
            logger.warning(
                f"Using dummy image for detection {det.panorama_id}:{det.detection_id}"
            )

        batch_images.append(crop)
        batch_indices.append(idx)
        all_metadata[idx] = detection_to_meta(det)

        # Extract SuperPoint features per-image
        if sp_extractor is not None:
            try:
                sp_feats = sp_extractor.extract(crop)
                kp = sp_feats["keypoints"]
                desc = sp_feats["descriptors"]
                k = kp.shape[0]  # Actual number of keypoints
                sp_counts[idx] = k
                sp_keypoints[idx, :k] = kp
                sp_descriptors[idx, :k] = desc
                sp_image_sizes[idx] = sp_feats["image_size"]
            except Exception as e:
                logger.warning(f"SuperPoint extraction failed for index {idx}: {e}")
                sp_counts[idx] = 0

        # Process DINO batch when full or at end
        if len(batch_images) >= config.batch_size or idx == total - 1:
            try:
                embeddings = model.embed_batch(batch_images)
                for bi, emb in zip(batch_indices, embeddings):
                    all_embeddings[bi] = emb
            except Exception as e:
                logger.error(f"Batch embedding failed: {e}. Processing individually.")
                for bi, img in zip(batch_indices, batch_images):
                    try:
                        emb = model.embed_single(img)
                        all_embeddings[bi] = emb
                    except Exception as e2:
                        logger.error(f"Single embedding failed for index {bi}: {e2}")

            batch_images = []
            batch_indices = []
            batches_since_checkpoint += 1

            # Periodic checkpoint
            if batches_since_checkpoint >= CHECKPOINT_INTERVAL:
                save_checkpoint(
                    config.output_dir, all_embeddings, all_metadata, idx + 1,
                    sp_keypoints, sp_descriptors, sp_counts, sp_image_sizes,
                )
                batches_since_checkpoint = 0

    # Final save
    save_checkpoint(
        config.output_dir, all_embeddings, all_metadata, total,
        sp_keypoints, sp_descriptors, sp_counts, sp_image_sizes,
    )

    # Also save the final marker
    progress_path = os.path.join(config.output_dir, "embedding_progress.json")
    with open(progress_path, "w") as f:
        json.dump({"completed": total, "status": "done"}, f)

    sp_msg = ""
    if sp_extractor is not None:
        valid_sp = int((sp_counts > 0).sum())
        sp_path = os.path.join(config.output_dir, "superpoint_features.npz")
        sp_size_mb = os.path.getsize(sp_path) / (1024 * 1024)
        sp_msg = f" + {valid_sp} SuperPoint features ({sp_size_mb:.1f} MB)"

    logger.info(f"Done. Saved {total} embeddings{sp_msg} to {config.output_dir}")


if __name__ == "__main__":
    main()