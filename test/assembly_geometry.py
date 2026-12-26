"""Synthetic solids only. Run with the assembly venv: python -I -B test/assembly_geometry.py."""
import copy
import hashlib
import importlib.util
import json
import math
from pathlib import Path
import random
import tempfile
import unittest

import manifold3d as md

WORKER = Path(__file__).resolve().parents[1] / "bin/assembly.py"
SPEC = importlib.util.spec_from_file_location("assembly", WORKER)
assembly = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(assembly)


def block(size, center=(0, 0, 0)):
    return md.Manifold.cube(size, center=True).translate(center)


class Motion(unittest.TestCase):
    def test_hinge_hits_only_at_midpoint_about_offset_pivot(self):
        fixed = block([1, 1, 1], [3, 9, 0])
        moving = block([1, 1, 1], [7, 5, 0])
        poses = assembly.path_samples(dict(type="hinge", pivotMm=[3, 5, 0], axis=[0, 0, 2],
                                           fromDeg=180, intervals=4))
        report = assembly.evaluate(fixed, moving, poses, 0, 6)
        self.assertEqual(report["reason"], "interference")
        self.assertEqual(report["samples"], 5)
        self.assertEqual(report["positiveSamples"], 1)
        self.assertEqual(report["maxOverlapAt"], dict(index=2, angleDeg=90))
        self.assertAlmostEqual(report["maxOverlapMm3"], 1)
        self.assertEqual(report["endOverlapMm3"], 0)
        self.assertEqual(report["endOverlapBoxesMm"], [])

    def test_linear_crossing_clear_at_both_ends(self):
        poses = assembly.path_samples(dict(type="linear", fromMm=[-4, 0, 0], intervals=4))
        report = assembly.evaluate(block([1, 1, 1]), block([1, 1, 1], [2, 0, 0]), poses, 0, 1)
        self.assertEqual(report["positiveSamples"], 1)
        self.assertEqual(report["firstIssue"]["offsetMm"], [-2, 0, 0])
        self.assertAlmostEqual(report["endGapMm"], 1)
        self.assertEqual(report["endOverlapMm3"], 0)
        self.assertEqual(report["status"], "issues")

    def test_nearest_distance_in_large_hole_and_distant_endpoint(self):
        # Bounding boxes overlap, but the surfaces are 5 mm apart. A capped
        # search at 1 mm would incorrectly accept this joint.
        plate = block([20, 20, 4]) - block([12, 12, 6])
        poses = assembly.path_samples({"type": "static"})
        report = assembly.evaluate(plate, block([2, 2, 2]), poses, 0.1, 1.5)
        self.assertAlmostEqual(report["endGapMm"], 5)
        self.assertEqual(report["reason"], "end_too_far")
        self.assertEqual(report["status"], "issues")

    def test_touch_is_only_acceptable_if_zero_clearance_allowed(self):
        fixed = block([2, 2, 2])
        moving = fixed.translate([2, 0, 0])
        poses = assembly.path_samples({"type": "static"})
        self.assertEqual(assembly.evaluate(fixed, moving, poses, 0, 0)["status"], "clear")
        report = assembly.evaluate(fixed, moving, poses, 0.1, 0.5)
        self.assertEqual(report["reason"], "insufficient_gap")
        self.assertEqual(report["positiveSamples"], 0)

    def test_placement_roundtrip_on_asymmetric_part(self):
        solid = block([2, 5, 9], [1, 2, 3])
        part = (None, solid, assembly.vector([12, -48, 65]), assembly.vector([11, -7, 3]))
        recovered = assembly.unplace(part, assembly.place(part, solid))
        self.assertLess(assembly.volume(recovered-solid) + assembly.volume(solid-recovered), assembly.EPS)

    def test_mirrored_top_chamfer_removes_two_triangular_prisms(self):
        original = block([4, 6, 8])
        recipe = assembly.edit_recipe(dict(part="fixed", feature="top_chamfer_x",
                                           steps=2, increaseByMm=1, maxRemovalPct=8), [(None, original)])
        cut = recipe[6](1)
        self.assertAlmostEqual(original.volume() - cut.volume(), 2 * 4 * (1 * 1 / 2))
        for side in (-1, 1):
            for z, remains in ((3.8, False), (-3.8, True)):
                corner = block([0.1, 0.1, 0.1], [0, side * 2.8, z])
                self.assertAlmostEqual((cut ^ corner).volume(), corner.volume() if remains else 0)

    def test_reject_invalid_trajectories(self):
        linear = dict(type="linear", fromMm=[2, 0, 0], intervals=4)
        hinge = dict(type="hinge", pivotMm=[1, 2, 3], axis=[0, 1, 0], fromDeg=90, intervals=4)
        for invalid in [dict(type="static", intervals=2), dict(type="script", intervals=1),
                        dict(linear, fromMm=[0, 0, 0]), dict(linear, fromMm=[1, 2]),
                        dict(linear, fromMm=[1, float("nan"), 2]), dict(hinge, axis=[0, 0, 0]),
                        dict(hinge, fromDeg=0), dict(hinge, fromDeg=361),
                        *(dict(linear, intervals=n) for n in (0, 181, 2.5, True))]:
            with self.subTest(motion=invalid), self.assertRaises(assembly.Invalid):
                assembly.path_samples(invalid)


