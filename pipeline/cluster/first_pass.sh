#!/bin/sh

cd /path/to/artscape/pipeline/

# seattle north
python update_lookup_dir.py /path/to/data/seattle_north/gsv/images -o /path/to/data/seattle_north/gsv/lookup_dir.json

python run_first_pass.py \
    /path/to/data/seattle_north/gsv/images \
    prompts/first_pass_slices_batched.md \
    --lookup /path/to/data/seattle_north/gsv/lookup_dir.json \
    --results-dir /path/to/results/seattle_north \
    --mode slices \
    --n-slices 3 \
    --trim-pct 25 \
    --batch \
    --batch-prompt-md prompts/first_pass_slices_batched.md \
    --max-images 5000