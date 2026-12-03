import os
import io
import json
from PIL import Image
from google import genai
from google.genai import types
from typing import Union

def gemini_urbanart(
    prompt_md_path: str,
    image_path: str = None,
    image: Image.Image = None,
    project_id: str = None,
    location: str = "us-central1",
    verbose=False,
    model: str = "gemini-3-pro-preview",
):
    """
    Calls Gemini using Vertex AI with a prompt from a .md file and an image.

    The image can be provided as either:
      - A file path via `image_path` (str), or
      - An already-opened PIL Image via `image`.
    If both are given, `image` takes precedence.

    Args:
        prompt_md_path (str): Path to the .md file containing the text prompt.
        image_path (str | None): Path to a local image file.
        image (PIL.Image.Image | None): An already-opened PIL Image.
        project_id (str): Google Cloud Project ID. (Optional if env var is set).
        location (str): Google Cloud region. Default is "us-central1".
        verbose (bool): Print debug info.
        model (str): Gemini model name. Default is "gemini-3-pro-preview".

    Returns:
        str: The generated text response with bounding boxes denormalized to pixel coordinates.
    """
    if image is None and image_path is None:
        raise ValueError("Must provide either `image_path` or `image`.")

    # 1. Initialize Client with Vertex AI
    client = genai.Client(
        vertexai=True,
        project=project_id or os.getenv("GOOGLE_CLOUD_PROJECT"),
        location=location
    )

    # 2. Read the Markdown prompt from file
    if not os.path.exists(prompt_md_path):
        return f"Error: Prompt file not found at {prompt_md_path}"

    with open(prompt_md_path, "r", encoding="utf-8") as f:
        prompt_text = f.read()

    # 3. Load the Image — from PIL Image or from file path
    if image is not None:
        pil_img = image
    else:
        if not os.path.exists(image_path):
            return f"Error: Image file not found at {image_path}"
        pil_img = Image.open(image_path)

    image_width, image_height = pil_img.size

    # Convert to JPEG bytes in memory
    buf = io.BytesIO()
    # Convert to RGB if needed (e.g. RGBA PNGs)
    if pil_img.mode not in ("RGB", "L"):
        pil_img = pil_img.convert("RGB")
    pil_img.save(buf, format="JPEG", quality=95)
    image_bytes = buf.getvalue()

    # 4. Call the Model
    if verbose:
        src = image_path or "PIL Image"
        print(f"Sending prompt from '{prompt_md_path}' and image '{src}' to Gemini...")
        print(f"Image dimensions: {image_width}x{image_height}")

    response_schema = types.Schema(
        type="ARRAY",
        items=types.Schema(
            type="OBJECT",
            properties={
                "id": types.Schema(type="INTEGER"),
                "category": types.Schema(type="STRING"),
                "location": types.Schema(
                    type="ARRAY",
                    items=types.Schema(type="INTEGER"),
                    description="[ymin, xmin, ymax, xmax] normalized 0-1000"
                ),
                "description": types.Schema(type="STRING"),
                "alt_text": types.Schema(type="STRING", description="Concise accessible alt text, ideally under 125 characters, max 250"),
                "reachability": types.Schema(type="STRING", description="One of: reachable, not_reachable, uncertain"),
                "reachability_reason": types.Schema(type="STRING", description="Brief explanation of reachability assessment"),
                "confidence": types.Schema(type="NUMBER"),
                "duplicate_of": types.Schema(type="INTEGER", nullable=True),
                "overlap_note": types.Schema(type="STRING", nullable=True),
            },
            required=["id", "category", "location", "description", "alt_text", "reachability", "reachability_reason", "confidence", "duplicate_of", "overlap_note"]
        )
    )

    response = client.models.generate_content(
        model=model,
        contents=[prompt_text,
                    types.Part.from_bytes(
                        data=image_bytes,
                        mime_type="image/jpeg",
                        media_resolution=types.PartMediaResolution(
                            level=types.PartMediaResolutionLevel.MEDIA_RESOLUTION_ULTRA_HIGH
                        )
                    )
                ],
        config=types.GenerateContentConfig(
            temperature=0.0,
            max_output_tokens=65536,
            response_mime_type="application/json",
            response_schema=response_schema,
            thinking_config=types.ThinkingConfig(
                thinking_level=types.ThinkingLevel.LOW
            )
        )
    )
    if verbose: print(response)

    # 5. Denormalize bounding boxes from 0-1000 to pixel coordinates
    result_text = response.text
    detections = json.loads(result_text)

    for det in detections:
        if "location" in det and len(det["location"]) == 4:
            ymin, xmin, ymax, xmax = det["location"]
            det["location"] = [
                round((ymin / 1000) * image_height),
                round((xmin / 1000) * image_width),
                round((ymax / 1000) * image_height),
                round((xmax / 1000) * image_width),
            ]

    return json.dumps(detections, indent=2)