class BetweenPoses(unittest.TestCase):
    def slide(self,offset=0,budget=8):
        opts = dict(type="linear",fromMm=[-16,0,0],intervals=4)
        if budget is not None:
            opts["maxExtraSamples"]=budget
        samples=assembly.path_samples(opts)
        tip=block([.4,1,1],[8,0,0])
        rib=block([.4,1,1],[1,offset,0])
        return assembly.evaluate(rib,tip,samples,.2,7)

    def test_second_midpoint_catches_thin_rib(self):
        coarse=self.slide(budget=None)
        self.assertEqual(coarse["status"],"clear")
        self.assertAlmostEqual(coarse["minGapMm"],.6)
        report=self.slide()
        self.assertEqual(report["status"],"issues")
        self.assertEqual(report["reason"],"interference")
        self.assertEqual(report["coverage"]["extraSamples"],2)
        self.assertEqual(report["samples"],7)
        self.assertEqual(report["endOverlapMm3"],0)
        self.assertAlmostEqual(report["endGapMm"],6.6)
        self.assertAlmostEqual(report["maxOverlapMm3"],.4)
        self.assertEqual(report["firstIssue"]["offsetMm"],[-7,0,0])

    def test_inadequate_gap_without_collision(self):
        result=self.slide(offset=1.05)
        self.assertEqual(result["reason"],"insufficient_gap")
        self.assertAlmostEqual(result["minGapMm"],.05)
        self.assertEqual(result["positiveSamples"],0)

    def test_parallel_translation_swept_hull(self):
        result=self.slide(offset=1.35)
        self.assertEqual(result["status"],"clear")
        self.assertEqual(result["coverage"]["method"],"swept_hull")
        self.assertAlmostEqual(result["coverage"]["lowerBoundMm"],.35,places=6)
        self.assertEqual(result["coverage"]["extraSamples"],0)

    def test_hollow_slider_hull_contact_does_not_imply_collision(self):
        fixed=block([.5,.5,.5])
        tube=(block([5,4,4])-block([7,2,2])).translate([1.2,0,0])
        poses=assembly.path_samples(dict(type="linear",fromMm=[-2.4,0,0],
                                         intervals=1,maxExtraSamples=3))
        report=assembly.evaluate(fixed,tube,poses,.2,1)
        self.assertEqual(report["status"],"clear")
        self.assertEqual(report["coverage"]["method"],"endpoint_distances")
        self.assertEqual(report["coverage"]["extraSamples"],3)
        self.assertAlmostEqual(report["coverage"]["lowerBoundMm"],.45,places=6)

    def test_budget_and_contact_can_leave_path_unknown(self):
        report=self.slide(budget=1)
        self.assertEqual(report["status"],"unknown")
        self.assertEqual(report["coverage"]["exampleIntervalMm"],[[-8,0,0],[-6,0,0]])
        self.assertEqual(report["coverage"]["unresolvedIntervals"],1)
        fixed=block([6,1,1])
        slider=block([1,1,1],[1,1,0])
        poses=assembly.path_samples(dict(type="linear",fromMm=[-2,0,0],
                                         intervals=1,maxExtraSamples=4))
        self.assertEqual(assembly.evaluate(fixed,slider,poses,0,0)["status"],"unknown")

    def test_invalid_budget_or_nonlinear_request(self):
        linear=dict(type="linear",fromMm=[1,0,0],intervals=1)
        for invalid in [dict(type="hinge",pivotMm=[0,0,0],axis=[1,0,0],fromDeg=45,
                             intervals=1,maxExtraSamples=3),dict(type="static",maxExtraSamples=10),
                        *(dict(linear,maxExtraSamples=v) for v in (0,-1,None,True,1.5,257))]:
            with self.subTest(motion=invalid), self.assertRaises(assembly.Invalid):
                assembly.path_samples(invalid)

    def test_distance_bounds_against_independent_box_sweeps(self):
        rng=random.Random(631)
        clear_cases=0
        # A translating box swept along X occupies one longer box. Its
        # distance from a second box follows directly from their three spans.
        moving=block([.4,1,1],[8,0,0])
        for _ in range(60):
            x,y,z=rng.uniform(-10,10),rng.uniform(-1.6,1.6),rng.uniform(-1.6,1.6)
            exact=math.hypot(max(0,abs(x)-8.4),max(0,abs(y)-1),max(0,abs(z)-1))
            samples=assembly.path_samples(dict(type="linear",fromMm=[-16,0,0],
                                               intervals=rng.randint(1,6),maxExtraSamples=16))
            observed=assembly.evaluate(block([.4,1,1],[x,y,z]),moving,samples,.2,25)
            with self.subTest(position=[x,y,z],expected=exact):
                if exact<.2:
                    self.assertNotEqual(observed["status"],"clear")
                else:
                    clear_cases+=1
                    self.assertEqual(observed["status"],"clear")
                    self.assertLessEqual(observed["coverage"]["lowerBoundMm"],exact+assembly.DIST)
        self.assertTrue(10<clear_cases<50)


