// Runs only the built renderer, never the person's core or live data.
const { app, BrowserWindow } = require('electron')
const { resolve, dirname } = require('node:path')
const { mkdir, writeFile } = require('node:fs/promises')
const args = process.argv.slice(2)
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1] }
const view = option('--view')
const size = /^(\d+)x(\d+)$/.exec(option('--size') || '')
const editorWithChat = view === 'editor' && option('--chat') !== 'closed'
const boardTheme = /^board-(ethereum|base|solana|robinhood-chain|stellar|stacks)$/.exec(view)?.[1]
const maximized = view === 'board-maximized'
const mergeTurn = view === 'board-merge-turn'
const boardCycle = view === 'board-cycle-closed' || view === 'board-cycle-open'
const notifications = view === 'board-notifications-closed' || view === 'board-notifications-open'
const homeKnowledgeMaximized = view === 'home-knowledge-maximized'
const homeKnowledge = view === 'home-knowledge' || homeKnowledgeMaximized
const settingsBottom = view === 'project-settings-bottom'
const settingsLimits = view === 'project-settings-limits'
const projectSettings = view === 'project-settings' || settingsBottom || settingsLimits
const homeComposer = /^home-composer-(420|560|900)-(empty|draft|knowledge)$/.exec(view)
const composer = /^desk-composer-(sparky|project)-(300|360|480)-(empty|draft)$/.exec(view)
const views = 'board|board-merge-turn|board-ethereum|board-base|board-solana|board-robinhood-chain|board-stellar|board-stacks|board-maximized|board-cycle-closed|board-cycle-open|board-notifications-closed|board-notifications-open|desk-sparky|desk-project-chat|sparky-workload|sparky-workload-light|sparky-task-stop|sparky-search|sparky-pinned-proposal|sparky-chat-dark|sparky-chat-light|home-sparky-recovery|project-sparky-recovery|project-settings|project-settings-bottom|project-settings-limits|nodes|nodes-map|agents|settings|settings-updates-waiting|settings-updates-current|voice|themes|account|usage|health|theme-proposal|logs|devices|settings-computer|settings-computer-held|settings-models|settings-voice|settings-profile|editor|knowledge|home|home-knowledge|home-knowledge-maximized|welcome|desk-wizard|desk-picker'
if (!size || !option('--out') || (!composer && !homeComposer && !views.split('|').includes(view)) || (option('--chat') && !['open', 'closed'].includes(option('--chat')))) {
  console.error(`Usage: npm run shot -- --size 1024x700 --view ${views} [--chat open|closed] [--density full|compact] --out file.png`); app.exit(1)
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
    const window = new BrowserWindow({ width: Number(size[1]), height: Number(size[2]), useContentSize: true, show: false, webPreferences: { offscreen: true, contextIsolation: true, sandbox: true, backgroundThrottling: false } })
    window.webContents.on('console-message', details => {
      if (details.level === 'error') rendererErrors.push(details.message)
    })
    window.webContents.on('render-process-gone', (_, details) => toolFailure('Renderer exited: ' + details.reason))
    try {
      const shot = composer ? (composer[1] === 'sparky' ? 'desk-sparky' : 'desk-project-chat') : maximized || projectSettings || boardTheme || notifications || boardCycle || mergeTurn ? 'board' : homeKnowledge || homeComposer ? 'home' : view
      await window.loadFile(resolve('out/renderer/index.html'), { query: { shot, chat: option('--chat') || 'open', team: option('--team') || 'closed', ...(maximized ? { maximized: 'true' } : {}), ...(option('--density') ? { density: option('--density') } : {}), ...(notifications ? { notifications: 'true' } : {}), ...(boardCycle ? { cycles: 'true' } : {}), ...(mergeTurn ? { mergeTurn: 'true' } : {}), ...(composer || homeComposer ? { composerWidth: composer ? composer[2] : homeComposer[1] } : {}) } })
      const readySelector = notifications ? '[data-shot-ready] .project-notifications-button[aria-label="37 items need you"]'
        : view === 'editor' ? '[data-shot-ready] .cm-scroller'
        : view === 'settings-updates-waiting' || view === 'settings-updates-current' ? '[data-shot-ready] .settings-update-status'
        : view === 'settings-models' ? '[data-shot-ready] .models li'
        : view === 'voice' || view === 'settings-voice' ? '[data-shot-ready] .speech-models [aria-checked="true"]'
        : view === 'settings-computer-held' ? '[data-shot-ready] .computer-pressure-notice'
        : view === 'settings-computer' ? '[data-shot-ready] .computer-load-card[data-measured="true"]'
        : view === 'account' || view === 'settings-profile' ? '[data-shot-ready] #profile-name[value]:not([value=""])'
        : view === 'usage' ? '[data-shot-ready] .usage-days'
        : view === 'health' ? '[data-shot-ready] .health-computers'
        : view === 'logs' ? '[data-shot-ready] .logs-table'
        : view === 'knowledge' ? '[data-shot-ready] .brain canvas'
        : view === 'desk-wizard' ? '.desk-theme .theme-preview'
        : view === 'desk-picker' ? '.desk-picker [role="status"]'
        : view.startsWith('sparky-workload') ? '[data-shot-ready] .sparky-workload'
        : view.endsWith('-sparky-recovery') ? '[data-shot-ready] .sparky-waiting'
        : view === 'sparky-search' ? '[data-shot-ready] .sparky-conversation .msg.user'
        : view === 'sparky-pinned-proposal' ? '[data-shot-ready] .sparky-pinned-proposal .sparky-proposal-buttons'
        : view.startsWith('sparky-chat-') ? '[data-shot-ready] .sparky-conversation .msg-reply'
        : view === 'sparky-task-stop' ? '[data-shot-ready] .sparky-proposal-buttons' : '[data-shot-ready]'
      await window.webContents.executeJavaScript(`new Promise(async resolve => { const wait = async () => { if (!document.querySelector(${JSON.stringify(readySelector)})) return setTimeout(wait, 50); await document.fonts.ready; setTimeout(resolve, 1200) }; wait() })`)
      if (view === 'sparky-search') {
        await window.webContents.executeJavaScript(`(async () => {
          const input = document.querySelector('.chat-search input')
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'TASK-384')
          input.dispatchEvent(new Event('input', { bubbles: true }))
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          if (document.querySelector('.chat-search-count')?.textContent !== '1 of 2'
            || !document.querySelector('.transcript [data-search-match="active"]')) {
            throw new Error('Sparky chat must show the two task code matches')
          }
        })()`)
      }
      if (boardTheme) {
        const theme = JSON.stringify(boardTheme)
        await window.webContents.executeJavaScript(`(() => {
          window.perkosTheme.setUseProjectThemes(false)
          window.perkosTheme.choose(${theme})
          if (document.documentElement.dataset.theme !== ${theme}) throw new Error('Board theme did not apply')
        })()`)
      }
      if (boardCycle) {
        await window.webContents.executeJavaScript(`(async () => {
          const button = document.querySelector('.project-head button[aria-label="Cycle"]')
          const open = ${view === 'board-cycle-open'}
          if (!button || button.textContent !== 'Cycle 2') throw new Error('Cycle fixture must show the current cycle')
          if (open) button.click()
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          const list = document.querySelector('.project-head [role="listbox"][aria-label="Cycle"]')
          if (Boolean(list) !== open) throw new Error('Cycle dropdown is in the wrong state')
          if (list) {
            const bounds = list.getBoundingClientRect()
            const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)
            if (list.querySelectorAll('[role="option"]').length !== 2 || !list.contains(hit)) {
              throw new Error('Cycle dropdown must show both cycles above the board')
            }
          }
        })()`)
      }
      if (notifications) {
        await window.webContents.executeJavaScript(`(async () => {
          const button = document.querySelector('.project-notifications-button')
          const tabs = document.querySelector('.desk-center-tabs')
          const columns = document.querySelector('.board-columns')
          if (!button || button.textContent !== '37' || tabs?.nextElementSibling !== columns || !columns) {
            throw new Error('Notifications fixture must show 37 items and the columns directly after the tabs')
          }
          if (${view === 'board-notifications-open'}) button.click()
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          const panel = document.querySelector('.project-notifications-panel:popover-open')
          if (${view === 'board-notifications-open'}) {
            if (!panel || panel.querySelectorAll('.sparky-note').length !== 37 || panel.scrollHeight <= panel.clientHeight) {
              throw new Error('Notifications panel must open with a scrollable list of 37 notices')
            }
            const bounds = panel.getBoundingClientRect()
            if (bounds.top < button.getBoundingClientRect().bottom || bounds.left < 0 || bounds.right > innerWidth || bounds.bottom > innerHeight) {
              throw new Error('Notifications panel must fit below the bell')
            }
            await Promise.all([...panel.querySelectorAll('.sparky-note')].flatMap(row => row.getAnimations().map(animation => animation.finished)))
          } else if (panel) throw new Error('Notifications panel must start closed')
        })()`)
      }
      if (composer || homeComposer) {
        const onlineModelGap = await window.webContents.executeJavaScript(`(async () => {
          const home = ${Boolean(homeComposer)}
          const panel = document.querySelector(home ? '.home-sparky' : '.desk-right[data-open="true"]')
          const box = panel.querySelector('.composer-box')
          const field = box.querySelector('textarea')
          const send = box.querySelector('.send-go')
          const voice = panel.querySelector('.project-composer-voice')
          const transcript = panel.querySelector('.room-conversation > .transcript')
          const check = (ok, message) => { if (!ok) throw new Error(message) }
          const near = (a, b) => Math.abs(a - b) <= 1
          const rect = element => element.getBoundingClientRect()
          const lineHeight = parseFloat(getComputedStyle(field).lineHeight)
          const lines = count => near(rect(field).height, count * lineHeight)
          const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
          const write = async text => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, text)
            field.dispatchEvent(new Event('input', { bubbles: true }))
            await frame()
            await frame()
          }
          const draft = count => Array.from({ length: count }, (_, i) => 'Draft line ' + (i + 1)).join('\\n')
          const width = ${composer ? composer[2] : homeComposer[1]}
          if (home) {
            const stage = panel.closest('.home')
            stage.style.gridTemplateColumns = 'minmax(0, 1fr) ' + width + 'px'
            if (${homeComposer?.[2] === 'knowledge'}) {
              stage.querySelector('[aria-label="Show the knowledge graph and notes"]').click()
              await frame()
              check(stage.dataset.knowledge === 'open', 'Home Knowledge must be open beside the composer')
            }
          }
          await frame()
          check(near(rect(panel).width, width), 'Chat panel has the wrong width')
          check(!field.value && lines(3), 'An empty field must show three lines')
          check(near(rect(field).width, rect(field.parentElement).width), 'The field must use the full row')
          check(near(rect(send).right, rect(field).right) && rect(send).top >= rect(field).bottom, 'Send must sit below the field at the right')
          const buttons = Array.from(voice.querySelectorAll('button'))
          check(buttons.length === ${homeComposer ? 3 : 2} && buttons.every(button => {
            const bounds = rect(button)
            return !box.contains(button) && bounds.top < rect(box).top && bounds.bottom > rect(box).top &&
              bounds.bottom < rect(field).top && Boolean(send.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING)
          }), 'Voice buttons must follow Send and float above the box')
          check(near(rect(voice).right, rect(field).right), 'Voice buttons must sit at the right')
          check(field.scrollHeight <= field.clientHeight + 1 && field.scrollWidth <= field.clientWidth + 1, 'The empty placeholder must be fully visible')
          await write(field.placeholder)
          check(lines(3) && field.scrollHeight <= field.clientHeight + 1 && field.scrollWidth <= field.clientWidth + 1, 'The full placeholder must fit')
          await write('')
          if (home) {
            const words = panel.querySelector('.home-sparky-words')
            const chips = panel.querySelector('.home-starts')
            const model = box.querySelector('select')
            const onlineStatus = box.querySelector('.model-switch[data-place="Online"] .model-switch-place')
            const checkHomeClearance = () => {
              check(rect(words).bottom <= rect(voice).top && rect(box).bottom <= rect(chips).top,
                'The greeting and chips must clear the composer')
              check(rect(model).right < rect(send).left && rect(model).top >= rect(field).bottom,
                'The model picker must fit below the field, to the left of Send')
              check(onlineStatus, 'The Home model picker must show ONLINE')
              const gap = rect(model).left - rect(onlineStatus).right
              check(gap >= 14, 'ONLINE must have at least 14px of space before the model picker, measured ' + gap + 'px')
              check(panel.scrollWidth <= panel.clientWidth + 1, 'Home must fit the column width')
              return gap
            }
            checkHomeClearance()
            const emptyGreeting = rect(words).top
            await write(draft(5))
            check(lines(5) && rect(words).top < emptyGreeting, 'The field must grow to five lines and move the greeting up')
            checkHomeClearance()
            await write(draft(12))
            check(lines(8) && field.scrollHeight > field.clientHeight && getComputedStyle(field).overflowY === 'auto', 'The field must scroll after eight lines')
            checkHomeClearance()
            await write(${homeComposer?.[2] === 'empty' ? "''" : 'draft(5)'})
            return checkHomeClearance()
          }
          const messages = document.createElement('div')
          for (let i = 0; i < 30; i++) {
            const message = document.createElement('p')
            message.textContent = 'Transcript message ' + (i + 1)
            messages.append(message)
          }
          transcript.append(messages)
          await frame()
          await frame()
          const lastMessage = messages.lastElementChild
          check(transcript.scrollHeight > transcript.clientHeight, 'The regression fixture must scroll')
          const emptyTranscript = rect(transcript).height
          const checkClearance = () => {
            const viewport = rect(transcript)
            const bounds = rect(box)
            const panelBottom = rect(panel).bottom
            const voiceTop = rect(voice).top
            const panelBounds = rect(panel)
            for (const element of [transcript, box, voice]) {
              const bounds = rect(element)
              check(bounds.left >= panelBounds.left && bounds.right <= panelBounds.right + 1 &&
                element.scrollWidth <= element.clientWidth + 1, 'The transcript, composer and voice controls must fit the panel width')
            }
            check(viewport.height >= 3 * lineHeight && viewport.bottom <= voiceTop + 1 && bounds.bottom <= panelBottom + 1,
              'The composer must leave a scrollable transcript above its controls and stay inside the panel' +
              ' (transcript height ' + viewport.height + ', transcript bottom ' + viewport.bottom + ', voice top ' + voiceTop +
              ', composer bottom ' + bounds.bottom + ', panel bottom ' + panelBottom + ')')
            check(transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight <= 1, 'The last message must stay in view when following the transcript')
            if (lastMessage.isConnected) {
              check(rect(lastMessage).top >= viewport.top && rect(lastMessage).bottom <= viewport.bottom + 1,
                'The last message must fit entirely above the composer')
            }
          }
          checkClearance()
          const chips = Array.from(panel.querySelectorAll('.sparky-starters button'))
          for (const chip of chips) {
            check(rect(chip).right < rect(voice).left && rect(chip).bottom <= rect(box).top, 'Starter chips must wrap beside the voice buttons')
          }
          if (chips.length) {
            const lastChip = rect(chips.at(-1))
            check(lastChip.bottom > rect(voice).top && lastChip.top < rect(voice).bottom, 'The bottom chip row must line up with the voice buttons')
          }
          await write(draft(5))
          check(lines(5), 'The field must grow to five lines')
          checkClearance()
          await write(draft(12))
          check(lines(8) && field.scrollHeight > field.clientHeight && getComputedStyle(field).overflowY === 'auto', 'The field must scroll after eight lines')
          checkClearance()
          check(near(emptyTranscript - rect(transcript).height, 5 * lineHeight), 'The transcript viewport must make room for every added composer line')
          await write('')
          check(lines(3) && near(rect(transcript).height, emptyTranscript), 'The transcript must reclaim the space when the field is cleared')
          messages.remove()
          await write(${composer?.[3] === 'draft' ? 'draft(5)' : "''"})
          checkClearance()
        })()`)
        if (homeComposer) console.log(`${view} ONLINE to model picker gap: ${onlineModelGap}px`)
      }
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
        const layout = await window.webContents.executeJavaScript(`(async () => {
          const panel = document.querySelector('.netmap-panel')
          const row = panel?.querySelector('[data-bot="l1"]')
          const status = Array.from(row?.querySelectorAll('.netmap-doing') ?? [])
            .find(label => label.textContent === 'Cannot run commands')
          if (!status || !row.querySelector('.netmap-row-name')?.textContent.startsWith('Builder')) {
            throw new Error('Builder command status did not render in the Nodes map')
          }
          const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          const panelOpen = ${option('--chat') !== 'closed'}
          if (!panelOpen) {
            // The live Map view always renders its details. Exercise the full-width map in proof.
            panel.style.display = 'none'
            panel.parentElement.style.gridTemplateColumns = 'minmax(0, 1fr)'
            await settle()
          } else {
            row.scrollIntoView({ block: 'center', behavior: 'instant' })
            const bounds = status.getBoundingClientRect()
            if (bounds.height === 0 || bounds.top < 0 || bounds.bottom > innerHeight) {
              throw new Error('Builder command status is outside the screenshot')
            }
          }
          const results = []
          for (const computers of [4, 1, 3, 4]) {
            window.dispatchEvent(new CustomEvent('shot:map-computers', { detail: computers }))
            await settle()
            const frame = document.querySelector('.netmap-frame').getBoundingClientRect()
            const stageElement = document.querySelector('.netmap-stage')
            const stage = stageElement.getBoundingClientRect()
            const left = stage.left - frame.left
            const right = frame.right - stage.right
            const expectedGap = Math.max(0, (frame.width - parseFloat(getComputedStyle(stageElement).width)) / 2)
            if (innerWidth !== ${Number(size[1])} || (panel.getClientRects().length > 0) !== panelOpen ||
                document.querySelectorAll('.netmap-card').length !== computers) {
              throw new Error('Unexpected Nodes map fixture at ' + innerWidth + 'px with ' + computers + ' computers')
            }
            if (frame.width <= 0 || stage.width <= 0 ||
                !(Math.abs(left - expectedGap) <= 1 && Math.abs(right - expectedGap) <= 1)) {
              throw new Error('Nodes map is off center at ' + innerWidth + 'px with ' + computers +
                ' computers and panel ' + (panelOpen ? 'open' : 'closed') +
                ': left gap ' + left + 'px, right gap ' + right + 'px, expected ' + expectedGap + 'px')
            }
            results.push({ viewport: innerWidth, computers, panelOpen, left, right })
          }
          return results
        })()`)
        console.log('Nodes map layout:', JSON.stringify(layout))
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
      const changedLayout = boardTheme || projectSettings || view === 'nodes-map'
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
      const png = image.toPNG()
      const out = resolve(option('--out'))
      await mkdir(dirname(out), { recursive: true }); await writeFile(out, png)
      console.log(`${out} (${size[1]}x${size[2]})`)
      clearTimeout(timeout); finish(0)
    } catch (error) {
      if (rendererErrors.length) checkFailure(pageError())
      else if (/render frame (?:was )?disposed\b|object has been destroyed/i.test(String(error))) toolFailure(String(error))
      else checkFailure(String(error))
    }
  }).catch(error => toolFailure('Capture window could not start: ' + error))
}
