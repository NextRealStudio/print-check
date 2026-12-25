"""Run with python3 -I -B test/slice_local_test.py. The optional CLI trial stays offline."""
import importlib.util
import json
import math
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "bin/slice_local.py"
EX = ROOT / "public/example"
MODEL = (EX / "sample.stl").read_bytes()
SPEC = importlib.util.spec_from_file_location("slice_local", SCRIPT)
local = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(local)
PREP_SPEC = importlib.util.spec_from_file_location("prepare_orca", ROOT / "bin/prepare_orca.py")
setup = importlib.util.module_from_spec(PREP_SPEC)
PREP_SPEC.loader.exec_module(setup)


class SliceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)

    def test_reference_profiles(self):
        for profile in local.PROFILES:
            plate = EX / (profile + ".gcode.3mf")
            self.assertTrue(local.verify_plate(plate, MODEL, profile).startswith("BambuStudio "))

    def test_explicit_slicer_and_version(self):
        with self.assertRaisesRegex(local.SliceError, "Choose bambu or orca"):
            local.main(self.directory, "classic", "/tmp/other-slicer")
        with self.assertRaisesRegex(local.SliceError, "slicer header"):
            local.verify_plate(EX / "classic.gcode.3mf", MODEL, "classic", "orca")
        with self.assertRaisesRegex(local.SliceError, "OrcaSlicer preset reference"):
            local.resolve("machine", local.PRINTER, presets={})

    def test_modified_orca_preset_does_not_install(self):
        self.assertEqual(len(setup.MANIFEST), 16)
        source = self.directory / "factory"
        target = self.directory / "out"
        changed = source / next(iter(setup.MANIFEST))
        changed.parent.mkdir(parents=True)
        changed.write_text("{}")
        with patch.object(setup, "TARGET", target), patch.object(setup, "download") as fetch:
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                setup.install(source)
            self.assertFalse(target.exists())
            target.mkdir()
            with self.assertRaisesRegex(ValueError, "already exists"):
                setup.install(source)
            fetch.assert_not_called()

    @unittest.skipUnless(os.environ.get("PRINT_CHECK_TEST_ORCA") == "1", "Requires prepared factory presets")
    def test_installed_orca_profiles(self):
        source = setup.TARGET
        target = self.directory / "installed"
        with patch.object(setup, "TARGET", target), patch.object(setup, "download") as fetch:
            setup.install(source)
            profiles = setup.verified_profiles()
            self.assertEqual(len(profiles), 16)
            machine = local.resolve("machine", local.PRINTER, presets=profiles)
            self.assertTrue(machine["machine_start_gcode"] and machine["machine_end_gcode"])
            with self.assertRaisesRegex(ValueError, "already exists"):
                setup.install(source)
            changed = target / next(iter(setup.MANIFEST))
            changed.write_bytes(changed.read_bytes() + b"\n")
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                setup.verified_profiles()
            fetch.assert_not_called()

    def test_mismatch_and_changed_mesh(self):
        plate = EX / "classic.gcode.3mf"
        with self.assertRaisesRegex(local.SliceError, "detect_thin_wall"):
            local.verify_plate(plate, MODEL, "thin")
        altered = bytearray(MODEL)
        struct.pack_into("<f", altered, 96, 7.372)
        with self.assertRaisesRegex(local.SliceError, "differs"):
            local.verify_plate(plate, altered, "classic")

    def test_identity_rotation_and_one_plate(self):
        for mode in ("rotation", "another_plate"):
            plate = self.directory / (mode + ".3mf")
            with zipfile.ZipFile(EX / "classic.gcode.3mf") as source, zipfile.ZipFile(plate, "w") as out:
                for name in source.namelist():
                    data = source.read(name)
                    if mode == "rotation" and name == "3D/3dmodel.model":
                        data = data.replace(b'transform="1 0 0 0 1 0', b'transform="0 1 0 -1 0 0')
                    out.writestr(name, data)
                if mode == "another_plate":
                    out.writestr("Metadata/plate_2.gcode", b"second plate")
            with self.assertRaises(local.SliceError):
                local.verify_plate(plate, MODEL, "classic")

    def test_stl_validation(self):
        path = self.directory / "part.stl"
        path.write_bytes(MODEL)
        self.assertEqual(MODEL, local.load_model(path))
        altered = bytearray(MODEL)
        struct.pack_into("<f", altered, 96, math.nan)
        for data in (b"solid sample", MODEL[:-1], altered):
            path.write_bytes(data)
            with self.assertRaises(local.SliceError):
                local.load_model(path)
        path.write_bytes(MODEL)
        link = self.directory / "alias.stl"
        link.symlink_to(path)
        with self.assertRaises(local.SliceError):
            local.load_model(link)
        link.unlink()
        os.link(path, link)
        with self.assertRaises(local.SliceError):
            local.load_model(path)

    @unittest.skipUnless(sys.platform == "darwin", "macOS work directory")
    def test_closed_output_and_input_scope(self):
        with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="print-check-") as name:
            work = Path(name)
            local.validate_work(work)
            (work / "part.stl").write_bytes(MODEL)
            with patch.object(local, "invoke", side_effect=AssertionError("Must not start slicer")):
                for invalid in ("../classic", "custom", "thin "):
                    with self.assertRaises(local.SliceError):
                        local.main(work, invalid)
                target = work / "classic.gcode.3mf"
                target.write_bytes(b"keep")
                with self.assertRaises(local.SliceError):
                    local.main(work, "classic")
                self.assertEqual(target.read_bytes(), b"keep")
                target.unlink()
                target.symlink_to("missing")
                with self.assertRaises(local.SliceError):
                    local.main(work, "classic")
            link = work / "other"
            link.symlink_to(work)
            with self.assertRaises(local.SliceError):
                local.validate_work(link)
            work.chmod(0o755)
            with self.assertRaises(local.SliceError):
                local.validate_work(work)

    @unittest.skipUnless(os.environ.get("PRINT_CHECK_TEST_BAMBU") == "1" and sys.platform == "darwin",
                         "Set PRINT_CHECK_TEST_BAMBU=1 on macOS with Bambu Studio installed")
    def test_real_slices(self):
        self.check_slices("bambu")

    @unittest.skipUnless(os.environ.get("PRINT_CHECK_TEST_ORCA") == "1" and sys.platform == "darwin",
                         "Requires OrcaSlicer 2.5.4 and prepared factory presets on macOS")
    def test_real_orca_slices(self):
        self.check_slices("orca")

    def check_slices(self, slicer):
        for model in (MODEL, (EX / "ring/collar.stl").read_bytes()):
            with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="print-check-") as name:
                source = Path(name) / "part.stl"
                source.write_bytes(model)
                for profile in local.PROFILES:
                    args = [sys.executable, "-I", "-B", SCRIPT, name, profile]
                    result = subprocess.run(args + (["orca"] if slicer == "orca" else []),
                                            capture_output=True, timeout=95, check=False)
                    self.assertEqual(result.returncode, 0, result.stdout)
                    report = json.loads(result.stdout)
                    self.assertTrue(report["ok"])
                    self.assertEqual(report["profile"], profile)
                    self.assertEqual(source.read_bytes(), model)
                    plate = Path(name) / (profile + ".gcode.3mf")
                    self.assertEqual(local.verify_plate(plate, model, profile, slicer), report["generator"])
                    if slicer == "orca":
                        self.assertEqual(report["generator"], "OrcaSlicer 2.5.4")
                self.assertEqual(len(list(Path(name).iterdir())), 4)


if __name__ == "__main__":
    unittest.main()
