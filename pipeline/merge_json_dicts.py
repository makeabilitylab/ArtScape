"""
Merge several JSON objects (dicts) into one. Used for multi-region runs, e.g. to
combine per-region detection files or per-region image lookups before deduplication.

On duplicate keys, the value from the later input wins.

Usage:
    python merge_json_dicts.py south/lookup_dir.json north/lookup_dir.json -o combined_lookup_dir.json
"""
import json
import argparse


def combine_jsons(inputs, output):
    combined_data = {}
    for i, path in enumerate(inputs, start=1):
        with open(path, 'r') as f:
            data = json.load(f)
        print(f"Loaded {len(data)} entries from file {i} ({path}).")
        # On duplicate keys, later inputs overwrite earlier ones.
        combined_data = {**combined_data, **data}

    with open(output, 'w') as out_file:
        json.dump(combined_data, out_file, indent=2)

    print(f"Saved {len(combined_data)} unique entries to {output}.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="Merge JSON dicts; on duplicate keys, later inputs win.",
    )
    parser.add_argument("inputs", nargs="+", help="Input JSON files (merged in order)")
    parser.add_argument("-o", "--output", required=True, help="Output JSON file")
    args = parser.parse_args()
    combine_jsons(args.inputs, args.output)
