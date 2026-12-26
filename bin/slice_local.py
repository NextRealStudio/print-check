#!/usr/bin/env python3
"""Internal 0.5.0-beta.1 helper. Run from the local CLI with one private copy of a binary STL."""
import json
import math
import os
from pathlib import Path
import plistlib
import re
import runpy
import signal
import stat
import struct
import subprocess
import sys
import tempfile
from xml.etree import ElementTree as ET
import zipfile

APP = Path("/Applications/BambuStudio.app/Contents")
BINARY = APP / "MacOS/BambuStudio"
PRESETS = APP / "Resources/profiles/BBL"
ORCA = Path("/Applications/OrcaSlicer.app/Contents")
SANDBOX = "/usr/bin/sandbox-exec"
PRINTER = "Bambu Lab A1 mini 0.4 nozzle"
QUALITY = "0.20mm Standard @BBL A1M"
FILAMENT = "Bambu PLA Basic @BBL A1M"
PROFILES = {"classic": ("classic", "0"), "thin": ("classic", "1"), "arachne": ("arachne", "0")}
MAX_FACES = 50_000
MIB = 1024**2
MAX_PLATE = 64 * MIB
MAX_XML = 12 * MIB


class SliceError(Exception):
    pass


def require(valid, message):
    if not valid:
        raise SliceError(message)


def regular(path, limit):
    attrs = path.lstat()
    require(stat.S_ISREG(attrs.st_mode) and attrs.st_nlink == 1 and 0 < attrs.st_size <= limit,
            "Expected a regular file without links within the local slicer size limit.")


def validate_work(work):
    require(work.parent == Path("/private/tmp") and re.fullmatch(r"print-check-[A-Za-z0-9_-]+", work.name)
            and work.resolve(strict=True) == work, "Use a fresh private Print Check directory.")
    info = work.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
            "The work directory must be private and owned by the current user.")


def load_model(path):
    regular(path, 84 + 50 * MAX_FACES)
    data = path.read_bytes()
    count = struct.unpack_from("<I", data, 80)[0] if len(data) >= 84 else 0
    require(4 <= count <= MAX_FACES and len(data) == 84 + 50 * count,
            "Provide one binary STL with 4 to 50,000 triangles.")
    lo, hi = [math.inf] * 3, [-math.inf] * 3
    for face in struct.iter_unpack("<12fH", memoryview(data)[84:]):
        require(all(math.isfinite(x) for x in face[:12]) and all(abs(x) <= 100000 for x in face[3:12]),
                "STL contains invalid or unsupported coordinates.")
        for i in range(3):
            values = face[3+i:12:3]
            lo[i] = min(lo[i], *values)
            hi[i] = max(hi[i], *values)
    require(all(0 < high-low <= 180.0001 for low, high in zip(lo, hi)),
            "Model dimensions must fit the A1 mini volume in the supplied orientation.")
    return data


def orca_profiles():
    """Load verified factory presets once. This code never performs setup or downloads."""
    try:
        setup = Path(__file__).resolve().with_name("prepare_orca.py")
        require(not setup.is_symlink() and setup.is_file(), "Missing OrcaSlicer setup helper.")
        return runpy.run_path(str(setup))["verified_profiles"]()
    except (OSError, ValueError):
        raise SliceError("Missing or modified OrcaSlicer factory presets. Run bin/prepare_orca.py separately.")


def resolve(folder, name, stack=(), *, presets=None):
    """Flatten local Bambu settings or the verified OrcaSlicer factory snapshot."""
    require(isinstance(name, str) and name and name not in stack and len(stack) < 24
            and not any(c in name for c in "/\\*?[]"), "Unsupported factory preset reference.")
    if presets is None:
        path = PRESETS / folder / (name + ".json")
        if not path.exists():
            matches = list(PRESETS.rglob(name + ".json"))
            require(len(matches) == 1, "Cannot identify a required Bambu Studio factory preset.")
            path = matches[0]
        require(path.resolve(strict=True).is_relative_to(PRESETS.resolve(strict=True))
                and path.stat().st_size <= 4 * MIB, "Unsupported Bambu Studio factory preset.")
        data = json.loads(path.read_text(encoding="utf-8"))
    else:
        key = f"{folder}/{name}.json"
        require(key in presets, "Unrecognized OrcaSlicer preset reference.")
        data = presets[key].copy()
    lineage = (*stack, name)
    base = resolve(folder, data.pop("inherits"), lineage, presets=presets) if "inherits" in data else {}
    for entry in data.pop("include", []):
        included = resolve(folder, entry, lineage, presets=presets)
        for key, value in included.items():
            if key not in {"name", "type", "instantiation", "from", "version", "setting_id"}:
                base[key] = value
    return base | data


