import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { analyze } from '../lib/check.mjs'
import { getGcode } from '../lib/inputs.mjs'

const load = name => readFileSync(new URL('../public/example/' + name, import.meta.url))
const coupon = load('sample.stl')
const plate = mode => getGcode(load(mode + '.gcode.3mf'), mode + '.gcode.3mf')

test('Bambu Studio Classic drops six known ribs over the exact layer span', () => {
  const result = analyze(coupon, plate('classic'))
  assert.equal(result.status, 'issues', result.summary)
  assert.equal(result.schemaVersion, '1.0')
  assert.equal(result.nextAction, 'inspect_and_reslice')
  assert.match(result.notes[0], /XY.*estimated.*heuristic/)
  assert.deepEqual(result.modelBounds, [-18, -7, 0, 18, 7, 5.2])
  assert.equal(result.layers, 26)
  assert.equal(result.checkedLayers, 20)
  assert.deepEqual(result.issues.map(r => r.widthMm), [0.16, 0.20, 0.24, 0.28, 0.32, 0.36])
  assert.deepEqual(result.issues.map(r => r.xMm), [-16.5, -13.5, -10.5, -7.5, -4.5, -1.5])
  for (const r of result.issues) {
    assert.equal(r.fromLayer, 7)
    assert.equal(r.toLayer, 26)
    assert.equal(r.yMm, 0)
  }
  assert.deepEqual(result.issues[0].bounds, [-16.58, -5, 1.2, -16.42, 5, 5.2])
})

for (const mode of ['arachne', 'thin']) {
  test('Bambu Studio ' + mode + ' has paths on all coupon ribs', () => {
    const result = analyze(coupon, plate(mode))
    assert.equal(result.status, 'clear', result.summary)
    assert.equal(result.schemaVersion, '1.0')
    assert.equal(result.nextAction, 'continue_checks')
    assert.deepEqual(result.issues, [])
    assert.equal(result.checkedLayers, 20)
  })
}

test('motion variants preserve modal Z and mismatched extrusion heights fail closed', () => {
  const good = plate('arachne')
  const bad = good.replaceAll(/^G1 Z1\.[46]$/gm, 'G1 Z2.7')
  assert.notEqual(good, bad)
  for (const command of ['G1', 'G01', 'g1']) {
    const normalize = text => text.replaceAll(/^G1 /gm, command + ' ')
    assert.equal(analyze(coupon, normalize(good)).status, 'clear')
    const result = analyze(coupon, normalize(bad))
    assert.equal(result.status, 'unknown')
    assert.match(result.summary, /Extrusion Z/)
    assert.equal(result.schemaVersion, '1.0')
    assert.equal(result.nextAction, 'review_inputs')
  }
  assert.equal(analyze(coupon, good.replaceAll(/^G1 Z1\.4$/gm, 'G01Z1.4')).status, 'unknown')
  assert.equal(analyze(coupon, good.replaceAll(/^; FEATURE: Outer wall$/gm, '; FEATURE: ' + 'x'.repeat(257))).status, 'unknown')
  assert.equal(analyze(null, null).nextAction, 'review_inputs')
})

test('mismatched geometry, wrong object placement and unsupported jobs return unknown', () => {
  const good = plate('arachne')
  const rotated = Buffer.from(coupon)
  const shifted = Buffer.from(coupon)
  for (let i = 96; i < coupon.length; i += 50) {
    for (let j = i; j < i + 36; j += 12) {
      const x = coupon.readFloatLE(j), y = coupon.readFloatLE(j+4)
      rotated.writeFloatLE(y, j); rotated.writeFloatLE(-x, j+4)
      // Moving the ribs leaves the base, height and overall bounds unchanged.
      if (Math.abs(y) < 6) shifted.writeFloatLE(x + 0.95, j)
    }
  }
  assert.equal(analyze(rotated, good).status, 'unknown')
  assert.equal(analyze(shifted, good).status, 'unknown')
  assert.equal(analyze(coupon, good, {offsetXY:[90,90]}).status, 'clear')
  assert.equal(analyze(coupon, good, {offsetXY:[40,30]}).status, 'unknown')
  for (const text of [
    '', good.slice(0, -10000),
    good.replace('; CHANGE_LAYER', 'M82\n; CHANGE_LAYER'),
    good.replace('; CHANGE_LAYER', '; CHANGE_LAYER\nM82'),
    good.replace('; CHANGE_LAYER', '; CHANGE_LAYER\nG91'),
    good.replace('; OBJECT_ID:', '; OBJECT_ID: 888\n; OBJECT_ID:'),
    good.replace('; Z_HEIGHT: 0.2', '; Z_HEIGHT: 0.93'),
    good.replace('; raft_layers = 0', '; raft_layers = 1')
  ]) assert.equal(analyze(coupon, text).status, 'unknown')
  for (const bad of [coupon.subarray(0, 70), coupon.subarray(0, -1), new Uint8Array(), null]) {
    assert.equal(analyze(bad, good).status, 'unknown')
  }
})

