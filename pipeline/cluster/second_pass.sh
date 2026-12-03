#!/bin/sh

cd /path/to/artscape/pipeline/

python run_second_pass.py \
    --results /path/to/results/seattle_north/gemini_results_far_removed_9.84.json \
    --image-map /path/to/data/seattle_north/gsv/lookup_dir.json \
    --prompt prompts/second_pass_crop.md \
    --output /path/to/results/seattle_north/gemini_results_cropped_detection.json \
    --max-images 26000 \
    --resume
