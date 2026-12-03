"""
Embedding model wrapper for DINOv2 and DINOv3.
Handles model loading, preprocessing, and batch inference.
"""

import logging
from typing import Optional

import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image

logger = logging.getLogger(__name__)


class EmbeddingModel:
    """
    Wraps a DINOv2 or DINOv3 model for CLS-token embedding extraction.
    Uses HuggingFace transformers AutoModel API.
    """

    def __init__(
        self,
        model_name: str = "facebook/dinov3-vitb16-pretrain-lvd1689m",
        device: str = "cuda",
    ):
        self.model_name = model_name
        self.device = device
        self.model = None
        self.processor = None
        self._embedding_dim = None

    def load(self):
        """Load model and processor. Call once before inference."""
        from transformers import AutoImageProcessor, AutoModel

        logger.info(f"Loading model: {self.model_name}")
        self.processor = AutoImageProcessor.from_pretrained(self.model_name)
        self.model = AutoModel.from_pretrained(self.model_name)
        self.model = self.model.to(self.device)
        self.model.eval()

        # Determine embedding dimension from config
        self._embedding_dim = self.model.config.hidden_size
        logger.info(
            f"Model loaded. Embedding dim: {self._embedding_dim}, "
            f"Device: {self.device}"
        )

    @property
    def embedding_dim(self) -> int:
        if self._embedding_dim is None:
            raise RuntimeError("Model not loaded. Call load() first.")
        return self._embedding_dim

    @torch.inference_mode()
    def embed_batch(self, images: list[Image.Image]) -> np.ndarray:
        """
        Compute L2-normalized CLS token embeddings for a batch of PIL images.

        Args:
            images: List of PIL Images.

        Returns:
            numpy array of shape (len(images), embedding_dim), L2-normalized.
        """
        if self.model is None:
            raise RuntimeError("Model not loaded. Call load() first.")

        inputs = self.processor(images=images, return_tensors="pt")
        inputs = {k: v.to(self.device) for k, v in inputs.items()}

        outputs = self.model(**inputs)

        # CLS token is the pooler_output or first token of last_hidden_state
        if hasattr(outputs, "pooler_output") and outputs.pooler_output is not None:
            embeddings = outputs.pooler_output
        else:
            embeddings = outputs.last_hidden_state[:, 0]

        # L2 normalize
        embeddings = F.normalize(embeddings, p=2, dim=-1)

        return embeddings.cpu().numpy()

    @torch.inference_mode()
    def embed_single(self, image: Image.Image) -> np.ndarray:
        """Compute embedding for a single image. Returns shape (embedding_dim,)."""
        return self.embed_batch([image])[0]
