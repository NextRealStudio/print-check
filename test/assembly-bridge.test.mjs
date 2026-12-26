import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const project = fileURLToPath(new URL('../',import.meta.url))
const optIn = '--allow-assembly', write = '--allow-fit-export'
const check = 'check_assembly', generate = 'generate_fit_test'
const list = {method:'tools/list'}
const call = (name,spec='joint.json',extra={}) => ({
  method:'tools/call',params:{name,arguments:{spec,...extra}}
})
const cancel = requestId => ({id:undefined,method:'notifications/cancelled',params:{requestId}})

function run(entry,args,python,input='') {
  const result = spawnSync(process.execPath,['bin/'+entry+'.mjs',...args],{
    cwd:project, encoding:'utf8', input, timeout:30000,
    env:{...process.env,PRINT_CHECK_PYTHON:python}
  })
  assert.ifError(result.error)
  return result
}

function mcp(root,flags,python,requests) {
  const input = requests.map((r,i)=>JSON.stringify({jsonrpc:'2.0',id:i+1,...r})).join('\n')+'\n'
  const result = run('mcp',[root,...flags],python,input)
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stderr,'')
  return result.stdout.trim().split('\n').map(line=>JSON.parse(line))
}

function fixture(t) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'print-check-bridge-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=join(dir,'input files'), python=join(dir,'mock interpreter.mjs')
  mkdirSync(root)
  mkdirSync(join(root,'sub'))
  for (const spec of ['joint','invalid','wrong-code','malformed','approved','sub/my part']) {
    writeFileSync(join(root,spec+'.json'),'{}')
  }
  // An operator-supplied interpreter stub outside the model folder. No Python dependencies required.
  writeFileSync(python,[
    '#!/usr/bin/env node',
    "const args = process.argv.slice(2), spec=args[6]",
    "const status = spec==='joint.json'?'issues':spec==='invalid.json'?'unknown':'clear'",
    "console.error('private diagnostic')",
    "const report = {schemaVersion:'0.1',status,summary:'test',nextAction:'review_inputs',",
    "  physicalFit:'not_tested',printAuthorized:spec==='approved.json',args}",
    "console.log(spec==='malformed.json'?'bad json':JSON.stringify(report))",
    "process.exitCode = spec==='wrong-code.json'?1:{clear:0,issues:1,unknown:2}[status]"
  ].join('\n'),{mode:0o700})
  return {root,python}
}

test('MCP assembly capabilities are opt-in and file exports need both permissions',t=>{
  const {root,python}=fixture(t)
  const [discovery,...calls]=mcp(root,[],python,[list,call(check),call(generate)])
  assert.deepEqual(discovery.result.tools.map(tool=>tool.name),['check_print','compare_profiles'])
  for (const denied of calls) assert.equal(denied.error.code,-32602)
  const [enabled,denied,badArgs]=mcp(root,[optIn],python,[list,call(generate),call(check,'joint.json',{export:true})])
  assert.equal(enabled.result.tools.at(-1).name,check)
  assert.equal(enabled.result.tools.at(-1).annotations.readOnlyHint,true)
  assert.equal(denied.error.code,-32602)
  assert.equal(badArgs.result.isError,true)
  for (const flags of [[write],[optIn,optIn],[optIn,write,write],[optIn,'--slicer','orca']]) {
    assert.equal(run('mcp',[root,...flags],python).status,2)
  }
})

test('MCP read and export calls use isolated Python and only the shipped worker',{skip:process.platform==='win32'},t=>{
  const {root,python}=fixture(t)
  const [discovery,read,save,bad]=mcp(root,[optIn,write],python,[
    list,call(check),call(generate),call(generate,'joint.json',{script:'model.py'})
  ])
  assert.deepEqual(discovery.result.tools.slice(-2).map(tool=>[tool.name,tool.annotations.readOnlyHint]),
    [[check,true],[generate,false]])
  assert.equal(bad.result.isError,true)
  for (const [result,extra] of [[read.result,[]],[save.result,['--export']]]) {
    assert.equal(result.isError,false)
    assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent)
    assert.equal(result.structuredContent.status,'issues')
    assert.deepEqual(result.structuredContent.args,
      ['-I','-B',join(project,'bin','assembly.py'),'--root',root,'--spec','joint.json',...extra])
  }
})

test('agents can load the joint schema offline before choosing parts or starting Python',()=>{
  const schema=run('print-check',['assembly','--schema'],'unavailable')
  assert.equal(schema.status,0)
  const parsed=JSON.parse(schema.stdout)
  assert.equal(parsed.properties.version.const,1)
  assert.equal(parsed.properties.units.const,'mm')
  const accepts=new RegExp(parsed.$defs.part.properties.stl.pattern)
  for(const path of ['key.stl','models/A1/BOB.StL','my part.stl']) assert.ok(accepts.test(path))
  for(const path of ['../key.stl','models/../a.stl','/key.stl','C:/key.stl','a//key.stl','a.py','models/./a.stl']) {
    assert.ok(!accepts.test(path),path)
  }
  assert.equal(run('print-check',['assembly','--schema','--export'],'unavailable').status,2)
})

test('CLI reports distinct outcomes and rejects duplicate or unrecognized options',{skip:process.platform==='win32'},t=>{
  const {root,python}=fixture(t)
  const cli=(spec,...extra)=>run('print-check',['assembly','--root',root,'--spec',spec,...extra],python)
  for (const [spec,status,code] of [['sub/my part.json','clear',0],['joint.json','issues',1],['invalid.json','unknown',2]]) {
    const result=cli(spec,'--json')
    assert.equal(result.status,code)
    assert.equal(result.stderr,'')
    const report=JSON.parse(result.stdout)
    assert.equal(report.status,status)
    assert.equal(report.args.at(-1),spec)
  }
  assert.equal(JSON.parse(cli('joint.json','--export').stdout).args.at(-1),'--export')
  for (const flags of [['--script','abc.py'],['--spec','joint.json'],['--export','--export']]) {
    const result=cli('joint.json',...flags)
    assert.equal(result.status,2)
    assert.equal(JSON.parse(result.stdout).args,undefined)
  }
})

test('invalid paths, invalid Python responses and invalid interpreters never yield a clear result',t=>{
  const {root,python}=fixture(t)
  const specs=['../joint.json','sub/../joint.json','sub\\my part.json',join(root,'joint.json'),
    '--export.json','wrong-code.json','malformed.json','approved.json','absent.json','script.py']
  if (process.platform !== 'win32') {
    symlinkSync(join(root,'joint.json'),join(root,'link.json'))
    symlinkSync(join(root,'sub'),join(root,'linked'))
    specs.push('link.json','linked/my part.json')
  }
  const replies=mcp(root,[optIn],python,specs.map(spec=>call(check,spec)))
  for (const interpreter of ['relative/python',join(root,'missing-python')]) {
    replies.push(...mcp(root,[optIn],interpreter,[call(check)]))
  }
  for (const {result} of replies) {
    const r=result.structuredContent
    assert.equal(r.status,'unknown')
    assert.equal(r.printAuthorized,false)
    assert.equal(r.physicalFit,'not_tested')
    assert.equal(r.args,undefined)
    assert.ok(!result.content[0].text.includes(root))
    assert.ok(!result.content[0].text.includes('private diagnostic'))
  }
})

test('MCP suppresses cancelled assembly work and stays responsive',t=>{
  const {root,python}=fixture(t)
  const responses=mcp(root,[optIn,write],python,[call(check),call(generate),cancel(1),cancel(2),{method:'ping'}])
  assert.deepEqual(responses,[{jsonrpc:'2.0',id:5,result:{}}])
})
