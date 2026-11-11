import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AutoUpdate, runUpdateCommand } from '../src/main/core/auto-update'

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
  const updater = new AutoUpdate({ root, version: old.slice(0, 7), enabled: true, busy: () => busy, relaunch, changed: vi.fn(), run })
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_001)
  return { root, old, target, git, updater, run, relaunch, busy: () => { busy = true }, fail: () => { failBuild = true } }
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
