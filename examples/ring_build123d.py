"""Generate one calibration coupon in mm. Slice it upright without rescaling."""
import argparse
from pathlib import Path
from build123d import Align, Box, BuildPart, Cylinder, Locations, Mode, export_stl

def coupon(wall):
    bottom = (Align.CENTER, Align.CENTER, Align.MIN)
    with BuildPart() as part:
        Box(14, 14, 1.2, align=bottom)
        with Locations((0, 0, 1.2)):
            Cylinder(4, 2.4, align=bottom)
            Cylinder(4 - wall, 2.4, align=bottom, mode=Mode.SUBTRACT)
    return part.part

if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("output", type=Path)
    cli.add_argument("--wall", type=float, default=0.28)
    args = cli.parse_args()
    if args.output.suffix.lower() != ".stl" or args.output.exists() or args.output.is_symlink():
        cli.error("Choose an unused .stl path")
    if not 0.1 <= args.wall <= 1.5:
        cli.error("--wall must be between 0.1 and 1.5 mm")
    model = coupon(args.wall)
    if not model.is_valid or len(model.solids()) != 1:
        raise RuntimeError("The coupon must be one valid solid")
    if not export_stl(model, str(args.output), tolerance=0.005, angular_tolerance=0.08):
        raise RuntimeError("STL export failed")
