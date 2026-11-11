import { mkdtemp, mkdir, readFile, writeFile, rm, chmod } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runInNewContext } from 'node:vm'
import { AutoUpdate, runUpdateCommand, updateEnvironment, recoveryScript } from '../src/main/core/auto-update'

const folders: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true })))
})

async function setup(lockChanged = false) {
  const root = await mkdtemp(join(tmpdir(), 'perkos-updater-test-'))
  folders.push(root)
  const git = (...args: string[]) => runUpdateCommand(root, 'git', args)
  await git('init', '-b', 'main')
  await git('config', 'user.email', 'test@example.com')
  await git('config', 'user.name', 'Test')
  await writeFile(join(root, '.gitignore'), 'out/\nnode_modules/\n')
  await writeFile(join(root, 'package-lock.json'), 'old lock')
  await git('add', '.')
  await git('commit', '-m', 'old')
  const old = await git('rev-parse', 'HEAD')
  await writeFile(join(root, 'source'), 'new')
  if (lockChanged) await writeFile(join(root, 'package-lock.json'), 'new lock')
  await git('add', '.')
  await git('commit', '-m', 'new')
  const target = await git('rev-parse', 'HEAD')
  const origin = join(root, 'origin.git')
  await runUpdateCommand(root, 'git', ['clone', '--bare', root, origin])
  await git('reset', '--hard', old)
  await git('remote', 'add', 'origin', origin)
  // The remote is inside the fixture so exclude it from checkout cleanliness.
  await writeFile(join(root, '.git/info/exclude'), 'origin.git/\n')
  await mkdir(join(root, 'out'))
  await writeFile(join(root, 'out/version'), 'old')
  await mkdir(join(root, 'node_modules'))
  let busy = false
  let failBuild = false
  const relaunch = vi.fn()
  const run = vi.fn(async (cwd: string, command: string, args: string[]) => {
    if (command === 'git') return runUpdateCommand(cwd, command, args)
    if (args[0] === 'install') await mkdir(join(cwd, 'node_modules'))
    if (args[0] === 'run') {
      if (failBuild) throw new Error('compiler failed\nlast build line')
      await mkdir(join(cwd, 'out'))
      await writeFile(join(cwd, 'out/version'), 'new')
    }
    return ''
  })
  const log = vi.fn()
  const updater = new AutoUpdate({ port: 4317, recoveryLog: join(root, 'recovery.log'), root, version: old.slice(0, 7), enabled: true, busy: () => busy, relaunch, changed: vi.fn(), run, log })
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_001)
  return { root, old, target, git, updater, run, relaunch, log, busy: () => { busy = true }, fail: () => { failBuild = true } }
}

describe('idle source updates', () => {
  it('skips running tasks, dirty checkouts, and branches other than main', async () => {
    const f = await setup()
    await writeFile(join(f.root, 'dirty'), 'work')
    await f.updater.check()
    expect(f.run.mock.calls.some(([, command, args]) => command === 'git' && args[0] === 'fetch')).toBe(false)
    await rm(join(f.root, 'dirty'))
    await f.git('checkout', '-b', 'task')
    await f.updater.check()
    await f.git('checkout', 'main')
    f.busy()
    f.run.mockClear()
    await f.updater.check()
    expect(f.run).not.toHaveBeenCalled()
    expect(f.relaunch).not.toHaveBeenCalled()
  })
  it('keeps the old checkout and running version when build fails and shows the step and log', async () => {
    const f = await setup(true)
    f.fail()
    await f.updater.check()
    expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)
    expect(await readFile(join(f.root, 'out/version'), 'utf8')).toBe('old')
    expect(f.updater.status.version).toBe(f.old.slice(0, 7))
    expect(f.updater.status.updateError).toContain(`Update to ${f.target.slice(0, 7)} failed at npm run build`)
    expect(f.updater.status.updateError).toContain('last build line')
    expect(f.relaunch).not.toHaveBeenCalled()
  })
  it.each([false, true])('activates a successful build once, installing only for lock changes (%s)', async changed => {
    const f = await setup(changed)
    await Promise.all([f.updater.check(), f.updater.check()])
    await f.updater.check()
    expect(await f.git('rev-parse', 'HEAD')).toBe(f.target)
    expect(await readFile(join(f.root, 'out/version'), 'utf8')).toBe('new')
    expect(f.run.mock.calls.filter(([, command, args]) => command === 'npm' && args[0] === 'install')).toHaveLength(changed ? 1 : 0)
    expect(f.relaunch).toHaveBeenCalledOnce()
  })
  it('is off by default and waits two minutes after startup', async () => {
    const f = await setup()
    vi.mocked(Date.now).mockRestore()
    await f.updater.check()
    expect(f.run).not.toHaveBeenCalled()
    f.updater.status.keepLatest = false
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_000)
    await f.updater.check()
    expect(f.run).not.toHaveBeenCalled()
  })
})

