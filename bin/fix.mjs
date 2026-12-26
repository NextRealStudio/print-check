#!/usr/bin/env node
// Opt-in local reslicing. Only fixed factory profiles, a private STL copy and new files.
import { execFile } from 'node:child_process'
import { constants, copyFileSync, existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { checkFiles, readInput } from './check.mjs'
import { compareReports } from './compare.mjs'

const exec = promisify(execFile)
const helper = fileURLToPath(new URL('./slice_local.py', import.meta.url))
const help = `Print Check 0.5.0-beta.1 · Local reslice for review
  node bin/fix.mjs part.stl --printer a1-mini [--slicer bambu|orca] [--out existing-directory] [--json]

macOS with Python 3.9+ and Bambu Studio (default) or OrcaSlicer 2.5.4.
OrcaSlicer trials need separate profile setup. See bin/prepare_orca.py --help.
Binary STL in mm, up to 50,000 triangles.
Uses 0.4 mm nozzle, 0.20 mm Standard and Bambu PLA Basic. Starts with Classic.
On missing paths, tries Arachne and Detect thin walls, stopping on uncertainty.
Writes a fresh folder beside the STL or in --out. Does not change the model,
connect to a printer or authorize a print. Review widths, fit and plate settings.
Exit 0 for clear baseline, 1 for baseline issues, 2 for unknown or failed run.`

export function availability(slicer='bambu') {
  if (!['bambu','orca'].includes(slicer)) return 'Choose bambu or orca for the local slicer.'
  if (process.platform !== 'darwin') return 'Local slicing currently requires macOS. Compare existing plates with compare_profiles instead.'
  const orca = slicer === 'orca'
  const binary = orca ? '/Applications/OrcaSlicer.app/Contents/MacOS/OrcaSlicer' :
    '/Applications/BambuStudio.app/Contents/MacOS/BambuStudio'
  if (!existsSync(binary) || !existsSync('/usr/bin/sandbox-exec') || !existsSync(helper)) {
    return 'Install ' + (orca ? 'OrcaSlicer 2.5.4' : 'Bambu Studio') + ' in /Applications and use the full kit on macOS with sandbox-exec.'
  }
  if (orca && !existsSync(join(dirname(helper),'orca-presets'))) {
    return 'OrcaSlicer profiles are missing. Review bin/prepare_orca.py --help for one-time setup.'
  }
  if (!python()) return 'Local slicing requires Python 3.9 or newer.'
  return null
}

function python() {
  return ['/opt/homebrew/bin/python3','/usr/local/bin/python3','/usr/bin/python3'].find(p => existsSync(p))
}

function unknown(summary) {
  return {schemaVersion:'1.0', status:'unknown', nextAction:'review_inputs', summary,
    recommendation:null, profiles:[], warnings:[], outputDirectory:null, files:[]}
}

// A clear baseline or an unknown check must never trigger retries.
export async function tryProfiles(sliceAndCheck) {
  const entries = []
  for (const name of ['classic','arachne','thin']) {
    const report = await sliceAndCheck(name)
    entries.push({name,report})
    const comparison = compareReports(entries)
    if (comparison.status !== 'issues' || entries.length === 3) return comparison
  }
}

async function slice(work, profile, slicer) {
  let stdout
  try {
    const child = await exec(python(), ['-I','-B',helper,work,profile,slicer], {
      cwd:work, timeout:105000, killSignal:'SIGKILL', maxBuffer:65536,
      env:{HOME:work, TMPDIR:work, LANG:'en_US.UTF-8', PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}
    })
    stdout = child.stdout
  } catch (e) {
    let detail
    try { detail = JSON.parse(e.stdout).error } catch {}
    throw new Error(profile + ': ' + (detail || 'Slicing failed. Check the chosen slicer and Python 3.9+ on macOS.'))
  }
  const receipt = JSON.parse(stdout)
  if (receipt.ok !== true || receipt.profile !== profile || typeof receipt.generator !== 'string' ||
      (slicer === 'orca' ? receipt.generator !== 'OrcaSlicer 2.5.4' : !receipt.generator.startsWith('BambuStudio '))) {
    throw new Error('Unconfirmed slicer result.')
  }
  return receipt.generator
}

function commit(work, parent, comparison, generator, relative) {
  const folder = mkdtempSync(join(parent,'print-check-'))
  try {
    const files = comparison.profiles.map(row => row.name + '.gcode.3mf')
    for (const file of files) copyFileSync(join(work,file),join(folder,file),constants.COPYFILE_EXCL)
    const result = {...comparison, generator, printer:'a1-mini', nozzleMm:0.4, layerMm:0.2,
      filament:'Bambu PLA Basic', outputDirectory:basename(folder), files}
    result.warnings.push('Review the generated plates in the chosen slicer. The model was not edited. No print was sent.')
    writeFileSync(join(folder,'report.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600})
    // Keep absolute paths out of reports shared separately from the CLI.
    return relative ? result : {...result, outputDirectory:folder}
  } catch (error) {
    rmSync(folder,{recursive:true,force:true})
    throw error
  }
}

export async function fixFile(stl, printer, {root,output,signal,slicer='bambu'}={}) {
  if (printer !== 'a1-mini' || typeof stl !== 'string' || !/\.stl$/i.test(stl) || (root && output)) {
    return unknown('Provide one binary STL and the a1-mini printer profile.')
  }
  let work
  try {
    signal?.throwIfAborted()
    const problem = availability(slicer)
    if (problem) return unknown(problem)
    const inputRoot = root || realpathSync(dirname(resolve(stl)))
    const source = root ? stl : basename(stl)
    const parent = output ? realpathSync(output) : inputRoot
    if (!lstatSync(parent).isDirectory()) throw new Error('Choose an existing folder for the result.')
    const bytes = readInput(source,inputRoot,2500084,'STL')
    work = mkdtempSync('/private/tmp/print-check-')
    writeFileSync(join(work,'part.stl'),bytes,{flag:'wx',mode:0o600})
    let generator
    const comparison = await tryProfiles(async name => {
      signal?.throwIfAborted()
      const current = await slice(work,name,slicer)
      // Let the running slicer clean up its own child process on cancellation.
      signal?.throwIfAborted()
      if (generator && current !== generator) throw new Error('Slicer changed between exports.')
      generator = current
      return checkFiles('part.stl', name + '.gcode.3mf',work)
    })
    if (comparison.status === 'unknown') return {...comparison,outputDirectory:null,files:[]}
    signal?.throwIfAborted()
    const current = readInput(source,inputRoot,2500084,'STL')
    if (!Buffer.from(bytes).equals(current) || realpathSync(parent) !== parent) {
      return unknown('Files changed during slicing. Check the latest model again.')
    }
    return commit(work,parent,comparison,generator,Boolean(root))
  } catch (error) {
    return unknown(error.code ? 'Check input, output permissions and local slicer setup.' : error.message)
  } finally {
    if (work) rmSync(work,{recursive:true,force:true})
  }
}

export async function main(args) {
  if (args.includes('--help') || args.includes('-h')) { console.log(help); return 0 }
  const flags = new Map(), positional = []
  let invalid = false
  for (let i=0; i<args.length; i++) {
    const token = args[i]
    if (token === '--json') continue
    if (['--printer','--slicer','--out'].includes(token) && args[i+1] && !args[i+1].startsWith('--') && !flags.has(token)) {
      flags.set(token,args[++i])
    } else if (token.startsWith('--')) invalid = true
    else positional.push(token)
  }
  const result = invalid || positional.length !== 1 ? unknown('Invalid arguments. See fix --help.') :
    await fixFile(positional[0],flags.get('--printer'),{output:flags.get('--out'),slicer:flags.get('--slicer')})
  if (args.includes('--json')) console.log(JSON.stringify(result))
  else {
    console.log(result.status.toUpperCase(),result.summary)
    for (const row of result.profiles) {
      console.log(row.name, row.status, 'findings',row.findings ?? '?','seconds',row.estimatedSeconds ?? '?','grams',row.estimatedFilamentG ?? '?')
      if (row.widthExample) console.log('  Planned line',row.widthExample.declaredLineWidthMm,'mm on',row.widthExample.sectionWidthMm,'mm section')
      for (const message of row.warnings) console.log(' ',message)
    }
    if (result.recommendation) console.log('Review',result.recommendation.name, result.recommendation.reason)
    if (result.outputDirectory) console.log('Files in',result.outputDirectory)
    for (const message of result.warnings) console.log(message)
  }
  return {clear:0,issues:1,unknown:2}[result.status]
}
if (process.argv[1] && process.argv[1] !== '-' && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2))
}
