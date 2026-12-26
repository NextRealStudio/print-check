# Print Check 0.5.0-beta.1 · check assembly fit and sliced toolpaths

Run [assembly, motion and fit tests](examples/fit/README.md) locally using a separate Python environment. Revision 0.5.0-beta.1 adds joint v1 input, optional between-pose checks for straight slides, bounded changes and fit-test exports. The MCP server keeps all these tools off by default. [Instrukcja po polsku](PILOT.md).

Check whether a Bambu Studio or OrcaSlicer 2.5.4 export kept the thin features in your STL. Compare profiles or try different wall settings on a copy. Print Check works locally without uploading models or sending printer commands.

[Agent instructions](SKILL.md) · [Joint input schema](examples/fit/joint.schema.json) · [Downloads and SHA256SUMS](https://github.com/NextRealStudio/print-check/releases/tag/v0.5.0-beta.1)

For joint checks and fit-test exports download **print-check-kit-0.5.0-beta.1.zip**, verify it against SHA256SUMS and follow the [Python setup](examples/fit/README.md). The unsigned desktop bundle **print-check-0.5.0-beta.1.mcpb** contains only the two read-only slice tools. The public stable channel remains on [0.2.0](https://github.com/NextRealStudio/print-check/releases/tag/v0.2.0).

## Try a slice check in under a minute

Use Node.js 20+ and the full kit or a checkout of this version. Slice checks work without installation. Run from the folder containing `bin/`.

```sh
node bin/print-check.mjs compare public/example/sample.stl public/example/classic.gcode.3mf public/example/arachne.gcode.3mf public/example/thin.gcode.3mf --json
```

The bundled Bambu Studio exports show the same 12 narrow ribs. Classic omits six across layers 7–26. The other two settings restore their paths. On the 0.16 mm rib, the reported line is about 0.383 mm with Arachne and 0.203 mm with Detect thin walls. The checker suggests inspecting the latter. Verify critical dimensions separately. Never send diagnostic files to a printer.

## Why check each export?

On the same [12-rib part](public/example/sample.stl), Arachne kept all 12 ribs in one slicer and 11 in the other. We checked the results against extrusion movements over 20 layers. Each row used that slicer's A1 mini presets with a 0.4 mm nozzle, 0.20 mm Standard and Bambu PLA Basic. Factory settings differ. The counts apply to these exports only.

| Slicer tested | Classic | Arachne | Classic with Detect thin walls |
|---|---:|---:|---:|
| Bambu Studio 2.8.2.61 | 6/12 | 12/12 | 12/12 |
| OrcaSlicer 2.5.4 | 6/12 | 11/12 | 12/12 |

Use your own exports for OrcaSlicer, or reproduce this comparison on a configured Mac as described below.

| Command | Use when | File access |
| --- | --- | --- |
| `check` | You have one STL and one sliced plate | Read only |
| `compare` | You have 2–8 exports of the same model | Read only |
| `fix` | You want fresh trial slices from an STL for an A1 mini | Creates a new folder on macOS |
| `assembly` | A pair of parts has a known pose, path and tolerances | Read only unless `--export` is set |

```sh
node bin/print-check.mjs check part.stl plate.gcode.3mf --json
node bin/print-check.mjs compare part.stl original.3mf other.3mf --json
node bin/print-check.mjs fix part.stl --printer a1-mini --json
```

For slice checks, the first plate is always the baseline. Exit 0 means no qualifying omissions in that baseline, 1 means missing paths, and 2 means invalid input or inconclusive evidence. A baseline with issues keeps exit 1 even when an alternative looks better. Always parse JSON. Older calls to `node bin/check.mjs` still work.

## Check a mechanical assembly

Use `node bin/print-check.mjs assembly --schema` to obtain the joint v1 structural schema without Python. Pair the two original STL files with an explicit joint spec. See [setup, examples and limits](examples/fit/README.md) before running `node bin/print-check.mjs assembly --root prints/socket-demo --spec joint.json --json`. A status of `issues` still describes the original pair when an alternative passes. A clear sample check covers only those poses. Straight slides can opt into bounded path clearance via `motion.maxExtraSamples`.

## How to read a comparison

Use only matching exports of one STL in millimeters, in the same print orientation and scale. Use the same layer settings for all variants. Keep the original file first. The checker compares the layer heights and sampled section counts, including positions inferred above an early cutoff. Mismatches and inconclusive checks stop selection. Matching sampling does not establish that the operator supplied the same source STL.

Supply plain UTF-8 G-code or a sliced 3MF containing exactly one G-code file. Use absolute XY, relative extrusion, planar layers, one object, no raft or vase mode. For OrcaSlicer 2.5.4, use native comments (`CHANGE_LAYER`, `Z_HEIGHT`, `LAYER_HEIGHT`, `FEATURE`), object labels, one filament and printing by layer. The tested printer is an A1 mini. Other dialects, versions and unlabeled jobs can return `unknown`. The checker reads the toolpaths from the archive and relies on you to supply the matching STL.

- `profiles` gives one-based indices, slicer names, missing sections, grouped layer ranges, inferred positions, optional width evidence and slicer estimates. Time and filament changes are relative to the first export. Across different slicers those differences are null because estimates use different assumptions. Run `check` on a specific plate for full coordinates.
- `review_alternative` means inspect the file at `recommendation.index`. Among alternatives with no detected omissions, comparable width examples at matching XY and model width favor the smallest reported excess. Otherwise the first clear candidate in input order is offered for inspection. This is a limited example of planned line width. Its absence cannot establish accuracy.
- `continue_checks` means continue ordinary review. `inspect_and_reslice` means inspect the omissions before changing settings. `review_inputs` means stop automated retries and check the files. A recommendation never authorizes printing.

## Try wall settings on a copy

`fix` requires macOS, `sandbox-exec` and Python 3.9+ at a standard Homebrew or system location. It defaults to `/Applications/BambuStudio.app` (tested with 2.8.2.61). Use one binary STL with 4–50,000 triangles, in millimeters, already in print orientation. The supported trial settings are A1 mini, 0.4 mm nozzle, 0.20 mm Standard and Bambu PLA Basic. It creates fresh factory-profile slices. It does not import the settings or edits of an existing project.

The tool copies the model into a private workspace, slices with Classic and checks the result. A clear baseline ends the run. Missing paths trigger Arachne and Classic with Detect thin walls (`thin`). Each plate is checked against the same model. An uncertain result stops further attempts. The slicer runs with network access blocked. Review settings and tolerances in the selected slicer before considering any physical trial.

By default a successful run creates a fresh `print-check-*` folder beside the STL. Use `--out existing-directory` to set its parent. `files` lists plates inside `outputDirectory` in profile order. CLI output includes the absolute folder path. MCP and the saved `report.json` use only the folder name. No STL or existing export is modified. An inconclusive run does not publish trial plates.

### Optional OrcaSlicer trials

Checking existing plates needs no setup. For local trials with `/Applications/OrcaSlicer.app` version [2.5.4](https://github.com/OrcaSlicer/OrcaSlicer/releases/tag/v2.5.4), prepare the 16 factory JSON files once in a writable copy of the kit. Choose one method.

- Offline, run `python3 -I -B bin/prepare_orca.py /path/to/OrcaSlicer-2.5.4/resources/profiles/BBL` using the upstream source tree.
- With network access, run `python3 -I -B bin/prepare_orca.py --download`. This contacts GitHub for those [factory settings](https://github.com/OrcaSlicer/OrcaSlicer/tree/v2.5.4/resources/profiles/BBL) only. It never reads a model.

Both methods verify the pinned SHA-256 values before creating `bin/orca-presets/`. They refuse to overwrite existing files. Each trial rechecks the profiles offline. Use a fresh kit for a new installation.

```sh
python3 -I -B bin/prepare_orca.py --verify
node bin/print-check.mjs fix public/example/sample.stl --printer a1-mini --slicer orca --json
```

In the tested export the expected result is exit 1, with 6, 1 and 0 missing ribs respectively. Inspect profile 3. The 0.16 mm rib is thinner than its planned line.

## Connect an agent

Keep the entire kit including `SKILL.md` together in a project skill folder. Verify the archive's SHA-256 before installation. Choose a dedicated folder of regular files without links. The client may share tool results with its model provider.

Configure the stdio server from this kit, using absolute paths and supplying relative filenames in calls.

```json
{
  "mcpServers": {
    "print-check": {
      "command": "node",
      "args": ["/path/to/print-check/bin/mcp.mjs", "/path/to/inputs"]
    }
  }
}
```

- `check_print` accepts `{"stl":"part.stl","gcode":"original.3mf"}`.
- `compare_profiles` accepts `{"stl":"part.stl","plates":["original.3mf","other.3mf"]}`.
- Append `"--allow-assembly"` after the input folder and set an absolute `PRINT_CHECK_PYTHON` in the server environment to enable `check_assembly`. Add `"--allow-fit-export"` only when authorized to create local files with `generate_fit_test`. Both accept `{"spec":"joint.json"}`. See [the example configuration](PILOT.md).
- For authorized local slicing, use the full kit on a compatible Mac and append `"--enable-local-fix"` after the input folder in `args`. This exposes `fix_print` with `{"stl":"part.stl","printer":"a1-mini"}`. Only enable it for a dedicated writable folder. Results are saved in a new subdirectory there.
- To fix the choice of slicer to OrcaSlicer after profile setup, append `"--enable-local-fix", "--slicer", "orca"` instead. The MCP client can see the configured slicer in the tool description. Tool calls cannot change it.

Allow about six minutes for a trial with three slices. If the server receives an MCP cancellation during slicing, the running slice may still finish in the temporary workspace. The server discards the trial and skips further slices. A client timeout alone may leave a trial running. Check the output folder before retrying.

Use the local stdio server above for assembly checks. Previous public releases and the MCP Registry entry are separate. The server.json download describes the read-only desktop bundle.

## Run automatically after a successful slice

Keep this folder next to the build scripts or in a supported skill directory. Reference SKILL.md in your agent instructions. For predictable execution, invoke the CLI from the build step that already knows both output paths. Parse JSON even on exit 1 or 2. Do not pipe raw toolpaths into the model.

A Python 3 example handles the three outcomes, checking an optional second slice only when the first reports missing paths. It never reslices, edits a file or starts a print.

```sh
python3 examples/post_slice.py public/example/sample.stl public/example/classic.gcode.3mf public/example/arachne.gcode.3mf
```

Read nextAction from the result. Expect inspect_and_reslice from the first check and continue_checks from the second. Restoring paths can change the width. Confirm any critical tolerances separately.

## Reproduce a missing ring

The second example is an independent calibration coupon with a 0.30 mm wall. The Classic export stops after layer 6. The model and matching Bambu header indicate 14 expected layers. The first run flags eight inferred layer positions. The second export restores the ring with a wider planned line.

```sh
python3 examples/post_slice.py public/example/ring/collar.stl public/example/ring/classic.gcode public/example/ring/arachne.gcode
```

All examples are diagnostic inputs only. Never send these sample toolpaths to a printer.

## Legacy Python comparison

This example reads the same STL and three pre-sliced plates. The first is the baseline. The example returns 1 because the first plate is missing paths. Read `clearIndices` to identify the other two plates. Review line width, time, filament and any remaining tolerances.

```sh
python3 examples/compare_profiles.py public/example/ring/collar.stl public/example/ring/classic.gcode public/example/ring/thin.gcode public/example/ring/arachne.gcode
```

The command accepts 2 to 8 matching slices. A width example only describes one planned line. Some slices have no width example. Unknown results return 2 even if another variant is clear.

## Reproduce with build123d

With build123d 0.13.0 installed, generate two different wall thicknesses. Slice each STL by itself without rotation or scaling. Keep the output files local.

```sh
python3 examples/ring_build123d.py narrow.stl --wall 0.28
python3 examples/ring_build123d.py control.stl --wall 0.55
```

On Bambu Studio 2.8.2.61 with A1 mini, a 0.4 mm nozzle, 0.20 mm layers and PLA Basic, Classic stopped at layer 6 on the narrower coupon. Classic with Detect thin walls and Arachne both reached layer 18. All three profiles reached 18 layers on the thicker control. Exact paths depend on the slicer settings. Never send these diagnostic files to a printer.

## Batch checks

Put up to 32 pairs under `prints/`. Match each `part.stl` with `part.gcode.3mf` or `part.gcode` in the same folder.

```sh
node examples/ci/check-slices.mjs --checker ./bin/check.mjs --dir ./prints
```

The optional GitHub Actions example in examples/ci targets the pinned 0.2.0 ZIP. For this beta use the local checker as shown above.

## Test the code

For development with Node 22.12+ or newer, run `npm ci --ignore-scripts`, `npm run build` and `npm test`. The build bundles the engine and fflate from `lib/cli.mjs` into `bin/check.mjs`. The shipped tools run offline with Node 20+ without npm.

On a Mac with the local slicing prerequisites, set `PRINT_CHECK_TEST_BAMBU=1` or `PRINT_CHECK_TEST_ORCA=1` (or both) when running `npm test` and `python3 -I -B test/slice_local_test.py -v`. The optional tests run the selected slicers against diagnostic parts in temporary directories.

## License

The [MIT License](LICENSE) covers the original Print Check engine, CLI, MCP server, tests, code examples and documentation in `lib/`, `bin/`, `test/`, `examples/`, `README.md`, `PILOT.md` and `SKILL.md`.

The CLI bundles fflate 0.8.2, which retains its [own MIT notice](third-party/fflate/LICENSE.txt). Keep both notices when redistributing the bundled CLI.

The optional [Python environment](examples/fit/requirements.txt) is installed separately. Python packages and bundled native libraries retain their own licenses.

The Print Check license excludes the sample files under `public/example/`, including sliced plates and printer profiles. Separately installed OrcaSlicer factory presets come from the upstream project and are excluded from this kit. Earlier release archives are unchanged.
