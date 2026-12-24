import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyze } from '../lib/check.mjs'

// Revolve one closed solid, leaving the bottom of the bore at Z = 1.
// Adjacent strips share their vertices, including the seam at angle zero.
function ringOnBase() {
  const sides = 80
  const profile = [[0, 0], [4, 0], [4, 1], [2, 1], [2, 1.8], [1.65, 1.8], [1.65, 1], [0, 1]]
  const circles = profile.map(([r, z]) => Array.from({length: sides}, (_, i) => {
    const theta = 2 * Math.PI * i / sides
    return [r * Math.cos(theta), r * Math.sin(theta), z]
  }))
  const lines = ['solid ring']
  function triangle(a, b, c) {
    lines.push('facet normal 0 0 0', 'outer loop', ...[a, b, c].map(p => 'vertex ' + p.join(' ')),
      'endloop', 'endfacet')
  }
  for (let k = 1; k < circles.length; k++) {
    const a = circles[k - 1], b = circles[k]
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides
      // At the axis a sector is a single triangle instead of a quad.
      if (profile[k - 1][0]) triangle(a[i], a[j], b[j])
      if (profile[k][0]) triangle(a[i], b[j], b[i])
    }
  }
  lines.push('endsolid ring')
  return new TextEncoder().encode(lines.join('\n'))
}

const stl = ringOnBase()

// Both exports are complete. The layer count describes the actual toolpaths,
// while max_z_height describes the intended top even when the ring vanished.
function plate({withRing = false, withMaxZ = true} = {}) {
  const count = withRing ? 9 : 5
  const lines = ['; HEADER_BLOCK_START', '; BambuStudio 02.08.02.61', '; total layer number: ' + count]
  if (withMaxZ) lines.push('; max_z_height: 1.8')
  lines.push('; HEADER_BLOCK_END', '; CONFIG_BLOCK_START', '; layer_height = 0.2',
    '; use_relative_e_distances = 1', '; CONFIG_BLOCK_END', 'G90', 'M83')
  for (let n = 1; n <= count; n++) {
    const radius = n <= 5 ? 3.8 : 1.825
    lines.push('; CHANGE_LAYER', '; Z_HEIGHT: ' + n / 5, '; LAYER_HEIGHT: 0.2',
      '; OBJECT_ID: 1', '; FEATURE: Outer wall', 'G0 Z' + n / 5)
    for (let i = 0; i <= 80; i++) {
      const angle = 2 * Math.PI * i / 80
      const x = (90 + radius * Math.cos(angle)).toFixed(4)
      const y = (90 + radius * Math.sin(angle)).toFixed(4)
      lines.push(i ? `G1 X${x} Y${y} E${n <= 5 ? '0.009' : '0.004'}` : `G0 X${x} Y${y}`)
    }
  }
  return [...lines, '; MACHINE_END_GCODE_START'].join('\n')
}

test('a missing terminal ring is measured by wall thickness and spans layers 6–9', () => {
  const result = analyze(stl, plate())
  assert.equal(result.status, 'issues', result.summary)
  assert.equal(result.issues.length, 1)
  const [ring] = result.issues
  assert.deepEqual([ring.fromLayer, ring.toLayer], [6, 9])
  assert.ok(Math.abs(ring.widthMm - 0.35) <= 0.015, 'Reported wall thickness: ' + ring.widthMm)
})

test('a centreline within the annulus covers all four ring layers', () => {
  const result = analyze(stl, plate({withRing: true}))
  assert.equal(result.status, 'clear', result.summary)
  assert.equal(result.checkedLayers, 4)
  assert.deepEqual(result.issues, [])
})

test('a short plate without max_z_height cannot establish a missing ring', () => {
  const result = analyze(stl, plate({withMaxZ: false}))
  assert.equal(result.status, 'unknown', result.summary)
  assert.equal(result.layers, 5)
  assert.deepEqual(result.issues, [])
})

test('Bambu ring demo keeps recorded and inferred positions separate, with slicer estimates', async () => {
  const {readFileSync}=await import('node:fs')
  const read=name=>readFileSync(new URL('../public/example/ring/'+name,import.meta.url))
  const model = read('collar.stl')
  const run = name=>analyze(model,read(name+'.gcode').toString('utf8'))
  const a=run('classic'),b=run('arachne'),c=run('thin')
  assert.equal(a.status,'issues')
  assert.equal(a.issues[0].sectionKind, 'ring')
  assert.equal(a.issues[0].widthMm,0.3)
  assert.equal(a.issues[0].evidence.firstLayerGcodeLine,null)
  assert.equal(a.issues[0].evidence.inferredLayers,8)
  assert.equal(a.evidence.inferredTop.expectedLayers,14)
  assert.equal(a.layers,6)
  assert.equal(a.evidence.estimatedSeconds,422)
  for(const r of [b,c]){
    assert.equal(r.status,'clear')
    assert.equal(r.layers,14)
    assert.equal(r.evidence.widthExample.sectionWidthMm,0.3)
    assert.ok(r.evidence.widthExample.extraMm>0.02)
    assert.equal(r.evidence.estimatedFilamentG,0.23)
  }
})
