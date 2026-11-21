import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const registry = require('../scripts/shot-views.cjs')
const { discoverViews } = registry as { discoverViews: (folder?: string) => Map<string, { name: string; component: string }> }

it('discovers independently added views without overlapping files', async () => {
  const folders: string[] = []
  try {
    for (const name of ['first-view', 'second-view']) {
      const folder = await mkdtemp(join(tmpdir(), 'shot-views-'))
      folders.push(folder)
      await writeFile(join(folder, name + '.shot.mjs'), `export default [{ name: '${name}', component: 'ShotHome' }]`)
      expect([...discoverViews(folder).keys()]).toEqual([name])
    }
    const [first, second] = folders as [string, string]
    const firstFiles = await readdir(first)
    const secondFiles = await readdir(second)
    expect(secondFiles.filter(file => firstFiles.includes(file))).toEqual([])
    for (const file of secondFiles) await writeFile(join(first, file), await readFile(join(second, file)))
    expect([...discoverViews(first).keys()]).toEqual(['first-view', 'second-view'])
  } finally {
    await Promise.all(folders.map(folder => rm(folder, { recursive: true, force: true })))
  }
})

it('uses the configured timeout and reports a disposed frame as a capture tool failure', async () => {
  const exit = vi.fn()
  const ready: Array<() => Promise<void>> = []
  const executeJavaScript = vi.fn()
  const error = vi.fn()
  const capturePage = vi.fn(async () => {
    throw new Error('Render frame was disposed before WebFrameMain could be accessed')
  })
  class BrowserWindow {
    loadFile = vi.fn()
    webContents = { on: vi.fn(), executeJavaScript, capturePage }
  }
  const modules = {
    './shot-views.cjs': registry,
    electron: { app: { exit, commandLine: { appendSwitch: vi.fn() }, whenReady: () => ({ then: (fn: () => Promise<void>) => { ready.push(fn); return { catch: vi.fn() } } }) }, BrowserWindow },
    'node:path': { resolve: (path: string) => path, dirname: () => '.' },
    'node:fs/promises': { mkdir: vi.fn(), writeFile: vi.fn() },
  }
  const setTimeout = vi.fn()
  runInNewContext(await readFile(new URL('../scripts/shot.cjs', import.meta.url), 'utf8'), {
    require: (name: keyof typeof modules) => modules[name],
    process: {
      argv: ['electron', 'shot.cjs', '--size', '1280x800', '--view', 'board', '--chat', 'closed', '--out', 'fixture.png'],
      env: { PERKOS_SHOT_WAIT_MS: '75000' },
    },
    console: { log: vi.fn(), error }, setTimeout, clearTimeout: vi.fn(),
  })
  await ready[0]!()
  expect(setTimeout).toHaveBeenCalledWith(expect.any(Function), 75000)
  expect(capturePage).toHaveBeenCalledOnce()
  expect(modules['node:fs/promises'].writeFile).not.toHaveBeenCalled()
  expect(error).toHaveBeenCalledWith('Capture tool: Error: Render frame was disposed before WebFrameMain could be accessed')
  expect(exit).toHaveBeenCalledWith(1)
})

const measuringUsage = '(--out file.png | --measure-cpu seconds [--pause-animation name] [--offscreen])'

async function refusedUsage(flags: string[]) {
  const error = vi.fn()
  const exit = vi.fn()
  const whenReady = vi.fn()
  runInNewContext(await readFile(new URL('../scripts/shot.cjs', import.meta.url), 'utf8'), {
    require: (name: string) => ({
      electron: { app: { exit, whenReady } },
      './shot-views.cjs': registry,
    })[name] ?? require(name),
    process: { argv: ['electron', 'shot.cjs', '--size', '1280x800', '--view', 'board', ...flags] },
    console: { error },
  })
  expect(exit).toHaveBeenCalledWith(1)
  expect(whenReady).not.toHaveBeenCalled()
  return error.mock.calls[0]?.[0]
}

it.each([undefined, 'NaN', '0', '-1', '3601'])('rejects invalid CPU durations (%s) and prints usage', async duration => {
  expect(await refusedUsage(['--measure-cpu', ...(duration === undefined ? [] : [duration])])).toContain(measuringUsage)
})

it.each([
  ['without a measurement', ['--out', 'fixture.png', '--pause-animation', 'card-working']],
  ['without a name', ['--measure-cpu', '10', '--pause-animation']],
  ['with another option as its name', ['--measure-cpu', '10', '--pause-animation', '--offscreen']],
])('rejects pausing an animation %s and prints usage', async (_case, flags) => {
  expect(await refusedUsage(flags)).toContain(measuringUsage)
})

it('refuses an unknown view and lists every discovered view', async () => {
  const error = vi.fn()
  const exit = vi.fn()
  const whenReady = vi.fn()
  runInNewContext(await readFile(new URL('../scripts/shot.cjs', import.meta.url), 'utf8'), {
    require: (name: string) => ({
      electron: { app: { exit, whenReady } },
      './shot-views.cjs': registry,
    })[name] ?? require(name),
    process: { argv: ['electron', 'shot.cjs', '--view', 'unknown-view', '--size', '1280x800', '--out', 'fixture.png'] },
    console: { error },
  })
  const views = error.mock.calls[0]?.[0].match(/--view (\S+)/)?.[1].split('|')
  expect(views).toEqual([...discoverViews().keys()])
  expect(exit).toHaveBeenCalledWith(1)
  expect(whenReady).not.toHaveBeenCalled()
})
