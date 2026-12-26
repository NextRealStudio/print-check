#!/usr/bin/env node
const [command,...args] = process.argv.slice(2)
const commands = {
  check: () => import('./check.mjs'),
  compare: () => import('./compare.mjs'),
  fix: () => import('./fix.mjs'),
  assembly: () => import('./assembly.mjs')
}
if (Object.hasOwn(commands,command)) {
  const {main} = await commands[command]()
  process.exitCode = await main(args)
} else if (command === '--version' || command === '-v') {
  console.log('0.5.0-beta.1')
} else {
  console.log(`Print Check 0.5.0-beta.1 · Next Everything

  print-check check part.stl plate.gcode.3mf --json
  print-check compare part.stl classic.3mf arachne.3mf thin.3mf --json
  print-check fix part.stl --printer a1-mini --out existing-folder --json
  print-check assembly --root existing-folder --spec joint.json [--export] --json

check and compare read local Bambu Studio and OrcaSlicer 2.5.4 exports.
fix uses Bambu Studio by default or --slicer orca on a configured Mac.
assembly needs Python and the packages in examples/fit/requirements.txt.
Use --export only to create new local fit-test files. Inputs stay unchanged.
Use --help after a command for options. No printer calls.`)
  if (command && !['-h','--help'].includes(command)) process.exitCode = 2
}
