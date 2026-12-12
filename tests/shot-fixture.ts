import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { Script, runInNewContext } from 'node:vm'
import { vi } from 'vitest'

const require = createRequire(import.meta.url)

interface ShotFixture {
  view: string
  density?: string
  chat?: string
  team?: string
  width?: number
  height?: number
  staleFiles?: boolean
  applyProjectTheme?: (script: string) => Promise<unknown>
  captureBitmap?: () => Buffer
  /** Measures CPU for 10 seconds in place of a capture. `page` is what the page answers to each script after the ready wait. */
  measure?: { page: unknown[]; pause?: string; offscreen?: boolean }
  comparison?: { comparable: boolean; contention?: string; skipProfile?: boolean; sampleMacosGpu?: boolean; beforeLaunch?: object }
}

export async function runShot({ view, density, chat, team, width = 1280, height = 800, staleFiles, applyProjectTheme, captureBitmap, measure, comparison }: ShotFixture) {
  // As in Electron, a window answers debugger commands only once its page loads.
  let pageLoaded = () => {}
  const loading = new Promise<void>(resolve => { pageLoaded = resolve })
  const setProfilePath = vi.fn()
  const loadFile = vi.fn(async (_file: string, _options: { query: Record<string, string> }) => pageLoaded())
  const exit = vi.fn()
  const ready: Array<() => Promise<void>> = []
  const answers = measure && [undefined, ...measure.page]
  const executeJavaScript = vi.fn(async (script: string) => {
    new Script(script)
    if (script.includes('window.perkosTheme.setProjectTheme')) return applyProjectTheme?.(script)
    if (answers) return answers.shift()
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
  const log = vi.fn()
  const error = vi.fn()
  const image = { isEmpty: () => false, getSize: () => ({ width, height }), toPNG: () => Buffer.from('png') }
  const capturePage = vi.fn(async () => {
    const bitmap = captureBitmap?.() ?? Buffer.from('pixels')
    return { ...image, toBitmap: () => bitmap }
  })
  let paint: (() => void) | undefined
  const once = vi.fn((_event, listener) => { paint = () => listener({}, {}, image) })
  const invalidate = vi.fn(() => paint?.())
  const windowOptions = vi.fn()
  const focus = vi.fn()
  const devtools = { attach: vi.fn(), sendCommand: vi.fn((_command: string, _params: unknown) => loading) }
  class BrowserWindow {
    constructor(options: unknown) { windowOptions(options) }
    loadFile = loadFile
    focus = focus
    webContents = { debugger: devtools, on: vi.fn(), once, invalidate, executeJavaScript, capturePage, getOSProcessId: () => 2 }
  }
  // A measurement reads a 10 second clock in which the page's own process (2)
  // uses 8.5 seconds of CPU and the GPU process half a second.
  const usage = (pid: number, type: string, cumulativeCPUUsage: number) => ({ pid, type, cpu: { cumulativeCPUUsage } })
  const getAppMetrics = vi.fn()
    .mockReturnValueOnce([usage(1, 'Tab', 6), usage(2, 'Tab', 2), usage(3, 'GPU', 1)])
    .mockReturnValueOnce([usage(1, 'Tab', 16), usage(2, 'Tab', 10.5), usage(3, 'GPU', 1.5)])
  const delay = vi.fn()
  const compareWindowLoad = vi.fn(async () => ({ cpuComparable: comparison?.comparable, samples: [] }))
  const modules = {
    './shot-window-load.cjs': { compareWindowLoad },
    './shot-views.cjs': require('../scripts/shot-views.cjs'),
    electron: { app: { exit, getAppMetrics, setPath: setProfilePath, commandLine: { appendSwitch: vi.fn() }, whenReady: () => ({ then: (fn: () => Promise<void>) => ready.push(fn) }) }, BrowserWindow },
    'node:path': { resolve: (path: string) => path, dirname: () => '.' },
    'node:fs/promises': { mkdir: vi.fn(), writeFile: vi.fn() },
    'node:timers/promises': { setTimeout: delay },
  }
  const comparisonArgs = ['--measure-window', '10', '--out', 'fixture.json',
    ...(comparison?.contention ? ['--contended', comparison.contention] : []),
    ...(comparison?.sampleMacosGpu ? ['--sample-macos-gpu'] : [])]
  runInNewContext(await readFile(require.resolve('../scripts/shot.cjs'), 'utf8'), {
    require: (name: keyof typeof modules) => modules[name],
    process: { argv: ['electron', 'shot.cjs', '--size', `${width}x${height}`, '--view', view, ...(chat ? ['--chat', chat] : []), ...(team ? ['--team', team] : []), ...(comparison ? comparisonArgs : measure ? ['--measure-cpu', '10'] : ['--out', 'fixture.png']), ...(density ? ['--density', density] : []), ...(measure?.pause ? ['--pause-animation', measure.pause] : []), ...(measure?.offscreen ? ['--offscreen'] : [])], env: comparison && !comparison.skipProfile ? {
      PERKOS_SHOT_DATA: '/tmp/fixture', PERKOS_SHOT_BEFORE_LAUNCH: JSON.stringify(comparison.beforeLaunch ?? null),
    } : {} },
    console: { log, error }, setTimeout: vi.fn(), clearTimeout: vi.fn(),
    performance: { now: vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(10_000) },
  })
  await ready[0]?.()
  return {
    query: loadFile.mock.calls[0]?.[1].query,
    scripts: executeJavaScript.mock.calls.map(([script]) => script),
    error: error.mock.calls[0]?.[0],
    exitCode: exit.mock.calls[0]?.[0],
    captured: capturePage.mock.calls.length,
    painted: once.mock.calls[0]?.[0] === 'paint' && invalidate.mock.calls.length === 1,
    writes: modules['node:fs/promises'].writeFile.mock.calls,
    window: windowOptions.mock.calls[0]?.[0],
    focused: focus.mock.calls.length,
    devtools: { attached: devtools.attach.mock.calls.length, commands: devtools.sendCommand.mock.calls },
    logs: log.mock.calls,
    exits: exit.mock.calls.map(([code]) => code),
    waits: delay.mock.calls.map(([ms]) => ms),
    cpuReads: getAppMetrics.mock.calls.length,
    comparisons: compareWindowLoad.mock.calls,
    profile: setProfilePath.mock.calls,
  }
}

