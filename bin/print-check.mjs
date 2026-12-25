#!/usr/bin/env node
const [command,...args] = process.argv.slice(2)
const commands = {
  check: () => import('./check.mjs'),
  compare: () => import('./compare.mjs'),
  fix: () => import('./fix.mjs')
}
if (Object.hasOwn(commands,command)) {
  const {main} = await commands[command]()
  process.exitCode = await main(args)
} else if (command === '--version' || command === '-v') {
  console.log('0.4.0')
} else {
  console.log(`Print Check 0.4.0 · Next Everything

  print-check check part.stl plate.gcode.3mf --json
  print-check compare part.stl classic.3mf arachne.3mf thin.3mf --json
  print-check fix part.stl --printer a1-mini --out existing-folder --json

check and compare read local Bambu Studio and OrcaSlicer 2.5.4 exports.
fix uses Bambu Studio by default or --slicer orca on a configured Mac.
Use --help after a command for options. No printer calls.`)
  if (command && !['-h','--help'].includes(command)) process.exitCode = 2
}
