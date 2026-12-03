import os
import json
import argparse
from tqdm import tqdm
from depth_lookup import DepthLookup

def remove_far_detections(detections, exr_dir, max_distance=9.84, image_width=8320, image_height=3328):

    depth_lookup = DepthLookup(exr_dir, image_width=image_width, image_height=image_height)
    
    new_detections = {}
    for key, anns in tqdm(detections.items()):
        new_labels = []
        if 'error' in anns:
            continue

        for ann in anns:
            xminyminxmaxymax_bbox = ann['location'][1], ann['location'][0], ann['location'][3], ann['location'][2] # convert from yminxmin to xminymin
            depth = depth_lookup.get_depth_at_bbox_centroid(key, xminyminxmaxymax_bbox)
            if depth is not None and depth <= max_distance:
                ann['distance_from_camera'] = depth
                new_labels.append(ann)
        new_detections[key] = new_labels
    return new_detections

def main():
    parser = argparse.ArgumentParser(description="Remove annotations that are far away and save them to new output")
    parser.add_argument("--detections", required=True, help="Path to full detections")
    parser.add_argument("--exr_dir", required=True, help="Directory of DA360 .exr depth maps")
    parser.add_argument("--output", default=None, help="Path to output dump")
    parser.add_argument("--max_distance", default=9.84, type=float,
                        help="Drop detections whose depth at the bbox centroid exceeds this "
                             "(relative DA360 depth units; default: 9.84). Detections with no depth value are also dropped.")
    parser.add_argument("--image_width", default=8320, type=int,
                        help="Image width assumed when mapping bbox pixels to depth-map pixels (default: 8320, "
                             "as used for our results). 6656 is the geometrically correct value for 360-degree "
                             "6656x3328 panoramas, but changes which detections pass --max_distance.")
    parser.add_argument("--image_height", default=3328, type=int,
                        help="Image height assumed for the same mapping (default: 3328)")
    args = parser.parse_args()

    with open(args.detections, 'r') as f:
        detections = json.load(f)
    
    new_detections = remove_far_detections(detections, args.exr_dir, args.max_distance,
                                           image_width=args.image_width, image_height=args.image_height)

    with open(args.output, 'w') as f:
        json.dump(new_detections, f, indent=4)

if __name__ == "__main__":
    main()