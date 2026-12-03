import json
import csv
import sys
import argparse

def enrich_json_with_csv(json_path, csv_path, output_path):
    # Load JSON
    with open(json_path, 'r') as f:
        data = json.load(f)

    # Load CSV into a lookup dict keyed by image_id
    lookup = {}
    with open(csv_path, 'r') as f:
        reader = csv.DictReader(f)
        for row in reader:
            lookup[row['image_id']] = row

    # Build enriched output
    float_fields = ['lat', 'lon', 'heading', 'pitch']
    string_fields = ['timestamp']
    enriched = {}

    for key, detections in data.items():
        csv_row = lookup.get(key)
        if csv_row:
            meta = {field: float(csv_row[field]) for field in float_fields}
            for field in string_fields:
                meta[field] = csv_row[field]
            enriched[key] = {
                "metadata": meta,
                "detections": detections
            }
        else:
            enriched[key] = {
                "metadata": None,
                "detections": detections
            }

    with open(output_path, 'w') as f:
        json.dump(enriched, f, indent=2)

    print(f"Written to {output_path} ({len(enriched)} entries)")

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Enrich a JSON detection file with metadata from a CSV.')
    parser.add_argument('--json', required=True, help='Path to the input JSON file')
    parser.add_argument('--csv', required=True, help='Path to the CSV file with metadata')
    parser.add_argument('--output', default='output.json', help='Path to the output JSON file (default: output.json)')
    args = parser.parse_args()

    enrich_json_with_csv(args.json, args.csv, args.output)