def xml(archive, name):
    info = archive.getinfo(name)
    require(0 < info.file_size <= MAX_XML, "Embedded 3MF model exceeds the XML size limit.")
    contents = archive.read(info).decode("utf-8")
    require("\0" not in contents and "<!DOCTYPE" not in contents and "<!ENTITY" not in contents,
            "Unsupported 3MF XML declaration.")
    return ET.fromstring(contents)


def translation(element):
    values = tuple(map(float, element.attrib["transform"].split()))
    require(len(values) == 12 and all(map(math.isfinite, values)) and
            values[:9] == (1, 0, 0, 0, 1, 0, 0, 0, 1), "Slicer rotated, scaled or mirrored the model.")
    return values[9:]


def triangle(points):
    return tuple(sorted(tuple(round(x, 4) for x in point) for point in points))


def verify_mesh(archive, source):
    """Match the original triangles after reversing Bambu's object recentering."""
    model = xml(archive, "3D/3dmodel.model")
    item, = model.findall(".//{*}item")
    obj, = model.findall(".//{*}object")
    component, = obj.findall(".//{*}component")
    require(item.get("printable") == "1" and item.attrib["objectid"] == obj.attrib["id"],
            "Unexpected build item.")
    translation(item)
    offset = translation(component)
    path = component.attrib["{http://schemas.microsoft.com/3dmanufacturing/production/2015/06}path"]
    require(re.fullmatch(r"/3D/Objects/[^/\\]+\.model", path), "Missing embedded source mesh.")
    mesh = xml(archive, path[1:])
    part, = mesh.findall(".//{*}object")
    require(model.get("unit") == mesh.get("unit") == "millimeter"
            and part.attrib["id"] == component.attrib["objectid"], "Unexpected source mesh or unit.")
    count = (len(source) - 84) // 50
    vertices = part.findall(".//{*}vertex")
    faces = part.findall(".//{*}triangle")
    require(len(faces) == count and 0 < len(vertices) <= 3 * count, "Changed triangle count.")
    points = [tuple(float(v.attrib[k]) + t for k, t in zip("xyz", offset)) for v in vertices]
    embedded = []
    for face in faces:
        indices = tuple(int(face.attrib[k]) for k in ("v1", "v2", "v3"))
        require(all(0 <= i < len(points) for i in indices), "Invalid mesh index.")
        embedded.append(triangle(points[i] for i in indices))
    original = sorted(triangle(record[i:i+3] for i in (3, 6, 9))
                      for record in struct.iter_unpack("<12fH", memoryview(source)[84:]))
    require(sorted(embedded) == original, "The sliced mesh differs from the original STL.")


def verify_plate(path, source, profile, slicer="bambu"):
    regular(path, MAX_PLATE)
    with zipfile.ZipFile(path) as archive:
        names = archive.namelist()
        require(len(names) <= 4096 and len(names) == len(set(names)) and
                [n for n in names if n.lower().endswith(".gcode")] == ["Metadata/plate_1.gcode"],
                "Expected one sliced plate.")
        verify_mesh(archive, source)
        info = archive.getinfo("Metadata/plate_1.gcode")
        require(0 < info.file_size <= MAX_PLATE, "Uncompressed G-code exceeds 64 MiB.")
        with archive.open(info) as handle:
            first = handle.read(2 * MIB)
            while handle.read(MIB):
                pass  # Complete the ZIP checksum check without retaining the whole job.
        header, start, rest = first.partition(b"; CONFIG_BLOCK_START")
        config, end, _ = rest.partition(b"; CONFIG_BLOCK_END")
        pattern = (rb"^; generated by (OrcaSlicer 2\.5\.4) on " if slicer == "orca"
                   else rb"^; (BambuStudio [0-9.]{3,30})\r?$")
        version = re.search(pattern, header, re.MULTILINE)
        require(start and end and version, "Cannot verify the requested slicer header.")
        lines = config.decode("utf-8").splitlines()
        wall, thin = PROFILES[profile]
        expected = {"printer_model": "Bambu Lab A1 mini", "printer_settings_id": PRINTER,
                    "filament_settings_id": '"' + FILAMENT + '"', "filament_type": "PLA",
                    "print_settings_id": QUALITY, "nozzle_diameter": "0.4", "layer_height": "0.2",
                    "initial_layer_print_height": "0.2", "wall_generator": wall, "detect_thin_wall": thin}
        for key, value in expected.items():
            marker = "; " + key + " = "
            require([line for line in lines if line.startswith(marker)] == [marker + value],
                    "Slicer did not confirm the requested " + key + ".")
        return version.group(1).decode("ascii")


