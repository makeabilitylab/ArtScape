# Urban Art Deduplication Pipeline

A modular, resumable pipeline for deduplicating urban art detections using spatial blocking and vision-based matching.

## Architecture

The pipeline has three stages, each independently runnable and resumable:

1. **`precompute_embeddings.py`** — Filters detections, crops images (handling panorama seam wrapping), computes DINOv3/DINOv2 embeddings, and saves them to disk.
2. **`deduplicate.py`** — Loads embeddings, performs spatial hashing + Union-Find clustering using the two-stage vision cascade (global embedding similarity → geometric verification via LightGlue for ambiguous pairs).
3. **`extract_groups.py`** — Reads the Union-Find results and outputs the final deduplicated groups as JSON.

## Installation

```bash
pip install -r requirements.txt
```

This installs PyTorch, transformers, kornia and LightGlue (from GitHub). Install a PyTorch build that
matches your CUDA version if the default one doesn't.

Note: DINOv3 models are gated on HuggingFace. You need to:
1. Create a HuggingFace account
2. Accept the model license at https://huggingface.co/facebook/dinov3-vitb16-pretrain-lvd1689m
3. Run `huggingface-cli login`, or put `HF_TOKEN=...` in the pipeline's `.env` (`../.env` from here)

To fall back to DINOv2 (no gating), use `--model dinov2`. Our results used DINOv3.

## Usage

Run these from this directory. The input is the output of pipeline step 9 (`compute_view_angles.py`)
and the image lookup from step 2; for several regions, merge both first with `../merge_json_dicts.py`.
Use one fresh output directory for all steps: checkpoints are resumed but not checked against the
inputs. The values below are the ones we used.

### Step 1: Precompute Embeddings
```bash
python precompute_embeddings.py \
    --detections path/to/detections.json \
    --image_lookup path/to/lookup_dir.json \
    --output_dir output/ \
    --model dinov3 \
    --batch_size 32 \
    --device cuda
```

### Step 2: Deduplicate
```bash
python deduplicate.py \
    --embeddings_dir output/ \
    --output_dir output/ \
    --distance_threshold 50 \
    --high_confidence 0.88 \
    --low_confidence 0.70 \
    --min_keypoints 30 \
    --save_test_samples 100 \
    --test_dir output/test
```

`--save_test_samples N` (optional) saves N random matched pairs as images to `--test_dir` for spot checks.

### Step 3: Extract Groups & Filter
```bash
python extract_groups.py \
    --dedup_dir output/ \
    --detections path/to/detections.json \
    --output output/groups.json \
    --output_filtered output/detections_deduplicated.json \
    --min_group_size 2
```

### Step 4: Cleanup
```bash
python ../clean_final_json.py \
    output/detections_deduplicated.json \
    output/detections_deduplicated_cleaned.json
```

Step 3 produces two outputs:
- `groups.json` — Cluster details showing which detections were grouped together.
- `detections_deduplicated.json` — A copy of the original detections JSON with
  duplicates removed. For each duplicate group, the detection with the largest
  bounding box area is kept. If `--detections` is omitted, the script will try
  to auto-resolve it from the config saved during Step 1; passing it explicitly is safer.

Detections flagged as not art or commercial by the second pass are skipped during matching
(see `--no_filter_not_art`, `--no_filter_commercial`) but are not removed from
`detections_deduplicated.json`.

## Data Format

### detections.json
```json
{
  "gsv_PANORAMA_ID": {
    "metadata": { "lat": ..., "lon": ..., ... },
    "detections": [
      {
        "id": 1,
        "location": [ymin, xmin, ymax, xmax],
        "estimated_lat": ...,
        "estimated_lon": ...,
        "validation": { "is_not_art": false, "commercial": false, ... },
        ...
      }
    ]
  }
}
```

### image_lookup.json
```json
{
  "gsv_PANORAMA_ID": "/path/to/panorama_image.jpg"
}
```