it('cleans inherited npm configuration case insensitively', () => {
  vi.stubEnv('npm_config_ignore_scripts', 'true')
  vi.stubEnv('NPM_CONFIG_OMIT', 'dev')
  vi.stubEnv('npm_execpath', '/old/npm')
  expect(Object.keys(updateEnvironment()).some(key => /^npm_/i.test(key))).toBe(false)
  vi.unstubAllEnvs()
})

it('rejects skipped install scripts before activation', async () => {
  const f = await setup(true)
  const original = f.run.getMockImplementation()!
  f.run.mockImplementation(async (cwd, command, args) => args[0] === 'install'
    ? 'npm warn install-scripts electron scripts were skipped'
    : original(cwd, command, args))
  await f.updater.check()
  expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)
  expect(f.log).toHaveBeenCalledWith('update.step_failed', expect.objectContaining({ step: 'npm install' }))
  expect(f.relaunch).not.toHaveBeenCalled()
})

it.each(['path.txt missing', 'Electron binary missing', 'node-pty cannot load', 'koffi cannot load'])('keeps current build when validation fails: %s', async reason => {
  const f = await setup(true)
  const original = f.run.getMockImplementation()!
  f.run.mockImplementation(async (cwd, command, args) => {
    if (command === 'node' && args[1]?.includes("require('koffi')")) throw new Error(reason)
    return original(cwd, command, args)
  })
  await f.updater.check()
  expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)
  expect(await readFile(join(f.root, 'out/version'), 'utf8')).toBe('old')
  expect(f.log).toHaveBeenCalledWith('update.step_failed', { step: 'verify dependencies', reason: 'Error: ' + reason })
})

it.each([[true, false], [false, false], [false, true]])('watchdog recovery: healthy=%s, locked=%s', async (healthy, locked) => {
  let time = 0
  const run = vi.fn()
  const fs = { readFile: locked ? vi.fn().mockResolvedValue('456') : vi.fn().mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' })), access: vi.fn(), rm: vi.fn(), rename: vi.fn(), appendFile: vi.fn() }
  const child = { unref: vi.fn() }
  const script = recoveryScript({ root: '/app', temporary: '/backup', before: 'old', port: 4317, logFile: '/data/recovery.log', parent: 123, folders: ['node_modules', 'out'] })
  await runInNewContext(script, {
    require: (name: string) => name === 'node:fs/promises' ? fs : name === 'node:path' ? { join, dirname } : { execFileSync: run, spawn: run.mockReturnValue(child) },
    process: { kill: (pid: number) => { if (locked && pid === 456) return; throw Object.assign(Error('exited'), { code: 'ESRCH' }) } },
    Date: { now: () => time },
    setTimeout: (resolve: () => void, ms: number) => { time += ms; resolve() },
    fetch: async () => { if (!healthy) throw Error('offline') },
    AbortSignal, console,
  })
  if (locked) expect(run).not.toHaveBeenCalled()
  expect(fs.rename).toHaveBeenCalledTimes(healthy || locked ? 0 : 2)
  if (!healthy && !locked) {
    expect(time).toBeGreaterThanOrEqual(90000)
    expect(run).toHaveBeenCalledWith('git', ['reset', '--hard', 'old'], { cwd: '/app' })
    expect(run).toHaveBeenCalledWith('npm', ['run', 'start'], expect.objectContaining({ detached: true }))
    expect(fs.appendFile).toHaveBeenCalledWith('/data/recovery.log', expect.stringContaining('update.step_failed'))
  }
})

it('restores the old build if the relaunch callback fails', async () => {
  const f = await setup(true)
  f.relaunch.mockImplementation(() => { throw new Error('launcher failed') })
  await f.updater.check()
  expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)
  expect(await readFile(join(f.root, 'out/version'), 'utf8')).toBe('old')
  expect(f.updater.updating).toBe(false)
  expect(f.updater.status.updateError).toContain('launcher failed')
})

it('rejects npm stderr warnings even when install exits successfully', async () => {
  const bin = await mkdtemp(join(tmpdir(), 'perkos-fake-npm-'))
  folders.push(bin)
  await writeFile(join(bin, 'npm'), '#!/bin/sh\n[ -z "$npm_config_ignore_scripts" ] || exit 2\necho "npm warn install-scripts electron was blocked" >&2\n')
  await chmod(join(bin, 'npm'), 0o755)
  vi.stubEnv('PATH', bin + ':' + process.env.PATH)
  vi.stubEnv('npm_config_ignore_scripts', 'true')
  try {
    await expect(runUpdateCommand(bin, 'npm', ['install'])).rejects.toThrow('Install scripts were skipped')
  } finally { vi.unstubAllEnvs() }
})
