import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const registry = require('../scripts/shot-views.cjs')
const { discoverViews } = registry as { discoverViews: (folder?: string) => Map<string, { name: string; component: string }> }

async function launchShot(args: string[], buildError?: Error) {
  const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter() })
  const spawn = vi.fn(() => child)
  const rmSync = vi.fn()
  const sampleBeforeLaunch = vi.fn(async () => ({ hostBusyCpuPercent: 6, cpuComparable: true }))
  const stderr = { write: vi.fn() }
  const process = { argv: ['node', 'shot-launch.cjs', ...args], env: {}, platform: 'darwin', stderr, exitCode: 0 }
  const console = { log: vi.fn(), error: vi.fn() }
  const modules = {
    'node:child_process': { spawn },
    'node:fs': {
      accessSync: vi.fn(() => { if (buildError) throw buildError }),
      constants: { R_OK: 4 },
      mkdtempSync: vi.fn(() => '/tmp/perkos-shot-fixture'),
      rmSync,
    },
    './shot-views.cjs': registry,
    './shot-window-load.cjs': { sampleBeforeLaunch },
    electron: '/electron',
  }
  await runInNewContext(await readFile(new URL('../scripts/shot-launch.cjs', import.meta.url), 'utf8'), {
    require: (name: keyof typeof modules) => modules[name] ?? require(name),
    __dirname: '/scripts',
    process,
    console,
  })
  return { child, spawn, rmSync, sampleBeforeLaunch, process, console, stderr }
}

it('lists every registered view without starting Electron or requiring a build', async () => {
  const missing = Object.assign(new Error('missing'), { code: 'ENOENT' })
  const listed = await launchShot(['--list'], missing)
  expect(listed.console.log.mock.calls).toEqual([[[...discoverViews().keys()].join('\n')]])
  expect(listed.process.exitCode).toBe(0)
  expect(listed.spawn).not.toHaveBeenCalled()
  const usage = await launchShot([], missing)
  expect(usage.console.error).toHaveBeenCalledWith(expect.stringContaining([...discoverViews().keys()].join('|')))
  expect(usage.process.exitCode).toBe(1)
  expect(usage.spawn).not.toHaveBeenCalled()
})

const captureArgs = ['--size', '1280x800', '--view', 'board', '--out', 'fixture.png']

it('reports a missing renderer build before starting Electron', async () => {
  const shot = await launchShot(captureArgs, Object.assign(new Error('missing'), { code: 'ENOENT' }))
  expect(shot.spawn).not.toHaveBeenCalled()
  expect(shot.process.exitCode).toBe(1)
  expect(shot.console.error.mock.calls).toEqual([['Capture tool: Renderer build missing (out/renderer/index.html). Run npm run build first.']])
})

it('reports an Electron abort once and removes the temporary profile', async () => {
  const shot = await launchShot(captureArgs)
  expect(shot.spawn).toHaveBeenCalledWith('/electron', [join('/scripts', 'shot.cjs'), ...captureArgs], expect.any(Object))
  shot.child.stderr.emit('data', Buffer.from('Native crash output\n'))
  shot.child.emit('close', null, 'SIGABRT')
  expect(shot.process.exitCode).toBe(1)
  expect(shot.console.error.mock.calls).toEqual([['Capture tool: Electron terminated by SIGABRT. Run the capture in an unrestricted desktop session.']])
  expect(shot.stderr.write).not.toHaveBeenCalled()
  expect(shot.rmSync).toHaveBeenCalledWith('/tmp/perkos-shot-fixture', expect.any(Object))
})

it('samples the host before the window comparison launches Electron', async () => {
  const args = ['--size', '1280x800', '--view', 'board', '--out', 'fixture.json',
    '--measure-window', '10', '--sample-macos-gpu', '--contended', 'another workload']
  const shot = await launchShot(args)
  expect(shot.sampleBeforeLaunch).toHaveBeenCalledExactlyOnceWith({ seconds: 10, contention: 'another workload', sampleMacosGpu: true })
  expect(shot.sampleBeforeLaunch.mock.invocationCallOrder[0]).toBeLessThan(shot.spawn.mock.invocationCallOrder[0]!)
  expect(shot.spawn).toHaveBeenCalledWith('/electron', [join('/scripts', 'shot.cjs'), ...args], expect.objectContaining({
    env: expect.objectContaining({ PERKOS_SHOT_BEFORE_LAUNCH: '{"hostBusyCpuPercent":6,"cpuComparable":true}' }),
  }))
})

it('preserves capture diagnostics when Electron exits normally', async () => {
  const shot = await launchShot(captureArgs)
  const diagnostic = Buffer.from('Capture check: fixture failed\n')
  shot.child.stderr.emit('data', diagnostic)
  shot.child.emit('close', 1, null)
  expect(shot.stderr.write.mock.calls).toEqual([[diagnostic]])
  expect(shot.process.exitCode).toBe(1)
  expect(shot.console.error).not.toHaveBeenCalled()
})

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

const measuringUsage = '--measure-cpu seconds [--pause-animation name] [--offscreen]'
const comparingUsage = '--measure-window seconds --out report.json [--contended reason] [--sample-macos-gpu]'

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

it('rejects a window comparison above its duration limit and prints the supported options', async () => {
  const usage = await refusedUsage(['--measure-window', '121', '--out', 'sample.json'])
  expect(usage).toContain(measuringUsage)
  expect(usage).toContain(comparingUsage)
})

it.each([['--out', 'fixture.png'], ['--measure-cpu', '10']])('rejects GPU sampling outside a window comparison (%s)', async (mode, value) => {
  expect(await refusedUsage([mode, value, '--sample-macos-gpu'])).toContain(comparingUsage)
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
