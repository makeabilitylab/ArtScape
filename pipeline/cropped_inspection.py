import os
import json
import io
import time
from PIL import Image, ImageDraw
from pathlib import Path
from typing import Optional
from google import genai
from google.genai import types
from string import Template

def crop_detections_w_metadata(image_path, detections, fmt="y1x1y2x2", scale=2):
    img = Image.open(image_path)
    img_w, img_h = img.size
    crops = []
    for det in detections:
        loc = det["location"]
        if fmt == "y1x1y2x2":
            y1, x1, y2, x2 = loc
        else:
            x1, y1, x2, y2 = loc

        # Detect wrapping bbox (x2 < x1 means it crosses the 360->0 seam)
        wrapping = x2 < x1

        if wrapping:
            box_w = (img_w - x1) + x2
            # Centroid in wrapped coordinate space, then mod back
            cx = (x1 + box_w / 2) % img_w
        else:
            box_w = x2 - x1
            cx = (x1 + x2) / 2

        box_h = y2 - y1
        cy = (y1 + y2) / 2

        new_w = box_w * scale
        new_h = box_h * scale

        # Compute crop region in y (standard, no wrapping)
        crop_y1 = max(0, int(cy - new_h / 2))
        crop_y2 = min(img_h, int(cy + new_h / 2))

        # Compute crop region in x — may itself wrap around the image
        crop_x1_raw = cx - new_w / 2
        crop_x2_raw = cx + new_w / 2
        crop_wraps = crop_x1_raw < 0 or crop_x2_raw > img_w

        if not crop_wraps:
            # Simple case: crop fits within image bounds
            crop_x1 = int(crop_x1_raw)
            crop_x2 = int(crop_x2_raw)
            crop = img.crop((crop_x1, crop_y1, crop_x2, crop_y2)).copy()
            # bbox coords relative to crop origin
            if wrapping:
                # The bbox itself wraps but the crop doesn't — this means the
                # crop region captured only part of the wrapping bbox.
                # Place bbox x-coords relative to crop origin.
                rel_x1 = x1 - crop_x1
                rel_x2 = x2 - crop_x1
            else:
                rel_x1 = x1 - crop_x1
                rel_x2 = x2 - crop_x1
        else:
            # Crop itself wraps around the panorama seam.
            # Stitch: take a strip from the right edge and a strip from the left edge.
            crop_x1 = int(crop_x1_raw) % img_w  # wrap into [0, img_w)
            crop_x2 = int(crop_x2_raw) % img_w

            # Right strip: from crop_x1 to img_w
            right_strip = img.crop((crop_x1, crop_y1, img_w, crop_y2))
            # Left strip: from 0 to crop_x2
            left_strip = img.crop((0, crop_y1, crop_x2, crop_y2))

            crop_height = crop_y2 - crop_y1
            total_crop_w = right_strip.width + left_strip.width
            crop = Image.new(img.mode, (total_crop_w, crop_height))
            crop.paste(right_strip, (0, 0))
            crop.paste(left_strip, (right_strip.width, 0))

            # bbox coords relative to stitched crop origin
            # In the stitched image, pixel 0 corresponds to crop_x1 in the original,
            # and it increases continuously across the seam.
            rel_x1 = (x1 - crop_x1) % img_w
            rel_x2 = rel_x1 + box_w  # box_w is the true width of the bbox

        rel_y1 = y1 - crop_y1
        rel_y2 = y2 - crop_y1

        # Draw bounding box relative to crop origin
        draw = ImageDraw.Draw(crop, "RGBA")
        rect = (rel_x1, rel_y1, rel_x2, rel_y1 + box_h)
        draw.rectangle(rect, outline=(255, 0, 0, 80), width=5)

        crop_w_metadata = {
            'crop': crop,
            'category': det['category'],
            'description': det['description'],
            'alt_text': det['alt_text'],
            'reachability': det['reachability'],
            'reachability_reason': det['reachability_reason']
        }

        crops.append(crop_w_metadata)
    return crops

def save_crops(crops, detections, output_dir):
    os.makedirs(output_dir, exist_ok=True)
    for crop, det in zip(crops, detections):
        filename = f"detection_{det['id']}_{det['category']}.png"
        crop['crop'].save(os.path.join(output_dir, filename))

# Schema for the second-pass validation output
VALIDATION_SCHEMA = types.Schema(
    type="OBJECT",
    properties={
        "is_not_art": types.Schema(type="BOOLEAN", description="True if the detection is not art"),
        "not_art_rationale": types.Schema(type="STRING", nullable=True, description="Explanation if not art"),
        "category_agreement": types.Schema(
            type="STRING", nullable=True,
            description="Agree, Neutral, or Disagree with first-pass category"
        ),
        "suggested_category": types.Schema(type="STRING", nullable=True, description="Suggested category if not Agree"),
        "description_agreement": types.Schema(
            type="STRING", nullable=True,
            description="Agree, Neutral, or Disagree with first-pass description"
        ),
        "suggested_description": types.Schema(type="STRING", nullable=True),
        "alt_text_agreement": types.Schema(
            type="STRING", nullable=True,
            description="Agree, Neutral, or Disagree with first-pass alt text"
        ),
        "suggested_alt_text": types.Schema(type="STRING", nullable=True),
        "commercial": types.Schema(type="BOOLEAN", description="True if art serves a commercial purpose"),
        "commercial_rationale": types.Schema(type="STRING", nullable=True),
        "title": types.Schema(type="STRING", nullable=True, description="Short descriptive title (2-6 words, title case) for the artwork"),
        "interestingness": types.Schema(type="INTEGER", nullable=True, description="Walking tour interestingness rating, 1-5"),
    },
    required=[
        "is_not_art", "not_art_rationale",
        "category_agreement", "suggested_category",
        "description_agreement", "suggested_description",
        "alt_text_agreement", "suggested_alt_text",
        "commercial", "commercial_rationale",
        "title", "interestingness",
    ],
)


