#!/usr/bin/env node
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { analyze } from './check.mjs'
import { getGcode, MAX_STL_BYTES, MAX_PLATE_BYTES } from './inputs.mjs'

const help = `NextEverything / Print Check

  node bin/check.mjs <part.stl> <plate.gcode.3mf|plate.gcode> [--json]

Compare one STL (mm, up to 32 MiB) with a single Bambu Studio or OrcaSlicer sliced plate
(up to 64 MiB compressed and expanded). Keep the original part orientation.
Checks for narrow sections missing from extrusion paths. No printer connection.

  0  clear     No missing sections detected within scope
  1  issues    Inspect the reported layers in the slicer
  2  unknown   Inconclusive check, invalid input or usage error

Example:
  node bin/check.mjs public/example/sample.stl public/example/classic.gcode.3mf --json`

export function readInput(name, root, limit, label) {
  let path = name
  let fd
  try {
    if (root) {
      // MCP paths are always relative. Reject symlinks in every component and
      // alternate data streams, even if a link would resolve within the root.
      path = root
      for (const component of name.split(/[\\/]/)) {
        if (component === '.') continue
        if (!component || component === '..' || /[:\0]/.test(component)) {
          throw new Error('Use relative paths inside the configured input folder.')
        }
        path = join(path, component)
        if (lstatSync(path).isSymbolicLink()) throw new Error('Symbolic links are not allowed.')
      }
      if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw new Error('Use a regular file inside the input folder.')
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (root ? constants.O_NOFOLLOW : 0))
    const info = fstatSync(fd)
    if (!info.isFile()) throw new Error(`${label} input must be a regular file.`)
    if (root) {
      const current = lstatSync(path)
      if (realpathSync(path) !== path || current.dev !== info.dev || current.ino !== info.ino || info.nlink !== 1) {
        throw new Error('Choose a regular file without links inside the input folder.')
      }
    }
    if (!info.size) throw new Error(`${label} input is empty.`)
    if (info.size > limit) throw new Error(`${label} exceeds ${limit / 1024 / 1024} MiB.`)
    const data = new Uint8Array(info.size)
    for (let offset = 0; offset < data.length;) {
      const n = readSync(fd, data, offset, data.length - offset, offset)
      if (!n) throw new Error(`${label} changed while reading. Retry after export.`)
      offset += n
    }
    return data
  } catch (error) {
    // Do not leak absolute host paths in protocol responses.
    if (error.code) throw new Error(`Cannot read ${label} input. Check the file path and permissions.`)
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function checkFiles(stl, gcode, root) {
  if (!/\.stl$/i.test(stl) || !/\.(gcode|3mf)$/i.test(gcode)) {
    throw new Error('Expected an STL and either a .gcode file or a sliced .3mf file.')
  }
  const model = readInput(stl, root, MAX_STL_BYTES, 'STL')
  const text = getGcode(readInput(gcode, root, MAX_PLATE_BYTES, 'Plate'), gcode)
  return analyze(model, text)
}

export function main(args) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(help)
    return 0
  }
  const json = args.includes('--json')
  const files = args.filter(arg => arg !== '--json')
  try {
    if (files.length !== 2 || files.some(arg => arg.startsWith('--'))) {
      throw new Error('Expected two file paths. Run node bin/check.mjs --help for usage.')
    }
    const report = checkFiles(...files)
    if (json) console.log(JSON.stringify(report))
    else {
      console.log(`${report.status.toUpperCase()}  ${report.summary}`)
      console.log(`Layers checked: ${report.checkedLayers} of ${report.layers}`)
      for (const issue of report.issues) {
        console.log(`  ${issue.id}  ${issue.label}  width ${issue.widthMm} mm  XY (${issue.xMm}, ${issue.yMm}) mm  layers ${issue.fromLayer}–${issue.toLayer}`)
      }
      for (const note of report.notes) console.log(`  ${note}`)
    }
    return report.status === 'clear' ? 0 : report.status === 'issues' ? 1 : 2
  } catch (error) {
    if (json) console.log(JSON.stringify({ schemaVersion: '1.0', status: 'unknown', nextAction: 'review_inputs', summary: error.message, issues: [], layers: 0,
      checkedLayers: 0, modelBounds: [0, 0, 0, 0, 0, 0], notes: [], error: 'CHECK_FAILED' }))
    else console.error(`Print Check: ${error.message}`)
    return 2
  }
}

if (process.argv[1] && process.argv[1] !== '-' && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2))
}
