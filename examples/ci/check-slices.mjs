#!/usr/bin/env node
// Run after export finishes. Keep the input tree unchanged during the check.
// node check-slices.mjs --checker ./print-check/bin/check.mjs --dir ./prints
import { spawnSync } from 'node:child_process'
import { lstatSync, opendirSync } from 'node:fs'
import { join, parse, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

const statuses = ['clear', 'issues', 'unknown']
const actions = ['continue_checks', 'inspect_and_reslice', 'review_inputs']
const unknown = reason => ({ status: 'unknown', reason })

// Check every component of the supplied paths, including the input root.
function validatePath(path, directory = false) {
  let current = parse(path).root
  for (const name of path.slice(current.length).split(sep).filter(Boolean)) {
    current = join(current, name)
    const stat = lstatSync(current)
    if (stat.isSymbolicLink()) throw new Error('Symbolic links are not allowed.')
    if (current === path && !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)) {
      throw new Error(directory ? 'Expected an input directory.' : 'Expected an unlinked regular file.')
    }
  }
}

function collect(root) {
  const groups = new Map()
  let entries = 0
  function visit(folder, depth) {
    if (depth > 8) throw new Error('More than 8 directory levels.')
    const dir = opendirSync(join(root, folder))
    try {
      for (let entry; (entry = dir.readSync());) {
        if (++entries > 512) throw new Error('More than 512 directory entries.')
        const { name } = entry
        const file = folder + name
        if (/[\x00-\x1f:\\]|\uFFFD/.test(name)) throw new Error('Unsupported file name.')
        if (entry.isSymbolicLink()) throw new Error('Symbolic link rejected: ' + file)
        if (entry.isDirectory()) {
          visit(file + '/', depth + 1)
          continue
        }
        if (!entry.isFile()) throw new Error('Expected a regular file: ' + file)
        const ext = name.match(/\.(stl|gcode(?:\.3mf)?)$/i)?.[0]
        if (!ext) continue
        const stem = name.slice(0, -ext.length)
        if (!stem) throw new Error('Missing file stem: ' + file)
        const part = folder + stem
        if (!groups.has(part)) groups.set(part, { models: [], plates: [] })
        if (groups.size > 32) throw new Error('More than 32 parts.')
        const group = groups.get(part)
        const files = ext.toLowerCase() === '.stl' ? group.models : group.plates
        files.push(join(root, file))
      }
    } finally {
      dir.closeSync()
    }
  }
  visit('', 0)
  if (!groups.size) throw new Error('No STL and sliced plate pairs found.')
  return groups
}

function check(checker, stl, plate) {
  validatePath(stl)
  validatePath(plate)
  const run = spawnSync(process.execPath, [checker, stl, plate, '--json'], {
    encoding: 'utf8', timeout: 50_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024
  })
  if (run.error || run.signal) return unknown('Checker failed or exceeded its time or output limit.')
  try {
    const { schemaVersion, status, nextAction, issues, summary, layers, checkedLayers } = JSON.parse(run.stdout)
    const code = run.status
    if (schemaVersion !== '1.0' || !statuses[code] || status !== statuses[code] ||
        nextAction !== actions[code] || !Array.isArray(issues) || (issues.length > 0) !== (code === 1) ||
        !Number.isInteger(layers) || !Number.isInteger(checkedLayers)) {
      return unknown('Unexpected checker result or exit code.')
    }
    if (code === 2) return unknown(summary.slice(0, 250))
    if (code === 0) return { status, checkedLayers }
    const gaps = issues.slice(0, 6).map(({ sectionKind, widthMm, xMm, yMm, fromLayer, toLayer, evidence }) => ({
      kind: sectionKind, widthMm, xyMm: [xMm, yMm], layers: [fromLayer, toLayer],
      line: evidence.firstLayerGcodeLine, inferredLayers: evidence.inferredLayers || undefined
    }))
    return { status, recordedLayers: layers, missing: issues.length, gaps }
  } catch {
    return unknown('Invalid checker JSON.')
  }
}

function main() {
  const { values } = parseArgs({ options: { checker: { type: 'string' }, dir: { type: 'string' } } })
  if (!values.dir || !values.checker) throw new Error('Provide --checker <bin/check.mjs> and --dir <prints>.')
  const root = resolve(values.dir)
  const checker = resolve(values.checker)
  validatePath(root, true)
  validatePath(checker)
  const groups = collect(root)
  const results = []
  let checked = 0
  for (const part of [...groups.keys()].sort()) {
    const { models, plates } = groups.get(part)
    if (models.length !== 1 || plates.length !== 1) {
      results.push({ part, ...unknown('Expected one STL and one sliced plate.'), models: models.length, plates: plates.length })
      continue
    }
    results.push({ part, ...check(checker, models[0], plates[0]) })
    checked++
  }
  const code = Math.max(...results.map(row => statuses.indexOf(row.status)))
  process.exitCode = code
  return { status: statuses[code], nextAction: actions[code], checked, results }
}

try {
  console.log(JSON.stringify(main()))
} catch (error) {
  process.exitCode = 2
  console.log(JSON.stringify({ ...unknown(error.code ? 'Check paths, permissions and arguments (' + error.code + ').' : error.message), nextAction: actions[2] }))
}
