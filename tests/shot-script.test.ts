import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

it.each([[undefined, 'board'], ['full', 'board'], ['compact', 'board'], ['compact', 'board-maximized']])('passes density %s for %s', async (density, view) => {
  const loadFile = vi.fn()
  const exit = vi.fn()
  const ready: Array<() => Promise<void>> = []
  const image = { isEmpty: () => false, getSize: () => ({ width: 1280, height: 800 }), toPNG: () => Buffer.from('png') }
  class BrowserWindow {
    loadFile = loadFile
    webContents = { on: vi.fn(), executeJavaScript: vi.fn(), capturePage: async () => image }
  }
  const modules = {
    electron: { app: { exit, commandLine: { appendSwitch: vi.fn() }, whenReady: () => ({ then: (fn: () => Promise<void>) => ready.push(fn) }) }, BrowserWindow },
    'node:path': { resolve: (path: string) => path, dirname: () => '.' },
    'node:fs/promises': { mkdir: vi.fn(), writeFile: vi.fn() },
  }
  runInNewContext(await readFile(new URL('../scripts/shot.cjs', import.meta.url), 'utf8'), {
    require: (name: keyof typeof modules) => modules[name],
    process: { argv: ['electron', 'shot.cjs', '--size', '1280x800', '--view', view, '--chat', 'closed', '--out', 'board.png', ...(density ? ['--density', density] : [])], env: {} },
    console: { log: vi.fn(), error: vi.fn() }, setTimeout: vi.fn(), clearTimeout: vi.fn(),
  })
  await ready[0]!()
  const query = loadFile.mock.calls[0]![1].query
  expect(query).toEqual({ shot: 'board', chat: 'closed', team: 'closed', ...(density ? { density } : {}), ...(view === 'board-maximized' ? { maximized: 'true' } : {}) })
  expect(Object.hasOwn(query, 'density')).toBe(density !== undefined)
  expect(exit).toHaveBeenCalledWith(0)
})