// Independently generated ASCII prisms. The high features are detached in
// section, oblique to both axes, and sit on a sparse perimeter-only base.
function prism(cx,cy,w,d,z0,z1,angle=0) {
  const a = Math.cos(angle), b = Math.sin(angle)
  const faces = [[0,1,2,3],[4,7,6,5],[0,4,5,1],[1,5,6,2],[2,6,7,3],[3,7,4,0]]
  const points = [z0,z1].flatMap(z => [[-1,-1],[1,-1],[1,1],[-1,1]].map(([i,j]) =>
    [cx + a*i*w/2 - b*j*d/2, cy + b*i*w/2 + a*j*d/2, z]))
  const facet = ids => ['facet normal 0 0 0', 'outer loop',
    ...ids.map(i => 'vertex ' + points[i].join(' ')), 'endloop', 'endfacet'].join('\n')
  return faces.flatMap(([p,q,r,s]) => [facet([p,q,r]),facet([r,s,p])]).join('\n')
}
const ascii = parts => new TextEncoder().encode(['solid specimen', ...parts, 'endsolid specimen'].join('\n'))
const base = prism(0,0,20,20,3,3.2)
const model = ascii([base, prism(-4,0,0.31,7,3.2,4,Math.PI/4), prism(4,0,0.61,7,3.2,4,Math.PI/4)])
function synthetic(withLeft) {
  const rib = x => 'G1 X' + (x-2) + ' Y72\nG1 X' + (x+2) + ' Y68 E.1'
  const outline = 'G1 X50.2 Y60.2\nG1 X69.8 E1\nG1 Y79.8 E1\nG1 X50.2 E1\nG1 Y60.2 E1'
  const lines = ['; BambuStudio 02.08', '; total layer number: 5', '; use_relative_e_distances = 1']
  for (let n = 1; n <= 5; n++) {
    lines.push('; CHANGE_LAYER','; Z_HEIGHT: ' + n/5,'; LAYER_HEIGHT: 0.2','; OBJECT_ID: 2','G0 Z' + n/5,
      '; FEATURE: Outer wall', n === 1 ? outline : rib(64))
    if (n > 1) {
      if (withLeft.includes(n)) lines.push(rib(56))
      // These pass through the missing feature but are not model extrusions.
      lines.push('G1 X54 Y72', 'G1 X58 Y68 E-.4', '; FEATURE: Support', rib(56),
        '; SKIPPABLE_START', '; FEATURE: Outer wall', rib(56), '; SKIPPABLE_END')
    }
  }
  return [...lines, '; MACHINE_END_GCODE_START'].join('\r\n')
}
test('rotated, off-origin ASCII model uses caliper width and ignores sparse interiors, travel and support', () => {
  const result = analyze(model, synthetic([2,5]))
  assert.equal(result.status, 'issues', result.summary)
  assert.equal(result.issues.length, 1)
  const [r] = result.issues
  assert.deepEqual([r.xMm, r.yMm, r.widthMm, r.fromLayer, r.toLayer], [-4,0,0.31,3,4])
  assert.deepEqual([r.bounds[2],r.bounds[5]], [3.4,3.8])
  assert.equal(analyze(model, synthetic([2,3,4,5])).status, 'clear')
  assert.equal(analyze(model, synthetic([2,3,5])).status, 'unknown')
})

test('no target features or an open section cannot return a clean result', () => {
  const broad = ascii([prism(0,0,20,20,3,4)])
  assert.equal(analyze(broad, synthetic([])).status, 'unknown')
  const source = new TextDecoder().decode(model)
  const open = new TextEncoder().encode(source.slice(0,source.lastIndexOf('facet normal')) + 'endsolid specimen')
  const result = analyze(open, synthetic([]))
  assert.equal(result.status, 'unknown')
  assert.match(result.summary, /open or non-manifold/)
})

test('a narrow hole is empty space, not a missing island', () => {
  const holed = ascii([base, prism(-4,0,0.31,7,3.2,4,Math.PI/4),
    prism(4,0,0.61,7,3.2,4,Math.PI/4), prism(0,0,0.75,1,3,3.2)])
  const result = analyze(holed, synthetic([2,3,4,5]))
  assert.equal(result.status, 'clear', result.summary)
  assert.equal(result.checkedLayers, 4)
})

test('feature-level bridge heights do not overwrite the header or bypass a bad nominal Z', () => {
  const original = plate('classic')
  const bridge = original.replace('; FEATURE: Inner wall', '; FEATURE: Bridge\n; LAYER_HEIGHT: 0.4')
  assert.notEqual(bridge, original)
  assert.equal(analyze(coupon, bridge).issues.length, 6)
  assert.equal(analyze(coupon, bridge.replace('; LAYER_HEIGHT: 0.2', '; LAYER_HEIGHT: 0.4')).status, 'unknown')
  assert.equal(analyze(coupon, bridge.replace('; Z_HEIGHT: 0.2', '; Z_HEIGHT: 0.3')).status,'unknown')
})

test('machine-readable evidence points to actual layer boundaries and counts separate sections', () => {
  const g = plate('classic')
  const result = analyze(coupon,g)
  const lines = g.split(/\r?\n/)
  assert.deepEqual(result.evidence.coverage, {sectionLayers:240,withPath:120,withoutPath:120,comparedLayers:26})
  for(const item of result.issues){
    const e = item.evidence
    assert.equal(e.layersWithoutPath,20)
    assert.equal(e.firstLayerZMm,1.4)
    assert.equal(e.lastLayerZMm,5.2)
    assert.equal(lines[e.firstLayerGcodeLine-1],'; CHANGE_LAYER')
    assert.equal(lines[e.lastLayerGcodeLine-1],'; CHANGE_LAYER')
  }
  assert.equal(analyze(coupon,plate('arachne')).evidence.coverage.withoutPath,0)
})

test('flat top at the last midpoint is checked while large top differences stay unknown', () => {
  const sample = high => ascii([base, prism(-4,0,0.31,7,3.2,high,Math.PI/4), prism(4,0,0.61,7,3.2,high,Math.PI/4)])
  const result = analyze(sample(3.9), synthetic([2,3,4,5]))
  assert.equal(result.status,'clear')
  assert.ok(result.notes.some(n=>n.includes('just below')))
  const taller=analyze(sample(4.5), synthetic([2,3,4,5]))
  assert.equal(taller.status,'unknown')
  assert.equal(taller.evidence.reason,'height_mismatch')
  assert.equal(taller.evidence.heightDifferenceMm,0.5)
})
