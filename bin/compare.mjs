#!/usr/bin/env node
// Compare local exports of the same, identically oriented STL. No slicer or printer calls.
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { checkFiles } from './check.mjs'

const help = `Next Everything / Print Check
Usage: node bin/compare.mjs part.stl baseline.gcode.3mf alternative.gcode [more plates...] [--json]
Use 2 to 8 matching Bambu Studio or OrcaSlicer exports in the same orientation and scale.
Input 1 is the baseline. Exit 0 for a clear baseline, 1 for issues even with a
suggested alternative, 2 for an inconclusive comparison or invalid input.`

const count = n => Number.isSafeInteger(n) && n >= 0
const quantity = n => Number.isFinite(n) && n >= 0 ? n : null
const delta = (a, b) => a === null || b === null ? null : Number((a - b).toFixed(4))
const maxRanges = 16

// Counts include checked positions in an inferred top, so a missing collar can
// be compared with the full-height slice. Never count them as recorded layers.
function coverageKey(r) {
  const e = r?.evidence
  const c = e?.coverage
  const top = e?.inferredTop
  if (r?.schemaVersion !== '1.0' || !c || !Array.isArray(r.issues) ||
      !['issues', 'clear'].includes(r.status) || !Array.isArray(r.modelBounds) ||
      r.modelBounds.length !== 6 || !r.modelBounds.every(Number.isFinite) ||
      !count(r.layers) || r.layers < 2 || !count(r.checkedLayers) || r.checkedLayers > r.layers ||
      c.comparedLayers !== r.layers || !count(c.sectionLayers) || !count(c.withPath) ||
      !count(c.withoutPath) || c.withPath + c.withoutPath !== c.sectionLayers ||
      !Number.isFinite(e.lastLayerZMm) ||
      (e.layerGrid !== undefined && (typeof e.layerGrid !== 'string' || !e.layerGrid))) return null
  if (r.status === 'clear') {
    if (r.issues.length || c.withoutPath || top || r.nextAction !== 'continue_checks') return null
  } else if (!r.issues.length || !c.withoutPath || r.nextAction !== 'inspect_and_reslice') return null
  if (top && (!count(top.missingLayers) || !top.missingLayers || !count(top.checkedPositions) ||
              top.checkedPositions > top.missingLayers || top.expectedLayers !== r.layers + top.missingLayers ||
              !Number.isFinite(top.declaredHeightMm))) return null
  const sampled = r.checkedLayers + (top?.checkedPositions ?? 0)
  const expected = top?.expectedLayers ?? r.layers
  if (sampled < 2 || c.sectionLayers < sampled || !r.issues.every(i =>
    count(i?.fromLayer) && i.fromLayer >= 1 && count(i.toLayer) && i.toLayer > i.fromLayer &&
    i.toLayer <= expected && i.evidence?.inferredLayers === Math.max(0, i.toLayer - Math.max(r.layers, i.fromLayer - 1))
  )) return null
  // Older 1.0 reports lack a layerGrid. Never mix them with a grid-aware result.
  return JSON.stringify([r.modelBounds, expected, top?.declaredHeightMm ?? e.lastLayerZMm,
    e.layerGrid, sampled, c.sectionLayers, e.ringSections ?? 0,
    e.method, e.maxWidthMm, e.xyToleranceMm, e.minConsecutiveLayers])
}

function compact({name, report}, index, valid) {
  const evidence = report?.evidence ?? {}
  const warnings = []
  const ranges = new Map()
  if (valid) {
    for (const {fromLayer, toLayer, evidence:{inferredLayers}} of report.issues) {
      const key = fromLayer + '-' + toLayer
      if (!ranges.has(key)) ranges.set(key, {fromLayer, toLayer, inferredLayers, count:0})
      ranges.get(key).count++
    }
    if (ranges.size > maxRanges) warnings.push('Additional ranges omitted. Run check_print for all findings.')
    if (evidence.inferredTop) warnings.push('The positions above the last recorded layer are inferred. Verify the model and orientation.')
  } else {
    warnings.push(report?.status === 'unknown' && report.summary ? report.summary : 'Incomplete coverage or inconsistent checker result.')
  }
  const width = valid && evidence.widthExample
  const widthExample = width && quantity(width.extraMm) !== null ? width : null
  if (widthExample) warnings.push('A planned line exceeds the model width. Inspect tolerances.')
  return {
    index:index + 1, name, slicer:evidence.slicer ?? null, status:valid ? report.status : 'unknown',
    findings:valid ? report.issues.length : null,
    recordedLayers:report?.layers ?? null, checkedLayers:report?.checkedLayers ?? null,
    inferredMissingLayers:valid ? evidence.inferredTop?.missingLayers ?? 0 : null,
    sectionLayers:evidence.coverage?.sectionLayers ?? null,
    estimatedSeconds:quantity(evidence.estimatedSeconds), estimatedFilamentG:quantity(evidence.estimatedFilamentG),
    secondsChange:null, filamentChangeG:null, widthExample,
    layerRanges:[...ranges.values()].slice(0, maxRanges), warnings
  }
}

