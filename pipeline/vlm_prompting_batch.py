import os
import io
import json
from PIL import Image
from google import genai
from google.genai import types
from typing import List, Optional, Tuple, Union


def gemini_urbanart_batch(
    prompt_md_path: str,
    images: List[Image.Image],
    project_id: Optional[str] = None,
    location: str = "us-central1",
    verbose: bool = False,
    model: str = "gemini-3-pro-preview",
) -> List[List[dict]]:
    """
    Calls Gemini once with multiple images (e.g. 6 panorama slices) and the
    multi-image prompt.  Returns a list-of-lists: one detection list per
    input image, with bounding boxes denormalized to that image's pixel
    coordinates.

    The return format is designed so that each element can be dropped
    straight into the ``all_slice_results`` structure used by
    ``aggregate_slice_results`` in vlm_prompt_on_slices.py.

    Args:
        prompt_md_path: Path to the *multi-image* markdown prompt.
        images: List of PIL Images (one per slice, in order).
        project_id: GCP project ID (falls back to env var).
        location: Vertex AI region.
        verbose: Print debug info.
        model: Gemini model name.

    Returns:
        A list of length ``len(images)``.  Each element is a list of
        detection dicts with ``location`` already denormalized to the
        corresponding image's pixel coordinates.
    """
    if not images:
        return []

    n_images = len(images)

    # 1. Initialize client
    client = genai.Client(
        vertexai=True,
        project=project_id or os.getenv("GOOGLE_CLOUD_PROJECT"),
        location=location,
    )

    # 2. Read prompt
    if not os.path.exists(prompt_md_path):
        raise FileNotFoundError(f"Prompt file not found at {prompt_md_path}")

    with open(prompt_md_path, "r", encoding="utf-8") as f:
        prompt_text = f.read()

    # 3. Prepare image parts & record dimensions for denormalization
    image_sizes: List[Tuple[int, int]] = []  # (width, height) per image
    content_parts: list = [prompt_text]

    for idx, pil_img in enumerate(images):
        image_sizes.append(pil_img.size)  # (w, h)

        if pil_img.mode not in ("RGB", "L"):
            pil_img = pil_img.convert("RGB")

        buf = io.BytesIO()
        pil_img.save(buf, format="JPEG", quality=95)

        content_parts.append(
            types.Part.from_bytes(
                data=buf.getvalue(),
                mime_type="image/jpeg",
                media_resolution=types.PartMediaResolution(
                    level=types.PartMediaResolutionLevel.MEDIA_RESOLUTION_ULTRA_HIGH
                ),
            )
        )

    if verbose:
        for i, (w, h) in enumerate(image_sizes):
            print(f"  Image {i}: {w}x{h}")

    # 4. Build response schema — object with image_1 … image_N keys
    detection_schema = types.Schema(
        type="OBJECT",
        properties={
            "id": types.Schema(type="INTEGER"),
            "category": types.Schema(type="STRING"),
            "location": types.Schema(
                type="ARRAY",
                items=types.Schema(type="INTEGER"),
                description="[ymin, xmin, ymax, xmax] normalized 0-1000",
            ),
            "description": types.Schema(type="STRING"),
            "alt_text": types.Schema(
                type="STRING",
                description="Concise accessible alt text, ideally under 125 characters, max 250",
            ),
            "reachability": types.Schema(
                type="STRING",
                description="One of: reachable, not_reachable, uncertain",
            ),
            "reachability_reason": types.Schema(
                type="STRING",
                description="Brief explanation of reachability assessment",
            ),
            "confidence": types.Schema(type="NUMBER"),
        },
        required=[
            "id", "category", "location", "description", "alt_text",
            "reachability", "reachability_reason", "confidence",
        ],
    )

    image_keys = {
        f"image_{i+1}": types.Schema(
            type="ARRAY",
            items=detection_schema,
        )
        for i in range(n_images)
    }

    response_schema = types.Schema(
        type="OBJECT",
        properties=image_keys,
        required=list(image_keys.keys()),
    )

    # 5. Call the model
    if verbose:
        print(f"Sending {n_images} images in one call to Gemini …")

    response = client.models.generate_content(
        model=model,
        contents=content_parts,
        config=types.GenerateContentConfig(
            temperature=0.0,
            max_output_tokens=65536,
            response_mime_type="application/json",
            response_schema=response_schema,
            thinking_config=types.ThinkingConfig(
                thinking_level=types.ThinkingLevel.LOW,
            ),
        ),
    )

    if verbose:
        print(response)

    # 6. Parse and denormalize
    result_obj = json.loads(response.text)

    per_image_detections: List[List[dict]] = []

    for i in range(n_images):
        key = f"image_{i+1}"
        detections = result_obj.get(key, [])
        w, h = image_sizes[i]

        for det in detections:
            loc = det.get("location")
            if loc and len(loc) == 4:
                ymin, xmin, ymax, xmax = loc
                det["location"] = [
                    round((ymin / 1000) * h),
                    round((xmin / 1000) * w),
                    round((ymax / 1000) * h),
                    round((xmax / 1000) * w),
                ]

        per_image_detections.append(detections)

    return per_image_detections