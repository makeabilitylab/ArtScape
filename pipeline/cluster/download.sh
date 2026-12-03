#!/bin/sh

cd /path/to/artscape/pipeline/
python download_panoramas.py \
    --name seattle_north \
    --topleft 47.68753563770585 -122.41332145546097 \
    --botright 47.64652324857117 -122.26316480779631 \
    --output-dir /path/to/data
