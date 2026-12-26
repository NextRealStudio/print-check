// Local, opt-in adapter. Only the installed worker can run, never code in a model folder.
import { execFile } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'

const exec = promisify(execFile)
const worker = fileURLToPath(new URL('./assembly.py',import.meta.url))
const codes = { clear:0, issues:1, unknown:2 }
const help = [
  'print-check assembly --root existing-folder --spec relative.json [--export] [--json]',
  'print-check assembly --schema  (print joint v1 JSON Schema without loading Python)',
  'Check the declared assembly poses and bounded design changes locally. Returns JSON.',
  'Set PRINT_CHECK_PYTHON to an absolute path to Python with the assembly dependencies.',
  'Default is read-only. --export allows new fit-test files under the input folder.',
  'Exit 0 for clear, 1 for issues, 2 for unknown. Physical fit always requires a trial.'
].join('\n')

function unknown(summary) {
  return {schemaVersion:'0.1',status:'unknown',nextAction:'review_inputs',summary,
    printAuthorized:false,physicalFit:'not_tested'}
}

function validSpec(root,spec) {
  if (typeof spec !== 'string' || !/\.json$/i.test(spec) || /^-|[\\:\x00-\x1f]/.test(spec)) return false
  let path = root
  for (const part of spec.split('/')) {
    if (!part || part === '.' || part === '..') return false
    path = join(path,part)
    if (lstatSync(path).isSymbolicLink()) return false
  }
  const file = lstatSync(path)
  return file.isFile() && file.nlink === 1
}

export async function assemblyFile(spec,{root,exportTest=false,signal}={}) {
  const override = process.env.PRINT_CHECK_PYTHON
  if (override !== undefined && !isAbsolute(override)) {
    return unknown('PRINT_CHECK_PYTHON must be an absolute interpreter path.')
  }
  try {
    if (!root || realpathSync(root) !== root || !validSpec(root,spec)) throw new Error()
  } catch {
    return unknown('Provide a relative .json spec inside the existing input folder. Use / between folders and no links.')
  }
  const args = ['-I','-B',worker,'--root',root,'--spec',spec]
  if (exportTest) args.push('--export')
  let stdout, code = 0
  try {
    const child = await exec(override ?? 'python3',args,{
      cwd:dirname(worker), signal, timeout:120000, killSignal:'SIGKILL', maxBuffer:2*1024*1024,
      windowsHide:true, env:{PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, LANG:'en_US.UTF-8'}
    })
    stdout = child.stdout
  } catch (error) {
    // Code 1 is a normal report containing findings. Do not send raw stderr to clients.
    if (error.code === 'ENOENT') return unknown('Python unavailable. Set PRINT_CHECK_PYTHON to the assembly environment interpreter.')
    if (signal?.aborted || error.killed) return unknown('Assembly check interrupted or timed out. Review any partial exports.')
    if (![1,2].includes(error.code)) return unknown('Assembly worker failed. Review the local installation and inputs.')
    code = error.code
    stdout = error.stdout
  }
  let report
  try { report = JSON.parse(stdout) } catch {}
  if (report?.schemaVersion !== '0.1' || typeof report.status !== 'string' ||
      codes[report.status] !== code || typeof report.nextAction !== 'string' ||
      typeof report.summary !== 'string' || report.printAuthorized !== false || report.physicalFit !== 'not_tested') {
    return unknown('Unconfirmed assembly response. Check the installed worker and Python dependencies.')
  }
  return report
}

export async function main(args) {
  if (args.includes('-h') || args.includes('--help')) { console.log(help); return 0 }
  if (args.length === 1 && args[0] === '--schema') {
    try {
      const path = new URL('../examples/fit/joint.schema.json',import.meta.url)
      const schema = JSON.parse(readFileSync(path,'utf8'))
      console.log(JSON.stringify(schema))
      return 0
    } catch {
      console.log(JSON.stringify(unknown('Joint schema unavailable. Verify the complete Print Check kit.')))
      return 2
    }
  }
  let report
  try {
    const {values,tokens} = parseArgs({args,tokens:true,options:{
      root:{type:'string'},spec:{type:'string'},export:{type:'boolean'},json:{type:'boolean'}
    }})
    if (!values.root || !values.spec || Object.keys(values).length !== tokens.length) throw new Error()
    report = await assemblyFile(values.spec,{root:realpathSync(values.root),exportTest:values.export})
  } catch {
    report = unknown('Provide an existing --root folder and one --spec. See assembly --help.')
  }
  console.log(JSON.stringify(report))
  return codes[report.status]
}
