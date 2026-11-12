// Runs only the built renderer, never the person's core or live data.
const { app, BrowserWindow } = require('electron')
const { resolve, dirname } = require('node:path')
const { mkdir, writeFile } = require('node:fs/promises')
const args = process.argv.slice(2)
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1] }
const size = /^(\d+)x(\d+)$/.exec(option('--size') || '')
if (!size || !option('--out') || option('--view') !== 'board' || (option('--chat') && !['open', 'closed'].includes(option('--chat')))) {
  console.error('Usage: npm run shot -- --size 1024x700 --view board [--chat open|closed] --out file.png'); app.exit(1)
} else if (Number(size[1]) < 320 || Number(size[2]) < 240 || Number(size[1]) > 8192 || Number(size[2]) > 8192) {
  console.error('Screenshot size must be between 320x240 and 8192x8192'); app.exit(1)
} else {
  if (process.env.PERKOS_SHOT_DATA) app.setPath('userData', process.env.PERKOS_SHOT_DATA)
  const finish = code => app.exit(code)
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  console.log(`Starting board capture at ${size[1]}x${size[2]}`)
  app.whenReady().then(async () => {
    const window = new BrowserWindow({ width: Number(size[1]), height: Number(size[2]), useContentSize: true, show: false, webPreferences: { offscreen: true, contextIsolation: true, sandbox: true, backgroundThrottling: false } })
    const rendererErrors = []
    window.webContents.on('console-message', details => {
      if (details.level === 'error') rendererErrors.push(details.message)
    })
    window.webContents.on('render-process-gone', (_, details) => { console.error('Renderer exited:', details.reason); finish(1) })
    const timeout = setTimeout(() => { console.error('Screenshot timed out'); finish(1) }, 30000)
    try {
      await window.loadFile(resolve('out/renderer/index.html'), { query: { shot: 'board', chat: option('--chat') || 'open' } })
      await window.webContents.executeJavaScript(`new Promise(async resolve => { const wait = async () => { if (!document.querySelector('[data-shot-ready]')) return setTimeout(wait, 50); await document.fonts.ready; setTimeout(resolve, 1200) }; wait() })`)
      if (rendererErrors.length) throw new Error(`Board renderer errors: ${rendererErrors.join('\n')}`)
      const image = await window.webContents.capturePage()
      if (image.isEmpty()) throw new Error('Board capture returned an empty image')
      const captured = image.getSize()
      if (captured.width !== Number(size[1]) || captured.height !== Number(size[2])) throw new Error(`Capture size was ${captured.width}x${captured.height}, expected ${size[1]}x${size[2]}`)
      const png = image.toPNG()
      const out = resolve(option('--out'))
      await mkdir(dirname(out), { recursive: true }); await writeFile(out, png)
      console.log(`${out} (${size[1]}x${size[2]})`)
      clearTimeout(timeout); finish(0)
    } catch (error) { console.error(error); finish(1) }
  })
}
