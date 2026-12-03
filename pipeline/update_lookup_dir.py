#!/usr/bin/env python3
"""Crawl a directory for images and save their paths to a JSON file."""

import os
import json
import argparse
from pathlib import Path

IMAGE_EXTENSIONS = {'.jpg', '.jpeg', '.png', '.gif', '.bmp', '.tiff', '.tif', '.webp', '.svg', '.ico'}

def crawl_images(directory, output_json="images.json"):
    directory = Path(directory).resolve()

    # Load existing JSON if it exists
    if os.path.exists(output_json):
        with open(output_json, "r") as f:
            data = json.load(f)
    else:
        data = {}
        
    # Crawl directory
    for root, _, files in os.walk(directory):
        for fname in files:
            if Path(fname).suffix.lower() in IMAGE_EXTENSIONS:
                full_path = str(Path(root) / fname)
                key = Path(fname).stem
                data[key] = full_path

    with open(output_json, "w") as f:
        json.dump(data, f, indent=2)

    print(f"Found {len(data)} images. Saved to {output_json}")

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Crawl directory for images and output JSON mapping.")
    parser.add_argument("directory", help="Root directory to crawl")
    parser.add_argument("-o", "--output", default="images.json", help="Output JSON file (default: images.json)")
    args = parser.parse_args()
    crawl_images(args.directory, args.output)