class Joint(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.file = self.root / "joint.json"
        plate = block([20, 20, 4]) - block([10, 12, 6])
        self.spec = dict(version=1, units="mm", fixed=self.save("plate.stl", plate),
                         moving=self.save("key.stl", block([10.2, 10, 4])),
                         motion=dict(type="linear", fromMm=[0, 0, 5], intervals=5),
                         minGapMm=0.2, maxEndGapMm=0.35,
                         edit=dict(part="fixed", feature="slot", axis="x", centerMm=[0, 0, 0],
                                   sizeMm=[10, 12, 6], increaseByMm=0.1, steps=8, maxRemovalPct=5),
                         coupon=dict(marginMm=[2, 2, 2]))

    def save(self, name, solid):
        data, _ = assembly.encode(solid)
        (self.root / name).write_bytes(data)
        return dict(stl=name, sha256=hashlib.sha256(data).hexdigest(), translateMm=[0, 0, 0])

    def check(self, spec, export=False):
        self.file.write_text(json.dumps(spec))
        result = assembly.run(self.root, self.file.name, export)
        self.assertIs(result["printAuthorized"], False)
        self.assertEqual(result["physicalFit"], "not_tested")
        return result

    def test_first_passing_slot_obeys_total_width_and_side_gap(self):
        report = self.check(self.spec)
        self.assertEqual(report["status"], "issues")
        self.assertAlmostEqual(report["baseline"]["endOverlapMm3"], 8, places=4)
        self.assertEqual(len(report["baseline"]["endOverlapBoxesMm"]), 2)
        self.assertEqual([x["valueMm"] for x in report["attempts"]], [10.1, 10.2, 10.3, 10.4, 10.5, 10.6])
        self.assertEqual(report["attempts"][-2]["reason"], "insufficient_gap")
        self.assertAlmostEqual(report["attempts"][-2]["gapMm"], 0.15, places=5)
        proposal = report["proposal"]
        self.assertEqual(proposal["parameter"], "slotWidthMm")
        self.assertAlmostEqual(proposal["toMm"], 10.2 + 2 * 0.2)
        self.assertAlmostEqual(proposal["recheck"]["minGapMm"], 0.2, places=5)
        self.assertEqual(proposal["recheck"]["status"], "clear")
        self.assertLess(report["coupon"]["fixedFraction"], 1)
        self.assertLessEqual(report["coupon"]["differenceMm3"], assembly.EPS)

    def test_sufficient_initial_clearance_skips_repair(self):
        self.spec["moving"] = self.save("key.stl", block([9.5, 10, 4]))
        result = self.check(self.spec, export=True)
        self.assertEqual(result["status"], "clear")
        self.assertAlmostEqual(result["baseline"]["minGapMm"], 0.25)
        self.assertNotIn("attempts", result)
        self.assertNotIn("candidate.scad", result["files"])
        self.assertIn("test.json", result["files"])

    def test_candidate_crop_and_reopened_files_share_adaptive_guard(self):
        self.spec["motion"]["maxExtraSamples"]=12
        result=self.check(self.spec,export=True)
        self.assertEqual(result["baseline"]["coverage"]["outcome"],"sample_failed")
        for label,filename in (("proposal","recheck.json"),("coupon","test.json")):
            recheck=result[label]["recheck"]
            self.assertEqual(recheck["coverage"]["outcome"],"bounded")
            reopened=assembly.run(self.root,result["files"][filename],False)
            self.assertEqual(reopened["baseline"],recheck)

    def test_unresolved_baseline_blocks_changes_and_export(self):
        # A sleeve surrounds a post. The motion is along the axis of the hole.
        # The coarse poses clear, but the gap alone cannot bound the full path.
        self.spec["fixed"]=self.save("plate.stl",block([.5,.5,.5]))
        sleeve=(block([5,4,4])-block([7,2,2])).translate([1.2,0,0])
        self.spec["moving"]=self.save("key.stl",sleeve)
        self.spec["motion"]=dict(type="linear",fromMm=[-2.4,0,0],intervals=1,maxExtraSamples=1)
        self.spec["maxEndGapMm"]=1
        self.spec["edit"]=dict(part="moving",feature="top_chamfer_x",steps=1,
                               increaseByMm=.1,maxRemovalPct=1)
        result=self.check(self.spec,export=True)
        self.assertEqual(result["status"],"unknown")
        self.assertNotIn("attempts",result)
        self.assertNotIn("coupon",result)
        self.assertEqual(result["files"],{})
        self.assertFalse(any(self.root.glob("fit-*")))

    def test_no_export_if_no_solution_or_material_limit_exceeded(self):
        for control, reason in [({"steps": 5}, "insufficient_gap"), ({"maxRemovalPct": 1}, "removal_limit")]:
            with self.subTest(control=control):
                spec = dict(self.spec, edit=dict(self.spec["edit"], **control))
                result = self.check(spec, export=True)
                self.assertEqual(result["status"], "issues")
                self.assertEqual(result["attempts"][-1]["reason"], reason)
                self.assertIsNone(result["proposal"])
                self.assertEqual(result["files"], {})
                self.assertFalse(any(self.root.glob("fit-*")))

    def test_unverified_crop_stops_export(self):
        for margin in (0.25, 50):
            with self.subTest(margin=margin):
                spec = dict(self.spec, coupon=dict(marginMm=[margin] * 3))
                result = self.check(spec, export=True)
                self.assertEqual(result["coupon"]["status"], "unavailable")
                self.assertEqual(result["files"], {})
                self.assertFalse(any(self.root.glob("fit-*")))

    def test_changed_stl_or_digest_is_rejected(self):
        spec = copy.deepcopy(self.spec)
        spec["moving"]["sha256"] = "0" * 64
        with self.assertRaises(assembly.Invalid):
            self.check(spec, export=True)
        self.save("plate.stl", block([10, 10, 10]))
        with self.assertRaises(assembly.Invalid):
            self.check(self.spec, export=True)
        self.assertFalse(any(self.root.glob("fit-*")))

    def test_hardlinked_models_and_specs_do_not_export(self):
        self.file.write_text(json.dumps(self.spec))
        for path in (self.file, self.root / "key.stl"):
            alias = self.root / "alias"
            with self.subTest(path=path.name):
                alias.hardlink_to(path)
                try:
                    with self.assertRaisesRegex(assembly.Invalid, "Linked"):
                        assembly.run(self.root, self.file.name, True)
                    self.assertFalse(any(self.root.glob("fit-*")))
                finally:
                    alias.unlink()

    def test_paths_and_symlinks_are_rejected(self):
        for filename in ("../plate.stl", "a/../plate.stl", "./plate.stl", "key.py",
                         "C:\\plate.stl", str(self.root / "plate.stl"), "missing.stl"):
            spec = dict(self.spec, fixed=dict(self.spec["fixed"], stl=filename))
            with self.subTest(filename=filename), self.assertRaises(assembly.Invalid):
                self.check(spec, export=True)
        try:
            (self.root / "alias.stl").symlink_to(self.root / "plate.stl")
        except OSError:
            self.skipTest("Creating symlinks is unavailable")
        with self.assertRaises(assembly.Invalid):
            self.check(dict(self.spec, fixed=dict(self.spec["fixed"], stl="alias.stl")), export=True)
        self.assertFalse(any(self.root.glob("fit-*")))

    def test_invalid_units_fields_limits_or_edits(self):
        for key, value in (("units", "in"), ("version", True), ("script", "model.py"),
                           ("minGapMm", -1), ("maxEndGapMm", 0.1), ("minGapMm", float("inf")),
                           ("edit.steps", 25), ("edit.steps", True), ("edit.increaseByMm", 0),
                           ("edit.maxRemovalPct", 31), ("edit.feature", "custom"), ("edit.axis", "q"),
                           ("edit.sizeMm", [11, 12, 6]), ("edit.command", "anything"),
                           ("fixed.rotateDeg", [0, 0, 361]), ("fixed.translateMm", [0, 0])):
            spec = copy.deepcopy(self.spec)
            path = key.split(".")
            (spec if len(path) == 1 else spec[path[0]])[path[-1]] = value
            with self.subTest(field=key, value=value), self.assertRaises(assembly.Invalid):
                self.check(spec, export=True)
        self.assertFalse(any(self.root.glob("fit-*")))

    def test_duplicate_keys_and_large_specs(self):
        valid = json.dumps(self.spec)
        for data in ('{"units":"cm",' + valid[1:], valid + " " * 32768):
            self.file.write_text(data)
            with self.assertRaises(assembly.Invalid):
                assembly.run(self.root, self.file.name, True)
        self.assertFalse(any(self.root.glob("fit-*")))


if __name__ == "__main__":
    unittest.main()
