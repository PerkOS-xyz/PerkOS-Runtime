import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

it.each([
  { view: 'board', density: undefined, chat: 'closed' },
  { view: 'board', density: 'full', chat: 'closed' },
  { view: 'board', density: 'full', chat: 'open', measure: true },
  { view: 'board', density: 'full', chat: 'open', measure: true, offscreen: true },
  { view: 'board', density: 'full', chat: 'open', measure: true, pause: true },
  { view: 'board', density: 'full', chat: 'open', measure: true, pause: true, missingTarget: true },
  { view: 'board', density: 'full', chat: 'open', measure: true, wrongFixture: true },
  { view: 'board', density: 'full', chat: 'open', measure: true, missingAnimations: 'before' },
  { view: 'board', density: 'full', chat: 'open', measure: true, missingAnimations: 'after' },
  { view: 'board', density: 'compact', chat: 'closed' },
  { view: 'desk-sparky', density: undefined, chat: undefined, width: 1440, height: 900 },
  { view: 'desk-sparky', density: undefined, chat: undefined, width: 1440, height: 900, staleFiles: true },
  { view: 'desk-sparky', density: undefined, chat: 'open', width: 1440, height: 960 },
  { view: 'desk-project-chat', density: undefined, chat: 'open' },
  { view: 'sparky-task-stop', density: undefined, chat: 'open' },
  { view: 'sparky-workload', density: undefined, chat: 'open' },
  { view: 'sparky-workload-light', density: undefined, chat: 'open' },
  { view: 'board-maximized', density: 'compact', chat: 'open' },
  { view: 'nodes', density: undefined, chat: 'open' },
  { view: 'nodes-map', density: undefined, chat: 'open' },
  { view: 'project-settings', density: undefined, chat: 'closed' },
  { view: 'project-settings-bottom', density: undefined, chat: 'closed' },
  { view: 'project-settings-limits', density: undefined, chat: 'closed' },
  { view: 'settings', density: undefined, chat: 'closed' },
  { view: 'voice', density: undefined, chat: 'closed', readySelector: '.speech-models' },
  { view: 'account', density: undefined, chat: 'closed', readySelector: '#computer-name' },
  { view: 'devices', density: undefined, chat: 'closed' },
  { view: 'settings-models', density: undefined, chat: 'closed', readySelector: '.models li' },
  { view: 'settings-voice', density: undefined, chat: 'closed', readySelector: '.speech-models' },
  { view: 'settings-profile', density: undefined, chat: 'closed', readySelector: '#computer-name' },
  { view: 'themes', density: undefined, chat: 'closed' },
  { view: 'health', density: undefined, chat: 'closed' },
  { view: 'theme-proposal', density: undefined, chat: 'closed' },
  { view: 'agents', density: undefined, chat: 'open' },
  { view: 'editor', density: undefined, chat: 'closed' },
  { view: 'editor', density: undefined, chat: 'open', width: 1440, height: 960 },
  { view: 'knowledge', density: undefined, chat: 'open', width: 1440, height: 960, readySelector: '.brain canvas' },
  { view: 'home-knowledge', density: undefined, chat: 'closed' },
  { view: 'home-knowledge-maximized', density: undefined, chat: 'closed' },
  { view: 'welcome', density: undefined, chat: 'closed' },
])('loads the $view fixture with density $density (pause: $pause, missing target: $missingTarget, wrong fixture: $wrongFixture, missing animations: $missingAnimations)', async ({ view, density, chat, measure, offscreen, pause, missingTarget, wrongFixture, missingAnimations, width = 1280, height = 800, staleFiles, readySelector }) => {
  const loadFile = vi.fn()
  const exit = vi.fn()
  const ready: Array<() => Promise<void>> = []
  const executeJavaScript = vi.fn(async (script: string) => {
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
  const cardPulse = { name: 'card-working', target: 'board-card', pseudoElement: '::after', properties: ['opacity'] }
  if (measure) {
    const pillPulse = { name: 'tool-pulse', target: 'i', pseudoElement: '', properties: ['opacity'] }
    const running = { foreground: true, animations: pause ? [pillPulse] : [pillPulse, cardPulse] }
    const empty = { foreground: true, animations: [] }
    executeJavaScript.mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(!wrongFixture)
    if (pause) executeJavaScript.mockResolvedValueOnce(missingTarget ? 0 : 4)
    executeJavaScript.mockResolvedValueOnce(missingAnimations === 'before' ? empty : running)
      .mockResolvedValueOnce(missingAnimations === 'after' ? empty : running)
  }
  const log = vi.fn()
  const error = vi.fn()
  const writeFile = vi.fn()
  const delay = vi.fn()
  const metric = (pid: number, type: string, cumulativeCPUUsage: number) => ({ pid, type, cpu: { cumulativeCPUUsage } })
  const getAppMetrics = vi.fn()
    .mockReturnValueOnce([metric(1, 'Tab', 6), metric(2, 'Tab', 2), metric(3, 'GPU', 1)])
    .mockReturnValueOnce([metric(1, 'Tab', 16), metric(2, 'Tab', 10.5), metric(3, 'GPU', 1.5)])
  const image = { isEmpty: () => false, getSize: () => ({ width, height }), toPNG: () => Buffer.from('png') }
  const capturePage = vi.fn(async () => image)
  let paint: (() => void) | undefined
  const once = vi.fn((_event, listener) => { paint = () => listener({}, {}, image) })
  const invalidate = vi.fn(() => paint?.())
  const windowOptions = vi.fn()
  const focus = vi.fn()
  const debuggerApi = { attach: vi.fn(), sendCommand: vi.fn() }
  class BrowserWindow {
    constructor(options: unknown) { windowOptions(options) }
    loadFile = loadFile
    focus = focus
    webContents = { debugger: debuggerApi, on: vi.fn(), once, invalidate, executeJavaScript, capturePage, getOSProcessId: () => 2 }
  }
  const modules = {
    electron: { app: { exit, getAppMetrics, commandLine: { appendSwitch: vi.fn() }, whenReady: () => ({ then: (fn: () => Promise<void>) => ready.push(fn) }) }, BrowserWindow },
    'node:path': { resolve: (path: string) => path, dirname: () => '.' },
    'node:fs/promises': { mkdir: vi.fn(), writeFile },
    'node:timers/promises': { setTimeout: delay },
  }
  runInNewContext(await readFile(new URL('../scripts/shot.cjs', import.meta.url), 'utf8'), {
    require: (name: keyof typeof modules) => modules[name],
    process: { argv: ['electron', 'shot.cjs', '--size', `${width}x${height}`, '--view', view, ...(chat ? ['--chat', chat] : []), ...(measure ? ['--measure-cpu', '10'] : ['--out', 'fixture.png']), ...(density ? ['--density', density] : []), ...(pause ? ['--pause-animation', 'card-working'] : []), ...(offscreen ? ['--offscreen'] : [])], env: {} },
    console: { log, error }, setTimeout: vi.fn(), clearTimeout: vi.fn(),
    performance: { now: vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(10_000) },
  })
  await ready[0]!()
  const query = loadFile.mock.calls[0]![1].query
  if (measure) {
    expect(windowOptions).toHaveBeenCalledWith(expect.objectContaining({
      show: !offscreen, webPreferences: expect.objectContaining({ offscreen: Boolean(offscreen), backgroundThrottling: false }),
    }))
    expect(query).toEqual({ shot: 'board', chat: 'open', team: 'closed', density: 'full', active: 'true' })
    expect(focus).toHaveBeenCalledTimes(offscreen ? 0 : 1)
    if (offscreen) {
      expect(debuggerApi.sendCommand).toHaveBeenCalledWith('Emulation.setFocusEmulationEnabled', { enabled: true })
    }
    expect(debuggerApi.sendCommand).toHaveBeenCalledWith('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    })
    expect(executeJavaScript.mock.calls[1]?.[0]).toContain("[['working', 4], ['reviewing', 2], ['merging', 1]]")
    if (wrongFixture || missingTarget) {
      const message = wrongFixture ? 'four working, two reviewing and one merging' : 'No running animation named card-working'
      expect(error).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining(message) }))
      expect(delay).not.toHaveBeenCalled()
      expect(exit).toHaveBeenCalledExactlyOnceWith(1)
      return
    }
    if (pause) {
      expect(executeJavaScript.mock.calls[2]?.[0]).toContain('animation.animationName === "card-working"')
      expect(log).toHaveBeenCalledWith('Paused 4 instance(s) of card-working')
    }
    expect(executeJavaScript.mock.calls[pause ? 3 : 2]?.[0]).toContain('document.getAnimations()')
    if (missingAnimations) {
      expect(error).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Running animations: []') }))
      expect(delay).toHaveBeenCalledTimes(missingAnimations === 'before' ? 0 : 1)
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('CPU over'))
      expect(exit).toHaveBeenCalledExactlyOnceWith(1)
      return
    }
    expect(delay).toHaveBeenCalledWith(10_000)
    expect(getAppMetrics).toHaveBeenCalledTimes(2)
    expect(log).toHaveBeenCalledWith('CPU over 10.00s: renderer 85.00% of one core, GPU 5.00% of one core')
    expect(log).toHaveBeenCalledWith('Running animations:', pause ? '["tool-pulse"]' : '["tool-pulse","card-working"]')
    if (!pause) expect(log).toHaveBeenCalledWith('Animation targets and properties:', expect.stringContaining(JSON.stringify(cardPulse)))
    expect(writeFile).not.toHaveBeenCalled()
    expect(capturePage).not.toHaveBeenCalled()
    expect(exit).toHaveBeenCalledWith(0)
    return
  }
  expect(windowOptions).toHaveBeenCalledWith(expect.objectContaining({
    show: false, webPreferences: expect.objectContaining({ offscreen: true }),
  }))
  expect(debuggerApi.attach).not.toHaveBeenCalled()
  const maximized = view === 'board-maximized'
  const settings = view.startsWith('project-settings')
  const homeKnowledge = view.startsWith('home-knowledge')
  const painted = settings || view === 'nodes-map'
  expect(query).toEqual({ shot: maximized || settings ? 'board' : homeKnowledge ? 'home' : view, chat: chat ?? 'open', team: 'closed', ...(density ? { density } : {}), ...(maximized ? { maximized: 'true' } : {}) })
  expect(Object.hasOwn(query, 'density')).toBe(density !== undefined)
  const deskLayout = view === 'desk-sparky' || view === 'knowledge' || (view === 'editor' && chat === 'open')
  expect(executeJavaScript).toHaveBeenCalledTimes((painted ? 3 : view === 'editor' || view === 'devices' ? 2 : 1) + Number(deskLayout) + Number(homeKnowledge))
  if (deskLayout) expect(executeJavaScript.mock.calls.at(-1)?.[0]).toContain('getBoundingClientRect')
  if (readySelector) expect(executeJavaScript.mock.calls[0]?.[0]).toContain(readySelector)
  if (view === 'sparky-task-stop') expect(executeJavaScript.mock.calls[0]?.[0]).toContain('.sparky-proposal-buttons')
  if (view.startsWith('sparky-workload')) expect(executeJavaScript.mock.calls[0]?.[0]).toContain('.sparky-workload')
  if (homeKnowledge) expect(executeJavaScript.mock.calls[1]?.[0]).toContain('.home-card .home-knowledge .brain canvas')
  if (view === 'home-knowledge-maximized') expect(executeJavaScript.mock.calls[1]?.[0]).toContain('dialog[open] .brain canvas')
  if (settings) expect(executeJavaScript.mock.calls[1]?.[0]).toContain('main[aria-label="Project settings"]')
  if (view === 'editor') expect(executeJavaScript.mock.calls[1]?.[0]).toContain('.cm-scroller')
  if (view === 'devices') expect(executeJavaScript.mock.calls[1]?.[0]).toContain('.devices-mcp')
  if (view === 'nodes-map') expect(executeJavaScript.mock.calls[1]?.[0]).toContain('Cannot run commands')
  if (painted) {
    expect(once).toHaveBeenCalledWith('paint', expect.any(Function))
    expect(invalidate).toHaveBeenCalledOnce()
  }
  expect(capturePage).toHaveBeenCalledTimes(painted || staleFiles ? 0 : 1)
  if (staleFiles) expect(error.mock.calls[0]?.[0].message).toBe('desk-sparky at 1440x900: Files must appear only on Editor')
  else expect(error).not.toHaveBeenCalled()
  expect(exit).toHaveBeenCalledWith(staleFiles ? 1 : 0)
})

