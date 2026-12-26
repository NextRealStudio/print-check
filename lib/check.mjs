// Planar, one-object comparison. Model coordinates are in millimetres. Nothing is executed.
const MiB = 1024 * 1024
const MAX_TRIANGLES = 400_000
const MAX_PATHS = 1_000_000
const MAX_LAYERS = 3000
const MAX_WIDTH = 2
const TOL = 0.015
const round = x => {
  const value = Math.round(x * 10000) / 10000
  return value === 0 ? 0 : value // Match JSON's handling of negative zero.
}
const requireThat = (ok, message) => { if (!ok) throw new Error(message) }
const emptyBounds = () => [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
function include(b, x, y, z) {
  b[0] = Math.min(b[0], x); b[3] = Math.max(b[3], x)
  b[1] = Math.min(b[1], y); b[4] = Math.max(b[4], y)
  b[2] = Math.min(b[2], z); b[5] = Math.max(b[5], z)
}
const span = (b, i) => b[i + 3] - b[i]
const mid = (b, i) => (b[i] + b[i + 3]) / 2

function mesh(bytes) {
  requireThat(bytes instanceof Uint8Array && bytes.length > 0 && bytes.length <= 32 * MiB,
    'Provide an STL of at most 32 MiB.')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const n = bytes.length >= 84 ? view.getUint32(80, true) : 0
  const binary = bytes.length === 84 + 50 * n
  const cap = binary ? n : Math.min(MAX_TRIANGLES, Math.floor(bytes.length / 30))
  requireThat(cap <= MAX_TRIANGLES, 'STL exceeds 400,000 triangles.')
  const tri = new Float64Array(9 * cap)
  const bounds = emptyBounds()
  let p = 0
  function vertex(x, y, z) {
    requireThat(Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) <= 100000 && p < tri.length,
      'Invalid STL coordinates or too many triangles.')
    tri[p++] = x; tri[p++] = y; tri[p++] = z
    include(bounds, x, y, z)
  }
  if (binary) {
    for (let i = 96; i < bytes.length; i += 50) {
      for (let k = i; k < i + 36; k += 12)
        vertex(view.getFloat32(k, true), view.getFloat32(k + 4, true), view.getFloat32(k + 8, true))
    }
  } else {
    const source = new TextDecoder().decode(bytes).trim()
    requireThat(/^solid\b/i.test(source) && /^endsolid\b/i.test(source.slice(source.lastIndexOf('\n')+1).trim()),
      'Not a complete binary or ASCII STL.')
    const pattern = /^[ \t]*vertex[ \t]+(\S+)[ \t]+(\S+)[ \t]+(\S+)[ \t]*\r?$/gim
    for (const match of source.matchAll(pattern)) vertex(+match[1], +match[2], +match[3])
    requireThat((source.match(/^[ \t]*endfacet\b/gim) || []).length * 9 === p,
      'Malformed ASCII STL facets.')
  }
  requireThat(p >= 36 && p % 9 === 0 && [0, 1, 2].every(i => span(bounds, i) > 0),
    'The STL has no usable 3D volume.')
  // Sorting by the lower Z bound avoids testing every triangle on every layer.
  const lo = i => Math.min(tri[i+2], tri[i+5], tri[i+8])
  const hi = i => Math.max(tri[i+2], tri[i+5], tri[i+8])
  const order = Array.from({length: p / 9}, (_, i) => i * 9).sort((a, b) => lo(a) - lo(b))
  // At a horizontal ledge exactly at mid-layer, the slicer may still
  // follow the geometry directly below the ledge. Avoid slicing on a vertex.
  const ledges = new Set()
  for (const i of order) if (hi(i) === lo(i)) ledges.add(Math.round(lo(i)*1e5))
  let next = 0, active = []
  function slice(z, spend) {
    while (next < order.length && lo(order[next]) <= z) active.push(order[next++])
    active = active.filter(i => hi(i) > z)
    requireThat(active.length <= 100000, 'More than 100,000 triangles intersect a single layer. Simplify the STL.')
    spend(active.length * 5)
    const nodes = new Map()
    function crossAt(i, j) {
      if (tri[i+2] > tri[j+2]) [i, j] = [j, i]
      if (z < tri[i+2] || z >= tri[j+2]) return null
      const t = (z - tri[i+2]) / (tri[j+2] - tri[i+2])
      const x = tri[i] + t * (tri[j] - tri[i]), y = tri[i+1] + t * (tri[j+1] - tri[i+1])
      const key = Math.round(x * 1e6) + ',' + Math.round(y * 1e6)
      if (!nodes.has(key)) nodes.set(key, {x, y, edges: []})
      return nodes.get(key)
    }
    for (const i of active) {
      const a = crossAt(i, i+3), b = crossAt(i+3, i+6), c = crossAt(i+6, i)
      const u = a || b, v = c || b
      if (u !== v) { u.edges.push(v); v.edges.push(u) }
    }
    const rings = []
    for (const start of nodes.values()) {
      if (start.visited || !start.edges.length) continue
      const points = [], box = emptyBounds()
      let cur = start, prev = null
      do {
        requireThat(!cur.visited && cur.edges.length === 2, 'An STL section is open or non-manifold.')
        points.push(cur); include(box, cur.x, cur.y, z)
        cur.visited = true
        const follow = cur.edges[0] === prev ? cur.edges[1] : cur.edges[0]
        prev = cur; cur = follow
      } while (cur !== start)
      requireThat(points.length >= 3, 'A section has a degenerate outline.')
      rings.push({points, box, depth: 0, hit: false})
    }
    requireThat(rings.length > 0, 'No closed STL section at this layer. Check orientation and scale.')
    // Odd nesting depth is a hole. Even depth is a separate island of material.
    spend(rings.length ** 2)
    for (const a of rings) for (const b of rings) {
      if (a !== b && containsBox(b.box, a.box) &&
          inside(b.points, a.points[0].x, a.points[0].y, spend)) a.depth++
    }
    rings.sort((a, b) => b.depth - a.depth)
    return rings
  }
  return {bounds, slice, ledges}
}

