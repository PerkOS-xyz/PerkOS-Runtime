// Runs only the built renderer, never the person's core or live data.
const { app, BrowserWindow } = require('electron')
const { resolve, dirname } = require('node:path')
const { mkdir, writeFile } = require('node:fs/promises')
async function writeArtifact(path, bytes) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, bytes)
}

const args = process.argv.slice(2)
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1] }
const view = option('--view')
const size = /^(\d+)x(\d+)$/.exec(option('--size') || '')
const { discoverViews } = require('./shot-views.cjs')
const views = discoverViews()
const capture = views.get(view)
if (!size || !option('--out') || !capture || (option('--chat') && !['open', 'closed'].includes(option('--chat')))) {
  console.error(`Usage: npm run shot -- --size 1024x700 --view ${[...views.keys()].join('|')} [--chat open|closed] [--density full|compact] --out file.png`); app.exit(1)
} else if (Number(size[1]) < 320 || Number(size[2]) < 240 || Number(size[1]) > 8192 || Number(size[2]) > 8192) {
  console.error('Screenshot size must be between 320x240 and 8192x8192'); app.exit(1)
} else {
  if (process.env.PERKOS_SHOT_DATA) app.setPath('userData', process.env.PERKOS_SHOT_DATA)
  const finish = code => app.exit(code)
  const toolFailure = reason => { console.error('Capture tool: ' + reason); finish(1) }
  const checkFailure = reason => { console.error('Capture check: ' + reason); finish(1) }
  const rendererErrors = []
  const pageError = () => 'Renderer errors: ' + rendererErrors.join('\n')
  const waitMs = Math.min(120000, Math.max(30000, Number(process.env.PERKOS_SHOT_WAIT_MS) || 30000))
  const timeout = setTimeout(() => {
    if (rendererErrors.length) checkFailure(pageError())
    else toolFailure('Screenshot timed out waiting for the page or frame')
  }, waitMs)
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  console.log(`Starting ${view} capture at ${size[1]}x${size[2]}`)
  app.whenReady().then(async () => {
    let window
    try {
      window = new BrowserWindow({ width: Number(size[1]), height: Number(size[2]), useContentSize: true, show: false, webPreferences: { offscreen: true, contextIsolation: true, sandbox: true, backgroundThrottling: false } })
      window.webContents.on('console-message', details => {
        if (details.level === 'error') rendererErrors.push(details.message)
      })
      window.webContents.on('render-process-gone', (_, details) => toolFailure('Renderer exited: ' + details.reason))
    } catch (error) {
      return toolFailure("Capture window could not start: " + error)
    }
    try {
      const contents = window.webContents
      const query = { shot: view, chat: option('--chat') || 'open', team: option('--team') || 'closed', ...(option('--density') ? { density: option('--density') } : {}), ...capture.query }
      await window.loadFile(resolve('out/renderer/index.html'), { query })
      const readySelector = capture.ready ?? '[data-shot-ready]'
      await window.webContents.executeJavaScript(`new Promise(async resolve => { const wait = async () => { if (!document.querySelector(${JSON.stringify(readySelector)})) return setTimeout(wait, 50); await document.fonts.ready; setTimeout(resolve, 1200) }; wait() })`)
      const out = resolve(option('--out'))
      const context = { contents, view, size, option, out, writeArtifact }
      await capture.prepare?.(context)
      if (rendererErrors.length) throw new Error(`Renderer errors: ${rendererErrors.join('\n')}`)
      await capture.check?.(context)
      let unthemed
      if (capture.projectTheme) {
        // Keep the same board, scroll position and viewport for both frames.
        const baseline = await contents.capturePage()
        if (baseline.isEmpty()) return toolFailure('Unthemed capture returned an empty image')
        unthemed = baseline.toBitmap()
        const theme = JSON.stringify(capture.projectTheme)
        await contents.executeJavaScript(`(() => {
          window.perkosTheme.setProjectTheme(${theme}, false)
          if (document.documentElement.dataset.theme !== ${theme}) {
            throw new Error(${JSON.stringify(`Theme "${capture.projectTheme}" did not apply to view "${view}"`)})
          }
          return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        })()`)
      }
      const changedLayout = capture.paint
      if (changedLayout) await contents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      const image = changedLayout
        ? await new Promise(resolve => {
          // Capture the offscreen frame after Chromium composites the new page or scroll.
          contents.once('paint', (_event, _dirty, frame) => resolve(frame))
          contents.invalidate()
        })
        : await contents.capturePage()
      if (image.isEmpty()) return toolFailure('Capture returned an empty image')
      const captured = image.getSize()
      if (captured.width !== Number(size[1]) || captured.height !== Number(size[2])) throw new Error(`Capture size was ${captured.width}x${captured.height}, expected ${size[1]}x${size[2]}`)
      if (unthemed?.equals(image.toBitmap())) throw new Error(`Theme "${capture.projectTheme}" matches the unthemed capture for view "${view}"`)
      await writeArtifact(out, image.toPNG())
      console.log(`${out} (${size[1]}x${size[2]})`)
      clearTimeout(timeout); finish(0)
    } catch (error) {
      if (rendererErrors.length) checkFailure(pageError())
      else if (/render frame (?:was )?disposed\b|object has been destroyed/i.test(String(error))) toolFailure(String(error))
      else checkFailure(String(error))
    }
  }, error => toolFailure('Capture window could not start: ' + error))
}
