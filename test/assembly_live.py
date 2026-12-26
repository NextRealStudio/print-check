"""Run with the assembly venv: python -I -B test/assembly_live.py. No slicer or printer."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

PROJECT = Path(__file__).resolve().parents[1]
CHECK = "check_assembly"
EXPORT = "generate_fit_test"


def snapshot(folder):
    return {p.relative_to(folder): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in folder.rglob("*") if p.is_file()}


class AssemblyStdio(unittest.TestCase):
    def session(self, root, calls, *, export=False):
        args = ["node", PROJECT / "bin/mcp.mjs", root, "--allow-assembly"]
        if export:
            args.append("--allow-fit-export")
        requests = [
            {"id": 1, "method": "initialize", "params": {
                "protocolVersion": "2025-11-25", "capabilities": {},
                "clientInfo": {"name": "assembly-smoke", "version": "1"}}},
            {"method": "notifications/initialized"},
            {"id": 2, "method": "tools/list"},
        ]
        for i, (name, spec) in enumerate(calls, start=3):
            requests.append({"id": i, "method": "tools/call",
                             "params": {"name": name, "arguments": {"spec": spec}}})
        frames = "".join(json.dumps(dict(jsonrpc="2.0", **r)) + "\n" for r in requests)
        run = subprocess.run(args, cwd=root.parent, input=frames, capture_output=True,
                             text=True, timeout=270, check=True,
                             env=dict(os.environ, PRINT_CHECK_PYTHON=sys.executable))
        replies = [json.loads(line) for line in run.stdout.splitlines()]
        self.assertEqual([r["id"] for r in replies], list(range(1, len(calls) + 3)))
        self.assertEqual(replies[0]["result"]["protocolVersion"], "2025-11-25")
        tools = {t["name"]: t["annotations"]["readOnlyHint"] for t in replies[1]["result"]["tools"]}
        self.assertTrue(tools[CHECK])
        self.assertEqual(EXPORT in tools, export)
        if export:
            self.assertFalse(tools[EXPORT])
        reports = []
        for reply in replies[2:]:
            self.assertNotIn("error", reply)
            result = reply["result"]
            self.assertFalse(result["isError"], result)
            report = result["structuredContent"]
            self.assertEqual(json.loads(result["content"][0]["text"]), report)
            self.assertIs(report["printAuthorized"], False)
            self.assertEqual(report["physicalFit"], "not_tested")
            self.assertNotIn(str(root), result["content"][0]["text"])
            reports.append(report)
        return reports

    def test_between_pose_checks_and_unknown_exit(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve() / "motion"
            subprocess.run([sys.executable, "-I", "-B", PROJECT / "examples/fit/make_slide.py", root],
                           check=True, timeout=60)
            before = snapshot(root)
            calls = [(CHECK, "sampled.json"), (CHECK, "crossing.json"),
                     (EXPORT, "limited.json"), (CHECK, "near.json"), (CHECK, "clear.json")]
            sampled, crossing, limited, near, clear = self.session(root, calls, export=True)
            self.assertEqual(sampled["status"], "clear")
            self.assertNotIn("coverage", sampled["baseline"])
            self.assertEqual(crossing["status"], "issues")
            self.assertEqual(crossing["baseline"]["firstIssue"]["offsetMm"], [-7,0,0])
            self.assertEqual(crossing["baseline"]["coverage"]["extraSamples"], 2)
            self.assertEqual(near["baseline"]["reason"], "insufficient_gap")
            self.assertEqual(clear["baseline"]["coverage"]["outcome"], "bounded")
            self.assertEqual(limited["status"], "unknown")
            self.assertEqual(limited["nextAction"], "review_motion")
            self.assertEqual(limited["files"], {})
            cli = subprocess.run(["node", PROJECT / "bin/print-check.mjs", "assembly", "--root", root,
                                  "--spec", "limited.json", "--export"], capture_output=True, timeout=60,
                                 env=dict(os.environ, PRINT_CHECK_PYTHON=sys.executable))
            self.assertEqual(cli.returncode, 2)
            self.assertEqual(json.loads(cli.stdout), limited)
            self.assertEqual(snapshot(root), before)

    def test_suggest_export_and_reopen(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve() / "fit sample"
            subprocess.run([sys.executable, "-I", "-B", PROJECT / "examples/fit/make_demo.py", root],
                           check=True, timeout=60)
            before = snapshot(root)
            [read] = self.session(root, [(CHECK, "joint.json")])
            self.assertEqual(snapshot(root), before)
            self.assertEqual(read["status"], "issues", read)
            self.assertEqual(read["baseline"]["reason"], "interference")
            self.assertEqual(read["baseline"]["samples"], 61)
            self.assertAlmostEqual(read["proposal"]["toMm"], 10.4)
            self.assertNotIn("files", read)
            [saved] = self.session(root, [(EXPORT, "joint.json")], export=True)
            self.assertEqual(saved["status"], "issues", saved)
            self.assertEqual(saved["baseline"], read["baseline"])
            self.assertEqual(saved["proposal"]["recheck"], read["proposal"]["recheck"])
            files = saved["files"]
            self.assertTrue({"candidate.scad", "fixed.stl", "moving.stl", "coupon.stl",
                             "source.stl", "recheck.json", "test.json"} <= files.keys())
            output = (root / files["recheck.json"]).parent
            self.assertEqual(output.parent, root)
            self.assertFalse(output.is_symlink())
            for name, rel in files.items():
                self.assertEqual((root / rel).resolve(), output / name)
            after = snapshot(root)
            self.assertEqual(set(after) - set(before), {Path(rel) for rel in files.values()})
            for name, digest in before.items():
                self.assertEqual(after[name], digest)
            self.assertEqual(after[Path(files["source.stl"])], before[Path("socket.stl")])
            self.assertEqual(after[Path(files["moving.stl"])], before[Path("key.stl")])
            self.assertEqual(after[Path(files["fixed.stl"])], saved["proposal"]["sha256"])
            self.assertEqual(after[Path(files["coupon.stl"])], saved["coupon"]["sha256"])

            # Reopen both specs from scratch, through the original root and as a portable bundle.
            for base in (root, output):
                with self.subTest(root=base.name):
                    calls = [(CHECK, (output / name).relative_to(base).as_posix())
                             for name in ("recheck.json", "test.json")]
                    pair = self.session(base, calls)
                    for report, key in zip(pair, ("proposal", "coupon")):
                        self.assertEqual(report["status"], "clear", report)
                        self.assertEqual(report["baseline"], saved[key]["recheck"])
                        self.assertEqual(report["sourceSHA256"][0], saved[key]["sha256"])
                    self.assertEqual(snapshot(root), after)


if __name__ == "__main__":
    unittest.main()