function containsBox(a, b) {
  return a[0] <= b[0] && a[1] <= b[1] && a[3] >= b[3] && a[4] >= b[4]
}
function inside(points, x, y, spend) {
  spend(points.length)
  let result = false, prev = points.at(-1)
  for (const p of points) {
    if ((p.y > y) !== (prev.y > y) && x < p.x + (prev.x - p.x) * (y - p.y) / (prev.y - p.y))
      result = !result
    prev = p
  }
  return result
}
function nearEdge(points, x, y, tol, spend) {
  spend(points.length)
  let q = points.at(-1)
  for (const p of points) {
    const dx = p.x - q.x, dy = p.y - q.y
    const t = Math.max(0, Math.min(1, ((x - q.x) * dx + (y - q.y) * dy) / (dx * dx + dy * dy)))
    if ((x - q.x - dx*t) ** 2 + (y - q.y - dy*t) ** 2 <= tol ** 2) return true
    q = p
  }
  return false
}

// Minimum caliper diameter of the convex hull, including non-axis-aligned ribs.
function width(points) {
  const turn = (a, b, p) => (b.x-a.x)*(p.y-a.y) - (b.y-a.y)*(p.x-a.x)
  const sorted = points.slice().sort((a, b) => a.x - b.x || a.y - b.y)
  function half(list) {
    const out = []
    for (const p of list) {
      while (out.length > 1 && turn(out.at(-2), out.at(-1), p) <= 0) out.pop()
      out.push(p)
    }
    out.pop()
    return out
  }
  const hull = half(sorted).concat(half(sorted.reverse()))
  const n = hull.length
  requireThat(n >= 3, 'A section has zero area.')
  let best = Infinity, j = 1
  for (let i = 0; i < n; i++) {
    const a = hull[i], b = hull[(i+1) % n]
    const area = k => turn(a, b, hull[k % n])
    while (j < 2*n && area(j+1) > area(j)) j++
    best = Math.min(best, area(j) / Math.hypot(b.x-a.x, b.y-a.y))
  }
  return best
}

// Read the Orca header and configuration in order. Never let a duplicate
// declaration or an alternative end marker hide a truncated job.
function orcaMetadata() {
  const blocks = ['HEADER_BLOCK_START','HEADER_BLOCK_END','CONFIG_BLOCK_START','CONFIG_BLOCK_END',
    'EXECUTABLE_BLOCK_START','EXECUTABLE_BLOCK_END']
  const seen = new Set()
  const required = ['generated by','total layer number','model label id','filament',
    'use_relative_e_distances','gcode_label_objects','print_sequence','raft_layers','spiral_mode']
  let state = 0
  return line => {
    if (/^;[ \t]*(?:OBJECT_ID:|MACHINE_END_GCODE_START|Bambu[ \t]*Studio\b)/i.test(line))
      throw new Error('Mixed slicer markers.')
    const block = blocks.indexOf(line.slice(2))
    if (block !== -1) {
      requireThat(state === block && line.startsWith('; '), 'Conflicting OrcaSlicer blocks.')
      if (state === 4) requireThat(required.every(k=>seen.has(k)), 'Incomplete OrcaSlicer header or configuration.')
      ++state
      return
    }
    const key = /^;[ \t]*(generated by|model label id|total layer number|max_z_height|filament(?=:)|use_relative_e_distances|gcode_label_objects|print_sequence|raft_layers|spiral_mode|layer_height)\b/.exec(line)?.[1]
    if (!key) return
    const header = ['generated by','model label id','total layer number','max_z_height','filament'].includes(key)
    requireThat(!seen.has(key) && state === (header ? 1 : 3), 'Duplicate or misplaced OrcaSlicer setting.')
    seen.add(key)
    if (key === 'raft_layers' || key === 'spiral_mode')
      requireThat(line === '; ' + key + ' = 0', 'Rafts and spiral vase mode are unsupported.')
  }
}

