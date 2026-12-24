"""Save beside examples/post_slice.py in Print Check 0.2.0. Python 3 and Node.js 20+."""
import json
from pathlib import Path
import subprocess
import sys


def row(check, stl, plate, number):
    try:
        report = check(stl, plate)
        evidence = report.get("evidence", {})
        result = {
            "index": number, "file": Path(plate).name,
            "status": report["status"], "nextAction": report["nextAction"],
            "summary": report["summary"], "recordedLayers": report["layers"],
            "checkedLayers": report["checkedLayers"],
            "inferredMissingLayers": evidence.get("inferredTop", {}).get("missingLayers", 0),
            "findings": len(report["issues"]) if report["status"] != "unknown" else None,
            "widthExample": evidence.get("widthExample"),
            "estimatedSeconds": evidence.get("estimatedSeconds"),
            "estimatedFilamentG": evidence.get("estimatedFilamentG"),
        }
        if report["status"] == "unknown":
            result["inferredMissingLayers"] = None
        return result
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.TimeoutExpired):
        return {"index": number, "file": Path(plate).name, "status": "unknown",
                "nextAction": "review_inputs", "summary": "No valid checker report."}


def main(args):
    if not 3 <= len(args) <= 9:
        return 2, {"status": "unknown", "nextAction": "review_inputs",
                   "error": "Provide one STL followed by 2 to 8 sliced plates in the same orientation."}
    try:
        from post_slice import check_slice
    except ImportError:
        return 2, {"status": "unknown", "nextAction": "review_inputs",
                   "error": "Place compare_profiles.py next to examples/post_slice.py in the extracted kit."}
    rows = [row(check_slice, args[0], plate, i) for i, plate in enumerate(args[1:], 1)]
    baseline = rows[0]
    for item in rows:
        if "unknown" in (baseline["status"], item["status"]):
            continue
        for key, name in (("estimatedSeconds", "secondsChange"), ("estimatedFilamentG", "filamentChangeG")):
            if all(isinstance(r.get(key), (int, float)) for r in (item, baseline)):
                item[name] = round(item[key] - baseline[key], 4)
    states = ("clear", "issues", "unknown")
    code = max(states.index(r["status"]) for r in rows)
    return code, {
        "status": states[code],
        "nextAction": ("continue_checks", "inspect_and_reslice", "review_inputs")[code],
        "clearIndices": [r["index"] for r in rows if r["status"] == "clear"],
        "profiles": rows,
        "scope": "The overall status covers all inputs. Changes are relative to input 1. "
                 "Width is one planned line example. A missing value does not imply zero deviation. "
                 "Inspect affected layers and tolerances before choosing a profile.",
    }


if __name__ == "__main__":
    code, report = main(sys.argv[1:])
    print(json.dumps(report, allow_nan=False))
    sys.exit(code)
