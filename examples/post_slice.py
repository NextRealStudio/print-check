"""Call after a slicer finishes, before handing off files. Python 3, Node 20+."""
import json
from pathlib import Path
import subprocess
import sys

CLI = Path(__file__).resolve().parents[1] / "bin" / "check.mjs"


def check_slice(stl, plate):
    run = subprocess.run(
        ["node", str(CLI), str(Path(stl).resolve()), str(Path(plate).resolve()), "--json"],
        capture_output=True, text=True, timeout=50, check=False,
    )
    report = json.loads(run.stdout)
    expected = {"issues": (1, "inspect_and_reslice"), "clear": (0, "continue_checks"),
                "unknown": (2, "review_inputs")}
    if report.get("schemaVersion") != "1.0" or expected.get(report.get("status")) != (run.returncode, report.get("nextAction")):
        raise ValueError("Unrecognized checker result")
    return report


if __name__ == "__main__":
    if len(sys.argv) not in (3, 4):
        sys.exit("Usage: post_slice.py part.stl plate.gcode.3mf [alternative.gcode.3mf]")
    try:
        reports = [check_slice(*sys.argv[1:3])]
        if reports[0]["nextAction"] == "inspect_and_reslice" and len(sys.argv) == 4:
            # The optional second plate must already be sliced from the same STL.
            reports.append(check_slice(sys.argv[1], sys.argv[3]))
        action = reports[-1]["nextAction"]
        result = {"nextAction": action, "checks": reports}
        if len(reports) == 2 and reports[1]["status"] != "unknown":
            before, after = reports
            first, second = before["evidence"], after["evidence"]
            diff = {"findingsBefore": len(before["issues"]), "findingsAfter": len(after["issues"]),
                    "recordedLayersBefore": before["layers"], "recordedLayersAfter": after["layers"],
                    "checkWidth": second.get("widthExample")}
            for key, name in [("estimatedSeconds", "secondsChange"), ("estimatedFilamentG", "filamentChangeG")]:
                if key in first and key in second:
                    diff[name] = round(second[key] - first[key], 4)
            result["comparison"] = diff
        print(json.dumps(result))
        sys.exit({"continue_checks": 0, "inspect_and_reslice": 1, "review_inputs": 2}[action])
    except (OSError, ValueError, subprocess.TimeoutExpired):
        print(json.dumps({"nextAction": "review_inputs", "error": "CHECK_UNAVAILABLE"}))
        sys.exit(2)
