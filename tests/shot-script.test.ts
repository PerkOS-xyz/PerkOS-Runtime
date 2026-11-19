import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

it.each([
  { view: 'board', density: undefined, chat: 'closed' },
  { view: 'board', density: 'full', chat: 'closed' },
  { view: 'board', density: 'compact', chat: 'closed' },
  { view: 'board-maximized', density: 'compact', chat: 'open' },
  { view: 'nodes', density: undefined, chat: 'open' },
  { view: 'nodes-map', density: undefined, chat: 'open' },
  { view: 'themes', density: undefined, chat: 'closed' },
  { view: 'agents', density: undefined, chat: 'open' },
])('loads the $view fixture with density $density', async ({ view, density, chat }) => {
  const loadFile = vi.fn()
  const exit = vi.fn()
  const ready: Array<() => Promise<void>> = []
  const executeJavaScript = vi.fn()
  const image = { isEmpty: () => false, getSize: () => ({ width: 1280, height: 800 }), toPNG: () => Buffer.from('png') }
  class BrowserWindow {
    loadFile = loadFile
    webContents = { on: vi.fn(), executeJavaScript, capturePage: async () => image }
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
  expect(query).toEqual({ shot: maximized ? 'board' : view, chat, team: 'closed', ...(density ? { density } : {}), ...(maximized ? { maximized: 'true' } : {}) })
  expect(Object.hasOwn(query, 'density')).toBe(density !== undefined)
  expect(executeJavaScript).toHaveBeenCalledTimes(view === 'nodes-map' ? 2 : 1)
  if (view === 'nodes-map') expect(executeJavaScript.mock.calls[1]?.[0]).toContain('Cannot run commands')
  expect(exit).toHaveBeenCalledWith(0)
})
