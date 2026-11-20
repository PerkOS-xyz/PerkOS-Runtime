import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

it.each([
  { view: 'board', density: undefined, chat: 'closed' },
  { view: 'board', density: 'full', chat: 'closed' },
  { view: 'board', density: 'compact', chat: 'closed' },
  { view: 'desk-sparky', density: undefined, chat: 'open' },
  { view: 'desk-project-chat', density: undefined, chat: 'open' },
  { view: 'sparky-task-stop', density: undefined, chat: 'open' },
  { view: 'sparky-workload', density: undefined, chat: 'open' },
  { view: 'sparky-workload-light', density: undefined, chat: 'open' },
  { view: 'board-maximized', density: 'compact', chat: 'open' },
  { view: 'nodes', density: undefined, chat: 'open' },
  { view: 'nodes-map', density: undefined, chat: 'open' },
  { view: 'nodes-map', density: undefined, chat: 'closed' },
  { view: 'project-settings', density: undefined, chat: 'closed' },
  { view: 'project-settings-bottom', density: undefined, chat: 'closed' },
  { view: 'project-settings-limits', density: undefined, chat: 'closed' },
  { view: 'settings-models', density: undefined, chat: 'closed', readySelector: '.models li' },
  { view: 'settings-voice', density: undefined, chat: 'closed', readySelector: '.speech-models' },
  { view: 'settings-profile', density: undefined, chat: 'closed', readySelector: '#computer-name' },
  { view: 'themes', density: undefined, chat: 'closed' },
  { view: 'theme-proposal', density: undefined, chat: 'closed' },
  { view: 'agents', density: undefined, chat: 'open' },
  { view: 'editor', density: undefined, chat: 'closed' },
  { view: 'editor', density: undefined, chat: 'open' },
  { view: 'knowledge', density: undefined, chat: 'open', readySelector: '.brain canvas' },
  { view: 'home-knowledge', density: undefined, chat: 'closed' },
  { view: 'home-knowledge-maximized', density: undefined, chat: 'closed' },
  { view: 'welcome', density: undefined, chat: 'closed' },
])('loads the $view fixture with density $density', async ({ view, density, chat, readySelector }) => {
  const loadFile = vi.fn()
  const exit = vi.fn()
  const ready: Array<() => Promise<void>> = []
  const executeJavaScript = vi.fn()
  const image = { isEmpty: () => false, getSize: () => ({ width: 1280, height: 800 }), toPNG: () => Buffer.from('png') }
  const capturePage = vi.fn(async () => image)
  let paint: (() => void) | undefined
  const once = vi.fn((_event, listener) => { paint = () => listener({}, {}, image) })
  const invalidate = vi.fn(() => paint?.())
  class BrowserWindow {
    loadFile = loadFile
    webContents = { on: vi.fn(), once, invalidate, executeJavaScript, capturePage }
  }
  const modules = {
    electron: { app: { exit, commandLine: { appendSwitch: vi.fn() }, whenReady: () => ({ then: (fn: () => Promise<void>) => ready.push(fn) }) }, BrowserWindow },
    'node:path': { resolve: (path: string) => path, dirname: () => '.' },
    'node:fs/promises': { mkdir: vi.fn(), writeFile: vi.fn() },
  }
  runInNewContext(await readFile(new URL('../scripts/shot.cjs', import.meta.url), 'utf8'), {
    require: (name: keyof typeof modules) => modules[name],
    process: { argv: ['electron', 'shot.cjs', '--size', '1280x800', '--view', view, '--chat', chat, '--out', 'fixture.png', ...(density ? ['--density', density] : [])], env: {} },
    console: { log: vi.fn(), error: vi.fn() }, setTimeout: vi.fn(), clearTimeout: vi.fn(),
  })
  await ready[0]!()
  const query = loadFile.mock.calls[0]![1].query
  const maximized = view === 'board-maximized'
  const settings = view.startsWith('project-settings')
  const homeKnowledge = view.startsWith('home-knowledge')
  const painted = settings || view === 'nodes-map'
  expect(query).toEqual({ shot: maximized || settings ? 'board' : homeKnowledge ? 'home' : view, chat, team: 'closed', ...(density ? { density } : {}), ...(maximized ? { maximized: 'true' } : {}) })
  expect(Object.hasOwn(query, 'density')).toBe(density !== undefined)
  const deskLayout = view === 'desk-sparky' || view === 'knowledge' || (view === 'editor' && chat === 'open')
  expect(executeJavaScript).toHaveBeenCalledTimes((painted ? 3 : view === 'editor' ? 2 : 1) + Number(deskLayout) + Number(homeKnowledge))
  if (deskLayout) expect(executeJavaScript.mock.calls.at(-1)?.[0]).toContain('getBoundingClientRect')
  if (readySelector) expect(executeJavaScript.mock.calls[0]?.[0]).toContain(readySelector)
  if (view === 'sparky-task-stop') expect(executeJavaScript.mock.calls[0]?.[0]).toContain('.sparky-proposal-buttons')
  if (view.startsWith('sparky-workload')) expect(executeJavaScript.mock.calls[0]?.[0]).toContain('.sparky-workload')
  if (homeKnowledge) expect(executeJavaScript.mock.calls[1]?.[0]).toContain('.home-card .home-knowledge .brain canvas')
  if (view === 'home-knowledge-maximized') expect(executeJavaScript.mock.calls[1]?.[0]).toContain('dialog[open] .brain canvas')
  if (settings) expect(executeJavaScript.mock.calls[1]?.[0]).toContain('main[aria-label="Project settings"]')
  if (view === 'editor') expect(executeJavaScript.mock.calls[1]?.[0]).toContain('.cm-scroller')
  if (view === 'nodes-map') {
    const layoutCheck = executeJavaScript.mock.calls[1]?.[0]
    expect(layoutCheck).toContain('Cannot run commands')
    expect(layoutCheck).toContain('Math.abs(left - right)')
    expect(layoutCheck).toContain(`if (${chat === 'closed'})`)
  }
  if (painted) {
    expect(once).toHaveBeenCalledWith('paint', expect.any(Function))
    expect(invalidate).toHaveBeenCalledOnce()
  }
  expect(capturePage).toHaveBeenCalledTimes(painted ? 0 : 1)
  expect(exit).toHaveBeenCalledWith(0)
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
  expect(views).toEqual(expect.arrayContaining(['settings-models', 'settings-voice', 'settings-profile', 'knowledge', 'home-knowledge', 'home-knowledge-maximized']))
  expect(exit).toHaveBeenCalledWith(1)
})
