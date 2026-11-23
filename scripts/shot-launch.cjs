const { spawn } = require('node:child_process')
const { accessSync, constants, mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { captureUsage, discoverViews } = require('./shot-views.cjs')

function fail(reason) {
  console.error('Capture tool: ' + reason.replace(/\s*\r?\n\s*/g, ' '))
  process.exitCode = 1
}

function main(args) {
  if (!args.length || (args.length === 1 && args[0] === '--list')) {
    const views = discoverViews()
    if (args.length) console.log([...views.keys()].join('\n'))
    else {
      console.error(captureUsage(views))
      process.exitCode = 1
    }
    return
  }

  try {
    accessSync('out/renderer/index.html', constants.R_OK)
  } catch (error) {
    return fail(error.code === 'ENOENT'
      ? 'Renderer build missing (out/renderer/index.html). Run npm run build first.'
      : 'Renderer build is unreadable: ' + error.message)
  }

  const data = mkdtempSync(join(tmpdir(), 'perkos-shot-'))
  const env = { ...process.env, PERKOS_SHOT_DATA: data }
  delete env.ELECTRON_RUN_AS_NODE
  const cleanup = () => {
    // On Windows, Chromium releases profile locks only after the child exits.
    try { rmSync(data, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) }
    catch (error) { return error.message }
  }

  try {
    const child = spawn(require('electron'), [join(__dirname, 'shot.cjs'), ...args], {
      stdio: ['inherit', 'inherit', 'pipe'],
      env,
    })
    // Keep native crash output from obscuring the launcher's diagnostic.
    const stderr = []
    let launchError
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.on('error', error => { launchError = error })
    child.on('close', (code, signal) => {
      const cleanupError = cleanup()
      if (launchError) return fail('Electron could not start: ' + launchError.message)
      if (signal) {
        const desktop = process.platform === 'linux' ? 'a desktop session or xvfb-run -a' : 'an unrestricted desktop session'
        return fail('Electron terminated by ' + signal + '. Run the capture in ' + desktop + '.')
      }
      for (const chunk of stderr) process.stderr.write(chunk)
      if (cleanupError) console.error('Could not remove screenshot profile: ' + cleanupError)
      process.exitCode = code ?? 1
    })
  } catch (error) {
    cleanup()
    fail('Electron could not start: ' + error.message)
  }
}

try { main(process.argv.slice(2)) }
catch (error) { fail(error.message) }
