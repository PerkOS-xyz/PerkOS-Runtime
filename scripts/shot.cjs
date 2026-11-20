// Runs only the built renderer, never the person's core or live data.
const { app, BrowserWindow } = require('electron')
const { resolve, dirname } = require('node:path')
const { mkdir, writeFile } = require('node:fs/promises')
const { setTimeout: delay } = require('node:timers/promises')
const args = process.argv.slice(2)
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1] }
const view = option('--view')
const size = /^(\d+)x(\d+)$/.exec(option('--size') || '')
const measuring = args.includes('--measure-cpu')
const seconds = Number(option('--measure-cpu'))
const pausing = args.includes('--pause-animation')
const pausedAnimation = option('--pause-animation')
const editorWithChat = view === 'editor' && option('--chat') !== 'closed'
const maximized = view === 'board-maximized'
const offscreen = !measuring || args.includes('--offscreen')
const activeBoard = measuring && (view === 'board' || maximized)
const homeKnowledgeMaximized = view === 'home-knowledge-maximized'
const homeKnowledge = view === 'home-knowledge' || homeKnowledgeMaximized
const settingsBottom = view === 'project-settings-bottom'
const settingsLimits = view === 'project-settings-limits'
const projectSettings = view === 'project-settings' || settingsBottom || settingsLimits
const views = 'board|board-maximized|desk-sparky|desk-project-chat|sparky-workload|sparky-workload-light|sparky-task-stop|project-settings|project-settings-bottom|project-settings-limits|nodes|nodes-map|agents|settings|voice|themes|account|health|theme-proposal|logs|devices|settings-models|settings-voice|settings-profile|editor|knowledge|home|home-knowledge|home-knowledge-maximized|welcome|desk-wizard'
if (!size || (measuring ? !Number.isFinite(seconds) || seconds <= 0 || seconds > 3600 : !option('--out')) || (pausing && (!measuring || !pausedAnimation || pausedAnimation.startsWith('--'))) || !views.split('|').includes(view) || (option('--chat') && !['open', 'closed'].includes(option('--chat')))) {
  console.error(`Usage: npm run shot -- --size 1024x700 --view ${views} [--chat open|closed] [--density full|compact] (--out file.png | --measure-cpu seconds [--pause-animation name] [--offscreen])`); app.exit(1)
} else if (Number(size[1]) < 320 || Number(size[2]) < 240 || Number(size[1]) > 8192 || Number(size[2]) > 8192) {
  console.error('Screenshot size must be between 320x240 and 8192x8192'); app.exit(1)
} else {
  if (process.env.PERKOS_SHOT_DATA) app.setPath('userData', process.env.PERKOS_SHOT_DATA)
  const finish = code => app.exit(code)
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  console.log(`Starting ${view} ${measuring ? 'CPU measurement' : 'capture'} at ${size[1]}x${size[2]}`)
  app.whenReady().then(async () => {
    const window = new BrowserWindow({ width: Number(size[1]), height: Number(size[2]), useContentSize: true, show: !offscreen, webPreferences: { offscreen, contextIsolation: true, sandbox: true, backgroundThrottling: false } })
    const rendererErrors = []
    window.webContents.on('console-message', details => {
      if (details.level === 'error') rendererErrors.push(details.message)
    })
    window.webContents.on('render-process-gone', (_, details) => { console.error('Renderer exited:', details.reason); finish(1) })
    const timeout = setTimeout(() => { console.error('Shot timed out'); finish(1) }, 30000 + (measuring ? seconds * 1000 : 0))
    try {
      if (measuring) {
        const { debugger: devtools } = window.webContents
        devtools.attach()
        await devtools.sendCommand('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
        })
        if (offscreen) {
          await devtools.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
        }
      }
      await window.loadFile(resolve('out/renderer/index.html'), { query: { shot: maximized || projectSettings ? 'board' : homeKnowledge ? 'home' : view, chat: option('--chat') || 'open', team: option('--team') || 'closed', ...(maximized ? { maximized: 'true' } : {}), ...(option('--density') ? { density: option('--density') } : {}), ...(activeBoard ? { active: 'true' } : {}) } })
      if (measuring && !offscreen) {
        if (process.platform === 'darwin') app.focus({ steal: true })
        window.focus()
      }
      const readySelector = view === 'editor' ? '[data-shot-ready] .cm-scroller'
        : view === 'settings-models' ? '[data-shot-ready] .models li'
        : view === 'voice' || view === 'settings-voice' ? '[data-shot-ready] .speech-models [aria-checked="true"]'
        : view === 'account' || view === 'settings-profile' ? '[data-shot-ready] #computer-name[value]:not([value=""])'
        : view === 'knowledge' ? '[data-shot-ready] .brain canvas'
        : view === 'desk-wizard' ? '.desk-theme .theme-preview'
        : view.startsWith('sparky-workload') ? '[data-shot-ready] .sparky-workload'
        : view === 'sparky-task-stop' ? '[data-shot-ready] .sparky-proposal-buttons' : '[data-shot-ready]'
      await window.webContents.executeJavaScript(`new Promise(async resolve => { const wait = async () => { if (!document.querySelector(${JSON.stringify(readySelector)})) return setTimeout(wait, 50); await document.fonts.ready; setTimeout(resolve, 1200) }; wait() })`)
      if (homeKnowledge) {
        await window.webContents.executeJavaScript(`(async () => {
          const waitFor = async selector => {
            let element = document.querySelector(selector)
            while (!element) {
              await new Promise(resolve => setTimeout(resolve, 50))
              element = document.querySelector(selector)
            }
            return element
          }
          document.querySelector('[aria-label="Minimize the knowledge graph and notes"]')?.click()
          const graph = await waitFor('.home-card .home-knowledge .brain canvas')
          const card = graph.closest('.home-card')
          if (${homeKnowledgeMaximized}) {
            card.querySelector('[aria-label="Maximize Knowledge graph"]').click()
            await waitFor('dialog[open] .brain canvas')
          } else {
            card.scrollIntoView({ block: 'center', behavior: 'instant' })
          }
          await document.fonts.ready
          await new Promise(resolve => setTimeout(resolve, 450))
        })()`)
      }
      if (view === 'editor') {
        await window.webContents.executeJavaScript(`(() => {
          const pane = document.querySelector('.board-area')
          const tabs = pane.querySelector('.desk-center-tabs')
          const editor = pane.querySelector('.desk-editor')
          const header = editor.querySelector('.desk-editor-head')
          const scroller = editor.querySelector('.cm-scroller')
          const code = editor.querySelector('.code-view')
          if (!scroller) throw new Error('Project code editor did not load')
          const matches = (actual, expected) => Math.abs(actual - expected) <= 1
          const checkLayout = () => {
            const area = pane.getBoundingClientRect()
            const outer = editor.getBoundingClientRect()
            const inner = code.getBoundingClientRect()
            const scroll = scroller.getBoundingClientRect()
            const padding = getComputedStyle(editor)
            if (!matches(outer.top, tabs.getBoundingClientRect().bottom) ||
                !matches(area.bottom, innerHeight) ||
                !matches(inner.left, area.left + parseFloat(padding.paddingLeft)) ||
                !matches(inner.right, area.right - parseFloat(padding.paddingRight)) ||
                !matches(inner.top, header.getBoundingClientRect().bottom) ||
                !matches(inner.bottom, area.bottom - parseFloat(padding.paddingBottom)) ||
                !matches(scroll.height, inner.height - code.clientTop * 2)) {
              throw new Error('Code editor must fill the center pane below the tabs and file header')
            }
            return inner.width
          }
          const closedWidth = checkLayout()
          if (scroller.scrollHeight <= scroller.clientHeight ||
              !['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)) {
            throw new Error('Long files must overflow inside the code editor')
          }
          scroller.scrollTop = scroller.scrollHeight
          if (scroller.scrollTop <= 0 || document.scrollingElement.scrollHeight > innerHeight) {
            throw new Error('Scrolling must move the code without growing the page')
          }
          scroller.scrollTop = 0
          if (!${editorWithChat} && innerWidth >= 1280) {
            for (const panel of document.querySelectorAll('.desk-side')) {
              panel.dataset.open = 'true'
              if (checkLayout() >= closedWidth) throw new Error('Editor must shrink when a side panel opens')
              panel.dataset.open = 'false'
              if (!matches(checkLayout(), closedWidth)) throw new Error('Editor must expand when a side panel closes')
            }
          }
        })()`)
      }
      if ((editorWithChat || view === 'knowledge' || view === 'desk-sparky') && Number(size[1]) >= 1280) {
        const layoutError = await window.webContents.executeJavaScript(`(() => {
          const workspace = document.querySelector('.desk-workspace')
          if (!workspace) return 'Project desk did not render'
          const files = workspace.querySelector('.desk-left')
          const chat = workspace.querySelector('.desk-right[data-open="true"]')
          const center = workspace.querySelector('.board-area')
          const editor = ${editorWithChat}
          if (!chat) return 'Project chat panel must be open'
          if (editor && files?.dataset.open !== 'true') return 'Files must be open on Editor'
          if (!editor && files) return 'Files must appear only on Editor'
          if (!center) return 'Project desk center did not render'
          const left = editor ? files.getBoundingClientRect().right : workspace.getBoundingClientRect().left
          const bounds = center.getBoundingClientRect()
          const right = chat.getBoundingClientRect().left
          if (Math.abs(bounds.left - left) > 1 || Math.abs(bounds.right - right) > 1) {
            return 'The center must fill the space between the visible panels: expected ' + left + '–' + right +
              ', measured ' + bounds.left + '–' + bounds.right
          }
        })()`)
        if (layoutError) throw new Error(`${view} at ${size[0]}: ${layoutError}`)
      }
      if (view === 'devices') {
        await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
          const panel = document.querySelector('.devices-mcp')
          const open = panel?.querySelector('button')
          if (!open) return reject(new Error('Agent pairing button missing'))
          const observer = new MutationObserver(() => {
            if (panel.querySelector('pre')) { observer.disconnect(); resolve() }
          })
          observer.observe(panel, { childList: true, subtree: true })
          open.click()
        })`)
      }
      if (projectSettings) {
        await window.webContents.executeJavaScript(`(async () => {
          const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
          const settingsButton = () => Array.from(document.querySelectorAll('.project-head button'))
            .find(button => button.textContent === 'Project settings' && button.getClientRects().length)
          if (!settingsButton()) document.querySelector('.project-control-more button')?.click()
          settingsButton()?.click()
          await frame()
          const page = document.querySelector('main[aria-label="Project settings"]')
          if (!page) throw new Error('Project settings did not open')
          const section = ${settingsLimits} ? 'Review and merge' : ${settingsBottom} ? 'Board' : 'Workspace'
          Array.from(page.querySelectorAll('nav button')).find(button => button.textContent === section)?.click()
          await frame()
          if (${settingsBottom}) {
            const limit = page.querySelector('[data-review-limit]')
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(limit, '8')
            limit.dispatchEvent(new Event('input', { bubbles: true }))
            const content = page.querySelector('.project-settings-content')
            content.scrollTop = content.scrollHeight
          }
          if (${settingsLimits}) {
            const limits = page.querySelector('.project-merge-limits')
            limits.open = true
            limits.scrollIntoView({ block: 'center' })
          }
        })()`)
      }
      if (rendererErrors.length) throw new Error(`Renderer errors: ${rendererErrors.join('\n')}`)
      if (view === 'nodes-map') {
        await window.webContents.executeJavaScript(`(() => {
          const row = document.querySelector('.netmap-panel [data-bot="l1"]')
          const status = Array.from(row?.querySelectorAll('.netmap-doing') ?? [])
            .find(label => label.textContent === 'Cannot run commands')
          if (!status || !row.querySelector('.netmap-row-name')?.textContent.startsWith('Builder')) {
            throw new Error('Builder command status did not render in the Nodes map')
          }
          row.scrollIntoView({ block: 'center', behavior: 'instant' })
          const bounds = status.getBoundingClientRect()
          if (bounds.height === 0 || bounds.top < 0 || bounds.bottom > innerHeight) {
            throw new Error('Builder command status is outside the screenshot')
          }
        })()`)
      }
      if (measuring) {
        const contents = window.webContents
        if (activeBoard && !await contents.executeJavaScript(
          `[['working', 4], ['reviewing', 2], ['merging', 1]].every(([state, count]) =>
            document.querySelectorAll('.board-card .board-state-pill[data-state="' + state + '"]').length === count)`
        )) throw new Error('CPU measurement requires the full board fixture with four working, two reviewing and one merging card.')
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
          if (activeBoard && animations.length === 0) {
            throw new Error('Running animations: []; the active board must animate during CPU measurement. Check the shot document focus and motion settings.')
          }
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
        if (rendererErrors.length) throw new Error(`Renderer errors: ${rendererErrors.join('\n')}`)
        console.log(`CPU over ${elapsed.toFixed(2)}s: renderer ${cpu(metric => metric.pid === rendererPid)}, GPU ${cpu(metric => metric.type === 'GPU')}`)
        console.log('Running animations:', JSON.stringify(animations.map(animation => animation.name)))
        console.log('Animation targets and properties:', JSON.stringify(animations))
        clearTimeout(timeout); finish(0)
        return
      }
      if (view === 'board' && option('--chat') !== 'closed') {
        const layout = await window.webContents.executeJavaScript(`(async () => {
          const transcript = document.querySelector('.room-conversation > .transcript')
          const composer = document.querySelector('.room-conversation > .composer')
          const room = document.querySelector('.room')
          const check = (ok, message) => { if (!ok) throw new Error(message) }
          check(transcript && composer && room, 'Real project conversation must render')
          check(transcript.querySelectorAll('.board-card-live').length === 24, 'Review notices must be inside transcript')
          const bounds = () => { const r = composer.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height } }
          const before = bounds()
          check(before.height > 0 && before.top >= 0 && before.bottom <= innerHeight && before.left >= 0 && before.right <= innerWidth, 'Composer must be fully visible')
          check(transcript.scrollHeight > transcript.clientHeight, 'Fixture must overflow transcript')
          check(['auto', 'scroll'].includes(getComputedStyle(transcript).overflowY), 'Transcript must scroll')
          const ancestors = []
          for (let node = transcript.parentElement; node; node = node.parentElement) {
            ancestors.push([node, node.scrollTop])
            check(node.scrollHeight <= node.clientHeight + 1, 'Conversation ancestor overflows: ' + node.className)
          }
          transcript.scrollTop = 0
          const first = transcript.firstElementChild.getBoundingClientRect().top
          transcript.scrollTop = transcript.scrollHeight
          await new Promise(resolve => requestAnimationFrame(resolve))
          check(transcript.scrollTop > 0 && transcript.firstElementChild.getBoundingClientRect().top < first, 'Transcript contents must move')
          check(JSON.stringify(bounds()) === JSON.stringify(before), 'Scrolling must not move composer')
          check(ancestors.every(([node, top]) => node.scrollTop === top), 'Only transcript may scroll')
          transcript.scrollTop = 0
          return { composer: before, transcript: { height: transcript.clientHeight, scrollHeight: transcript.scrollHeight, scrollTop: transcript.scrollTop }, reviewNotices: 24, onlyTranscriptScrolls: true }
        })()`)
        await mkdir(dirname(resolve(option('--out'))), { recursive: true })
        await writeFile(resolve(option('--out') + '.layout.json'), JSON.stringify(layout, null, 2))
        console.log('Chat layout assertions passed:', JSON.stringify(layout))
      }
      const contents = window.webContents
      const changedLayout = projectSettings || view === 'nodes-map'
      if (changedLayout) await contents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      const image = changedLayout
        ? await new Promise(resolve => {
          // Capture the offscreen frame after Chromium composites the new page or scroll.
          contents.once('paint', (_event, _dirty, frame) => resolve(frame))
          contents.invalidate()
        })
        : await contents.capturePage()
      if (image.isEmpty()) throw new Error('Capture returned an empty image')
      const captured = image.getSize()
      if (captured.width !== Number(size[1]) || captured.height !== Number(size[2])) throw new Error(`Capture size was ${captured.width}x${captured.height}, expected ${size[1]}x${size[2]}`)
      const png = image.toPNG()
      const out = resolve(option('--out'))
      await mkdir(dirname(out), { recursive: true }); await writeFile(out, png)
      console.log(`${out} (${size[1]}x${size[2]})`)
      clearTimeout(timeout); finish(0)
    } catch (error) { clearTimeout(timeout); console.error(error); finish(1) }
  })
}
