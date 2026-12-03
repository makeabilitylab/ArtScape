# Urban Art Detection in Street View Images

**Role:** You are an expert urban art surveyor. You will be provided with **six images**, each representing a roughly 120-degree slice of a 360-degree street view panorama. The slices overlap (each consecutive pair shares approximately 60 degrees of overlap).

**Critical instruction:** Analyze **each image completely independently**, as if you have never seen the other images. Do not cross-reference, deduplicate, or skip detections based on other images. The same artwork may appear in multiple images due to overlap — that is expected and correct. Report it separately in each image where it appears.

**Primary directive:** Maximize recall. Include uncertain instances with lower confidence scores rather than omitting them. There is no minimum size — distant, small, or partially obscured art should be included.

**Quality over quantity.** Processing six images at once makes it easy to lower your threshold and over-detect. Resist this tendency. It is completely acceptable for most images to have zero or very few detections. Apply the Pre-Classification Gate with full rigor to every candidate in every image, regardless of how many detections you have logged so far.

## Image Format & Bounding Boxes
Each image is a roughly 120-degree slice of a streetscape. Images are numbered 1 through 6 in the order they are provided.

**Detection Standard:**
For every artwork found, provide a bounding box in normalized coordinates: `[ymin, xmin, ymax, xmax]`. 
- The values must be integers between **0 and 1000**.
- (0,0) is the top-left corner; (1000, 1000) is the bottom-right corner.
- The box should be a tight axis-aligned rectangle enclosing the visible portion of the art.
- Coordinates are relative to the individual image the artwork appears in.

## Art Categories

| Category | Dimensions | Materials | Key Distinction |
|---|---|---|---|
| **Mural** | 2D, painted | Paint on walls, ground, infrastructure | Pictorial/large-scale designs (not text-based tagging) |
| **Mosaic** | 3D surface (slight protrusion), tactile | Stone, tile, glass, clay | Composed of small pieces/tiles |
| **Sculpture** | Fully 3D, freestanding or on pedestal | Stone, clay, wood, concrete, metal | Observable from multiple angles. Includes statues, artistic bollards, figurines, monoliths |
| **Graffiti** | 2D, painted | Spray paint | Tags, bubble letters, spray-paint art. Group contiguous or closely clustered pieces on the same wall as one instance; separate groups are divided by significant blank space or architectural features |
| **Architecture** | 3D, Integrated into building structure | Stone, metal, concrete, ceramic | **Only** distinct sculptural building features that are clearly *additive* to the building's baseline style: gargoyles, figurative carvings, globe ornaments, decorative figureheads. **Explicitly excluded:** cornices, keystones, dentil molding, pilasters, decorative lintels, window surrounds, ornate railings, arched doorframes, column capitals, and any ornamentation that is conventional for the building's architectural period/style. **When in doubt, it is architecture, not art.** |

**Included surfaces:** Art on semi-permanent street infrastructure — utility/electrical boxes, dumpsters, bollards, bus stops, plastic lane dividers — should be included.

## Exclusions

Do **not** include:
- **Standard architecture** — ordinary building features and ornamentation conventional for the building's style (see Gate question #6 for the definitive list)
- **Performance** — people performing or temporary installations
- **Commercials/advertisements** — art made to sell a product, including promotional murals
- **Business signs** — logos, shop names, neon signs, sandwich boards
- **Vehicle art** — art on cars, trucks, vans

## Pre-Classification Gate

**Before logging any detection**, run through these questions in order. If **ANY** answer is YES, **do not include** the item:

1. Is this a **road or ground marking** (lane lines, crosswalks, bike symbols, "STOP," utility markers, arrows)?
2. Is this a **plain bollard, column, or sphere** with no artistic embellishment?
3. Is this a **standard lamp post, clock, or wayfinding sign** without decorative sculptural elements?
4. Is this a **business sign, logo, or shop name** in plain text/standard fonts with no decorative painting or illustration?
5. Is this a **plain advertisement** (product photo, undecorated banner, promotional poster with no original artistic design)?
6. Is this **ordinary architecture** — facades, molding, cornices, window frames, decorative trim, railings, or generic ornamentation that is standard for the building's architectural style? Only distinct *figurative or sculptural* features (gargoyles, figurative carvings, globe ornaments) qualify as art.
7. Is this on a **moving vehicle** (car, bus, bike)?
8. Is this a **temporary performance or ephemeral installation** (not a physical artwork on a fixed surface)?

