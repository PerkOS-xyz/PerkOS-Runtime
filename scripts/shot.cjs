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
// --measure-cpu watches the page for that many seconds in place of capturing it.
const measuring = args.includes('--measure-cpu')
const comparing = args.includes('--measure-window')
const sampleMacosGpu = args.includes('--sample-macos-gpu')
const seconds = Number(option(comparing ? '--measure-window' : '--measure-cpu'))
const contention = option('--contended')
const output = option('--out')
const pausing = args.includes('--pause-animation')
const pausedAnimation = option('--pause-animation')
// A measured page runs in a real window in front, unless --offscreen keeps the capture surface.
const offscreen = (!measuring && !comparing) || args.includes('--offscreen')
const { discoverViews, captureUsage } = require('./shot-views.cjs')
const views = discoverViews()
const capture = views.get(view)
if (!size || (comparing ? measuring || offscreen || !output || output.startsWith('--') || !Number.isFinite(seconds) || seconds < 1 || seconds > 120
  : measuring ? !Number.isFinite(seconds) || seconds <= 0 || seconds > 3600 : !output)
  || (sampleMacosGpu && !comparing) || (args.includes('--contended') && (!comparing || !contention || contention.startsWith('--'))) || (pausing && (!measuring || !pausedAnimation || pausedAnimation.startsWith('--'))) || !capture || (option('--chat') && !['open', 'closed'].includes(option('--chat')))) {
  console.error(captureUsage(views)); app.exit(1)
} else if (Number(size[1]) < 320 || Number(size[2]) < 240 || Number(size[1]) > 8192 || Number(size[2]) > 8192) {
  console.error('Screenshot size must be between 320x240 and 8192x8192'); app.exit(1)
} else if (comparing && !process.env.PERKOS_SHOT_DATA) {
  console.error('Start the window comparison with npm run shot so it uses a temporary profile.'); app.exit(1)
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
    else toolFailure(`${comparing ? 'Window comparison' : measuring ? 'CPU measurement' : 'Screenshot'} timed out`)
  }, waitMs + (comparing ? 6 * (seconds + 4) * 1000 : measuring ? seconds * 1000 : 0))
  // Reports the CPU each process used while the ready page ran, as a share of one
  // core, with the animations that ran throughout. A view's measure entry adds its
  // own query, a check of its fixture and a check of those animations.
  const measureCpu = async context => {
    const { contents } = context
    const { setTimeout: delay } = require('node:timers/promises')
    await capture.measure?.check?.(context)
    if (pausing) {
      const paused = await contents.executeJavaScript(`(() => {
        const matches = document.getAnimations().filter(animation =>
          animation.playState === 'running' && animation.animationName === ${JSON.stringify(pausedAnimation)})
        matches.forEach(animation => animation.pause())
        return matches.length
      })()`)
      if (!paused) throw new Error(`No running animation named ${pausedAnimation}`)
      console.log(`Paused ${paused} instance(s) of ${pausedAnimation}`)
    }
    const runningAnimations = async () => {
      const { foreground, animations } = await contents.executeJavaScript(`({
        foreground: !document.hidden && document.hasFocus(),
        animations: document.getAnimations()
          .filter(animation => animation.playState === 'running')
          .map(animation => {
            const effect = animation.effect
            const target = effect?.target
            const properties = effect?.getKeyframes().flatMap(frame =>
              Object.keys(frame).filter(key => !['offset', 'computedOffset', 'easing', 'composite'].includes(key))) ?? []
            return {
              name: animation.animationName || animation.transitionProperty || animation.id || '(unnamed)',
              target: target?.getAttribute('class') || target?.localName || '',
              pseudoElement: effect?.pseudoElement || '',
              properties: [...new Set(properties)].sort(),
            }
          }),
      })`)
      capture.measure?.animations?.(animations)
      if (!foreground) throw new Error('The shot document must be visible and focused for CPU measurement.')
      return animations
    }
    await runningAnimations()
    const rendererPid = contents.getOSProcessId()
    const before = app.getAppMetrics()
    const start = performance.now()
    await delay(seconds * 1000)
    const after = app.getAppMetrics()
    const elapsed = (performance.now() - start) / 1000
    const cpu = matches => {
      const end = after.find(matches)
      const begin = before.find(metric => metric.pid === end?.pid)
      const from = begin?.cpu.cumulativeCPUUsage
      const to = end?.cpu.cumulativeCPUUsage
      return Number.isFinite(from) && Number.isFinite(to) && to >= from
        ? `${((to - from) * 100 / elapsed).toFixed(2)}% of one core` : 'unavailable'
    }
    const animations = await runningAnimations()
    if (rendererErrors.length) throw new Error(pageError())
    console.log(`CPU over ${elapsed.toFixed(2)}s: renderer ${cpu(metric => metric.pid === rendererPid)}, GPU ${cpu(metric => metric.type === 'GPU')}`)
    console.log('Running animations:', JSON.stringify(animations.map(animation => animation.name)))
    console.log('Animation targets and properties:', JSON.stringify(animations))
  }
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  console.log(`Starting ${view} ${comparing ? 'window comparison' : measuring ? 'CPU measurement' : 'capture'} at ${size[1]}x${size[2]}`)
  app.whenReady().then(async () => {
    let window
    try {
      window = new BrowserWindow({ width: Number(size[1]), height: Number(size[2]), useContentSize: true, show: !offscreen, webPreferences: { offscreen, contextIsolation: true, sandbox: true, backgroundThrottling: comparing } })
      window.webContents.on('console-message', details => {
        if (details.level === 'error') rendererErrors.push(details.message)
      })
      window.webContents.on('render-process-gone', (_, details) => toolFailure('Renderer exited: ' + details.reason))
    } catch (error) {
      return toolFailure("Capture window could not start: " + error)
    }
    try {
      const contents = window.webContents
      const emulation = []
      if (measuring) {
        // Measure with motion on, whatever this computer's own setting is. A window
        // answers these commands only once its page loads, so they are sent before
        // the page and awaited with it.
        contents.debugger.attach()
        emulation.push(contents.debugger.sendCommand('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
        }))
        if (offscreen) emulation.push(contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }))
      }
      const query = { shot: view, chat: option('--chat') || 'open', team: option('--team') || 'closed', ...(option('--density') ? { density: option('--density') } : {}), ...capture.query, ...(measuring ? capture.measure?.query : {}) }
      await Promise.all([window.loadFile(resolve('out/renderer/index.html'), { query }), ...emulation])
      if ((measuring || comparing) && !offscreen) {
        if (process.platform === 'darwin') app.focus({ steal: true })
        window.focus()
      }
      const readySelector = capture.ready ?? '[data-shot-ready]'
      await window.webContents.executeJavaScript(`new Promise(async resolve => { const wait = async () => { if (!document.querySelector(${JSON.stringify(readySelector)})) return setTimeout(wait, 50); await document.fonts.ready; setTimeout(resolve, 1200) }; wait() })`)
      const out = measuring ? undefined : resolve(output)
      const context = { contents, view, size, option, out, writeArtifact }
      await capture.prepare?.(context)
      if (rendererErrors.length) throw new Error(`Renderer errors: ${rendererErrors.join('\n')}`)
      if (comparing) {
        const { compareWindowLoad } = require('./shot-window-load.cjs')
        const beforeLaunch = JSON.parse(process.env.PERKOS_SHOT_BEFORE_LAUNCH ?? 'null')
        const report = await compareWindowLoad({ window, app, seconds, contention, sampleMacosGpu, beforeLaunch,
          fixture: { view, width: Number(size[1]), height: Number(size[2]), query } })
        if (rendererErrors.length) throw new Error(pageError())
        await writeArtifact(out, JSON.stringify(report, null, 2) + '\n')
        console.log(`${out} (${report.cpuComparable ? 'CPU samples comparable' : 'CPU samples not comparable'})`)
        clearTimeout(timeout); finish(report.cpuComparable ? 0 : 2)
        return
      }
      if (measuring) {
        await measureCpu(context)
        clearTimeout(timeout); finish(0)
        return
      }
      const themeId = capture.projectTheme ?? capture.globalTheme
      let unthemed
      if (themeId) {
        // Keep the same view, scroll position and viewport for both frames.
        const baseline = await contents.capturePage()
        if (baseline.isEmpty()) return toolFailure('Unthemed capture returned an empty image')
        unthemed = baseline.toBitmap()
        const theme = JSON.stringify(themeId)
        const applyTheme = capture.projectTheme
          ? `window.perkosTheme.setProjectTheme(${theme}, false)`
          : `window.perkosTheme.choose(${theme})`
        await contents.executeJavaScript(`(() => {
          ${applyTheme}
          if (document.documentElement.dataset.theme !== ${theme}) {
            throw new Error(${JSON.stringify(`Theme "${themeId}" did not apply to view "${view}"`)})
          }
          return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        })()`)
      }
      await capture.check?.(context)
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
      if (unthemed?.equals(image.toBitmap())) throw new Error(`Theme "${themeId}" matches the unthemed capture for view "${view}"`)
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
