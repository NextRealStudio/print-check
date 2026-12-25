#!/usr/bin/env python3
"""Install the exact OrcaSlicer v2.5.4 A1 mini factory presets next to this script.

Use a local copy of resources/profiles/BBL or explicitly pass --download.
No slicer runs during this command. Existing installations are never replaced.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import stat
import sys

TARGET = Path(__file__).resolve().with_name("orca-presets")
SOURCE = "https://raw.githubusercontent.com/OrcaSlicer/OrcaSlicer/v2.5.4/resources/profiles/BBL/"
MAX_BYTES = 256 * 1024
MANIFEST = {
    "filament/Bambu PLA Basic @BBL A1M.json": "07cf2bebb0a4568bd1ad15f4e613b9edb0e07024081a9cbf1ab93317b67ebbe9",
    "filament/Bambu PLA Basic @base.json": "596726a8e36bf0c4f616e386335dfbdf05898e3234d64b8bafd26d2945451f85",
    "filament/fdm_filament_common.json": "8c7105b7d59a28f600c43a946f067b8b4d707b9711c0bf6b88e9166e48878548",
    "filament/fdm_filament_pla.json": "670d21ea6bdf1cd4b0a2bfddc743612ffd896cd6e5dbe767c25d2c4165c49a30",
    "machine/Bambu Lab A1 mini 0.4 nozzle template change_filament_gcode.json": "a8566261df81f8cd4b56c7cfdacbf341b9516bb07df6fd832a0a1d2723631c37",
    "machine/Bambu Lab A1 mini 0.4 nozzle template layer_change_gcode.json": "74cea5259e16d70a395668ad4b74649164e44ca9f6da29eed5dccc4adf75e208",
    "machine/Bambu Lab A1 mini 0.4 nozzle template machine_end_gcode.json": "390f32f934420b0ef508543a409f5c9fd9b4701cae9a35ea734e18c8dbf74879",
    "machine/Bambu Lab A1 mini 0.4 nozzle template machine_start_gcode.json": "c2a836c045d75706a54a55c3e005f4c339bd443076be1f3ca7af5d40bc58d656",
    "machine/Bambu Lab A1 mini 0.4 nozzle template time_lapse_gcode.json": "68faf2db22cbeb9da56fb65a9b05442973b8f4e85dadd1cd9d631d702c0ce7a7",
    "machine/Bambu Lab A1 mini 0.4 nozzle.json": "5073967857bfbdc3f7745c3d1dda0962386f313bea9fe187f6b011889d7a2a36",
    "machine/fdm_bbl_3dp_001_common.json": "982c81d5f93762970befc453bb99352b6dbeb4c8b88dd5ae271eb7fa416fe5b0",
    "machine/fdm_machine_common.json": "cee021d6dbf12c2bf0bc6e2394cb4f0fa37af78296930cc753498f7ad3341a4a",
    "process/0.20mm Standard @BBL A1M.json": "1686a1079a422374a84bbd79e8d21ded75a87474ee4c745c155de165e3d19d4e",
    "process/fdm_process_common.json": "25602054557e1fed37fd530e12914640c1ec33910f526dbc96deab4a016997d1",
    "process/fdm_process_single_0.20.json": "cdda8d56d67f62a0faa892cb6efc605ebb5c745bf742f6ead4daaeb6627c182a",
    "process/fdm_process_single_common.json": "05b38ac1318e465e817978b36da51754f928da0172738a20bb3a8d4a69eb4769"
}


def checked(relative, raw):
    if hashlib.sha256(raw).hexdigest() != MANIFEST[relative]:
        raise ValueError(f"Incorrect SHA-256 for OrcaSlicer v2.5.4 preset {relative}.")
    return raw


def local(directory, relative):
    file = directory / relative
    if directory.is_symlink() or file.parent.is_symlink():
        raise ValueError("Choose a factory preset directory without links.")
    attrs = file.lstat()
    if not stat.S_ISREG(attrs.st_mode) or attrs.st_nlink != 1 or not 0 < attrs.st_size <= MAX_BYTES:
        raise ValueError(f"Expected a regular factory preset file at {relative}.")
    with file.open("rb") as source:
        return checked(relative, source.read(MAX_BYTES + 1))


def verified_profiles():
    """Only parse verified bytes. Unlisted files never enter profile resolution."""
    return {name: json.loads(local(TARGET, name)) for name in MANIFEST}


def download(relative):
    # This path is reachable only from the explicit --download setup command.
    import http.client
    from urllib.parse import quote, urlsplit
    url = urlsplit(SOURCE + quote(relative))
    client = http.client.HTTPSConnection(url.hostname, timeout=30)
    try:
        client.request("GET", url.path, headers={"User-Agent": "Print-Check-Factory-Presets"})
        response = client.getresponse()
        if response.status != 200:  # no redirection to other URLs
            raise ValueError(f"GitHub returned HTTP {response.status} for {relative}.")
        return checked(relative, response.read(MAX_BYTES + 1))
    finally:
        client.close()


def install(source):
    if os.path.lexists(TARGET):
        raise ValueError("bin/orca-presets already exists. Use --verify or choose a fresh kit.")
    files = {name: local(source, name) if source is not None else download(name) for name in MANIFEST}
    TARGET.mkdir(mode=0o700)
    for folder in ("machine", "filament", "process"):
        (TARGET / folder).mkdir(mode=0o700)
    for name, data in files.items():
        with (TARGET / name).open("xb") as file:
            file.write(data)
    verified_profiles()


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("directory", nargs="?", type=Path, help="Local OrcaSlicer 2.5.4 resources/profiles/BBL")
    modes.add_argument("--download", action="store_true", help="Fetch the 16 factory JSONs from GitHub")
    modes.add_argument("--verify", action="store_true", help="Check all installed presets without network access")
    args = parser.parse_args()
    try:
        if args.verify:
            verified_profiles()
        else:
            install(args.directory)
    except Exception as exc:
        sys.exit(f"OrcaSlicer profile setup failed: {exc}")
    print(f"Verified {len(MANIFEST)} OrcaSlicer 2.5.4 A1 mini presets in bin/orca-presets.")


if __name__ == "__main__":
    os.umask(0o077)
    main()
