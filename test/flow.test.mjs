import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { mkdtempSync, copyFileSync, readdirSync, readFileSync, rmSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkFiles } from '../bin/check.mjs'
import { tryProfiles } from '../bin/fix.mjs'

const project = fileURLToPath(new URL('../',import.meta.url))
const fixtures = join(project,'public/example')
const source = 'sample.stl'
const plates = ['classic','arachne','thin'].map(name=>name+'.gcode.3mf')
const live = process.env.PRINT_CHECK_TEST_BAMBU === '1' && process.platform === 'darwin'
const reports = plates.map(plate=>checkFiles(source,plate,fixtures))
const optIn = '--enable-local-fix'

function cmd(entry,args,input='') {
  const result = spawnSync(process.execPath,['bin/'+entry+'.mjs',...args],{cwd:project,input,encoding:'utf8',timeout:330000})
  assert.ifError(result.error)
  assert.equal(result.stderr,'')
  return result
}
function mcp(root,requests,allow=false) {
  const lines = requests.map((req,i)=>JSON.stringify({jsonrpc:'2.0',id:i+1,...req})).join('\n')
  const result = cmd('mcp',allow ? [root,optIn]:[root],lines+'\n')
  assert.equal(result.status,0)
  return result.stdout.trim().split('\n').map(s=>JSON.parse(s))
}
const list = {method:'tools/list'}
const call=(name,args)=>({method:'tools/call',params:{name,arguments:args}})
const fix=call('fix_print',{stl:source,printer:'a1-mini'})

test('CLI, engine and MCP report the same package version',()=>{
  const {version}=JSON.parse(readFileSync(join(project,'package.json'),'utf8'))
  const lock=JSON.parse(readFileSync(join(project,'package-lock.json'),'utf8'))
  assert.equal(lock.version,version)
  assert.equal(lock.packages[''].version,version)
  assert.equal(cmd('print-check',['--version']).stdout.trim(),version)
  for (const result of reports) assert.equal(result.evidence.tool,'print-check/'+version)
  const [init,discovery]=mcp(fixtures,[{method:'initialize'},{method:'server/discover'}])
  assert.equal(init.result.serverInfo.version,version)
  assert.deepEqual(discovery.result._meta['io.modelcontextprotocol/serverInfo'],init.result.serverInfo)
})

test('one entry point runs check and compare and accepts no unknown fix options',()=>{
  const check=cmd('print-check',['check',join(fixtures,source),join(fixtures,plates[1]),'--json'])
  assert.equal(check.status,0)
  assert.deepEqual(JSON.parse(check.stdout),reports[1])
  const compare=cmd('print-check',['compare',join(fixtures,source),...plates.map(p=>join(fixtures,p)),'--json'])
  assert.equal(compare.status,1)
  assert.equal(JSON.parse(compare.stdout).recommendation.index,3)
  for(const extra of [[],['--printer','other'],['--printer','a1-mini','--run','ignored']]){
    const invalid=cmd('print-check',['fix',join(fixtures,source),...extra,'--json'])
    assert.equal(invalid.status,2)
    assert.equal(JSON.parse(invalid.stdout).nextAction,'review_inputs')
  }
})

test('stdio defaults to read-only and refuses fix_print or unexpected options',()=>{
  const [discovery, denied, bad, compare, outside]=mcp(fixtures,[list,fix,
    call('compare_profiles',{stl:source,plates,out:'anywhere'}),call('compare_profiles',{stl:source,plates}),
    call('compare_profiles',{stl:source,plates:[plates[0],'../secret.3mf']})])
  assert.deepEqual(discovery.result.tools.map(t=>[t.name,t.annotations.readOnlyHint]),
    [['check_print',true],['compare_profiles',true]])
  assert.equal(denied.error.code,-32602)
  assert.equal(bad.result.isError,true)
  const comparison=compare.result.structuredContent
  assert.deepEqual(comparison,JSON.parse(compare.result.content[0].text))
  assert.equal(comparison.recommendation.name,plates[2])
  assert.equal(outside.result.structuredContent.status,'unknown')
  assert.equal(outside.result.structuredContent.recommendation,null)
  assert.ok(!JSON.stringify(outside).includes(project))
})

