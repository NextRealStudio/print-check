#!/usr/bin/env node
// Read-only by default. Local slicing requires an explicit startup flag.
import { once } from 'node:events'
import { realpathSync, statSync } from 'node:fs'
import { checkFiles } from './check.mjs'
import { compareFiles } from './compare.mjs'

const serverInfo = { name: 'nexteverything-print-check', version: '0.4.0' }
const capabilities = { tools: {} }
const legacy = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const modern = '2026-07-28'
const supportedVersions = [modern, ...legacy]
const tool = {
  name: 'check_print',
  title: 'NextEverything / Print Check',
  description: 'After slicing or revising a model, compare one STL in millimeters with its single-object Bambu Studio or OrcaSlicer slice. Locate narrow sections missing from extrusion paths. Supply paths relative to the configured input folder. Use nextAction. Distinguish inferred top positions from recorded layers. Check evidence.widthExample before accepting a dimensional change. A clear result covers only the checked sections.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  outputSchema: {
    type: 'object',
    required: ['schemaVersion', 'status', 'nextAction', 'summary', 'issues', 'layers', 'checkedLayers', 'modelBounds', 'notes'],
    properties: {
      schemaVersion: { type:'string', enum:['1.0'] },
      status: { type:'string', enum:['issues','clear','unknown'] },
      nextAction: { type:'string', enum:['inspect_and_reslice','continue_checks','review_inputs'] },
      evidence: {type:'object',description:'Source layer count, estimated alignment, checked sections and optional width or inferred top evidence.'},
      summary: { type:'string' }, layers: { type:'integer' }, checkedLayers: { type:'integer' },
      modelBounds: { type:'array', items:{type:'number'} }, notes: { type:'array', items:{type:'string'} },
      issues: { type:'array', items:{type:'object', properties:{
        id:{type:'string'}, label:{type:'string'}, sectionKind:{type:'string',enum:['island','ring']},
        evidence:{type:'object',description:'One-based G-code layer markers. Missing top layer positions are inferred and have null line numbers.'}, widthMm:{type:'number'}, xMm:{type:'number'}, yMm:{type:'number'},
        fromLayer:{type:'integer'}, toLayer:{type:'integer'}, bounds:{type:'array',items:{type:'number'}}
      }}}
    }
  },
  inputSchema: {
    type: 'object',
    properties: {
      stl: { type: 'string', description: 'Original .stl file in print orientation.' },
      gcode: { type: 'string', description: 'Sliced .gcode.3mf, .3mf or plain .gcode file.' }
    },
    required: ['stl', 'gcode'],
    additionalProperties: false
  }
}

const comparisonSchema = {
  type: 'object', required: ['schemaVersion','status','summary','nextAction','profiles','recommendation','warnings'],
  properties: {
    schemaVersion: {type:'string',enum:['1.0']},
    status: {type:'string',enum:['clear','issues','unknown'],description:'Baseline status, or unknown if comparison failed.'},
    summary: {type:'string'},
    nextAction: {type:'string',enum:['continue_checks','review_alternative','inspect_and_reslice','review_inputs']},
    profiles: {type:'array',items:{type:'object'}},
    recommendation: {anyOf:[{type:'null'},{type:'object',properties:{
      index:{type:'integer'},name:{type:'string'},reason:{type:'string'}
    }}]},
    warnings: {type:'array',items:{type:'string'}}
  }
}
const compareTool = {
  name:'compare_profiles', title:'Compare sliced profiles',
  description:'Review 2–8 local Bambu Studio or OrcaSlicer plates for one STL without reslicing. Supply baseline first, same scale, orientation and layer heights. Compare missing sections, time, filament and width examples. A recommendation needs review, never print approval.',
  annotations:tool.annotations, outputSchema:comparisonSchema,
  inputSchema:{type:'object',required:['stl','plates'],additionalProperties:false,properties:{
    stl:tool.inputSchema.properties.stl,
    plates:{type:'array',minItems:2,maxItems:8,items:{type:'string',minLength:1},
      description:'Relative .gcode or sliced .3mf paths under the input folder. Baseline first.'}
  }}
}
const fixTool = {
  name:'fix_print', title:'Try local Bambu Studio settings on a copy',
  description:'Only if authorized to reslice. One binary STL, 4–50,000 triangles, A1 mini 0.4 mm, PLA Basic, 0.20 mm Standard. Runs Classic, then on missing paths tries Arachne and Detect thin walls. Creates a fresh subfolder of sliced plates and report.json. Never edits the STL or sends a print. Review dimensions independently.',
  annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false},
  inputSchema:{type:'object',required:['stl','printer'],additionalProperties:false,properties:{
    stl:tool.inputSchema.properties.stl,printer:{type:'string',enum:['a1-mini']}
  }},
  outputSchema:{...comparisonSchema, properties:{...comparisonSchema.properties,
    outputDirectory:{anyOf:[{type:'string'},{type:'null'}]}, files:{type:'array',items:{type:'string'}}
  }}
}
const tools = [tool, compareTool]
let fixFile

