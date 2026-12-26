# Check a joint after a CAD change

Print Check 0.5.0-beta.1. Use a disposable project directory. Run from the kit root with Node 20+ and CPython 3.12. This feature has separate Python dependencies. No CAD scripts from an input folder are executed. All geometry is processed locally. The MCP client can share returned measurements with its model provider.

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r examples/fit/requirements.txt
export PRINT_CHECK_PYTHON="$PWD/.venv/bin/python"
"$PRINT_CHECK_PYTHON" -I -B examples/fit/make_demo.py prints/socket-demo
node bin/print-check.mjs assembly --root prints/socket-demo --spec joint.json
node bin/print-check.mjs assembly --root prints/socket-demo --spec joint.json --export
```

The example intentionally fails. Both commands return **1**, since the original 9.8 mm socket intersects the 10 mm key. At 10.0 mm the overlap disappears, but the parts touch. The first tested width achieving the required 0.20 mm global clearance is 10.4 mm. The small test piece and the proposed model pass the 61 sampled positions after STL serialization. Inspect `proposal.recheck`, `coupon.recheck` and `files`. The output directory is new on every export.

## MCP integration

Use `node bin/mcp.mjs /absolute/project/path --allow-assembly` to enable `check_assembly` with input `{"spec":"joint.json"}`. Add `--allow-fit-export` to also enable `generate_fit_test`. The server process needs the absolute path to the Python interpreter in PRINT_CHECK_PYTHON or a compatible python3 on PATH. It runs one worker at a time with a 120 second timeout. A cancelled job can leave incomplete output, so open only directories listed in a complete response.

## Mapping a model to a joint

Use the generated joint.json as a template. Get the [structural JSON Schema](joint.schema.json) with `node bin/print-check.mjs assembly --schema`. Use whole-number fields as JSON integers. The worker also enforces numeric limits between fields, verifies the digests and checks the actual geometry. Use ordinary input files without symbolic or hard links. The agent should capture the pose and allowed modifications when it creates the CAD model. A loose STL has no reliable assembly origin or functional tolerances.

- Use version 1 and units mm. Both fixed and moving require one closed STL each, its SHA-256, and translateMm in the final assembly pose. Optional rotateDeg applies global X, Y, Z rotations in order about the part origin, before translation. STL paths are relative to the spec directory. Keep files under it. A change to geometry requires pose review and a new digest. Limit each part to 140,000 faces and 16 MiB, and the spec to 32 KiB.
- Motion can be `{"type":"static"}`, `{"type":"linear","fromMm":[0,0,15],"intervals":60}` or `{"type":"hinge","pivotMm":[0,0,0],"axis":[0,0,1],"fromDeg":-90,"intervals":45}`. From the specified displacement or right-handed angle, the moving part returns to the final pose at zero, including both endpoints. All motion is in assembly coordinates. Use 1–180 intervals.
- Set minGapMm to the minimum allowed surface distance at all samples, and maxEndGapMm to the maximum allowed nearest distance in the final pose. Zero allows contact. The closest surfaces anywhere on the pair may differ from the intended mating faces. This test cannot prove engagement, function or clearance on a specific face.
- Optional edit permits one subtractive operation on fixed or moving, in its STL coordinates. Allow up to 24 positive increments via increaseByMm and steps. Bound removed solid volume with maxRemovalPct up to 30. For feature slot, set centerMm, sizeMm and axis to grow an existing rectangular pocket about its center. For feature top_chamfer_x, the tool cuts both upper Y edges at 45 degrees along X, measured from the part bounding box. The search stops at the first qualifying increment. Check that the selected cut does not damage mounting surfaces or wall thickness.
- Optional coupon.marginMm contains three crop margins, each greater than maxEndGapMm plus 0.01 mm. It clips the fixed part around the bounding boxes of sampled moving poses. The worker compares solid material around the joint and reruns the sampled checks. An invalid, disconnected or unchanged crop suppresses export. Review bed orientation, margins and slicing. A coupon can warp differently from the full model.

## Checking between poses on a straight slide

For straight translation, add `maxExtraSamples` to the motion object to check the spaces between nominal poses. Keep the requested clearance and the motion under review fixed. The following motion gives the checker up to eight extra probes per evaluation, including a separate budget for each candidate and coupon.

```json
{"type":"linear","fromMm":[-16,0,0],"intervals":4,"maxExtraSamples":8}
```

In the [synthetic example](slide-results.json) a 0.4 mm tip passes a 0.4 mm rib over a 16 mm stroke. The requested minimum gap is 0.20 mm. The first three cases use identical parts and poses. The last two move the rib sideways.

| Input | Poses checked | Result |
|---|---:|---|
| sampled.json | 5 | No issue at the five positions. The smallest measured gap is 0.60 mm. |
| limited.json | 6 | One extra probe leaves the interval from −8 to −6 mm unresolved. Exit 2, no export. |
| crossing.json | 7 | Collision of 0.40 mm³ measured 7 mm before the end of travel. |
| near.json | 7 | The tip clears the rib by just 0.05 mm, below the requested 0.20 mm. |
| clear.json | 5 | The whole swept envelope has at least 0.35 mm separation within numerical precision. |

```sh
"$PRINT_CHECK_PYTHON" -I -B examples/fit/make_slide.py prints/slide
node bin/print-check.mjs assembly --root prints/slide --spec sampled.json
node bin/print-check.mjs assembly --root prints/slide --spec crossing.json
```

The minimum distance to a fixed object changes by at most the distance translated. For a segment of length L and endpoint gaps a and b, the gap throughout the segment is at least (a + b − L) / 2. When this bound is too small, the checker also tests the convex hull of the moving part's start and end poses. That hull contains every intermediate pose. A hull collision can occur even when the real part clears, so the checker then probes unresolved intervals at their midpoints.

- Set `maxExtraSamples` to an integer from 1 to 256. Omit it for the original sample-only behavior. Hinges and static poses reject the option.
- Inspect `baseline.coverage` and the same field on candidate and coupon rechecks. When the outcome is `bounded`, `lowerBoundMm` gives a conservative path estimate within the reported numerical tolerance. The separate `minGapMm` field always reports measured poses. A `sample_failed` result is a measured violation. The search stops after detecting an issue, so the measured maximum overlap can understate the actual worst case.
- An `inconclusive` baseline gives `unknown`, `review_motion`, and an example unresolved interval. Review the gap, supply more probes or inspect the geometry directly. The checker skips edits and export in this case. A candidate or crop with unresolved clearance cannot pass. Continuous contact may stay unresolved even when minGapMm is zero because the guard needs positive separation to bound a segment.

## Interpreting agent output

Status clear (exit 0) covers the declared sample checks and any explicitly enabled linear gap bound. Issues (1) refers to the original pair even if a candidate passes. Unknown (2) requires a review of inputs, runtime or limits. The CLI never sends a print job or approves physical fit.

Export creates candidate.scad and source.stl for an edit, fixed.stl and moving.stl for the reviewed pair, plus coupon.stl if requested. The OpenSCAD file is a parametric subtraction from a copy of the input mesh. No original feature history is recovered. Run the same command without --export on the returned recheck.json and test.json paths. For a fit trial, load coupon.stl and moving.stl as **separate objects** and place them on the bed. The files retain their original STL axes.

Run the additional tests with `"$PRINT_CHECK_PYTHON" -I -B test/assembly_geometry.py` and `"$PRINT_CHECK_PYTHON" -I -B test/assembly_live.py`.
