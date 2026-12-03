import json
import argparse

def filter_errors(input_path, output_path=None):
    if output_path is None:
        output_path = input_path.rsplit(".", 1)[0] + "_filtered.jsonl"

    claims_path = input_path + ".claims"

    kept, removed = 0, 0
    error_ids = set()

    with open(input_path) as fin, open(output_path, "w") as fout:
        for line in fin:
            line = line.strip()
            if not line:
                continue
            data = json.loads(line)
            if "result" in data and isinstance(data["result"], dict) and "error" in data["result"]:
                removed += 1
                error_ids.add(data["id"])
            else:
                fout.write(line + "\n")
                kept += 1

    # Remove errored IDs from the claims file so they can be retried
    try:
        with open(claims_path) as f:
            claims = json.load(f)
        for image_id in error_ids:
            claims.pop(image_id, None)
        with open(claims_path, "w") as f:
            json.dump(claims, f)
        print(f"Removed {len(error_ids)} error IDs from claims file")
    except FileNotFoundError:
        print("No claims file found, nothing to clean")

    print(f"Kept: {kept}, Removed: {removed}")
    print(f"Output: {output_path}")

if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="Drop errored records from a first-pass results JSONL and un-claim their IDs "
                    "in <input>.claims so a re-run retries them.",
    )
    parser.add_argument("input", help="First-pass results (gemini_results.jsonl)")
    parser.add_argument("output", nargs="?", default=None,
                        help="Output JSONL (default: <input>_filtered.jsonl)")
    args = parser.parse_args()
    filter_errors(args.input, args.output)
