#!/usr/bin/env node
// Read-only by default. Local slicing, assembly checks and fit exports are explicit opt-ins.
import { once } from 'node:events'
import { realpathSync, statSync } from 'node:fs'
import { checkFiles } from './check.mjs'
import { compareFiles } from './compare.mjs'

const serverInfo = { name: 'nexteverything-print-check', version: '0.5.0-beta.1' }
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
const assemblyTool = {
  name:'check_assembly', title:'Check assembly and motion',
  description:'Check a local joint spec for interference and review bounded changes. Read only. By default clear covers sampled poses. Set motion.maxExtraSamples (1–256) in a linear spec to check between poses. Treat unknown as unresolved. Physical fit requires a trial.',
  annotations:tool.annotations,
  inputSchema:{type:'object',required:['spec'],additionalProperties:false,properties:{
    spec:{type:'string',minLength:1,description:'Relative .json assembly spec path under the input folder. Use / between folders.'}
  }},
  outputSchema:{
    type:'object',required:['schemaVersion','status','summary','nextAction','printAuthorized','physicalFit'],
    properties:{
      schemaVersion:{type:'string',enum:['0.1']},status:{type:'string',enum:['clear','issues','unknown']},
      summary:{type:'string'},nextAction:{type:'string'},printAuthorized:{type:'boolean',enum:[false]},
      physicalFit:{type:'string',enum:['not_tested']}
    }
  }
}
const exportTool = {
  ...assemblyTool,
  name:'generate_fit_test', title:'Generate a local fit test',
  description:'Recheck the joint spec and export fit test files under the input folder for physical review. Use only with permission to create files. Leaves original parts untouched. Never sends a print.',
  annotations:fixTool.annotations
}
const tools = [tool, compareTool]
let fixFile, assemblyFile

async function run(name, args, root, signal) {
  try {
    let report
    if (assemblyFile && (name === assemblyTool.name || name === exportTool.name)) {
      if (typeof args?.spec !== 'string' || !args.spec || Object.keys(args).length !== 1) {
        throw new Error('Provide only a relative assembly spec path.')
      }
      report = await assemblyFile(args.spec,{root,signal,exportTest:name === exportTool.name})
    } else if (typeof args?.stl !== 'string' || !args.stl.length || Object.keys(args).length !== 2) {
      throw new Error('Provide exactly the two required inputs.')
    } else if (name === tool.name) {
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
  // Serialize local jobs, but listen for MCP cancellation while they run.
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
        if (job.cancellable && job.id !== undefined && job.id === request.params?.requestId) job.control.abort()
      }
      return
    }
    const job = {
      id:request?.id, control:new AbortController(),
      cancellable:request?.method === 'tools/call' &&
        [fixTool.name,assemblyTool.name,exportTool.name].includes(request.params?.name)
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
    if ((!fixFile && !assemblyFile) || pending.size >= 16) await tail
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
  const flags = process.argv.slice(3)
  const assembly = flags.includes('--allow-assembly')
  const exportFit = flags.includes('--allow-fit-export')
  const local = flags.filter(arg => arg !== '--allow-assembly' && arg !== '--allow-fit-export')
  if ((exportFit && !assembly) || flags.length !== local.length + Number(assembly) + Number(exportFit)) throw new Error()
  const explicitSlicer = local.length === 3 && local[1] === '--slicer'
  const optIn = (local.length === 1 || explicitSlicer) && local[0] === '--enable-local-fix'
  if ((!optIn && local.length) || !process.argv[2]) throw new Error()
  root = realpathSync(process.argv[2])
  if (!statSync(root).isDirectory()) throw new Error()
  if (optIn) {
    const slicerModule = await import('./fix.mjs')
    const slicer = explicitSlicer ? local[2] : 'bambu'
    const reason = slicerModule.availability(slicer)
    if (reason) { console.error(reason); throw new Error() }
    fixFile = (file,printer,options) => slicerModule.fixFile(file,printer,{...options,slicer})
    const app = slicer === 'orca' ? 'OrcaSlicer 2.5.4' : 'Bambu Studio'
    fixTool.title = 'Try local ' + app + ' settings on a copy'
    fixTool.description = 'Configured slicer is ' + app + '. ' + fixTool.description
    tools.push(fixTool)
  }
  if (assembly) {
    assemblyFile = (await import('./assembly.mjs')).assemblyFile
    tools.push(assemblyTool)
    if (exportFit) tools.push(exportTool)
  }
} catch {
  console.error('Usage: node bin/mcp.mjs <existing-input-folder> [--enable-local-fix [--slicer bambu|orca]] [--allow-assembly [--allow-fit-export]]')
  process.exitCode = 2
  root = undefined
}
if (root) await serve(root)
