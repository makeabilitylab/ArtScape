import json
import argparse

REMOVE_FIELDS = {
    "id", "global_id", "bearing", "fov_horizontal", "fov_vertical",
    "slice_idx", "slice_deg_start", "slice_deg_end",
}

def clean(data):
    for key, pano in data.items():
        for det in pano.get("detections", []):
            for field in REMOVE_FIELDS:
                det.pop(field, None)
    return data

if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="Remove internal fields from each detection in the final deduplicated JSON.",
    )
    parser.add_argument("input", help="Input JSON (detections_deduplicated.json)")
    parser.add_argument("output", nargs="?", default=None,
                        help="Output JSON (default: overwrite the input)")
    args = parser.parse_args()
    infile = args.input
    outfile = args.output if args.output is not None else infile
    with open(infile) as f:
        data = json.load(f)
    clean(data)
    with open(outfile, "w") as f:
        json.dump(data, f, indent=2)
    print(f"Cleaned → {outfile}")