const orcaDeposits = new Set(['inner wall','outer wall','overhang wall','sparse infill','internal solid infill',
  'top surface','bottom surface','bridge','internal bridge','gap infill','floating vertical shell','ironing'])

function parseGcode(text, evidence) {
  requireThat(typeof text === 'string' && text.length <= 64 * MiB, 'Provide G-code of at most 64 MiB.')
  const producer = text.slice(0,4096)
  const bambu = /^;[ \t]*Bambu[ \t]*Studio\b/im.test(producer)
  const orca = /^; generated by OrcaSlicer 2\.5\.4(?: on [^\r\n]{1,128})?\r?$/m.test(producer)
  requireThat(bambu !== orca && /^; use_relative_e_distances = 1\r?$/m.test(text),
    'Use Bambu Studio or OrcaSlicer 2.5.4 with relative extrusion and object markers.')
  evidence.slicer = orca ? 'OrcaSlicer' : 'Bambu Studio'
  const checkMetadata = orca && orcaMetadata()
  let label, pendingLabel = false, objectName, completed = false
  if (orca) {
    // Orca wraps the actual object in named comments plus numeric label pairs.
    // The label may be closed after the NEXT layer starts, during a wipe.
    const labels = producer.match(/^; model label id: [^\r\n]+/gm)
    label = labels?.length === 1 && /^; model label id: (\d{1,12})$/.exec(labels[0])?.[1]
    requireThat(label && /^; filament: 1\r?$/m.test(producer) &&
      /^; gcode_label_objects = 1\r?$/m.test(text) && /^; print_sequence = by layer\r?$/m.test(text),
      'Use one labelled OrcaSlicer object and filament with printing by layer.')
    requireThat(/^; HEADER_BLOCK_START\r?\n; generated by OrcaSlicer /.test(text), 'Unexpected OrcaSlicer header.')
  }
  requireThat(!/^; (?:raft_layers|spiral_mode) = [1-9]/m.test(text), 'Rafts and spiral vase mode are unsupported.')
  const declared = Number(/^; total layer number:\s*(\d+)/m.exec(text)?.[1])
  requireThat(declared > 0 && declared <= MAX_LAYERS, 'Missing layer count or more than 3,000 layers.')
  let x, y, z, current, objectId, feature = '', inObject = false, skip = false, ended = false, paths = 0
  let absoluteXY = true, relativeE = true, millimetres = true
  const layers = []
  function segment(x0, y0, x1, y1) {
    if (x0 === x1 && y0 === y1) return
    requireThat(++paths <= MAX_PATHS, 'More than 1,000,000 extrusion segments.')
    current.segments.push(x0, y0, x1, y1)
    current.widths.push(current.lineWidth)
    include(current.bounds, x0, y0, 0); include(current.bounds, x1, y1, 0)
  }
  let start = 0, lineNumber = 0, executing = false
  while (start < text.length) {
    lineNumber++
    const nl = text.indexOf('\n', start), end = nl === -1 ? text.length : nl
    const line = text.slice(start, end).trim()
    start = end + 1
    if (orca && line[0] === ';') checkMetadata(line)
    if (orca && line === '; EXECUTABLE_BLOCK_START') {
      requireThat(!executing && !ended && !current, 'Unexpected OrcaSlicer executable block.')
      executing = true
      continue
    }
    if (orca && line === '; EXECUTABLE_BLOCK_END') {
      requireThat(executing && completed && !skip && !pendingLabel, 'Incomplete OrcaSlicer object or plate.')
      executing = false; ended = true
      continue
    }
    if (orca && ended) {
      requireThat(!line || (line.startsWith(';') && !/^; (?:CHANGE_LAYER|.*printing object|FEATURE:)/.test(line)),
        'Unexpected commands after the OrcaSlicer executable block.')
      continue
    }
    if (line === '; CHANGE_LAYER') {
      if (orca) requireThat(executing && !inObject && (!current || current.closed), 'Incomplete OrcaSlicer object layer.')
      requireThat(!skip && layers.length < declared, 'Missing or inconsistent layer markers.')
      current = {segments: [], widths:[], lineWidth:null, bounds: emptyBounds(), line: lineNumber, header: true}
      layers.push(current); inObject = false
      continue
    }
    if (!current) {
      const mode=/^[GM]0*(90|91|82|83|20|21)(?![0-9.])/i.exec(line)
      if (mode && /^[Gg]/.test(line)) {
        if (mode[1][0] === '9') absoluteXY = mode[1] === '90'
        if (mode[1][0] === '2') millimetres = mode[1] === '21'
      }
      if (mode && /^[Mm]/.test(line) && mode[1][0] === '8') relativeE = mode[1] === '83'
      continue
    }
    if (!orca && line === '; MACHINE_END_GCODE_START') { ended = true; break }
    if (line === '; SKIPPABLE_START') { requireThat(!skip,'Nested skippable block.'); skip = true; continue }
    if (line === '; SKIPPABLE_END') { requireThat(skip,'Unmatched skippable block.'); skip = false; continue }
    if (skip || !line) continue
    if (orca && line[0] === ';' && /^; (?:(?:start|stop) )?printing object\b/.test(line)) {
      requireThat(!completed && line.length <= 1024, 'Unexpected OrcaSlicer object marker.')
      if (line === '; stop printing object, unique label id: ' + label) {
        requireThat(pendingLabel && !inObject, 'Unmatched OrcaSlicer label.')
        pendingLabel = false
        completed = layers.length === declared && current.closed === true
      } else if (line === '; start printing object, unique label id: ' + label) {
        requireThat(!pendingLabel && current.named && !current.closed, 'Conflicting OrcaSlicer label.')
        pendingLabel = inObject = true
      } else if (line.startsWith('; printing object ')) {
        const name = line.slice('; printing object '.length)
        requireThat(!current.named && !pendingLabel && /^.+ id:\d+ copy 0$/.test(name) &&
          (!objectName || name === objectName), 'Use a single labelled OrcaSlicer object and copy.')
        objectName = name
        current.named = true
        current.header = false
      } else {
        requireThat(inObject && line === '; stop printing object ' + objectName, 'Mismatched OrcaSlicer object or label.')
        current.closed = true
        inObject = false
      }
      continue
    }
    // The custom machine end program may change positioning modes. Its
    // movements must not be interpreted as extrusion on the last layer.
    if (orca && completed) continue
    if (line[0] === ';') {
      // A bridge can have a local extrusion height different from the nominal
      // layer height. Only use the header before object or feature comments.
      if (/^; (?:FEATURE|OBJECT_ID):/.test(line)) current.header = false
      if (line.startsWith('; Z_HEIGHT:')) {
        const height = +line.slice(11)
        requireThat(current.z == null ? current.header : current.z === height, 'Conflicting layer Z markers.')
        current.z = height
      }
      if (current.header && line.startsWith('; LAYER_HEIGHT:')) {
        const h = +line.slice(15)
        requireThat(current.h == null || current.h === h, 'Conflicting nominal layer heights.')
        current.h = h
      }
      if (line.startsWith('; LINE_WIDTH:')) {
        const w = +line.slice(13)
        current.lineWidth = w>0 && w<=10 ? w : null
      }
      if (line.startsWith('; FEATURE:')) {
        current.lineWidth = null
        requireThat(line.length <= 256, 'Oversized feature marker.')
        feature = line.slice(10).trim().toLowerCase()
      }
      if (line.startsWith('; OBJECT_ID:')) {
        const id = line.slice(12).trim()
        requireThat(id && (objectId === undefined || objectId === id), 'Use a plate with just one object.')
        objectId = id; inObject = true
      }
      continue
    }
    requireThat(line.length <= 4096, 'Oversized motion command.')
    const code = line.split(';', 1)[0].trim().toUpperCase()
    if (/^G90\b/.test(code)) absoluteXY = true
    if (/^M83\b/.test(code)) relativeE = true
    if (/^G21\b/.test(code)) millimetres = true
    requireThat(!/^(?:G0*(?:91|20|18|19|28)|M0*82)(?!\d)|^G0*92(?!\d).*[XYZ]|^G0*90\.1/.test(code),
      'Use absolute XY in millimetres and relative extrusion without origin shifts.')
    const motion = /^G0*([0123])(?=\s|$)/.exec(code)
    if (!motion) {
      requireThat(!/^G0*[0123](?!\d)/.test(code), 'Unsupported motion format. Export unmodified slicer G-code.')
      continue
    }
    requireThat(absoluteXY && relativeE && millimetres, 'Expected absolute XY in millimetres and relative extrusion.')
    const v = {}
    for (const word of code.slice(motion[0].length).trim().split(/\s+/)) {
      if (!word) continue
      const key = word[0]
      if (!'XYEIJZ'.includes(key)) continue
      const value = Number(word.slice(1))
      requireThat(word.length > 1 && Math.abs(value) <= 100000, 'Invalid motion coordinates.')
      v[key] = value
    }
    // Z is modal. Travel and Z hops may precede the extrusion by several lines.
    // Header comments describe the intended layer, not the actual tool position.
    const x0 = x, y0 = y, z0 = z
    x = v.X ?? x; y = v.Y ?? y; z = v.Z ?? z
    if (!inObject || !(v.E > 0) || (v.X == null && v.Y == null && +motion[1] < 2)) continue
    if (/support|skirt|brim|wipe|flush|prime|tower|custom/.test(feature)) continue
    if (orca) requireThat(orcaDeposits.has(feature), 'Unknown OrcaSlicer deposition feature.')
    requireThat(x0 != null && y0 != null && feature, 'Missing extrusion start or feature markers.')
    requireThat(Math.abs(z0-current.z) < 0.002 && Math.abs(z-current.z) < 0.002,
      'Extrusion Z is missing or differs from the declared layer. Use a planar slice.')
    if (+motion[1] < 2) segment(x0, y0, x, y)
    else {
      // Linearise ordinary XY arcs to a chord error of at most 0.005 mm.
      const cx = x0 + (v.I || 0), cy = y0 + (v.J || 0)
      const r = Math.hypot(x0 - cx, y0 - cy)
      requireThat(r > 0 && Math.abs(Math.hypot(x-cx, y-cy) - r) <= 0.02, 'Unsupported extrusion arc.')
      const begin = Math.atan2(y0-cy, x0-cx)
      let delta = Math.atan2(y-cy, x-cx) - begin
      if (motion[1] === '2' && delta >= 0) delta -= 2 * Math.PI
      if (motion[1] === '3' && delta <= 0) delta += 2 * Math.PI
      const count = Math.ceil(Math.abs(delta) / Math.min(0.25, Math.sqrt(0.04 / r)))
      let a = x0, b = y0
      for (let k = 1; k <= count; k++) {
        const t = begin + delta * k / count
        const u = k === count ? x : cx + r * Math.cos(t)
        const w = k === count ? y : cy + r * Math.sin(t)
        segment(a, b, u, w); a = u; b = w
      }
    }
  }
  if (orca) requireThat(!executing && completed && !inObject && !pendingLabel, 'Incomplete OrcaSlicer object labels.')
  requireThat(!skip && ended && layers.length === declared, 'Incomplete G-code. Export the entire sliced plate.')
  let last = 0
  for (const layer of layers) {
    requireThat(layer.h > 0 && layer.h <= 2 && Math.abs(layer.z - layer.h - last) < 0.002,
      'The layer heights are missing or inconsistent.')
    requireThat(layer.segments.length, 'At least one layer has no labelled object extrusion.')
    last = layer.z
  }
  return layers
}