def _pil_to_jpeg_bytes(image: Image.Image, quality: int = 90) -> bytes:
    """Convert a PIL Image to JPEG bytes."""
    buf = io.BytesIO()
    # Convert RGBA/palette to RGB for JPEG
    if image.mode in ("RGBA", "P", "LA"):
        image = image.convert("RGB")
    image.save(buf, format="JPEG", quality=quality)
    return buf.getvalue()

def _build_prompt(template: str, detection: dict) -> str:
    t = Template(template)
    return t.safe_substitute(
        category=detection.get("category", ""),
        description=detection.get("description", ""),
        alt_text=detection.get("alt_text", ""),
        reachability=detection.get("reachability", ""),
        reachability_reason=detection.get("reachability_reason", ""),
    )

def validate_detections(
    client: genai.Client,
    detections: list[dict],
    prompt_path: str,
    model: str = "gemini-3-pro-preview",
    thinking_level: types.ThinkingLevel = types.ThinkingLevel.LOW,
    verbose: bool = False,
    retry_limit: int = 3,
    retry_delay: float = 2.0,
) -> list[dict]:
    """
    Validate a list of first-pass urban art detections via a second VLM pass.

    Args:
        client: Authenticated google.genai.Client instance.
        detections: List of dicts, each containing:
            - "crop": PIL.Image.Image of the cropped detection region
            - "category": str, first-pass category
            - "description": str, first-pass description
            - "alt_text": str, first-pass alt text
            - "reachability": str, first-pass reachability value
            - "reachability_reason": str, first-pass reachability explanation
            Any additional keys are preserved in the output.
        prompt_path: Path to the prompt template file (.md or .txt) with
            {category}, {description}, {alt_text}, {reachability}, and
            {reachability_reason} placeholders.
        model: Gemini model name.
        thinking_level: Thinking level for the model.
        verbose: If True, print per-detection progress and raw responses.
        retry_limit: Number of retries on transient API errors.
        retry_delay: Base delay (seconds) between retries (doubles each retry).

    Returns:
        List of dicts — each original detection dict augmented with a
        "validation" key containing the second-pass output.
    """
    prompt_template = Path(prompt_path).read_text(encoding="utf-8")

    results = []
    total = len(detections)

    for idx, detection in enumerate(detections):
        if verbose:
            print(f"[{idx + 1}/{total}] Validating detection: {detection.get('category', '?')} ...")

        # Build the filled prompt
        prompt_text = _build_prompt(prompt_template, detection)

        # Convert crop to JPEG bytes
        crop_image: Image.Image = detection["crop"]
        image_bytes = _pil_to_jpeg_bytes(crop_image)

        # Call the API with retries
        validation = None
        for attempt in range(1, retry_limit + 1):
            try:
                response = client.models.generate_content(
                    model=model,
                    contents=[
                        prompt_text,
                        types.Part.from_bytes(
                            data=image_bytes,
                            mime_type="image/jpeg",
                            media_resolution=types.PartMediaResolution(
                                level=types.PartMediaResolutionLevel.MEDIA_RESOLUTION_ULTRA_HIGH
                            ),
                        ),
                    ],
                    config=types.GenerateContentConfig(
                        temperature=0.0,
                        max_output_tokens=4096,
                        response_mime_type="application/json",
                        response_schema=VALIDATION_SCHEMA,
                        thinking_config=types.ThinkingConfig(
                            thinking_level=thinking_level,
                        ),
                    ),
                )

                if verbose:
                    print(f"  Raw response: {response.text[:300]}...")

                validation = json.loads(response.text)
                break  # Success

            except Exception as e:
                if attempt < retry_limit:
                    wait = retry_delay * (2 ** (attempt - 1))
                    if verbose:
                        print(f"  Attempt {attempt} failed ({e}), retrying in {wait}s...")
                    time.sleep(wait)
                else:
                    print(f"  ERROR: All {retry_limit} attempts failed for detection {idx + 1}: {e}")
                    validation = {"error": str(e)}

        # Merge: preserve all original fields, add validation
        merged = {k: v for k, v in detection.items() if k != "crop"}
        merged["validation"] = validation
        results.append(merged)

    if verbose:
        not_art_count = sum(
            1 for r in results
            if isinstance(r.get("validation"), dict) and r["validation"].get("is_not_art")
        )
        print(f"\nDone. {not_art_count}/{total} detections flagged as not art.")

    return results
