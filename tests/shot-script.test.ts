import { readFile } from 'node:fs/promises'
import { Script, runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

const boardThemes = ['ethereum', 'base', 'solana', 'robinhood-chain', 'stellar', 'stacks']

type ShotCase = {
  view: string
  density?: string
  chat?: string
  width?: number
  height?: number
  staleFiles?: boolean
  readySelector?: string
  disposed?: boolean
}

it.each<ShotCase>([
  { view: 'board', density: undefined, chat: 'closed' },
  { view: 'board', density: undefined, chat: 'closed', disposed: true },
  { view: 'board-idle-builders', chat: 'closed', readySelector: '.builder-idle-notice' },
  { view: 'home-idle-builders', chat: 'closed', readySelector: '.builder-idle-notice' },
  { view: 'board', density: 'full', chat: 'closed' },
  { view: 'home-retro-pop', chat: 'open' },
  { view: 'board-retro-pop', density: 'full', chat: 'closed' },
  { view: 'themes-retro-pop' },
  ...boardThemes.map(theme => ({ view: 'board-' + theme, density: 'full', chat: 'closed' })),
  { view: 'board', density: 'compact', chat: 'closed' },
  { view: 'desk-sparky', density: undefined, chat: undefined, width: 1440, height: 900 },
  { view: 'desk-sparky', density: undefined, chat: undefined, width: 1440, height: 900, staleFiles: true },
  { view: 'desk-sparky', density: undefined, chat: 'open', width: 1440, height: 960 },
  { view: 'desk-project-chat', density: undefined, chat: 'open' },
  { view: 'desk-composer-sparky-300-empty', density: undefined, chat: 'open', width: 1024, height: 700 },
  { view: 'desk-composer-sparky-300-draft', density: undefined, chat: 'open', width: 1024, height: 700 },
  { view: 'desk-composer-sparky-360-draft', density: undefined, chat: 'open', width: 1024, height: 700 },
  { view: 'desk-composer-sparky-480-empty', density: undefined, chat: 'open', width: 1440, height: 900 },
  { view: 'desk-composer-sparky-480-draft', density: undefined, chat: 'open', width: 1440, height: 900 },
  { view: 'desk-composer-project-480-draft', density: undefined, chat: 'open', width: 1440, height: 900 },
  { view: 'home-composer-420-empty', density: undefined, chat: 'open', width: 960, height: 950 },
  { view: 'home-composer-420-draft', density: undefined, chat: 'open', width: 960, height: 950 },
  { view: 'home-composer-900-empty', density: undefined, chat: 'open', width: 1440, height: 950 },
  { view: 'home-composer-900-draft', density: undefined, chat: 'open', width: 1440, height: 950 },
  { view: 'home-composer-560-knowledge', density: undefined, chat: 'closed', width: 1120, height: 950 },
  { view: 'sparky-chat-dark', readySelector: '.sparky-conversation .msg-reply' },
  { view: 'sparky-chat-light', readySelector: '.sparky-conversation .msg-reply' },
  { view: 'sparky-task-stop', density: undefined, chat: 'open' },
  { view: 'home-sparky-recovery', density: undefined, chat: 'open', readySelector: '.sparky-waiting' },
  { view: 'project-sparky-recovery', density: undefined, chat: 'open', readySelector: '.sparky-waiting' },
  { view: 'sparky-search', chat: 'open', readySelector: '.sparky-conversation .msg.user' },
  { view: 'sparky-pinned-proposal', density: undefined, chat: 'open', width: 1440, height: 900 },
  { view: 'sparky-pinned-proposal', density: undefined, chat: 'open', width: 520, height: 760 },
  { view: 'sparky-workload', density: undefined, chat: 'open' },
  { view: 'sparky-workload-light', density: undefined, chat: 'open' },
  { view: 'board-cycle-closed', density: 'full', chat: 'closed' },
  { view: 'board-cycle-open', density: 'full', chat: 'closed' },
  { view: 'board-notifications-closed', density: undefined, chat: 'open' },
  { view: 'board-notifications-open', density: undefined, chat: 'open' },
  { view: 'board-maximized', density: 'compact', chat: 'open' },
  { view: 'nodes', density: undefined, chat: 'open' },
  { view: 'nodes-map', density: undefined, chat: 'open', width: 1440, height: 960 },
  { view: 'nodes-map', density: undefined, chat: 'closed', width: 2000, height: 960 },
  { view: 'project-settings', density: undefined, chat: 'closed' },
  { view: 'project-settings-bottom', density: undefined, chat: 'closed' },
  { view: 'project-settings-limits', density: undefined, chat: 'closed' },
  { view: 'settings', density: undefined, chat: 'closed' },
  { view: 'settings-updates-waiting', density: undefined, chat: 'closed', height: 1000, readySelector: '.settings-update-status' },
  { view: 'settings-updates-current', density: undefined, chat: 'closed', height: 1000, readySelector: '.settings-update-status' },
  { view: 'voice', density: undefined, chat: 'closed', readySelector: '.speech-models' },
  { view: 'account', density: undefined, chat: 'closed', readySelector: '#profile-name' },
  { view: 'devices', density: undefined, chat: 'closed' },
  { view: 'settings-computer', density: undefined, chat: 'closed', readySelector: '.computer-load-card' },
  { view: 'settings-computer-held', density: undefined, chat: 'closed', readySelector: '.computer-pressure-notice' },
  { view: 'settings-models', density: undefined, chat: 'closed', readySelector: '.models li' },
  { view: 'settings-voice', density: undefined, chat: 'closed', readySelector: '.speech-models' },
  { view: 'settings-profile', density: undefined, chat: 'closed', readySelector: '#profile-name' },
  { view: 'themes', density: undefined, chat: 'closed' },
  { view: 'usage', density: undefined, chat: 'closed', readySelector: '.usage-days' },
  { view: 'health', density: undefined, chat: 'closed', readySelector: '.health-computers' },
  { view: 'logs', density: undefined, chat: 'closed', readySelector: '.logs-table' },
  { view: 'theme-proposal', density: undefined, chat: 'closed' },
  { view: 'agents', density: undefined, chat: 'open' },
  { view: 'editor', density: undefined, chat: 'closed' },
  { view: 'editor', density: undefined, chat: 'open', width: 1440, height: 960 },
  { view: 'knowledge', density: undefined, chat: 'open', width: 1440, height: 960, readySelector: '.brain canvas' },
  { view: 'home-knowledge', density: undefined, chat: 'closed' },
  { view: 'home-knowledge-maximized', density: undefined, chat: 'closed' },
  { view: 'desk-picker', chat: 'closed', readySelector: '.desk-picker [role="status"]' },
  { view: 'welcome', density: undefined, chat: 'closed' },
])('checks the $view fixture with density $density', async ({ view, density, chat, width = 1280, height = 800, staleFiles, readySelector, disposed }) => {
  const loadFile = vi.fn()
  const exit = vi.fn()
  const ready: Array<() => Promise<void>> = []
  const executeJavaScript = vi.fn(async (script: string) => {
    new Script(script)
    if (!script.includes('Project desk did not render')) return
    const node = (left: number, right: number) => ({
      dataset: { open: 'true' },
      getBoundingClientRect: () => ({ left, right }),
    })
    const chatLeft = width - 360
    const panels: Record<string, ReturnType<typeof node>> = {
      '.desk-right[data-open="true"]': node(chatLeft, width),
      '.board-area': node(view === 'editor' ? 288 : 0, chatLeft),
      ...(view === 'editor' || staleFiles ? { '.desk-left': node(0, 288) } : {}),
    }
    const workspace = { ...node(0, width), querySelector: (selector: string) => panels[selector] ?? null }
    return runInNewContext(script, { document: { querySelector: () => workspace } })
  })
  const error = vi.fn()
  const image = { isEmpty: () => false, getSize: () => ({ width, height }), toPNG: () => Buffer.from('png') }
  const capturePage = vi.fn(async () => {
    if (disposed) throw new Error('Render frame was disposed before WebFrameMain could be accessed')
    return image
  })
  let paint: (() => void) | undefined
  const once = vi.fn((_event, listener) => { paint = () => listener({}, {}, image) })
  const invalidate = vi.fn(() => paint?.())
  class BrowserWindow {
    loadFile = loadFile
    webContents = { on: vi.fn(), once, invalidate, executeJavaScript, capturePage }
  }
  const modules = {
    electron: { app: { exit, commandLine: { appendSwitch: vi.fn() }, whenReady: () => ({ then: (fn: () => Promise<void>) => { ready.push(fn); return { catch: vi.fn() } } }) }, BrowserWindow },
    'node:path': { resolve: (path: string) => path, dirname: () => '.' },
    'node:fs/promises': { mkdir: vi.fn(), writeFile: vi.fn() },
  }
  const setTimeout = vi.fn()
  runInNewContext(await readFile(new URL('../scripts/shot.cjs', import.meta.url), 'utf8'), {
    require: (name: keyof typeof modules) => modules[name],
    process: { argv: ['electron', 'shot.cjs', '--size', `${width}x${height}`, '--view', view, ...(chat ? ['--chat', chat] : []), '--out', 'fixture.png', ...(density ? ['--density', density] : [])], env: { PERKOS_SHOT_WAIT_MS: '75000' } },
    console: { log: vi.fn(), error }, setTimeout, clearTimeout: vi.fn(),
  })
  await ready[0]!()
  expect(setTimeout).toHaveBeenCalledWith(expect.any(Function), 75000)
  const query = loadFile.mock.calls[0]![1].query
  const themedBoard = boardThemes.find(theme => view === 'board-' + theme)
  const retroView = /^(home|board|themes)-retro-pop$/.exec(view)?.[1]
  const maximized = view === 'board-maximized'
  const settings = view.startsWith('project-settings')
  const homeKnowledge = view.startsWith('home-knowledge')
  const boardCycle = view.startsWith('board-cycle-')
  const notifications = view.startsWith('board-notifications-')
  const composer = /^desk-composer-(sparky|project)-(\d+)-(empty|draft)$/.exec(view)
  const homeComposer = /^home-composer-(\d+)-(empty|draft|knowledge)$/.exec(view)
  const painted = retroView || themedBoard || settings || view === 'nodes-map'
  const composerShot = composer?.[1] === 'sparky' ? 'desk-sparky' : 'desk-project-chat'
  const idleBuilders = view.endsWith('-idle-builders')
  expect(query).toEqual({ shot: retroView ?? (idleBuilders ? view.split('-')[0] : maximized || settings || themedBoard || notifications || boardCycle ? 'board' : (homeKnowledge || homeComposer) ? 'home' : composer ? composerShot : view), chat: chat ?? 'open', team: 'closed', ...(density ? { density } : {}), ...(maximized ? { maximized: 'true' } : {}), ...(notifications ? { notifications: 'true' } : {}), ...(boardCycle ? { cycles: 'true' } : {}), ...(idleBuilders ? { idleBuilders: 'true' } : {}), ...(composer || homeComposer ? { composerWidth: composer?.[2] ?? homeComposer?.[1] } : {}) })
  expect(Object.hasOwn(query, 'density')).toBe(density !== undefined)
  const deskLayout = view === 'desk-sparky' || view === 'knowledge' || (view === 'editor' && chat === 'open')
  expect(executeJavaScript).toHaveBeenCalledTimes((painted ? 3 : view === 'editor' || view === 'devices' || view === 'sparky-search' ? 2 : 1) + Number(deskLayout) + Number(homeKnowledge) + Number(Boolean(composer || homeComposer)) + Number(notifications) + Number(boardCycle))
  if (themedBoard || retroView) {
    expect(executeJavaScript.mock.calls[1]?.[0]).toContain('window.perkosTheme.choose(' + JSON.stringify(retroView ? 'retro-pop' : themedBoard) + ')')
    expect(executeJavaScript.mock.calls[2]?.[0]).toContain('requestAnimationFrame(() => requestAnimationFrame(resolve))')
    expect(executeJavaScript.mock.invocationCallOrder[2]).toBeLessThan(invalidate.mock.invocationCallOrder[0]!)
  }
  if (composer) expect(executeJavaScript.mock.calls[1]?.[0]).toContain(composer[3] === 'draft' ? 'await write(draft(5))\n          checkClearance()' : "await write('')\n          checkClearance()")
  if (boardCycle) expect(executeJavaScript.mock.calls[1]?.[0]).toContain(`const open = ${view.endsWith('-open')}`)
  if (notifications) {
    expect(executeJavaScript.mock.calls[0]?.[0]).toContain('37 items need you')
    expect(executeJavaScript.mock.calls[1]?.[0]).toContain(`if (${view.endsWith('-open')}) button.click()`)
  }
  if (homeComposer) {
    const checks = executeJavaScript.mock.calls[1]?.[0]
    expect(checks).toContain('const home = true')
    expect(checks).toContain('const width = ' + homeComposer[1])
    expect(checks).toContain(homeComposer[2] === 'empty' ? "await write('')\n            return" : 'await write(draft(5))\n            return')
  }
  if (deskLayout) expect(executeJavaScript.mock.calls.at(-1)?.[0]).toContain('getBoundingClientRect')
  if (readySelector) expect(executeJavaScript.mock.calls[0]?.[0]).toContain(JSON.stringify(readySelector).slice(1, -1))
  if (view === 'sparky-task-stop') expect(executeJavaScript.mock.calls[0]?.[0]).toContain('.sparky-proposal-buttons')
  if (view === 'sparky-search') expect(executeJavaScript.mock.calls[1]?.[0]).toContain('TASK-384')
  if (view === 'sparky-pinned-proposal') expect(executeJavaScript.mock.calls[0]?.[0]).toContain('.sparky-pinned-proposal .sparky-proposal-buttons')
  if (view.startsWith('sparky-workload')) expect(executeJavaScript.mock.calls[0]?.[0]).toContain('.sparky-workload')
  if (homeKnowledge) expect(executeJavaScript.mock.calls[1]?.[0]).toContain('.home-card .home-knowledge .brain canvas')
  if (view === 'home-knowledge-maximized') expect(executeJavaScript.mock.calls[1]?.[0]).toContain('dialog[open] .brain canvas')
  if (settings) expect(executeJavaScript.mock.calls[1]?.[0]).toContain('main[aria-label="Project settings"]')
  if (view === 'editor') expect(executeJavaScript.mock.calls[1]?.[0]).toContain('.cm-scroller')
  if (view === 'devices') expect(executeJavaScript.mock.calls[1]?.[0]).toContain('.devices-mcp')
  if (view === 'nodes-map') {
    const layoutCheck = executeJavaScript.mock.calls[1]?.[0]
    expect(layoutCheck).toContain('Cannot run commands')
    expect(layoutCheck).toContain('Math.abs(left - expectedGap)')
    expect(layoutCheck).toContain(`const panelOpen = ${chat !== 'closed'}`)
    expect(layoutCheck).toContain(`innerWidth !== ${width}`)
    expect(layoutCheck).toContain('of [4, 1, 3, 4]')
  }
  if (painted) {
    expect(once).toHaveBeenCalledWith('paint', expect.any(Function))
    expect(invalidate).toHaveBeenCalledOnce()
  }
  expect(capturePage).toHaveBeenCalledTimes(painted || staleFiles ? 0 : 1)
  if (staleFiles) expect(error.mock.calls[0]?.[0]).toContain('Capture check: Error: desk-sparky at 1440x900: Files must appear only on Editor')
  else if (disposed) expect(error.mock.calls[0]?.[0]).toContain('Capture tool: Error: Render frame was disposed')
  else expect(error).not.toHaveBeenCalled()
  expect(exit).toHaveBeenCalledWith(staleFiles || disposed ? 1 : 0)
})

it('lists the Settings, Knowledge, and Home graph views in usage', async () => {
  const error = vi.fn()
  const exit = vi.fn()
  runInNewContext(await readFile(new URL('../scripts/shot.cjs', import.meta.url), 'utf8'), {
    require: () => ({ app: { exit } }),
    process: { argv: ['electron', 'shot.cjs'] },
    console: { error },
  })
  const views = error.mock.calls[0]?.[0].match(/--view (\S+)/)?.[1].split('|')
  expect(views).toEqual(expect.arrayContaining(['settings', 'voice', 'account', 'themes', 'devices', 'settings-models', 'settings-voice', 'settings-profile', 'knowledge', 'home-knowledge', 'home-knowledge-maximized']))
  expect(exit).toHaveBeenCalledWith(1)
})
