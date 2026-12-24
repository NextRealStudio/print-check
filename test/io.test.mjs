import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { zipSync } from 'fflate'
import { getGcode, MAX_PLATE_BYTES } from '../lib/inputs.mjs'

const cwd = fileURLToPath(new URL('../', import.meta.url))
const fixtures = join(cwd, 'public/example')
const part = 'public/example/sample.stl'
const plate = 'public/example/classic.gcode.3mf'
const text = '; sample\nG1 X20 Y50 E1\n'
const data = new TextEncoder().encode(text)
const entry = 'Metadata/plate_1.gcode'

test('plain UTF-8 and stored or compressed 3MF work with typed-array views', () => {
  assert.equal(getGcode(data, 'plate.GCODE'), text)
  for (const level of [0, 6]) {
    const archive = zipSync({ [entry]: data, 'Metadata/plate_1.gcode.md5': data }, { level })
    const padded = new Uint8Array(archive.length + 10)
    padded.set(archive, 5)
    assert.equal(getGcode(padded.subarray(5, -5), 'one.gcode.3MF'), text)
  }
})

test('rejects unsliced, multi-plate, truncated, binary and unsupported inputs', () => {
  assert.throws(() => getGcode(zipSync({ 'model.xml': data }), 'unsliced.3mf'), /No G-code/)
  assert.throws(() => getGcode(zipSync({ [entry]: data, 'Metadata/plate_2.gcode': data }), 'two.3mf'), /Multiple/)
  assert.throws(() => getGcode(zipSync({ '../plate.gcode': data }), 'bad.3mf'), /Invalid/)
  assert.throws(() => getGcode(data.subarray(0, 3), 'bad.3mf'), /Invalid/)
  assert.throws(() => getGcode(new Uint8Array([255, 0]), 'bad.gcode'), /UTF-8/)
  assert.throws(() => getGcode(data, 'model.zip'), /Choose/)
})

test('checks declared sizes, actual decompression size and content checksum', () => {
  const zip = zipSync({ [entry]: data })
  const central = new DataView(zip.buffer, zip.byteOffset).getUint32(zip.length - 6, true)
  for (const [field, value, reason] of [[24, MAX_PLATE_BYTES + 1, /64 MiB/], [24, 1, /decompress/], [16, 0, /Invalid/]]) {
    const copy = zip.slice()
    new DataView(copy.buffer).setUint32(central + field, value, true)
    assert.throws(() => getGcode(copy, 'bad.3mf'), reason)
  }
})

function command(args, input = '') {
  const run = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', input, timeout: 15000 })
  assert.ifError(run.error)
  return run
}

test('CLI reports distinct outcomes for clear, issues and invalid input', () => {
  const help = command(['bin/check.mjs', '--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /NextEverything/)
  const issues = command(['bin/check.mjs', part, plate, '--json'])
  assert.equal(issues.status, 1, issues.stderr + issues.stdout)
  const report = JSON.parse(issues.stdout)
  assert.equal(report.status, 'issues')
  assert.equal(report.issues.length, 6)
  const clear = command(['bin/check.mjs', '--json', part, 'public/example/arachne.gcode.3mf'])
  assert.equal(clear.status, 0, clear.stderr + clear.stdout)
  assert.equal(JSON.parse(clear.stdout).status, 'clear')
  const bad = command(['bin/check.mjs', part, 'absent.gcode', '--json'])
  assert.equal(bad.status, 2)
  assert.equal(JSON.parse(bad.stdout).status, 'unknown')
})

function mcp(root, requests) {
  const lines = requests.map((r, i) => typeof r === 'string' ? r : JSON.stringify({ jsonrpc: '2.0', id: i, ...r }))
  const run = command(['bin/mcp.mjs', root], lines.join('\n') + '\n')
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stderr, '')
  return run.stdout.trim().split('\n').map(line => JSON.parse(line))
}

const call = (stl = 'sample.stl', gcode = 'classic.gcode.3mf') => ({
  method: 'tools/call', params: { name: 'check_print', arguments: { stl, gcode } }
})

test('MCP supports initialize, discovery and tools, and recovers after bad frames', () => {
  const [init, list, bad, big, unknown, info, ok] = mcp(fixtures, [
    { method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { method: 'notifications/initialized', id: undefined },
    { method: 'tools/list' }, '{invalid', 'x'.repeat(17000),
    { method: 'tools/call', params: { name: 'unavailable' } },
    { method: 'server/discover' }, call()
  ])
  assert.equal(init.result.protocolVersion, '2025-06-18')
  assert.equal(list.result.tools[0].name, 'check_print')
  assert.equal(list.result.tools[0].annotations.readOnlyHint, true)
  assert.equal(bad.error.code, -32700)
  assert.equal(big.error.code, -32600)
  assert.equal(unknown.error.code, -32602)
  assert.equal(info.result.resultType, 'complete')
  assert.equal(ok.result.structuredContent.status, 'issues')
  assert.deepEqual(JSON.parse(ok.result.content[0].text), ok.result.structuredContent)
})

test('MCP requires an input root and rejects absolute, parent and symlink paths', t => {
  assert.equal(command(['bin/mcp.mjs']).status, 2)
  const dir = mkdtempSync(join(tmpdir(), 'print-check-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sample = join(cwd, part)
  writeFileSync(join(dir, 'sample.stl'), readFileSync(sample))
  writeFileSync(join(dir, 'part.gcode'), getGcode(readFileSync(join(cwd, plate)), plate))
  const attempts = [call(sample), call('../sample.stl'), call('..\\sample.stl'), call('sample.stl', 'missing.gcode')]
  if (process.platform !== 'win32') {
    symlinkSync(sample, join(dir, 'alias.stl'))
    symlinkSync(fixtures, join(dir, 'subdir'))
    attempts.push(call('alias.stl', 'part.gcode'), call('subdir/sample.stl', 'part.gcode'))
  }
  const replies = mcp(dir, [...attempts, call('./sample.stl', 'part.gcode')])
  const ok = replies.pop()
  assert.equal(ok.result.structuredContent.issues.length, 6)
  for (const r of replies) {
    assert.equal(r.result.isError, true)
    assert.equal(r.result.content[0].text.includes(dir), false)
  }
})