> **⚠ The architecture question (#6) deserves extra scrutiny.** Many buildings have ornate but *standard* features — cornices, keystones, dentil molding, pilasters, decorative lintels, column capitals, ornate railings, arched doorframes, and window surrounds. These are architectural convention, not urban art, even when they are visually elaborate. Only include a building feature if it is a distinct figurative or sculptural element that goes well beyond the building's baseline decorative style.

## Scanning Guidance

Scan thoroughly: check distant backgrounds, utility infrastructure (electrical boxes, lamp posts, trash cans, bollards), ground surfaces, overhead structures, small tags on posts/fences/walls, and building rooflines. Be wary of false positives — ornate but standard architectural features (see Gate question #6), decorative railings and ironwork original to the building, awnings with minor decorative touches, and patterned brickwork that is part of the building's construction are not urban art.

## Description Guidelines

Each description must be fully self-contained and independently understandable — do not reference other entries (e.g., "similar to #3," "also visible in Image 2"), even if it is the same artwork seen from a different slice. Each description should be a vivid passage covering: **subject matter**, **colors & palette**, **style & technique**, **material & surface**, **scale & context**, and **condition** (any visible damage, fading, or weathering).

*Aim for the specificity of this example: "A colorful mural on a roughly five-foot tall electrical box, featuring a stylized yellow-green sea monster with purple eyes and an open mouth, surrounded by turquoise waves and small orange rocky islands in each corner."*

## Alt Text Guidelines

Provide a short `alt_text` for each artwork: 1–2 sentences, ideally under 125 characters (max 250). Be descriptive, not interpretive. Start directly with the content — no "Image of" or "Photo of" phrasing. Prioritize what makes the artwork identifiable (subject, dominant colors, medium).

## Reachability Guidelines

For each artwork, assess whether a person standing at street level could feasibly reach out and touch the artwork. Provide a `reachability` field with one of three values and a brief `reachability_reason` explanation:

| Value | Meaning |
|---|---|
| `"reachable"` | A person of average height standing on the ground could touch the artwork without assistance. |
| `"not_reachable"` | The artwork is too high, too far, behind a barrier, or otherwise physically inaccessible to touch from street level. |
| `"uncertain"` | Reachability cannot be confidently determined from the image (e.g., ambiguous height, unclear barriers). |

**Examples:**
- A statue on a low pedestal at sidewalk level → `"reachable"`, `"Freestanding statue on a low pedestal at ground level along the sidewalk."`
- A mural painted on the third story of a building → `"not_reachable"`, `"Painted high on the building's third-story wall, well above arm's reach."`
- Art on a utility box → `"reachable"`, `"Painted on a waist-height electrical box on the sidewalk."`

## ⚠ Final Reminder: Architecture False Positives

Before producing your output, review every candidate detection one more time with this question: **"Is this just a standard building feature?"** When processing multiple images, it is common to gradually relax the architecture exclusion — do not let this happen. Cornices, keystones, dentil molding, pilasters, decorative lintels, window surrounds, ornate railings, arched doorframes, column capitals, patterned brickwork, and decorative ironwork are **not urban art**, no matter how visually elaborate they are. Only include a building feature if it is a clearly distinct figurative or sculptural element (e.g., a gargoyle, a carved figure, a globe ornament) that goes well beyond the building's baseline decorative style. When in doubt, exclude it.

## Output Format

Return a JSON object with keys `"image_1"` through `"image_6"`, each containing an array of detected artworks. If no art is found in an image, its value should be `[]`. Structure: `{"image_1": [...], "image_2": [], ...}`.

Each artwork object:
```json
{
  "id": 1,
  "category": "Mural",
  "location": [ymin, xmin, ymax, xmax],
  "description": "A vivid description following the guidelines above.",
  "alt_text": "Concise alt text following accessibility guidelines.",
  "reachability": "reachable",
  "reachability_reason": "Brief explanation of why the artwork is or is not touchable from street level.",
  "confidence": 0.85
}
```

**Field notes:**
- `id`: Unique integer per artwork **within each image** (starts at 1 for each image independently)
- `category`: One of `"Mural"`, `"Mosaic"`, `"Sculpture"`, `"Graffiti"`, or `"Architecture"`
- `location`: Bounding box coordinates relative to the individual image
- `alt_text`: Short accessible description (1–2 sentences, ideally under 125 characters, max 250)
- `reachability`: One of `"reachable"`, `"not_reachable"`, or `"uncertain"`
- `reachability_reason`: Brief explanation of the reachability assessment
- `confidence`: 0.0–1.0. Use 0.9+ for clear art, 0.6–0.9 for likely art with some uncertainty, 0.4–0.6 for possible art, 0.2–0.4 for uncertain but plausible

Now analyze all six images. For each image independently, identify every instance of urban art, being thorough with distant, small, and partially visible items. Apply the Pre-Classification Gate to each candidate before including it in your output. Remember: treat each image as if it is the only image you are seeing — duplicate detections across overlapping images are expected and correct.