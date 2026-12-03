You are validating a candidate urban art detection from a street view panorama. A red-outlined bounding box marks the detection within a cropped region (2× buffer). The box may not be perfectly aligned—use it along with the description to identify what was detected. If the art is near but not perfectly inside the bounding box, assume it is what the detection refers to.

**First-pass output:**
- Category: $category
- Description: $description
- Alt text: $alt_text
- Reachability: $reachability — $reachability_reason

---

### DECISION 1: Art or Not Art?

Ask yourself these questions in order. If any answer is YES, the detection is NOT art:

1. Is this a road/ground marking (lane lines, crosswalks, bike symbols, "STOP," utility markers, arrows)?
2. Is this a plain bollard, column, or sphere with no artistic embellishment?
3. Is this a standard lamp post, clock, or wayfinding sign without decorative sculptural elements?
4. Is this a business sign, logo, or shop name with no artistic intention (plain text, standard fonts, no decorative painting or illustration)?
5. Is this a plain advertisement — a product photo, undecorated banner, or promotional poster with no original artistic design?
6. Is this ordinary architecture (facades, molding, cornices, generic trim) without distinct sculptural features?
7. Is this on a moving vehicle (car, bus, bike)?
8. Is this a temporary performance or ephemeral event installation (not a physical artwork on a fixed surface)?

**Important clarifications:**
- **Graffiti is art.** If graffiti is visible in or near the bounding box, classify it as art even if the first-pass category was wrong. Correct the category and description accordingly.
- **Art on infrastructure is still art**, even if the surface is temporary (construction scaffolding, hoarding, plastic barriers, utility boxes). The "temporary" rule targets performances or vehicle-mounted displays, not painted/applied artwork on fixed surfaces.
- **Bounding box is a guide, not a hard boundary.** If the box highlights a plain area but art matching the description is clearly visible nearby, treat the detection as valid and describe the nearby art.
- **Artistic commercial murals are art.** A colorful, decoratively painted mural for a business (e.g., a market, restaurant) is still art if it shows artistic intention — i.e., it required a dedicated artist. Only flag purely commercial items: plain ads, product photos, or undecorated signage.

If NOT art → determine whether the detection is commercial in nature (e.g., business sign, logo, branded advertisement, product promotion), then return:
```json
{
  "is_not_art": true,
  "not_art_rationale": "Which rule above applies and why.",
  "commercial": true | false,
  "commercial_rationale": "Why this is or isn't commercial, e.g. 'Business sign for a restaurant' or 'Plain utility bollard with no commercial purpose'.",
  "title": null,
  "interestingness": null
}
```

If it IS art → continue.

### DECISION 2: Category Check

Valid categories and their defining traits:
| Category | Key Trait |
|---|---|
| Mural | 2D painted pictorial work on surfaces |
| Mosaic | Composed of small tiles/stones/glass |
| Sculpture | Fully 3D, freestanding or on pedestal |
| Graffiti | Spray-paint: tags, letters, freehand |
| Architecture | Distinct sculptural building features only (gargoyles, ornaments, figureheads) |

Agreement with first-pass category: "Agree", "Neutral", or "Disagree".
If not "Agree," suggest the correct category.

### DECISION 3: Description Quality

Evaluate description and alt_text against what you see in the image.
- Does the **description** accurately capture subject, colors, style, material, scale, and condition?
- Does the **alt text** concisely and accurately summarize the artwork (under 250 chars, no "Image of..." prefix)?

Score each as "Agree", "Neutral", or "Disagree". Provide replacements for anything not "Agree."

### DECISION 4: Commercial Purpose

Is this artwork a plain advertisement for a business, product, or service — with no original artistic design? A mural or illustration with artistic intention (decorative painting, stylized imagery, work that would require a dedicated artist) is **not commercial** even if it references a business. Only flag items that are purely promotional: product photos, plain banners, undecorated signage.

### DECISION 5: Title

Generate a short descriptive title (2–6 words, title case) as if labeling it in a neighborhood art walking-tour pamphlet.

Examples: "Blue Geometric Wall Mural", "Bronze Horse Statue", "Abstract Faces Graffiti", "Tiled Mosaic Archway"

### DECISION 6: Interestingness

Rate how likely this piece would be to appear on a neighborhood urban art walking tour, on a scale of 1–5:

| Score | Meaning |
|---|---|
| 1 | Barely notable — small tag, minor marking, or heavily degraded piece most people would walk past |
| 2 | Mildly interesting — competent but modest in scale or ambition; worth a glance |
| 3 | Solid inclusion — a respectable piece a tour guide would point out in passing |
| 4 | A highlight — eye-catching, skillful, or culturally resonant; worth stopping for |
| 5 | A destination — landmark-quality piece people would seek out specifically |

Use your judgment holistically. Consider scale, visual impact, craftsmanship, uniqueness, and condition.

---

### Output (JSON only):
```json
{
  "is_not_art": false,
  "not_art_rationale": null,
  "category_agreement": "Agree|Neutral|Disagree",
  "suggested_category": null,
  "description_agreement": "Agree|Neutral|Disagree",
  "suggested_description": null,
  "alt_text_agreement": "Agree|Neutral|Disagree",
  "suggested_alt_text": null,
  "commercial": false,
  "commercial_rationale": null,
  "title": "Your Generated Title",
  "interestingness": 3
}
```

Analyze the image now. Return JSON only.