const mismatch = 'Model and paths do not align. Check the STL, scale and orientation, including any rotation by Auto Arrange.'

function alignedOffset(rings, layer, offsetXY) {
  const box = emptyBounds()
  for (const {box:b} of rings) {
    include(box, b[0], b[1], 0); include(box, b[3], b[4], 0)
  }
  if (offsetXY != null) {
    requireThat(Array.isArray(offsetXY) && offsetXY.length === 2 && offsetXY.every(Number.isFinite),
      'Use offsetXY: [x, y] in mm.')
    return offsetXY
  }
  // Estimate the translation from the first footprint, never from upper layers
  // where omitting an entire rib can move the toolpath bounding box considerably.
  for (const d of [0, 1]) {
    const inset = span(box, d) - span(layer.bounds, d)
    requireThat(inset >= -0.15 && inset <= 1.4, mismatch)
  }
  return [0, 1].map(i => mid(layer.bounds, i) - mid(box, i))
}

// Recognize a single concentric annulus, including hollow pins wider than
// the isolated-section limit. Check vertices and edge midpoints against
// fitted radii so that a square, slot or eccentric hole cannot qualify.
function thinRing(outer, rings, spend) {
  const x = mid(outer.box,0), y = mid(outer.box,1)
  const ro = (span(outer.box,0)+span(outer.box,1))/4
  if (Math.abs(span(outer.box,0)-span(outer.box,1)) > 0.02) return
  spend(rings.length)
  const children = rings.filter(child => child.depth === outer.depth+1 && containsBox(outer.box,child.box))
  if (children.length !== 1) return
  const inner = children[0]
  const ri = (span(inner.box,0)+span(inner.box,1))/4
  const w = ro-ri
  if (ri < 0.05 || w <= 0 || w > MAX_WIDTH) return
  const tol = Math.min(0.02, w*0.1, ri*0.04)
  for(const [contour,radius] of [[outer,ro],[inner,ri]]) {
    spend(contour.points.length*2)
    if(contour.points.length < 16) return
    let prev=contour.points.at(-1)
    for(const cur of contour.points) {
      if(Math.abs(Math.hypot(cur.x-x,cur.y-y)-radius)>tol ||
        Math.abs(Math.hypot((cur.x+prev.x)/2-x,(cur.y+prev.y)/2-y)-radius)>tol) return
      prev=cur
    }
  }
  return w
}

