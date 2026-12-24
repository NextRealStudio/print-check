#!/usr/bin/env node
// A single read-only MCP tool over newline-delimited JSON-RPC on stdio.
import { once } from 'node:events'
import { realpathSync, statSync } from 'node:fs'
import { checkFiles } from './check.mjs'

const serverInfo = { name: 'nexteverything-print-check', version: '0.2.0' }
const capabilities = { tools: {} }
const legacy = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const modern = '2026-07-28'
const supportedVersions = [modern, ...legacy]
const tool = {
  name: 'check_print',
  title: 'NextEverything / Print Check',
  description: 'After slicing or revising a model, compare one STL in millimeters with its single-object Bambu Studio slice. Locate narrow sections missing from extrusion paths. Supply paths relative to the configured input folder. Use nextAction. Distinguish inferred top positions from recorded layers. Check evidence.widthExample before accepting a dimensional change. A clear result covers only the checked sections.',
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

function run(args, root) {
  try {
    if (typeof args?.stl !== 'string' || typeof args.gcode !== 'string' || Object.keys(args).length !== 2) {
      throw new Error('Provide exactly two relative file paths named stl and gcode.')
    }
    const report = checkFiles(args.stl, args.gcode, root)
    return { structuredContent: report, content: [{ type: 'text', text: JSON.stringify(report) }], isError: false }
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error.message }] }
  }
}

function failure(id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, data } }
}

function respond(line, root) {
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return failure(null, -32700, 'Parse error')
  }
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
      return ok({ tools: [tool] })
    case 'tools/call':
      if (params?.name !== tool.name) return failure(id, -32602, 'Unknown tool')
      return ok(run(params.arguments, root))
    default:
      return failure(id, -32601, 'Method not found')
  }
}

async function serve(root) {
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
      const reply = oversized ? failure(null, -32600, 'Request exceeds 16384 characters') : respond(line, root)
      line = ''
      oversized = false
      if (reply && !process.stdout.write(JSON.stringify(reply) + '\n')) await once(process.stdout, 'drain')
    }
  }
}

let root
try {
  if (process.argv.length !== 3 || !process.argv[2]) throw new Error()
  root = realpathSync(process.argv[2])
  if (!statSync(root).isDirectory()) throw new Error()
} catch {
  console.error('Usage: node bin/mcp.mjs <existing-input-folder>')
  process.exitCode = 2
  root = undefined
}
if (root) await serve(root)
