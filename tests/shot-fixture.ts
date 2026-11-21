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
}

export async function runShot({ view, density, chat, team, width = 1280, height = 800, staleFiles, applyProjectTheme, captureBitmap }: ShotFixture) {
  const loadFile = vi.fn()
  const exit = vi.fn()
  const ready: Array<() => Promise<void>> = []
  const executeJavaScript = vi.fn(async (script: string) => {
    new Script(script)
    if (script.includes('window.perkosTheme.setProjectTheme')) return applyProjectTheme?.(script)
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
    const bitmap = captureBitmap?.() ?? Buffer.from('pixels')
    return { ...image, toBitmap: () => bitmap }
  })
  let paint: (() => void) | undefined
  const once = vi.fn((_event, listener) => { paint = () => listener({}, {}, image) })
  const invalidate = vi.fn(() => paint?.())
  class BrowserWindow {
    loadFile = loadFile
    webContents = { on: vi.fn(), once, invalidate, executeJavaScript, capturePage }
  }
  const modules = {
    './shot-views.cjs': require('../scripts/shot-views.cjs'),
    electron: { app: { exit, commandLine: { appendSwitch: vi.fn() }, whenReady: () => ({ then: (fn: () => Promise<void>) => ready.push(fn) }) }, BrowserWindow },
    'node:path': { resolve: (path: string) => path, dirname: () => '.' },
    'node:fs/promises': { mkdir: vi.fn(), writeFile: vi.fn() },
  }
  runInNewContext(await readFile(require.resolve('../scripts/shot.cjs'), 'utf8'), {
    require: (name: keyof typeof modules) => modules[name],
    process: { argv: ['electron', 'shot.cjs', '--size', `${width}x${height}`, '--view', view, ...(chat ? ['--chat', chat] : []), ...(team ? ['--team', team] : []), '--out', 'fixture.png', ...(density ? ['--density', density] : [])], env: {} },
    console: { log: vi.fn(), error }, setTimeout: vi.fn(), clearTimeout: vi.fn(),
  })
  await ready[0]!()
  return {
    query: loadFile.mock.calls[0]![1].query,
    scripts: executeJavaScript.mock.calls.map(([script]) => script),
    error: error.mock.calls[0]?.[0],
    exitCode: exit.mock.calls[0]?.[0],
    captured: capturePage.mock.calls.length,
    painted: once.mock.calls[0]?.[0] === 'paint' && invalidate.mock.calls.length === 1,
    writes: modules['node:fs/promises'].writeFile.mock.calls,
  }
}

