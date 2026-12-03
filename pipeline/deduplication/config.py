"""
Configuration for the urban art deduplication pipeline.
All tunable parameters are centralized here.
"""

from dataclasses import dataclass, field
from typing import Optional


@dataclass
class PipelineConfig:
    """All configuration parameters for the deduplication pipeline."""

    # === Paths ===
    detections_path: str = ""
    image_lookup_path: str = ""
    output_dir: str = "output"

    # === Model Selection ===
    # "dinov3" or "dinov2"
    model_backend: str = "dinov3"
    # Specific HuggingFace model IDs (auto-set if None)
    model_name: Optional[str] = None

    # === Embedding Computation ===
    batch_size: int = 32
    device: str = "cuda"
    crop_size: int = 518  # DINOv3 optimal input size (patch_size=16, 518/16=32.375 -> resized to 518)
    num_workers: int = 4

    # === Filtering ===
    exclude_not_art: bool = True
    exclude_commercial: bool = True

    # === Spatial Deduplication ===
    distance_threshold_meters: float = 50.0  # R: max distance for candidate pairs

    # === Vision Cascade Thresholds ===
    high_confidence_threshold: float = 0.88   # Above this, trust embedding similarity
    low_confidence_threshold: float = 0.70    # Below this, assume different objects
    min_matched_keypoints: int = 15           # LightGlue verification threshold

    # === Output ===
    min_group_size: int = 2  # Minimum cluster size to report

    # === Panorama Image Dimensions ===
    panorama_width: int = 6656
    panorama_height: int = 3328

    @property
    def resolved_model_name(self) -> str:
        """Return the HuggingFace model ID based on backend selection."""
        if self.model_name is not None:
            return self.model_name
        if self.model_backend == "dinov3":
            return "facebook/dinov3-vitb16-pretrain-lvd1689m"
        elif self.model_backend == "dinov2":
            return "facebook/dinov2-base"
        else:
            raise ValueError(f"Unknown model backend: {self.model_backend}")