function review(candidates) {
  const first = candidates[0]
  const width = first.widthExample
  const sameFeature = width && [width.xMm, width.yMm, width.sectionWidthMm].every(Number.isFinite) &&
    candidates.every(({widthExample:w}) =>
    w && w.xMm === width.xMm && w.yMm === width.yMm && w.sectionWidthMm === width.sectionWidthMm)
  let pick = first
  let reason = 'Only clear alternative with matching coverage. Review dimensions independently.'
  if (candidates.length > 1) {
    if (sameFeature) {
      for (const row of candidates) if (row.widthExample.extraMm < pick.widthExample.extraMm) pick = row
      reason = 'Smallest reported excess at matching XY and model width among clear alternatives. Input order breaks ties.'
    } else {
      reason = 'First clear alternative in input order. The width examples do not support a ranking.'
    }
  }
  return {index:pick.index, name:pick.name, reason}
}

const inconclusive = (summary, profiles = [], warnings = []) => ({
  schemaVersion:'1.0', status:'unknown', nextAction:'review_inputs', summary,
  recommendation:null, profiles, warnings
})

export function compareReports(entries) {
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 8 ||
      !entries.every(item => typeof item?.name === 'string' && item.name.length)) {
    throw new TypeError('Provide one to eight named checker reports.')
  }
  const keys = entries.map(({report}) => coverageKey(report))
  const profiles = entries.map((entry,i) => compact(entry,i,keys[i] !== null))
  const warnings = ['Inspect width and fit separately. A missing width example does not imply a dimensional match.']
  if (keys.includes(null)) return inconclusive('At least one check is inconclusive. Verify inputs before choosing a variant.', profiles, warnings)
  if (keys.some(key => key !== keys[0])) return inconclusive('Coverage differs. Use the same model, orientation and layer settings.', profiles, warnings)
  if (entries.length > 1 && !entries[0].report.evidence.layerGrid) warnings.push('Legacy reports lack an exact layer grid. Verify that layer heights match.')
  const [base, ...alternatives] = profiles
  if (alternatives.some(row => row.slicer !== base.slicer)) {
    warnings.push('Slicers differ. Check the machine and material settings. Time and filament deltas across slicers are unavailable.')
  }
  for (const row of profiles) {
    if (row.slicer !== base.slicer) continue
    row.secondsChange = delta(row.estimatedSeconds, base.estimatedSeconds)
    row.filamentChangeG = delta(row.estimatedFilamentG, base.estimatedFilamentG)
  }
  const candidates = alternatives.filter(row => row.status === 'clear')
  if (base.status === 'clear' && candidates.length < alternatives.length) {
    warnings.push('Only profile 1 determines the clear baseline status. At least one alternative has missing paths.')
  }
  const result = {
    schemaVersion:'1.0', status:base.status, nextAction:entries[0].report.nextAction,
    summary:entries[0].report.summary, recommendation:null, profiles, warnings
  }
  if (base.status === 'issues' && candidates.length) {
    result.nextAction = 'review_alternative'
    result.recommendation = review(candidates)
    result.summary = 'Baseline has missing paths. Review profile ' + result.recommendation.index + ' for coverage and tolerances.'
  }
  return result
}

export function compareFiles(stl, plates, root) {
  if (typeof stl !== 'string' || !Array.isArray(plates) || plates.length < 2 || plates.length > 8 ||
      !plates.every(p => typeof p === 'string' && p.length)) {
    throw new TypeError('Provide one STL and two to eight plate paths.')
  }
  return compareReports(plates.map(path => {
    const name = path.split(/[\\/]/).pop() || 'plate'
    try {
      return {name, report:checkFiles(stl, path, root)}
    } catch (error) {
      return {name, report:{status:'unknown', summary:error.message}}
    }
  }))
}

export function main(args) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(help)
    return 0
  }
  let comparison
  try {
    const files = args.filter(arg => arg !== '--json')
    if (files.some(arg => arg.startsWith('--'))) throw new Error('Unexpected option. Use --help for usage.')
    comparison = compareFiles(files[0], files.slice(1))
  } catch (error) {
    comparison = inconclusive(error.message)
  }
  if (args.includes('--json')) console.log(JSON.stringify(comparison))
  else {
    console.log(comparison.status.toUpperCase(), comparison.summary)
    for (const row of comparison.profiles) {
      console.log(row.index, JSON.stringify(row.name), row.status, 'findings', row.findings ?? '?',
        'seconds', row.estimatedSeconds ?? '?', 'grams', row.estimatedFilamentG ?? '?')
      if (row.widthExample) console.log('  Example line excess in mm', row.widthExample.extraMm)
      for (const warning of row.warnings) console.log(' ', warning)
    }
    if (comparison.recommendation) console.log(comparison.recommendation.reason)
    for (const warning of comparison.warnings) console.log(warning)
  }
  return {clear:0, issues:1, unknown:2}[comparison.status]
}

if (process.argv[1] && process.argv[1] !== '-' && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2))
}
