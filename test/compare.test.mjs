import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { checkFiles } from '../bin/check.mjs'
import { compareFiles, compareReports } from '../bin/compare.mjs'

const root = fileURLToPath(new URL('../public/example', import.meta.url))
const model = 'sample.stl'
const plates = ['classic.gcode.3mf', 'arachne.gcode.3mf', 'thin.gcode.3mf']
const examples = plates.map(name => ({name, report:checkFiles(model, name, root)}))

test('profiles compare to the original and retain baseline issues when an alternative is clear', () => {
  const result = compareFiles(model, plates, root)
  assert.equal(result.schemaVersion, '1.0')
  assert.equal(result.status, 'issues')
  assert.equal(result.nextAction, 'review_alternative')
  assert.deepEqual(result.profiles.map(p => p.status), ['issues', 'clear', 'clear'])
  assert.deepEqual(result.profiles.map(p => p.findings), [6, 0, 0])
  assert.deepEqual(result.profiles[0].layerRanges, [{fromLayer:7,toLayer:26,inferredLayers:0,count:6}])
  assert.deepEqual(result.profiles.map(p => p.secondsChange), [0, 12, 14])
  assert.deepEqual(result.profiles.map(p => p.filamentChangeG), [0, 0.04, 0.04])
  assert.equal(result.recommendation.index, 3)
  assert.equal(result.recommendation.name, plates[2])
  assert.equal(result.profiles[2].widthExample.extraMm, 0.0429)
  assert.match(result.recommendation.reason, /excess/)
  assert.equal(result.profiles[0].widthExample, null)
  assert.deepEqual(result, compareReports(examples))
})

test('inferred top positions remain distinct from recorded coverage', () => {
  const result = compareFiles('ring/collar.stl', ['ring/classic.gcode','ring/arachne.gcode'], root)
  assert.equal(result.status, 'issues')
  const [base, alt] = result.profiles
  assert.deepEqual([base.recordedLayers, base.checkedLayers, base.inferredMissingLayers], [6,0,8])
  assert.deepEqual(base.layerRanges, [{fromLayer:7, toLayer:14, inferredLayers:8, count:1}])
  assert.deepEqual([alt.recordedLayers, alt.checkedLayers, alt.inferredMissingLayers], [14,8,0])
  assert.equal(alt.filamentChangeG, 0.01)
  assert.equal(result.recommendation.index, 2)
  assert.ok(base.warnings.some(w => w.includes('inferred')))
})

test('a single baseline is sufficient to stop reslicing, and clear baselines stay primary', () => {
  for (const entries of [[examples[1]], [examples[1], examples[0], examples[2]]]) {
    const result = compareReports(entries)
    assert.equal(result.status, 'clear')
    assert.equal(result.nextAction, 'continue_checks')
    assert.equal(result.recommendation, null)
  }
  for (const entries of [[examples[0]], [examples[0], examples[0]]]) {
    const result = compareReports(entries)
    assert.equal(result.status, 'issues')
    assert.equal(result.nextAction, 'inspect_and_reslice')
    assert.equal(result.recommendation, null)
  }
  assert.ok(compareReports([examples[1], examples[0]]).warnings.some(w => w.includes('alternative has missing paths')))
})

test('an uncertain profile, mismatched sampling or missing evidence stops comparison', () => {
  for (const change of [
    r => { r.status = 'unknown' },
    r => { r.evidence.layerGrid += 'changed' },
    r => { delete r.evidence.layerGrid },
    r => { r.evidence.coverage.withPath-- },
    r => { r.checkedLayers = 1 },
    r => { r.modelBounds[5]++ },
    r => { r.evidence.coverage = null }
  ]) {
    const entries = structuredClone(examples)
    change(entries[2].report)
    const result = compareReports(entries)
    assert.equal(result.status, 'unknown', String(change))
    assert.equal(result.nextAction, 'review_inputs')
    assert.equal(result.recommendation, null)
    assert.equal(result.profiles[1].secondsChange, null)
    assert.equal(result.profiles[0].findings, 6)
  }
})

test('missing estimates stay null, missing or different width examples disable ranking', () => {
  for (const change of [e => { delete e.widthExample }, e => { e.widthExample.xMm++ }]) {
    const entries = structuredClone(examples)
    change(entries[2].report.evidence)
    delete entries[1].report.evidence.estimatedSeconds
    delete entries[0].report.evidence.estimatedFilamentG
    const result = compareReports(entries)
    assert.equal(result.recommendation.index, 2)
    assert.match(result.recommendation.reason, /input order/)
    assert.equal(result.profiles[1].estimatedSeconds, null)
    assert.equal(result.profiles[1].secondsChange, null)
    assert.equal(result.profiles[2].filamentChangeG, null)
  }
})

test('bad paths, unreadable files and malformed requests cannot lead to a suggestion', () => {
  for (const path of ['missing.gcode', '../example/arachne.gcode.3mf', root + '/thin.gcode.3mf']) {
    const result = compareFiles(model, [plates[0],path], root)
    assert.equal(result.status, 'unknown')
    assert.equal(result.profiles[1].status, 'unknown')
    assert.equal(result.profiles[1].findings, null)
    assert.equal(result.recommendation, null)
    assert.ok(!JSON.stringify(result).includes(root))
  }
  assert.throws(() => compareReports([]))
  assert.throws(() => compareFiles(model, [plates[0]], root))
  assert.throws(() => compareFiles(model, Array(9).fill(plates[0]), root))
})

test('CLI is runnable offline outside the project with consistent JSON and exit codes', () => {
  const script = fileURLToPath(new URL('../bin/compare.mjs', import.meta.url))
  for (const [files, expected] of [[plates,1], [plates.slice(1),0], [[plates[0],'absent.gcode'],2], [[],2]]) {
    const run = spawnSync(process.execPath, [script,model,...files,'--json'], {cwd:root,encoding:'utf8',timeout:15000})
    assert.ifError(run.error)
    assert.equal(run.status, expected, run.stderr)
    assert.equal(JSON.parse(run.stdout).status, ['clear','issues','unknown'][expected])
  }
})