test('reslicing stops after a clear or uncertain baseline or an uncertain alternative',async()=>{
  for (const [series,target] of [
    [[reports[1]],'clear'],
    [[{status:'unknown',summary:'Check the STL.'}],'unknown'],
    [[reports[0],{status:'unknown'}],'unknown'],
    [[reports[0],reports[1],reports[2]],'issues']
  ]) {
    const calls=[]
    const result=await tryProfiles(name=>{calls.push(name);return series[calls.length-1]})
    assert.equal(result.status,target)
    assert.deepEqual(calls,['classic','arachne','thin'].slice(0,series.length))
    if (target!=='issues') assert.equal(result.recommendation,null)
    else assert.equal(result.recommendation.name,'thin')
  }
})

test('live opt-in MCP creates verified plates in one new directory and preserves the source',{skip:!live},t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'print-check-input-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  copyFileSync(join(fixtures,source),join(dir,source))
  writeFileSync(join(dir,'broken.stl'),'broken file')
  const [discovery,wrong,failed,blocked,reply]=mcp(dir,[list,
    call('fix_print',{stl:source,printer:'a1-mini',output:'/tmp'}),
    call('fix_print',{stl:'broken.stl',printer:'a1-mini'}),
    call('fix_print',{stl:'../other.stl',printer:'a1-mini'}),fix],true)
  assert.equal(discovery.result.tools.at(-1).name,'fix_print')
  assert.equal(discovery.result.tools.at(-1).annotations.readOnlyHint,false)
  assert.equal(wrong.result.isError,true)
  for (const item of [failed,blocked]) {
    assert.equal(item.result.structuredContent.status,'unknown')
    assert.deepEqual(item.result.structuredContent.files,[])
  }
  const r=reply.result.structuredContent
  assert.equal(r.status,'issues',JSON.stringify(r))
  assert.equal(r.nextAction,'review_alternative')
  assert.equal(r.recommendation.name,'thin')
  assert.deepEqual(r.files,plates)
  assert.match(r.outputDirectory,/^print-check-[a-zA-Z0-9_-]+$/)
  assert.ok(!JSON.stringify(r).includes(dir))
  assert.deepEqual(readdirSync(dir).sort(),[source,'broken.stl',r.outputDirectory].sort())
  assert.deepEqual(readFileSync(join(dir,source)),readFileSync(join(fixtures,source)))
  assert.deepEqual(JSON.parse(readFileSync(join(dir,r.outputDirectory,'report.json'))),r)
  for (const [i,name] of r.files.entries()) {
    const verified=checkFiles(source,r.outputDirectory+'/'+name,dir)
    assert.equal(verified.status,reports[i].status)
    assert.equal(verified.issues.length,reports[i].issues.length)
  }
})

test('cancelling an active and a queued trial publishes neither result',{skip:!live},t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'print-check-cancel-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  copyFileSync(join(fixtures,source),join(dir,source))
  const cancel=requestId=>({id:undefined, method:'notifications/cancelled',params:{requestId}})
  const responses=mcp(dir,[fix,fix,cancel(1),cancel(2),{method:'ping'}],true)
  assert.deepEqual(responses,[{jsonrpc:'2.0',id:5,result:{}}])
  assert.deepEqual(readdirSync(dir),[source])
})

test('CLI reports use portable paths on disk and absolute paths in stdout',{skip:!live},t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'print-check-output-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const result=cmd('print-check',['fix',join(fixtures,source),'--printer','a1-mini','--out',dir,'--json'])
  assert.equal(result.status,1,result.stdout)
  const reply=JSON.parse(result.stdout)
  const [folder]=readdirSync(dir)
  assert.equal(reply.outputDirectory,join(dir,folder))
  const stored=readFileSync(join(dir,folder,'report.json'),'utf8')
  assert.ok(!stored.includes(dir))
  assert.deepEqual(JSON.parse(stored),{...reply,outputDirectory:folder})
})
