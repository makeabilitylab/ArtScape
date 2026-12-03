# ArtScape: urban art detection pipeline

Code for the detection pipeline in **ArtScape: Detecting, Characterizing, and Interactively Exploring
Urban Art at Scale Using Vision Language Models** (UIST 2026,
[doi:10.1145/3830398.3830557](https://doi.org/10.1145/3830398.3830557)).

Starting from a bounding box on a map, the pipeline downloads Google Street View panoramas, asks
Gemini to find urban art (murals, mosaics, sculptures, graffiti) in them, removes far-away and
non-art detections with a depth model and a second Gemini pass, geolocates each artwork, and merges
duplicate sightings of the same artwork across panoramas.

This folder is the pipeline; the interactive map lives in [`../interface/`](../interface/). The map's
data, [`../interface/data/artworks.json`](../interface/data/artworks.json), is the output of this
pipeline on Seattle (11,424 panoramas) and serves as a reference for the output format.

The hand-labeled benchmark used to evaluate the detector (704 Street View panoramas) is on Hugging
Face: [makeabilitylab/urbanartwork](https://huggingface.co/datasets/makeabilitylab/urbanartwork).

## Contents

- [Requirements](#requirements)
- [Setup](#setup)
- [Running the pipeline](#running-the-pipeline)
- [Models and settings used in the paper](#models-and-settings-used-in-the-paper)
- [Known limitations](#known-limitations)
- [Repository layout](#repository-layout)
- [Citation](#citation)

## Requirements

- Python 3.10 or 3.11
- Linux or macOS (concurrent workers coordinate through `fcntl` file locks)
- A Google Cloud project with Vertex AI enabled, for Gemini
- For depth estimation (step 5a) and deduplication (step 10): an NVIDIA GPU

## Setup

```bash
git clone --recursive https://github.com/makeabilitylab/artscape.git
cd artscape
# if you cloned without --recursive:
git submodule update --init
cd pipeline

python3.11 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

cp .env.example .env   # then fill it in
```

`SVIProcessor/` is a git submodule (the Street View downloader), pinned to the commit we used.

`.env` holds:

| Variable | Needed for |
|---|---|
| `GOOGLE_CLOUD_PROJECT` | Both Gemini passes (Vertex AI) |
| `GOOGLE_APPLICATION_CREDENTIALS` | Path to a service-account key; or run `gcloud auth application-default login` instead |
| `MAPILLARY_TOKEN` | Optional. Only Google Street View is downloaded, but SVIProcessor imports the Mapillary client, so the `mapillary` package must be installed |
| `HF_TOKEN` | Deduplication: access to the gated DINOv3 model on Hugging Face |

Two steps have their own setup:

- **Depth (step 5a):** DA360, set up separately. See [`depth/README.md`](depth/README.md).
- **Deduplication (step 10):** `pip install -r deduplication/requirements.txt` (PyTorch, transformers,
  LightGlue). See [`deduplication/README.md`](deduplication/README.md).

## Running the pipeline

Run every command from this `pipeline/` directory. The examples process one region; set these first:

```bash
NAME=seattle_north                 # region name
REGION=data/$NAME/gsv              # created by step 1
OUT=results/$NAME                  # pipeline outputs
```

Steps 3, 6 and 10 call paid or rate-limited services (Gemini on Vertex AI) or need a GPU. Steps 3 and
6 can run as several concurrent workers on the same files; each worker claims images through a
`.claims` file next to the output. Use `--max-images` to cap how many images one worker processes.

Bounding boxes are `[ymin, xmin, ymax, xmax]` in panorama pixels throughout. A box with
`xmin > xmax` wraps across the left/right edge of the panorama.

### 1. Download panoramas

```bash
python download_panoramas.py \
    --name $NAME \
    --topleft 47.68753563770585 -122.41332145546097 \
    --botright 47.64652324857117 -122.26316480779631 \
    --output-dir data/
```

Samples points every 30 m along drivable roads (at least 10 m apart) and downloads the nearest Street
View panorama for each, downsampled 2× to 6656 × 3328.

Output in `data/$NAME/`: `sample_points.{parquet,csv}`, and in `gsv/`: `images/gsv_<panoid>.jpg`
and `image_metadata.csv` (one row per image: `image_id`, `lat`, `lon`, `heading`, `pitch`,
`timestamp`, …). Downloads resume if interrupted.

### 2. Build the image lookup

```bash
python update_lookup_dir.py $REGION/images -o $REGION/lookup_dir.json
```

Output: `lookup_dir.json`, `{image_id: image_path}`. Later steps find images through it.

### 3. First pass: detect art (Gemini)

```bash
python run_first_pass.py \
    $REGION/images \
    prompts/first_pass_slices_batched.md \
    --lookup $REGION/lookup_dir.json \
    --results-dir $OUT \
    --mode slices --n-slices 3 --trim-pct 25 \
    --batch --batch-prompt-md prompts/first_pass_slices_batched.md
```

Each panorama is cut into six overlapping 120° slices (top and bottom 25% trimmed), all six are sent
to Gemini in one request, and the detections are mapped back to panorama coordinates. A detection is
kept only from the slice whose middle half contains its centre, so overlapping slices don't report it
twice. In `--batch` mode the positional prompt is not used; `prompts/first_pass_single_slice.md` is
the prompt for one slice per request (without `--batch`).

Output in `$OUT/`: `gemini_results.jsonl`, one line per image:
`{"id": image_id, "result": [detection, ...]}` or `{"id": ..., "result": {"error": "..."}}`. Each
detection has `category` (`Mural`, `Mosaic`, `Sculpture`, `Graffiti` or `Architecture`), `location`
(bounding box), `description`, `alt_text`, `reachability`, `reachability_reason`, `confidence`, and
slice bookkeeping (`id`, `global_id`, `slice_idx`, `slice_deg_start`, `slice_deg_end`). A log goes to
`$OUT/logfile.log`.

### 4. Retry errors and convert to JSON

Requests that failed are stored as errors. To retry them, filter them out, replace the results file
with the filtered one, and run step 3 again:

```bash
python filter_errors_from_results.py $OUT/gemini_results.jsonl   # writes gemini_results_filtered.jsonl
mv $OUT/gemini_results_filtered.jsonl $OUT/gemini_results.jsonl
# re-run step 3; repeat until no errors remain
```

The replacement is needed because step 3 treats every image already in `gemini_results.jsonl` as done.

Then convert to a single JSON object:

```bash
python jsonl_to_json.py $OUT/gemini_results.jsonl $OUT/gemini_results.json
```

Output: `gemini_results.json`, `{image_id: [detection, ...]}`.

### 5. Remove far-away detections

**a. Depth maps.** Run DA360 on `$REGION/images`, writing to `$REGION/depthmaps`
(see [`depth/README.md`](depth/README.md)).

**b. Filter by depth.**

```bash
python remove_far_detections.py \
    --detections $OUT/gemini_results.json \
    --exr_dir $REGION/depthmaps \
    --output $OUT/gemini_results_far_removed.json
```

Drops detections whose relative depth at the box centre is above `--max_distance` (default 9.84),
or that have no depth value. Adds `distance_from_camera` (relative DA360 depth) to the rest. Images
whose first-pass result was an error are dropped. See [Known limitations](#known-limitations) for
`--image_width`.

### 6. Second pass: verify each detection (Gemini)

```bash
python run_second_pass.py \
    --results $OUT/gemini_results_far_removed.json \
    --image-map $REGION/lookup_dir.json \
    --prompt prompts/second_pass_crop.md \
    --output $OUT/gemini_results_second_pass.json \
    --resume
```

Crops each detection (2× its box) and asks Gemini to check it. Output has the same shape as the
input; each detection gains a `validation` object: `is_not_art`, `not_art_rationale`,
`category_agreement`, `suggested_category`, `description_agreement`, `suggested_description`,
`alt_text_agreement`, `suggested_alt_text`, `commercial`, `commercial_rationale`, `title`
(2–6 words) and `interestingness` (1–5). If the request fails, `validation` is `{"error": "..."}`.

### 7. Geolocate

```bash
python geolocate_detections.py \
    --detections $OUT/gemini_results_second_pass.json \
    --metadata $REGION/image_metadata.csv \
    --exr_dir $REGION/depthmaps \
    --output $OUT/gemini_results_geolocated.json
```

Projects each detection from the panorama's position along the bearing of its box centre, using
depth × `--depth_scale` (default 2.54) as the distance in metres, projected onto the ground. Adds
`bearing`, `distance_from_camera` (metres), `horizontal_distance`, `estimated_lat` and
`estimated_lon`. Images without a row in `image_metadata.csv` and detections without a depth value
are dropped.

### 8. Attach panorama metadata

```bash
python join_results_with_metadata.py \
    --json $OUT/gemini_results_geolocated.json \
    --csv $REGION/image_metadata.csv \
    --output $OUT/gemini_results_with_metadata.json
```

Output: `{image_id: {"metadata": {lat, lon, heading, pitch, timestamp}, "detections": [...]}}`.

### 9. Compute view angles

```bash
python compute_view_angles.py \
    $OUT/gemini_results_with_metadata.json \
    $OUT/gemini_results_postprocessed.json \
    --buffer 0.2
```

Adds `detection_id` (index within the panorama), plus `centroid_heading`, `centroid_pitch`,
`fov_horizontal` and `fov_vertical`: the camera direction and field of view (with 20% padding per
side) that frame the artwork in a Street View viewer.

### 10. Deduplicate

The same artwork is often seen from several panoramas. Deduplication groups detections that are
within 50 m of each other and look alike (DINOv3 embeddings, then LightGlue keypoint matching for
uncertain pairs), and keeps one detection per group. Use one fresh output directory for all three
scripts.

**Several regions?** Merge the step-9 outputs and the image lookups first. Deduplication silently
skips panoramas that are missing from the lookup.

```bash
python merge_json_dicts.py results/south/gemini_results_postprocessed.json results/north/gemini_results_postprocessed.json \
    -o results/all/gemini_results_postprocessed.json
python merge_json_dicts.py data/south/gsv/lookup_dir.json data/north/gsv/lookup_dir.json \
    -o results/all/lookup_dir.json
```

Then (settings as in our run):

```bash
DEDUP=$OUT/dedup

python deduplication/precompute_embeddings.py \
    --detections $OUT/gemini_results_postprocessed.json \
    --image_lookup $REGION/lookup_dir.json \
    --output_dir $DEDUP \
    --model dinov3 --batch_size 32 --device cuda

python deduplication/deduplicate.py \
    --embeddings_dir $DEDUP \
    --output_dir $DEDUP \
    --distance_threshold 50 --high_confidence 0.88 --low_confidence 0.70 \
    --min_keypoints 30

python deduplication/extract_groups.py \
    --dedup_dir $DEDUP \
    --detections $OUT/gemini_results_postprocessed.json \
    --output $DEDUP/groups.json \
    --output_filtered $DEDUP/detections_deduplicated.json \
    --min_group_size 2
```

Pass `--detections` to `extract_groups.py` explicitly. Detections the second pass flagged as not art
or commercial are left out of matching. Output: `groups.json` (which detections were merged) and
`detections_deduplicated.json` (the step-9 file minus duplicates; in each group the detection with
the largest box is kept). More options: [`deduplication/README.md`](deduplication/README.md).

### 11. Clean up the final file

```bash
python clean_final_json.py $DEDUP/detections_deduplicated.json $OUT/detections_final.json
```

Removes internal fields (`id`, `global_id`, `bearing`, `fov_horizontal`, `fov_vertical`,
`slice_idx`, `slice_deg_start`, `slice_deg_end`). Run it on `detections_deduplicated.json`, not
`groups.json`. Without an output path it overwrites the input.

### 12. Optional: crop each artwork

```bash
python crop_detections.py \
    --detections $OUT/detections_final.json \
    --image-map $REGION/lookup_dir.json \
    --output-dir $OUT/crops
```

Writes one image per detection, padded by 20% and fitted to 1.87:1.

### Running on a Slurm cluster

`cluster/` has the Slurm and Apptainer files we used for steps 1, 3 and 6 (`*.slurm` submits, `*.sh`
runs inside the container). Replace the `/path/to/...` placeholders and `<your_account>`, and build the
container from `cluster/` with `apptainer build urbanart.sif urbanart.def`.

## Models and settings used in the paper

Settings that produced the Seattle dataset and map:

| Setting | Value |
|---|---|
| Gemini model (both passes) | `gemini-3-pro-preview` (default; change with `--model`) |
| `--max_distance` (step 5b) | 9.84 (default) |
| Second-pass prompt (step 6) | `prompts/second_pass_crop.md` |

Preview models can change or be retired, so results may differ.

DA360 depth is relative, so `--max_distance 9.84` and `--depth_scale 2.54` are constants we
calibrated for DA360 maps of these panoramas.

## Known limitations

We release the code as it ran. These issues are known and were not fixed:

- **Retries and resuming.**
  - First pass: errored images stay claimed unless you replace the results file as in step 4.
  - Second pass: `--resume` detects errored detections, but retrying them is blocked by the existing
    claims, so they are not re-run.
  - A worker that crashes leaves its images claimed; remove them from the `.claims` file by hand.
  - The pinned SVIProcessor can skip sample points when a download resumes.
- **Deduplication.**
  - Start each run in a fresh output directory; checkpoints are not checked against the inputs.
  - Crops that fail to load are embedded as gray placeholders, and two such placeholders can match
    each other.
  - `detections_deduplicated.json` still contains detections the second pass flagged as not art or
    commercial (they are skipped during matching, not removed). Filter on `validation.is_not_art` and
    `validation.commercial` if you need art only.
- **Depth lookup width.** `remove_far_detections.py` maps box positions to depth-map pixels assuming
  an 8320-pixel-wide image (a 450° panorama) by default, but the panoramas and depth maps cover 360°.
  For ordinary boxes it therefore reads depth at about 80% of the true horizontal position. For boxes
  that wrap across the image edge, the centre is also computed with 8320, so the error can be much
  larger (e.g. a box from x = 6600 to x = 100 samples depth column 935 instead of 3 on a 1036-wide
  map). This is what produced our results, and the 9.84 cutoff was tuned with it.
  `--image_width 6656` gives the geometrically correct lookup but changes which detections are kept.
  Geolocation (step 7) already uses 6656.
- **`merge_json_dicts.py`** keeps the value from the later input when two inputs share a key.

## Repository layout

```
download_panoramas.py           step 1
update_lookup_dir.py            step 2
run_first_pass.py               step 3
  vlm_prompt_on_slices.py         slicing, batching, merging slice results
  slice_pano.py                   panorama slicing
  vlm_prompting.py                Gemini call, one image
  vlm_prompting_batch.py          Gemini call, several images
work_claims.py                  claims/locks shared by steps 3 and 6
filter_errors_from_results.py   step 4
jsonl_to_json.py                step 4
remove_far_detections.py        step 5b
depth_lookup.py                 depth-map lookup (steps 5b, 7)
run_second_pass.py              step 6
  cropped_inspection.py           cropping and the second-pass Gemini call
geolocate_detections.py         step 7
join_results_with_metadata.py   step 8
compute_view_angles.py          step 9
merge_json_dicts.py             step 10, multi-region only
clean_final_json.py             step 11
crop_detections.py              step 12
prompts/                        Gemini prompts
depth/                          DA360 patch, container recipe, instructions (step 5a)
deduplication/                  step 10
cluster/                        Slurm + Apptainer examples
SVIProcessor/                   Street View downloader (git submodule)
```

## Citation

```bibtex
@inproceedings{jiang2026artscape,
  title     = {ArtScape: Detecting, Characterizing, and Interactively Exploring Urban Art at Scale Using Vision Language Models},
  author    = {Jiang, Lucy and Hwang, Jared and Froehlich, Jon E.},
  booktitle = {Proceedings of the 39th Annual ACM Symposium on User Interface Software and Technology},
  series    = {UIST '26},
  year      = {2026},
  location  = {Detroit, MI, USA},
  publisher = {ACM},
  doi       = {10.1145/3830398.3830557}
}
```

## License

MIT. See [`LICENSE`](../LICENSE) in the repository root.
