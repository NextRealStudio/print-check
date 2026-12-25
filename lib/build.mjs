// Rebuild the dependency-free CLI from the same engine used in tests.
import { readFile, writeFile } from 'node:fs/promises'
import { rolldown } from 'rolldown'

const bundle = await rolldown({input:'lib/cli.mjs', platform:'node', treeshake:true})
try {
  const {output:[cli]} = await bundle.generate({format:'esm',codeSplitting:false})
  const {version} = JSON.parse(await readFile('package.json','utf8'))
  if (!cli.exports.includes('checkFiles') || !cli.exports.includes('readInput') ||
      !cli.code.includes("print-check/" + version)) throw Error('Check CLI exports and engine version')
  await writeFile('bin/check.mjs',cli.code)
} finally {
  await bundle.close()
}
