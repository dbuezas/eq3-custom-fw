#!/usr/bin/env python3
"""Collect what a GitHub Release of one firmware version holds: release.py <version> <folder>

    stm8-<version>.enc    the thermostat's image
    radio-<version>.bin   the radio's image
    firmware.json         the version's entry in the web page's catalogue: file names, SHA-256, and what each
                          chip reports once it runs the image. A program that updates thermostats reads this.
    notes.md              the version's section of CHANGELOG.md, the text of the release

It stops if the version is not in the catalogue, is one of eQ-3's own, has no changelog section, or if a file
does not have the catalogue's SHA-256.
"""
import hashlib
import json
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIRMWARE = ROOT / "webapp/public/firmware"
INSTALL = """**To install it:**
- **From 2.00 or later:** update from Home Assistant, with the latest version of [my eQ-3 integration](https://github.com/dbuezas/eq3btsmart), or from the [web page](https://dbuezas.github.io/eq3-custom-fw/).
- **From versions up to 1.48:** update from the [web page](https://dbuezas.github.io/eq3-custom-fw/).

Both ways update both chips. The files below are the same ones, for other programs.
"""


def main(version, out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    releases = json.loads((FIRMWARE / "catalogue.json").read_text())["releases"]
    entry = next((r for r in releases if r["version"] == version), None)
    if not entry or not entry["mod"]:
        sys.exit(f"{version} is not one of this project's versions in the catalogue")
    for chip in ("stm8", "radio"):
        file = FIRMWARE / entry[chip]["file"]
        if hashlib.sha256(file.read_bytes()).hexdigest() != entry[chip]["sha256"]:
            sys.exit(f"{file.name} does not have the SHA-256 in the catalogue")
        shutil.copy(file, out)
    (out / "firmware.json").write_text(json.dumps(entry, indent=2, ensure_ascii=False) + "\n")

    section = re.search(rf"^## {re.escape(version)}\b[^\n]*\n(.*?)(?=^## |^---$|\Z)",
                        (ROOT / "CHANGELOG.md").read_text(), re.M | re.S)
    if not section or not section[1].strip():
        sys.exit(f"CHANGELOG.md has no section for {version}")
    # GitHub keeps a line break inside a paragraph, and the changelog's lines are wrapped.
    notes = re.sub(r"(?<!\n)\n +(?=\S)", " ", section[1].strip())
    (out / "notes.md").write_text(INSTALL + "\n" + notes + "\n")
    print(f"{version}: " + ", ".join(sorted(p.name for p in out.iterdir())))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(*sys.argv[1:])