def invoke(stage, plate, profile, slicer="bambu"):
    presets = orca_profiles() if slicer == "orca" else None
    machine = resolve("machine", PRINTER, presets=presets)
    process = resolve("process", QUALITY, presets=presets)
    filament = resolve("filament", FILAMENT, presets=presets)
    require(machine.get("machine_start_gcode") and machine.get("machine_end_gcode"),
            "Missing factory printer start or end settings.")
    process["wall_generator"], process["detect_thin_wall"] = PROFILES[profile]
    for name, data in [("machine", machine), ("process", process), ("filament", filament)]:
        (stage / (name + ".json")).write_text(json.dumps(data), encoding="utf-8")
    (stage / "settings").mkdir()
    env = {key: str(stage) for key in ("HOME", "CFFIXED_USER_HOME", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME")}
    env.update(PATH="/usr/bin:/bin:/usr/sbin:/sbin", LANG="en_US.UTF-8", DO_NOT_TRACK="1")
    policy = ('(version 1)(allow default)(deny network*)(deny file-read* (subpath "/Users") (subpath "/Volumes"))'
              f'(deny file-write*)(allow file-write* (subpath "{stage}") (literal "/dev/null"))')
    if slicer == "orca":
        binary = ORCA / "MacOS/OrcaSlicer"
        placement = ["--orient=0", "--allow-rotations=0", "--align-to-y-axis=0", "--arrange=1"]
    else:
        binary = BINARY
        placement = ["--orient", "0", "--arrange", "1"]
    command = [SANDBOX, "-p", policy, binary, "--datadir", stage / "settings",
               "--load-settings", f"{stage}/machine.json;{stage}/process.json",
               "--load-filaments", stage / "filament.json", *placement,
               "--slice", "0", "--outputdir", stage, "--export-3mf", plate.name, stage / "part.stl"]
    with subprocess.Popen(command, cwd=stage, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, start_new_session=True) as child:
        try:
            code = child.wait(timeout=75)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            raise SliceError("The slicer exceeded the 75 second limit.")
    require(code == 0 and plate.is_file(), "Local slicing failed. Check the slicer and model placement.")


def main(work, profile, slicer="bambu"):
    require(slicer in ("bambu", "orca"), "Choose bambu or orca.")
    require(sys.platform == "darwin" and os.access(SANDBOX, os.X_OK),
            "Local reslicing requires sandbox-exec on macOS.")
    if slicer == "orca":
        binary = ORCA / "MacOS/OrcaSlicer"
        require(binary.is_file() and binary.resolve() == binary and os.access(binary, os.X_OK),
                "Install OrcaSlicer 2.5.4 in /Applications.")
        with (ORCA / "Info.plist").open("rb") as file:
            bundle = plistlib.load(file)
        require(bundle.get("CFBundleShortVersionString") == "2.5.4" and
                bundle.get("CFBundleIdentifier") == "com.orcaslicer.OrcaSlicer",
                "Local OrcaSlicer trials require OrcaSlicer 2.5.4.")
    else:
        require(BINARY.is_file(), "Install Bambu Studio in /Applications.")
    require(profile in PROFILES, "Choose classic, thin or arachne.")
    validate_work(work)
    target = work / (profile + ".gcode.3mf")
    require(not os.path.lexists(target), "The requested output already exists.")
    data = load_model(work / "part.stl")
    with tempfile.TemporaryDirectory(prefix="stage-", dir=work) as private:
        stage = Path(private)
        (stage / "part.stl").write_bytes(data)
        plate = stage / "result.gcode.3mf"
        invoke(stage, plate, profile, slicer)
        version = verify_plate(plate, data, profile, slicer)
        # A same-volume hard link publishes only a verified file and never replaces an existing path.
        os.link(plate, target, follow_symlinks=False)
        plate.unlink()
    return {"ok": True, "profile": profile, "generator": version}


if __name__ == "__main__":
    os.umask(0o077)
    try:
        require(len(sys.argv) in (3, 4), "Usage: slice_local.py PRIVATE_WORK_DIR PROFILE [bambu|orca]")
        result = main(Path(sys.argv[1]), *sys.argv[2:])
    except SliceError as error:
        result = {"ok": False, "error": str(error)}
    except Exception:
        result = {"ok": False, "error": "Could not read the input, factory presets or verified single-plate output."}
    print(json.dumps(result))
    sys.exit(0 if result["ok"] else 2)