function sections(rings, spend) {
  const islands = rings.filter(r => !(r.depth % 2))
  for (const r of islands) {
    const wall = thinRing(r, rings, spend)
    r.kind = wall ? 'ring' : 'island'
    r.width = wall || width(r.points)
  }
  return islands
}

function compare(rings, layer, [dx, dy], spend) {
  const islands = sections(rings,spend)
  const narrow = islands.filter(r => r.width <= MAX_WIDTH + 1e-5)
  let missed = 0, sampled = 0, remaining = islands.length
  const seg = layer.segments, stride = Math.max(1, Math.floor(seg.length / (4 * 96)))
  // Test centreline midpoints in material, respecting nested holes. Continue
  // sampling after every island has a hit to catch mismatched input pairs.
  for (let i = 0; i < seg.length; i += 4) {
    if (!remaining && (i / 4) % stride !== 0) continue
    const x = (seg[i] + seg[i+2])/2 - dx, y = (seg[i+1] + seg[i+3])/2 - dy
    let hit = false
    spend(rings.length)
    for (const r of rings) {
      const b = r.box
      if (x < b[0]-TOL || x > b[3]+TOL || y < b[1]-TOL || y > b[4]+TOL) continue
      if (!inside(r.points, x, y, spend) && !nearEdge(r.points, x, y, TOL, spend)) continue
      if (!(r.depth % 2)) {
        hit = true
        if (!r.hit) { r.hit = true; r.lineWidth = layer.widths[i/4]; remaining-- }
      }
      break
    }
    const length = Math.hypot(seg[i+2] - seg[i], seg[i+3] - seg[i+1])
    sampled += length
    if (!hit) missed += length
  }
  requireThat(sampled > 0 && missed < 0.1 * sampled &&
    islands.every(r => r.hit || r.width <= MAX_WIDTH + 1e-5), mismatch)
  return narrow
}

