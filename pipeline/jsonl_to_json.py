import json
import argparse

def jsonl_to_json(jsonl_path, json_path):
    out = {}
    with open(jsonl_path) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            record = json.loads(line)
            out[record["id"]] = record["result"]
    with open(json_path, "w") as f:
        json.dump(out, f, indent=2)

if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="Convert first-pass JSONL ({id, result} per line) to a JSON dict {id: result}.",
    )
    parser.add_argument("input", help="Input JSONL (gemini_results.jsonl)")
    parser.add_argument("output", help="Output JSON (gemini_results.json)")
    args = parser.parse_args()
    jsonl_to_json(args.input, args.output)
