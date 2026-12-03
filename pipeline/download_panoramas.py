"""
Step 1: sample points along the road network inside a bounding box and download
Google Street View panoramas for them (via SVIProcessor).

Outputs go to <output-dir>/<name>/: the sample points (Parquet + CSV) and, under
gsv/, the downloaded images and their metadata.

Usage (the Seattle-north box from our run):
    python download_panoramas.py \\
        --name seattle_north \\
        --topleft 47.68753563770585 -122.41332145546097 \\
        --botright 47.64652324857117 -122.26316480779631 \\
        --output-dir data/

The remaining flags default to the settings we used.
"""
import argparse

from dotenv import load_dotenv
from SVIProcessor.SVICrawler import SVICrawler
from SVIProcessor.GoogleStreetView import GoogleStreetView


def parse_args():
    parser = argparse.ArgumentParser(
        description="Sample road-network points in a bounding box and download Street View panoramas.",
    )
    parser.add_argument("--name", required=True,
                        help="Region name; outputs go to <output-dir>/<name>/")
    parser.add_argument("--topleft", required=True, type=float, nargs=2, metavar=("LAT", "LON"),
                        help="Top-left corner of the bounding box")
    parser.add_argument("--botright", required=True, type=float, nargs=2, metavar=("LAT", "LON"),
                        help="Bottom-right corner of the bounding box")
    parser.add_argument("--output-dir", required=True,
                        help="Working directory that holds one folder per region")
    parser.add_argument("--interval-meters", type=float, default=30,
                        help="Spacing of sample points along roads (default: 30)")
    parser.add_argument("--min-spacing-meters", type=float, default=10,
                        help="Minimum distance between sample points (default: 10)")
    parser.add_argument("--network-type", default="drive",
                        help="OSMnx network type to sample along (default: drive)")
    parser.add_argument("--include-intersections", action="store_true",
                        help="Also add sample points at intersections (default: off)")
    parser.add_argument("--batch-size", type=int, default=20,
                        help="Download batch size (default: 20)")
    parser.add_argument("--downsample-factor", type=int, default=2,
                        help="Downsample factor for downloaded panoramas (default: 2)")
    return parser.parse_args()


def main():
    args = parse_args()
    load_dotenv()

    crawler = SVICrawler(args.name, args.output_dir, tuple(args.topleft), tuple(args.botright))

    # Generate sample points
    crawler.generate_sample_points_across_area(
        interval_meters=args.interval_meters,
        include_intersections=args.include_intersections,
        network_type=args.network_type,
        min_spacing_meters=args.min_spacing_meters,
    )
    crawler.save_dataframe('sample_points', format='parquet')
    crawler.save_dataframe('sample_points', format='csv')
    print(f'{args.name}: {len(crawler.sample_points_df)} sample points')

    # Download images (Google Street View only)
    gsv_service = GoogleStreetView(name='gsv', verbose=False)
    print(f'{args.name}: gsv')
    crawler.download_images_within_region(gsv_service, batch_size=args.batch_size,
                                          downsample_factor=args.downsample_factor)


if __name__ == '__main__':
    main()