function trackMissing(islands, previous, layerNo, low, high, spend) {
  const next = []
  for (const r of islands) {
    if (r.hit) continue
    const b = r.box
    let best = null, dist = Infinity
    spend(previous.length)
    for (const t of previous) {
      if (t.toLayer === layerNo || r.kind !== t.kind) continue
      const d = Math.hypot(mid(b, 0) - mid(t.last, 0), mid(b, 1) - mid(t.last, 1))
      if (d < dist && d <= Math.max(0.1, high - low, r.width / 2)) {
        best = t; dist = d
      }
    }
    if (!best) best = {bounds:emptyBounds(), fromLayer:layerNo, widthMm:r.width, kind:r.kind}
    best.toLayer = layerNo
    best.last = b
    best.widthMm = Math.min(best.widthMm, r.width)
    include(best.bounds, b[0], b[1], low); include(best.bounds, b[3], b[4], high)
    next.push(best)
  }
  return next
}

/**
 * Compare G-code against STL cross-sections, in model coordinates.
 * offsetXY (optional) is added to model XY to locate it on the plate.
 */
export function analyze(stlBytes, gcodeText, {offsetXY} = {}) {
  const coverage = {sectionLayers:0, withPath:0, withoutPath:0, comparedLayers:0}
  const evidence = {method:'extrusion_midpoints', maxWidthMm:MAX_WIDTH, minConsecutiveLayers:2,
    xyToleranceMm:TOL, coverage}

  const result = {schemaVersion:'1.0', status:'unknown', nextAction:'review_inputs',
    summary:'', issues:[], layers:0, checkedLayers:0, evidence, modelBounds:[0,0,0,0,0,0],
    notes:[offsetXY
      ? 'This heuristic uses the supplied XY translation. Use the same orientation and scale.'
      : 'This heuristic estimates XY translation from the first layer. Use the same orientation and scale.']}
  try {
    let budget = 90_000_000
    function spend(n) {
      budget -= n
      requireThat(budget >= 0, 'Model too complex for this check. Try a simpler STL or a smaller plate.')
    }
    const model = mesh(stlBytes)
    result.modelBounds = model.bounds.map(round)
    const layers = parseGcode(gcodeText, evidence)
    const header = gcodeText.slice(0,32768)
    const time = /; total estimated time: ((?:[0-9]{1,6}[dhms] *){1,4})\r?$/m.exec(header)
    const mass = evidence.slicer === 'OrcaSlicer'
      ? /^; filament used \[g\] = ([0-9.]{1,12})\r?$/m.exec(gcodeText.slice(-4096))
      : /^; total filament weight \[g\] : ([0-9.]{1,12})\r?$/m.exec(header)
    if (time) evidence.estimatedSeconds = [...time[1].matchAll(/(\d+)([dhms])/g)].reduce((sum,m)=>sum+(+m[1])*({d:86400,h:3600,m:60,s:1})[m[2]],0)
    if (mass && Number.isFinite(+mass[1])) evidence.estimatedFilamentG = +mass[1]
    evidence.tool = 'print-check/0.5.0-beta.1'
    result.layers = layers.length
    const height = span(model.bounds, 2), top = layers.at(-1)
    evidence.modelHeightMm = round(height)
    evidence.lastLayerZMm = round(top.z)
    evidence.heightDifferenceMm = round(height - top.z)
    const declaredTop = Number(/^; max_z_height:\s*([0-9.]+)\s*$/m.exec(gcodeText)?.[1])
    const step = Number(/^; layer_height = ([0-9.]+)\s*$/m.exec(gcodeText)?.[1])
    let extraLayers = 0
    if (Math.abs(top.z - height) > top.h * 0.55 + 0.001) {
      // Only infer a missing top from an independent matching header, a
      // complete job, and an integral number of fixed-height steps. Never
      // invent toolpaths or silently mark a short slice as clear.
      const steps = Math.round((declaredTop-top.z)/step)
      if (step > 0 && step <= 2 && steps >= 1 && steps <= 32 && layers.length+steps<=MAX_LAYERS &&
          Math.abs(declaredTop-height) <= step*0.51+0.001 && Math.abs(declaredTop-top.z-steps*step) < 0.002 &&
          layers.length>1 && layers.slice(1).every(l=>Math.abs(l.h-step)<0.002)) {
        extraLayers = steps
        evidence.inferredTop = {declaredHeightMm:round(declaredTop), expectedLayers:layers.length+steps,
          missingLayers:steps, stepMm:step}
        result.notes.push('Last recorded layer '+layers.length+' at '+round(top.z)+' mm. The '+evidence.slicer+' header indicates '+round(declaredTop)+' mm. The next '+steps+' layer positions are inferred from the fixed layer height. Verify the input pair.')
      } else {
        evidence.reason = 'height_mismatch'
        throw new Error('STL height ' + round(height) + ' mm, last layer at ' + round(top.z) +
          ' mm. Check the tip, orientation and scale before comparing layers.')
      }
    }
    let offset, previous = []
    const tracks = []
    let ledgeCount = 0
    // Include inferred positions so an early-ending plate can be compared to
    // a complete export sampled at the same heights. Group equal steps.
    const grid = []
    let previousZ = 0
    for (let i = 0; i < layers.length+extraLayers; i++) {
      const inferred = i >= layers.length
      const l = inferred ? {h:step,z:top.z+(i+1-layers.length)*step} : layers[i]
      const high = model.bounds[2] + l.z, low = high - l.h
      let plane = (low + high) / 2
      // Section intersection is half-open. A last layer whose midpoint lies
      // on a flat top would be discarded, so sample just inside the surface.
      if (i===layers.length+extraLayers-1 && Math.abs(plane-model.bounds[5]) < 0.00001) {
        plane = model.bounds[5] - Math.min(0.00001, l.h/100)
        result.notes.push('Last layer midpoint coincides with the STL top. Sampled just below the top surface.')
      }
      else if(model.ledges.has(Math.round(plane*1e5))) {
        plane -= Math.min(0.00002,l.h/100)
        ledgeCount++
      }
      const rings = model.slice(plane, spend)
      if (!offset) {
        offset = alignedOffset(rings, l, offsetXY)
        evidence.plateOffsetMm = offset.map(round)
        evidence.offsetMethod = offsetXY ? 'provided' : 'first_layer_estimate'
        result.notes[0] = 'XY translation to plate: ' + offset.map(round).join(', ') + ' mm (' +
          (offsetXY ? 'provided' : 'estimated from the first layer') + '). This check is heuristic. Use the same orientation and scale.'
      }
      const narrow = inferred
        ? sections(rings,spend).filter(r=>r.width<=MAX_WIDTH+1e-5)
        : compare(rings, l, offset, spend)
      const sample = [round(l.z - previousZ), round(l.h), narrow.length].join(',')
      previousZ = l.z
      if (sample === grid.at(-1)?.sample) grid.at(-1).length++
      else grid.push({sample, length:1})
      if (!inferred) coverage.comparedLayers++
      else evidence.inferredTop.checkedPositions = (evidence.inferredTop.checkedPositions||0) + (narrow.length ? 1 : 0)
      for (const section of narrow) {
        if(section.kind==='ring') evidence.ringSections = (evidence.ringSections||0)+1
        const delta = section.lineWidth - section.width
        if(section.hit && section.lineWidth && delta > Math.max(0.02,section.width*0.05)
          && (!evidence.widthExample || round(delta) > evidence.widthExample.extraMm)) {
          evidence.widthExample = { layer:i+1, xMm:round(mid(section.box,0)), yMm:round(mid(section.box,1)),
            sectionWidthMm: round(section.width), declaredLineWidthMm: round(section.lineWidth), extraMm:round(delta) }
        }
      }
      coverage.sectionLayers += narrow.length
      for (const section of narrow) coverage[section.hit ? 'withPath' : 'withoutPath']++
      if (!inferred && narrow.length) result.checkedLayers++
      previous = trackMissing(narrow, previous, i + 1, low, Math.min(high, model.bounds[5]), spend)
      for (const t of previous) if (t.fromLayer === i + 1) tracks.push(t)
      requireThat(tracks.length <= 10000, 'Too many separate regions to compare reliably.')
    }
    evidence.layerGrid = grid.map(run => run.length + ':' + run.sample).join(';')
    if(evidence.widthExample) result.notes.push('At least one first matching path has a declared line width wider than its section. Verify dimensions independently.')
    if (ledgeCount) result.notes.push('Sampled just below '+ledgeCount+' layer midpoint(s) coinciding with flat ledges.')
    const findings = tracks.filter(t => t.toLayer > t.fromLayer)
    findings.sort((a,b) => mid(a.bounds,0) - mid(b.bounds,0) || mid(a.bounds,1) - mid(b.bounds,1) || a.fromLayer - b.fromLayer)
    result.notes.push(
      'Checks isolated sections or concentric ring walls up to 2 mm wide at layer mid-height. Flags missing extrusion midpoints over at least two consecutive layers.',
      'A path does not prove width, coverage, strength, fit or print success. Attached details and partial losses can be missed.')
    if (tracks.length > findings.length)
      result.notes.push((tracks.length - findings.length) + ' single-layer gap(s) excluded from findings.')
    if (extraLayers && !findings.length) {
      evidence.reason = 'unverified_top'
      throw new Error('The export ends '+extraLayers+' nominal layers below its declared top. Inspect the tip and confirm the model and orientation.')
    }
    if (result.checkedLayers + (evidence.inferredTop?.checkedPositions||0) < 2) {
      evidence.reason = 'insufficient_thin_sections'
      throw new Error('Fewer than two layers have separate thin sections to check. Attached walls are outside this check.')
    }
    if (!findings.length && tracks.length)
      throw new Error('Only isolated single-layer gaps found. Inspect these in the slicer.')
    result.issues = findings.map((t, i) => ({
      id:'gap-' + (i+1), label:(t.kind==='ring' ? 'Missing ring ' : 'Missing section ') + (i+1), sectionKind:t.kind, widthMm:round(t.widthMm),
      xMm:round(mid(t.bounds, 0)), yMm:round(mid(t.bounds, 1)),
      fromLayer:t.fromLayer, toLayer:t.toLayer, bounds:t.bounds.map(round),
      evidence:{ layersWithoutPath: t.toLayer-t.fromLayer+1,
        inferredLayers: Math.max(0, t.toLayer-Math.max(layers.length,t.fromLayer-1)),
        firstLayerGcodeLine: layers[t.fromLayer-1]?.line ?? null, lastLayerGcodeLine: layers[t.toLayer-1]?.line ?? null,
        firstLayerZMm: round(layers[t.fromLayer-1]?.z ?? top.z+(t.fromLayer-layers.length)*step),
        lastLayerZMm: round(layers[t.toLayer-1]?.z ?? top.z+(t.toLayer-layers.length)*step) }
    }))
    result.status = findings.length ? 'issues' : 'clear'
    result.nextAction = findings.length ? 'inspect_and_reslice' : 'continue_checks'
    result.summary = findings.length
      ? findings.length + (findings.length === 1 ? ' thin section has' : ' thin sections have') + ' no detected path across consecutive layers.'
      : 'Extrusion paths found in the checked thin sections.'
    if(extraLayers) result.summary += ' The export ends after layer '+layers.length+'. Positions above it are inferred from the header.'
  } catch (error) {
    result.summary = error.message || 'Could not compare these files.'
    evidence.reason ??= result.summary === mismatch ? 'alignment_unverified' : 'inconclusive'
    if (result.layers && coverage.comparedLayers < result.layers) evidence.stoppedAtLayer = coverage.comparedLayers + 1
  }
  return result
}
