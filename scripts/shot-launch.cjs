const { spawn } = require('node:child_process')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const data = mkdtempSync(join(tmpdir(), 'perkos-shot-'))
const env = { ...process.env, PERKOS_SHOT_DATA: data }
delete env.ELECTRON_RUN_AS_NODE
const cleanup = () => {
  // On Windows, Chromium releases profile locks only after the child exits.
  try { rmSync(data, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) }
  catch (error) { console.error('Could not remove screenshot profile:', error.message) }
}
const child = spawn(require('electron'), [join(__dirname, 'shot.cjs'), ...process.argv.slice(2)], { stdio: 'inherit', env })
child.on('error', error => { console.error(error); cleanup(); process.exitCode = 1 })
child.on('exit', (code, signal) => {
  cleanup()
  if (signal) {
    console.error(`Electron terminated by ${signal}; screenshot capture did not complete.`)
    console.error('Run this command in a desktop session (Linux CI: xvfb-run -a npm run shot -- ...). Do not attach the output path unless the command succeeds.')
  }
  process.exitCode = code ?? 1
})
