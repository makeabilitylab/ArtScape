# Depth maps (step 5a)

ArtScape estimates per-panorama depth with [DA360](https://github.com/Insta360-Research-Team/DA360)
(Depth Anything in 360°). DA360 is not included here. Clone it at the commit we used and apply a
small patch that adds two flags to its `test.py`:

- `--output DIR`: where to write results (upstream writes next to the checkpoint).
- `--exr_only`: write only the `.exr` depth maps, skipping the JPG previews and PLY point clouds.

## Setup

```bash
git clone https://github.com/Insta360-Research-Team/DA360.git
cd DA360
git checkout be1136a94b13132ea1fbfe0dfa66c792fa950d9f
git apply /path/to/artscape/pipeline/depth/da360_exr_only.patch
```

Download the `DA360_large.pth` checkpoint into `DA360/checkpoints/` as described in DA360's own
README (its `scripts/download_models.sh`, or the Google Drive link there).

Environment: either follow DA360's README (conda `environment.yaml` + `requirements.txt`), or build
the Apptainer image from `da360.def` in this folder, which recreates the environment we used
(Python 3.9, PyTorch 2.1.1, CUDA 11.8):

```bash
apptainer build da360.sif /path/to/artscape/pipeline/depth/da360.def
```

## Run

From the `DA360` directory, once per region:

```bash
python test.py \
    --model_path checkpoints/DA360_large.pth \
    --path /path/to/data/<region>/gsv/images \
    --output /path/to/data/<region>/gsv/depthmaps \
    --exr_only
```

With the container, prefix the command with `apptainer exec --nv da360.sif`.

Keep the default `--model_name` (`DA360`). Each image `<id>.jpg` produces
`<id>_depth_pred_DA360.exr`, and `depth_lookup.py` finds depth maps by that suffix.

## Output

One single-channel `.exr` per panorama, 518 × 1036 (covering 360°). Values are **relative** depth,
normalised so the nearest pixel is 1; they are not metres. The pipeline's distance cutoff
(`remove_far_detections.py --max_distance 9.84`) and metric scale
(`geolocate_detections.py --depth_scale 2.54`) are constants calibrated for these maps.
