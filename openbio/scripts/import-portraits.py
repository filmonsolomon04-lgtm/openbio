#!/usr/bin/env python3
"""Convert local OpenBio studio portraits into optimized 512x512 WebP assets.

Source files are read-only inputs and are never modified.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from PIL import Image, ImageOps

PORTRAIT_IDS = (
    "director",
    "sophie-reg",
    "jenny-md",
    "bob-biostats",
    "marcus-cmc",
    "hannah-clinpharm",
    "anders-nonclinical",
    "claire-writer",
    "nadia-qa",
    "victor-redteam",
)
SOURCE_EXTENSIONS = (".jpeg", ".jpg", ".png", ".webp")
SIZE = 512


def find_source(directory: Path, portrait_id: str) -> Path:
    for extension in SOURCE_EXTENSIONS:
        candidate = directory / f"{portrait_id}{extension}"
        if candidate.is_file():
            return candidate
    raise FileNotFoundError(f"Missing source portrait for {portrait_id} in {directory}")


def main() -> int:
    repo = Path(__file__).resolve().parents[2]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--source",
        type=Path,
        default=Path.home() / "Downloads" / "openbio-portraits",
        help="Read-only directory containing <id>.jpeg/.jpg/.png/.webp sources",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=repo / "packages" / "app" / "src" / "openbio" / "assets" / "portraits",
        help="Destination directory for <id>.webp files",
    )
    parser.add_argument("--force", action="store_true", help="Overwrite existing .webp outputs")
    args = parser.parse_args()

    source_dir = args.source.expanduser().resolve()
    output_dir = args.output.expanduser().resolve()
    if not source_dir.is_dir():
        print(f"ERROR: source directory not found: {source_dir}", file=sys.stderr)
        return 1

    existing = [output_dir / f"{portrait_id}.webp" for portrait_id in PORTRAIT_IDS if (output_dir / f"{portrait_id}.webp").exists()]
    if existing and not args.force:
        print("ERROR: refusing to overwrite existing portrait outputs without --force:", file=sys.stderr)
        for path in existing:
            print(f"  {path}", file=sys.stderr)
        return 1

    output_dir.mkdir(parents=True, exist_ok=True)
    total_bytes = 0
    for portrait_id in PORTRAIT_IDS:
        source = find_source(source_dir, portrait_id)
        output = output_dir / f"{portrait_id}.webp"
        with Image.open(source) as opened:
            image = ImageOps.exif_transpose(opened).convert("RGB")
            fitted = ImageOps.fit(
                image,
                (SIZE, SIZE),
                method=Image.Resampling.LANCZOS,
                centering=(0.5, 0.25),
            )
            fitted.save(output, format="WEBP", quality=85, method=6)
        with Image.open(output) as check:
            width, height = check.size
            fmt = check.format
        if (width, height) != (SIZE, SIZE) or fmt != "WEBP":
            print(f"ERROR: invalid output {output}: {fmt} {width}x{height}", file=sys.stderr)
            return 1
        size = output.stat().st_size
        total_bytes += size
        print(f"{portrait_id}.webp  {size / 1024:.1f} KB")

    print(f"TOTAL  {total_bytes / 1024:.1f} KB across {len(PORTRAIT_IDS)} portraits")
    if total_bytes >= 1024 * 1024:
        print("WARNING: total portrait payload is >= 1 MB", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
