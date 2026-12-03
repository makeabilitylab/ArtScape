"""
Vision cascade for matching urban art detections.
Stage 1: Cosine similarity of precomputed embeddings (fast).
Stage 2: LightGlue geometric verification for ambiguous pairs (slow, on-demand).

Supports both on-the-fly feature extraction and precomputed SuperPoint features.
"""

import logging
from dataclasses import dataclass
from typing import Optional

import numpy as np

logger = logging.getLogger(__name__)


@dataclass
class MatchResult:
    is_match: bool
    confidence: float
    stage: str  # "embedding_high", "embedding_low", "geometric_pass", "geometric_fail"


class VisionCascade:
    """
    Two-stage cascade for determining if two detections show the same artwork.

    Stage 1: Cosine similarity from precomputed DINOv2/v3 embeddings.
    Stage 2: LightGlue geometric verification (only for ambiguous pairs).
    """

    def __init__(
        self,
        high_confidence_threshold: float = 0.88,
        low_confidence_threshold: float = 0.70,
        min_matched_keypoints: int = 15,
    ):
        self.high_threshold = high_confidence_threshold
        self.low_threshold = low_confidence_threshold
        self.min_keypoints = min_matched_keypoints
        self._lightglue = None
        self._superpoint = None

    def cosine_similarity(
        self,
        emb_a: np.ndarray,
        emb_b: np.ndarray,
    ) -> float:
        """
        Compute cosine similarity between two L2-normalized embeddings.
        Since embeddings are pre-normalized, this is just a dot product.
        """
        return float(np.dot(emb_a, emb_b))

    def classify_pair(
        self,
        emb_a: np.ndarray,
        emb_b: np.ndarray,
    ) -> tuple[float, str]:
        """
        Stage 1: Classify a pair based on embedding similarity.

        Returns:
            (similarity_score, decision) where decision is one of:
            - "match": confident match (score >= high_threshold)
            - "no_match": confident non-match (score <= low_threshold)
            - "ambiguous": needs geometric verification
        """
        sim = self.cosine_similarity(emb_a, emb_b)

        if sim >= self.high_threshold:
            return sim, "match"
        elif sim <= self.low_threshold:
            return sim, "no_match"
        else:
            return sim, "ambiguous"

    def _ensure_lightglue(self):
        """Lazy-load only the LightGlue matcher (not SuperPoint)."""
        if self._lightglue is None:
            import torch
            from lightglue import LightGlue

            device = "cuda" if torch.cuda.is_available() else "cpu"
            logger.info("Loading LightGlue matcher")
            self._lightglue = LightGlue(features="superpoint").eval().to(device)

    def _ensure_superpoint(self):
        """Lazy-load SuperPoint + LightGlue."""
        if self._superpoint is None:
            import torch
            from lightglue import LightGlue, SuperPoint

            device = "cuda" if torch.cuda.is_available() else "cpu"
            logger.info("Loading SuperPoint + LightGlue for geometric verification")
            self._superpoint = SuperPoint(max_num_keypoints=2048).eval().to(device)
            if self._lightglue is None:
                self._lightglue = LightGlue(features="superpoint").eval().to(device)

    def verify_geometry(
        self,
        image_a,
        image_b,
    ) -> MatchResult:
        """
        Stage 2: Geometric verification using LightGlue + SuperPoint.
        Only called for ambiguous pairs. Extracts features on the fly.

        Args:
            image_a, image_b: PIL Images of the two detections.

        Returns:
            MatchResult with geometric verification outcome.
        """
        try:
            import torch
            from lightglue.utils import numpy_image_to_torch

            device = "cuda" if torch.cuda.is_available() else "cpu"
            self._ensure_superpoint()

            # Convert PIL images to torch tensors
            img_a = numpy_image_to_torch(np.array(image_a.convert("RGB")))
            img_b = numpy_image_to_torch(np.array(image_b.convert("RGB")))

            img_a = img_a.to(device)
            img_b = img_b.to(device)

            # Extract features
            with torch.inference_mode():
                feats_a = self._superpoint.extract(img_a)
                feats_b = self._superpoint.extract(img_b)

                # Match
                matches_result = self._lightglue({"image0": feats_a, "image1": feats_b})

            matches = matches_result["matches0"]
            valid_matches = (matches > -1).sum().item()

            if valid_matches >= self.min_keypoints:
                return MatchResult(
                    is_match=True,
                    confidence=0.95,
                    stage="geometric_pass",
                )
            else:
                return MatchResult(
                    is_match=False,
                    confidence=0.0,
                    stage="geometric_fail",
                )

        except ImportError:
            logger.warning(
                "LightGlue not installed. Treating ambiguous pairs as non-matches. "
                "Install with: pip install lightglue"
            )
            return MatchResult(
                is_match=False,
                confidence=0.0,
                stage="geometric_unavailable",
            )
        except Exception as e:
            logger.warning(f"Geometric verification failed: {e}")
            return MatchResult(
                is_match=False,
                confidence=0.0,
                stage="geometric_error",
            )

    def verify_geometry_from_features(
        self,
        feats_a: dict,
        feats_b: dict,
    ) -> MatchResult:
        """
        Geometric verification using precomputed SuperPoint features.
        Only runs the LightGlue matcher — no feature extraction needed.

        Args:
            feats_a, feats_b: Dicts with 'keypoints', 'descriptors', 'image_size'
                              as torch tensors (will be moved to device).

        Returns:
            MatchResult with geometric verification outcome.
        """
        try:
            import torch

            device = "cuda" if torch.cuda.is_available() else "cpu"
            self._ensure_lightglue()

            # Move precomputed features to device
            feats_a_dev = {k: v.to(device) for k, v in feats_a.items()}
            feats_b_dev = {k: v.to(device) for k, v in feats_b.items()}

            with torch.inference_mode():
                matches_result = self._lightglue({"image0": feats_a_dev, "image1": feats_b_dev})

            matches = matches_result["matches0"]
            valid_matches = (matches > -1).sum().item()

            if valid_matches >= self.min_keypoints:
                return MatchResult(
                    is_match=True,
                    confidence=0.95,
                    stage="geometric_pass",
                )
            else:
                return MatchResult(
                    is_match=False,
                    confidence=0.0,
                    stage="geometric_fail",
                )

        except ImportError:
            logger.warning(
                "LightGlue not installed. Treating ambiguous pairs as non-matches. "
                "Install with: pip install lightglue"
            )
            return MatchResult(
                is_match=False,
                confidence=0.0,
                stage="geometric_unavailable",
            )
        except Exception as e:
            logger.warning(f"Geometric verification from features failed: {e}")
            return MatchResult(
                is_match=False,
                confidence=0.0,
                stage="geometric_error",
            )

    def match(
        self,
        emb_a: np.ndarray,
        emb_b: np.ndarray,
        image_a=None,
        image_b=None,
    ) -> MatchResult:
        """
        Full cascade: embedding similarity -> geometric verification if ambiguous.

        Args:
            emb_a, emb_b: L2-normalized embeddings.
            image_a, image_b: PIL Images (only needed if pair is ambiguous).

        Returns:
            MatchResult with final decision.
        """
        sim, decision = self.classify_pair(emb_a, emb_b)

        if decision == "match":
            return MatchResult(
                is_match=True,
                confidence=sim,
                stage="embedding_high",
            )
        elif decision == "no_match":
            return MatchResult(
                is_match=False,
                confidence=sim,
                stage="embedding_low",
            )
        else:
            # Ambiguous: needs geometric check
            if image_a is not None and image_b is not None:
                result = self.verify_geometry(image_a, image_b)
                # Preserve the embedding similarity for context
                if not result.is_match:
                    result.confidence = sim
                return result
            else:
                # No images available for geometric check; treat as non-match
                logger.debug(
                    f"Ambiguous pair (sim={sim:.4f}) but no images for "
                    f"geometric verification. Treating as non-match."
                )
                return MatchResult(
                    is_match=False,
                    confidence=sim,
                    stage="ambiguous_no_images",
                )

    def match_from_features(
        self,
        emb_a: np.ndarray,
        emb_b: np.ndarray,
        feats_a: dict | None = None,
        feats_b: dict | None = None,
    ) -> MatchResult:
        """
        Full cascade using precomputed SuperPoint features for Stage 2.

        Args:
            emb_a, emb_b: L2-normalized embeddings.
            feats_a, feats_b: Precomputed SuperPoint feature dicts (optional).

        Returns:
            MatchResult with final decision.
        """
        sim, decision = self.classify_pair(emb_a, emb_b)

        if decision == "match":
            return MatchResult(
                is_match=True,
                confidence=sim,
                stage="embedding_high",
            )
        elif decision == "no_match":
            return MatchResult(
                is_match=False,
                confidence=sim,
                stage="embedding_low",
            )
        else:
            # Ambiguous: needs geometric check
            if feats_a is not None and feats_b is not None:
                result = self.verify_geometry_from_features(feats_a, feats_b)
                if not result.is_match:
                    result.confidence = sim
                return result
            else:
                logger.debug(
                    f"Ambiguous pair (sim={sim:.4f}) but no precomputed features "
                    f"for geometric verification. Treating as non-match."
                )
                return MatchResult(
                    is_match=False,
                    confidence=sim,
                    stage="ambiguous_no_images",
                )