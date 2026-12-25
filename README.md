# Print Check 0.3.0 by Next Everything

Check whether a Bambu Studio slice kept the thin features in your STL. Compare profiles or try different wall settings on a copy. Works locally. No upload or printer commands.

[Release files and checksums](https://github.com/NextRealStudio/print-check/releases/tag/v0.3.0) · [Agent instructions](SKILL.md) · [Interactive examples](https://printcheck.nexteverything.io/)

## Try it in under a minute

Use Node.js 20+ and the full kit or a checkout of this version. No package install is required. Run from the folder containing `bin/`.

```sh
node bin/print-check.mjs compare public/example/sample.stl public/example/classic.gcode.3mf public/example/arachne.gcode.3mf public/example/thin.gcode.3mf --json
```

The same part has 12 narrow ribs. Classic omits six of them across layers 7–26. Both other settings restore their paths. On the 0.16 mm rib, the reported line is about 0.383 mm with Arachne and 0.203 mm with Detect thin walls. The checker suggests inspecting the latter. Verify critical dimensions separately. Never send the diagnostic files to a printer.

| Command | Use when | File access |
| --- | --- | --- |
| `check` | You have one STL and one sliced plate | Read only |
| `compare` | You have 2–8 exports of the same model | Read only |
| `fix` | You want fresh trial slices from an STL for an A1 mini | Creates a new folder on macOS |

```sh
node bin/print-check.mjs check part.stl plate.gcode.3mf --json
node bin/print-check.mjs compare part.stl original.3mf other.3mf --json
node bin/print-check.mjs fix part.stl --printer a1-mini --json
```

The first plate is always the baseline. Exit 0 means no qualifying omissions in that baseline, 1 means missing paths, and 2 means invalid input or inconclusive evidence. A baseline with issues keeps exit 1 even when an alternative looks better. Always parse JSON. Older calls to `node bin/check.mjs` still work.

## How to read a comparison

Use only matching exports of one STL in millimeters, in the same print orientation and scale. Use the same layer settings for all variants. Keep the original file first. The checker compares the layer heights and sampled section counts, including positions inferred above an early cutoff. Mismatches and inconclusive checks stop selection. Matching sampling does not establish that the operator supplied the same source STL.

- `profiles` gives one-based indices, missing sections, grouped layer ranges, inferred positions, optional width evidence and slicer estimates. Time and filament changes are relative to the first export. Run `check` on a specific plate for full coordinates.
- `review_alternative` means inspect the file at `recommendation.index`. Among alternatives with no detected omissions, comparable width examples at matching XY and model width favor the smallest reported excess. Otherwise the first clear candidate in input order is offered for inspection. This is a limited example of planned line width. Its absence cannot establish accuracy.
- `continue_checks` means continue ordinary review. `inspect_and_reslice` means inspect the omissions before changing settings. `review_inputs` means stop automated retries and check the files. A recommendation never authorizes printing.

## Try wall settings on a copy

`fix` requires macOS, `/Applications/BambuStudio.app`, `sandbox-exec` and Python 3.9+ at a standard Homebrew or system location. Tested with Bambu Studio 2.8.2.61. Use one binary STL with 4–50,000 triangles, in millimeters, already in print orientation. This first adapter supports the A1 mini, 0.4 mm nozzle, 0.20 mm Standard and Bambu PLA Basic. It creates fresh factory-profile slices. It does not import the settings or edits of an existing project.

The tool copies the model into a private workspace, slices with Classic and checks the result. A clear baseline ends the run. Missing paths trigger Arachne and Classic with Detect thin walls (`thin`). Each plate is checked against the same model. An uncertain result stops further attempts. The slicer runs with network access blocked. Review settings and tolerances in Bambu Studio before considering any physical trial.

By default a successful run creates a fresh `print-check-*` folder beside the STL. Use `--out existing-directory` to set its parent. `files` lists plates inside `outputDirectory` in profile order. CLI output includes the absolute folder path. MCP and the saved `report.json` use only the folder name. No STL or existing export is modified. An inconclusive run does not publish trial plates.

## Connect an agent

Keep the entire kit including `SKILL.md` together in a project skill folder. For MCP, the unsigned [desktop bundle](https://github.com/NextRealStudio/print-check/releases/download/v0.3.0/print-check-0.3.0.mcpb) provides two read-only tools. Verify the SHA-256 before installation. Choose a dedicated folder of regular files without links. The client may share tool results with its model provider.

Alternatively configure the stdio server from the full kit, using absolute paths and supplying relative filenames in calls.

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
- For authorized local slicing, use the full kit on a compatible Mac and append `"--enable-local-fix"` after the input folder in `args`. This exposes `fix_print` with `{"stl":"part.stl","printer":"a1-mini"}`. Only enable it for a dedicated writable folder. Results are saved in a new subdirectory there.

Allow about six minutes for a trial with three slices. If the server receives an MCP cancellation during slicing, the running slice may still finish in the temporary workspace. The server discards the trial and skips further slices. A client timeout alone may leave a trial running. Check the output folder before retrying.

The public 0.2.0 browser, installer and older registry entry remain separate. Use the 0.3.0 release files for the new features.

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

The optional GitHub Actions example is inactive here. To use it in a suitable project, review and copy `examples/ci/print-check.yml` to `.github/workflows/` and `examples/ci/check-slices.mjs` to `.github/scripts/`. This older example fetches the pinned 0.2.0 ZIP and verifies its SHA-256. For 0.3.0, use the local checker as shown above. A hosted runner sees your files, and logs can contain part names and results.

## Test the code

For development with Node 22.12+ or 24, run `npm ci --ignore-scripts`, `npm run build` and `npm test`. The build bundles the engine and fflate from `lib/cli.mjs` into `bin/check.mjs`. The shipped tools run offline with Node 20+ without npm.

On a Mac with the local slicing prerequisites, run `PRINT_CHECK_TEST_BAMBU=1 npm test` and `PRINT_CHECK_TEST_BAMBU=1 python3 -I -B test/slice_local_test.py -v` for the optional end-to-end checks. These tests run Bambu Studio against diagnostic parts in temporary directories.

## License

The [MIT License](LICENSE) covers the original Print Check engine, CLI, MCP server, tests, code examples and documentation in `lib/`, `bin/`, `test/`, `examples/`, `README.md` and `SKILL.md`.

The CLI bundles fflate 0.8.2, which retains its [own MIT notice](third-party/fflate/LICENSE.txt). Keep both notices when redistributing the bundled CLI.

The Print Check license excludes the sample files under `public/example/`, including sliced plates and printer profiles. The published v0.2.0 archives are unchanged.
