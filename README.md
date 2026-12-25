# Print Check 0.2.0 by Next Everything

Beta. Compare one STL in millimeters with its corresponding Bambu Studio sliced plate. The sample toolpaths are test data for the checker only. Do not send them to a printer.

[Interactive examples](https://printcheck.nexteverything.io/) · [Set up an agent](https://printcheck.nexteverything.io/skills) · [Manifest](https://printcheck.nexteverything.io/agent.json) · [Input limits](SKILL.md)

## Install the skill from GitHub

From a project directory, select the client and project scope in the installer.

```sh
npx --yes --ignore-scripts skills@1.12.2 add NextRealStudio/print-check --skill print-check
```

With a compatible agent, ask it to check the original STL against the corresponding sliced plate before handing off files. If you already have this skill installed, use the existing copy or review the update before replacing it.

## Install the local MCP server

Download the [desktop bundle for v0.2.0](https://github.com/NextRealStudio/print-check/releases/download/v0.2.0/print-check-0.2.0.mcpb) or review the [release notes and checksums](https://github.com/NextRealStudio/print-check/releases/tag/v0.2.0). The bundle is unsigned. Verify its SHA-256 before installing.

Use an MCPB client with Node.js 20+ support. Select a dedicated input directory and give `check_print` the STL and sliced plate filenames relative to that directory. The server reads inputs locally. Your AI client may share the report with its model provider.

## Try it without a project install

In a fresh project you can try two local sample comparisons without cloning a repository. The command downloads the versioned CLI from Next Everything and runs it with Node.js 20+ and npm.

```sh
npx --yes --ignore-scripts https://printcheck.nexteverything.io/releases/print-check-0.2.0.tgz --demo
```

To install the skill in one project, replace `--demo` with `--install-skill` for Codex or `--install-skill claude` for Claude Code. The skill is optional. For a required check, invoke the CLI from your existing script after the slicer exits. Always keep an inconclusive result visible.

## Run from a clone

Use Node.js 20 or later from this directory. Both the CLI and the local MCP server run offline with no package installation.

```sh
node bin/check.mjs public/example/sample.stl public/example/classic.gcode.3mf --json
```

Classic reports six missing features and exits with code 1. Substitute arachne.gcode.3mf to get zero findings and exit 0. Code 2 means invalid input or inconclusive analysis. A clear check cannot confirm the printed width or the performance of a part.

## Use in an agent

See SKILL.md for input, output and limitations. The local MCP server accepts JSON-RPC on stdin. Replace both example paths in your client's configuration. Restrict its inputs to a dedicated folder of regular files. It does not need write access.

```json
{
  "mcpServers": {
    "print-check": {
      "command": "node",
      "args": ["/path/to/print-check/bin/mcp.mjs", "/path/to/print-check/public/example"]
    }
  }
}
```

Call check_print with {"stl":"sample.stl","gcode":"classic.gcode.3mf"}. The server returns the JSON report in structuredContent and text. This program runs locally. Your MCP client controls what information from the report it passes on to an AI service.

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

## Compare three profiles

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

The optional GitHub Actions example is inactive here. To use it in a suitable project, review and copy `examples/ci/print-check.yml` to `.github/workflows/` and `examples/ci/check-slices.mjs` to `.github/scripts/`. The workflow fetches the pinned ZIP and verifies its SHA-256. A hosted runner sees your files, and logs can contain part names and results.

## Test the code

Optional for developers. Run `npm ci --ignore-scripts` to install fflate for the source tests, then `npm test`. The shipped CLI bundles fflate for offline use. The full test suite is separate from the runtime.

## License

The [MIT License](LICENSE) covers the original Print Check engine, CLI, MCP server, tests, code examples and documentation in `lib/`, `bin/`, `test/`, `examples/`, `README.md` and `SKILL.md`.

The CLI bundles fflate 0.8.2, which retains its [own MIT notice](third-party/fflate/LICENSE.txt). Keep both notices when redistributing the bundled CLI.

The Print Check license excludes the sample files under `public/example/`, including sliced plates and printer profiles. The published v0.2.0 archives are unchanged.