async function run(name, args, root, signal) {
  try {
    if (typeof args?.stl !== 'string' || !args.stl.length || Object.keys(args).length !== 2) {
      throw new Error('Provide exactly the two required inputs.')
    }
    let report
    if (name === tool.name) {
      if (typeof args.gcode !== 'string') throw new Error('Provide one sliced plate path.')
      report = checkFiles(args.stl, args.gcode, root)
    } else if (name === compareTool.name) {
      report = compareFiles(args.stl, args.plates, root)
    } else {
      if (!fixFile || name !== fixTool.name || args.printer !== 'a1-mini') throw new Error('Unknown printer or tool.')
      report = await fixFile(args.stl,args.printer,{root,signal})
    }
    return { structuredContent: report, content: [{ type: 'text', text: JSON.stringify(report) }], isError: false }
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error.message }] }
  }
}

function failure(id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, data } }
}

async function respond(request, root, signal) {
  if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return failure(null, -32600, 'Invalid request')
  }
  const { id, method, params } = request
  if (id === undefined) return // Notifications, including notifications/initialized.
  if (typeof id !== 'string' && !Number.isInteger(id)) return failure(null, -32600, 'Invalid request ID')
  const version = params?._meta?.['io.modelcontextprotocol/protocolVersion']
  if (version !== undefined && !supportedVersions.includes(version)) {
    return failure(id, -32022, 'Unsupported protocol version', { supported: supportedVersions, requested: version })
  }
  const ok = result => ({
    jsonrpc: '2.0',
    id,
    result: version === modern || method === 'server/discover' ? { resultType: 'complete', ...result } : result
  })
  switch (method) {
    case 'initialize':
      return ok({ protocolVersion: legacy.includes(params?.protocolVersion) ? params.protocolVersion : legacy[0], capabilities, serverInfo })
    case 'server/discover':
      return ok({ supportedVersions, capabilities, _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo } })
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools })
    case 'tools/call':
      if (!tools.some(t => t.name === params?.name)) return failure(id, -32602, 'Unknown tool')
      return ok(await run(params.name, params.arguments, root, signal))
    default:
      return failure(id, -32601, 'Method not found')
  }
}

async function serve(root) {
  // Keep the slicer single-file, but listen for MCP cancellation while it runs.
  const pending = new Set()
  let tail = Promise.resolve()
  async function enqueue(frame, tooLong) {
    let request, error
    if (tooLong) error = failure(null, -32600, 'Request exceeds 16384 characters')
    else {
      try { request = JSON.parse(frame) }
      catch { error = failure(null, -32700, 'Parse error') }
    }
    if (request?.jsonrpc === '2.0' && request.id === undefined && request.method === 'notifications/cancelled') {
      for (const job of pending) {
        if (job.trial && job.id !== undefined && job.id === request.params?.requestId) job.control.abort()
      }
      return
    }
    const job = {
      id:request?.id, control:new AbortController(),
      trial:request?.method === 'tools/call' && request.params?.name === 'fix_print'
    }
    pending.add(job)
    tail = tail.then(async () => {
      const {signal} = job.control
      try {
        if (signal.aborted) return
        const reply = error || await respond(request, root, signal)
        if (reply && !signal.aborted && !process.stdout.write(JSON.stringify(reply) + '\n')) await once(process.stdout, 'drain')
      } finally {
        pending.delete(job)
      }
    })
    if (!fixFile || pending.size >= 16) await tail
  }
  // Keep the frame buffer bounded even if a client forgets the newline.
  let line = ''
  let oversized = false
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    const parts = chunk.split('\n')
    for (let i = 0; i < parts.length; ++i) {
      if (line.length + parts[i].length > 16384) oversized = true
      if (!oversized) line += parts[i]
      if (i === parts.length - 1) continue
      await enqueue(line, oversized)
      line = ''
      oversized = false
    }
  }
  await tail
}

let root
try {
  const explicitSlicer = process.argv.length === 6 && process.argv[4] === '--slicer'
  const optIn = (process.argv.length === 4 || explicitSlicer) && process.argv[3] === '--enable-local-fix'
  if ((!optIn && process.argv.length !== 3) || !process.argv[2]) throw new Error()
  root = realpathSync(process.argv[2])
  if (!statSync(root).isDirectory()) throw new Error()
  if (optIn) {
    const local = await import('./fix.mjs')
    const slicer = explicitSlicer ? process.argv[5] : 'bambu'
    const reason = local.availability(slicer)
    if (reason) { console.error(reason); throw new Error() }
    fixFile = (file,printer,options) => local.fixFile(file,printer,{...options,slicer})
    const app = slicer === 'orca' ? 'OrcaSlicer 2.5.4' : 'Bambu Studio'
    fixTool.title = 'Try local ' + app + ' settings on a copy'
    fixTool.description = 'Configured slicer is ' + app + '. ' + fixTool.description
    tools.push(fixTool)
  }
} catch {
  console.error('Usage: node bin/mcp.mjs <existing-input-folder> [--enable-local-fix [--slicer bambu|orca]]')
  process.exitCode = 2
  root = undefined
}
if (root) await serve(root)