it.each([undefined, 'NaN', '0', '-1', '3601'])('rejects invalid CPU durations (%s) and prints usage', async duration => {
  const exit = vi.fn()
  const error = vi.fn()
  const whenReady = vi.fn()
  runInNewContext(await readFile(new URL('../scripts/shot.cjs', import.meta.url), 'utf8'), {
    require: (name: string) => name === 'electron' ? { app: { exit, whenReady } } : {},
    process: { argv: ['electron', 'shot.cjs', '--size', '1280x800', '--view', 'board', '--measure-cpu', ...(duration === undefined ? [] : [duration])] },
    console: { error },
  })
  expect(error).toHaveBeenCalledWith(expect.stringContaining('--measure-cpu seconds'))
  expect(exit).toHaveBeenCalledWith(1)
  expect(whenReady).not.toHaveBeenCalled()
})

it('lists the Settings, Health, Knowledge, and Home graph views in usage', async () => {
  const error = vi.fn()
  const exit = vi.fn()
  runInNewContext(await readFile(new URL('../scripts/shot.cjs', import.meta.url), 'utf8'), {
    require: () => ({ app: { exit } }),
    process: { argv: ['electron', 'shot.cjs'] },
    console: { error },
  })
  const views = error.mock.calls[0]?.[0].match(/--view (\S+)/)?.[1].split('|')
  expect(views).toEqual(expect.arrayContaining(['settings', 'voice', 'account', 'themes', 'devices', 'health', 'settings-models', 'settings-voice', 'settings-profile', 'knowledge', 'home-knowledge', 'home-knowledge-maximized']))
  expect(exit).toHaveBeenCalledWith(1)
})
