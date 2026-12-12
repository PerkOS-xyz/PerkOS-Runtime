import { existsSync, realpathSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { access, mkdtemp, mkdir, readFile, writeFile, rm, chmod, cp } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { runInNewContext } from 'node:vm'
import { AutoUpdate, runUpdateCommand, settleMs, updateEnabled, updateEnvironment, recordUpdateLaunch, recordUpdateReady, recoveryScript, VERIFIED_MAIN_MERGE, verifiedMergeTree, verifyUpdateTag } from '../src/main/core/auto-update'
import { disks as diskProbe, releaseWorkFolderTemp, useWorkFolderTemp } from '../src/main/core/run-temp'
import { WorkFolder } from '../src/main/core/work-folder'
import { CheckLine, checkLine } from '../src/main/core/check-line'
import { Work } from '../src/main/core/work'
import type { Project, Task } from '../src/shared/contract'
import { SparkyDrafts } from '../src/main/sparky-drafts'
import { acquireInstanceLock } from '../src/main/instance-lock'
import type { DatabaseBackup } from '../src/main/core/update-backup'

it('defaults to keeping the local merger updated only when no choice was saved', () => {
  const project = { merger: { nodeId: 'merger', agentId: 'agent', name: 'Merger' } }
  expect(updateEnabled(undefined, 'merger', [{}, project])).toBe(true)
  expect(updateEnabled(undefined, 'builder', [project])).toBe(false)
  expect(updateEnabled(undefined, 'merger', [{}])).toBe(false)
  expect(updateEnabled(false, 'merger', [project])).toBe(false)
  expect(updateEnabled(true, 'builder', [project])).toBe(true)
})

// Real Git subprocesses and repository copies need scheduling headroom on busy
// check hosts, including during fixture setup and cleanup.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const folders: string[] = []
const realNow = Date.now
beforeEach(() => {
  expect(Date.now).toBe(realNow)
  expect(vi.isFakeTimers()).toBe(false)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  expect(Date.now).toBe(realNow)
  await Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true })))
})

async function repository(lockChanged: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'perkos-updater-test-'))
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
  return { root, old, target }
}

const repositories = new Map<boolean, Awaited<ReturnType<typeof repository>>>()
beforeAll(async () => {
  // Prepare immutable origins once, avoiding 15 setup commands per test.
  // Each test still exercises real Git in its own private checkout.
  for (const changed of [false, true]) repositories.set(changed, await repository(changed))
})
afterAll(async () => {
  await Promise.all([...repositories.values()].map(({ root }) => rm(root, { recursive: true, force: true })))
})

type UpdateOptions = ConstructorParameters<typeof AutoUpdate>[0]
type UpdateTiming = Pick<UpdateOptions, 'batchMinutes' | 'settleMs' | 'maxDelayMs' | 'drainMs' | 'retryMs' | 'updateWhenIdle' | 'canTakeGap' | 'checkingMerges' | 'freeBuilders'>

async function setup(lockChanged = false, computerBusy?: () => boolean, timingOrBackup: UpdateTiming | ((commit: string) => DatabaseBackup) = { settleMs: 0 }, options: Pick<UpdateOptions, 'sparkyInUse' | 'confirmSparkyRestart' | 'verifiedTree' | 'confirmCommit'> = {}) {
  const timing = typeof timingOrBackup === "function" ? { settleMs: 0 } : timingOrBackup
  const backupDatabase = typeof timingOrBackup === "function" ? timingOrBackup : undefined
  const source = repositories.get(lockChanged)!
  const root = await mkdtemp(join(tmpdir(), 'perkos-updater-test-'))
  folders.push(root)
  await cp(source.root, root, { recursive: true })
  // origin points to the immutable template's bare repo; local state is private.
  const { old, target } = source
  const git = (...args: string[]) => runUpdateCommand(root, 'git', args)
  let busy = false
  let failBuild = false
  const relaunch = vi.fn()
  const run = vi.fn(async (cwd: string, command: string, args: string[]) => {
    if (command === 'git') return runUpdateCommand(cwd, command, args)
    if (command === 'npm' && (args[0] === 'install' || args[0] === 'ci')) await mkdir(join(cwd, 'node_modules'))
    if (args[0] === 'run') {
      if (failBuild) throw new Error('compiler failed\nlast build line')
      await mkdir(join(cwd, 'out'))
      await writeFile(join(cwd, 'out/version'), 'new')
    }
    return ''
  })
  const log = vi.fn()
  const tree = await git('rev-parse', target + '^{tree}')
  const restart = (override: Partial<UpdateOptions> = {}) => new AutoUpdate({ verifyRelease: async () => undefined, batchMinutes: 0, updateWhenIdle: true, ...timing, verifiedTree: () => tree, ...options, port: 4317, recoveryLog: join(root, '.git', 'recovery.log'), root, version: old.slice(0, 7), enabled: true, busy: () => computerBusy?.() ?? busy, relaunch, changed: vi.fn(), run, log, backupDatabase, ...override })
  const updater = restart()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_001)
  return { root, old, target, git, updater, restart, run, relaunch, log, busy: () => { busy = true }, idle: () => { busy = false }, fail: () => { failBuild = true } }
}

async function advanceMain(f: Awaited<ReturnType<typeof setup>>) {
  // The template origin is shared by the other updater tests.
  await f.git('remote', 'set-url', 'origin', join(f.root, 'origin.git'))
  await f.git('checkout', '--detach', f.target)
  await f.git('commit', '--allow-empty', '-m', 'A later commit with the same tree')
  const newer = await f.git('rev-parse', 'HEAD')
  await f.git('push', 'origin', 'HEAD:main')
  await f.git('checkout', 'main')
  return newer
}

async function moveMainBetweenFetchAndAdvertisement(f: Awaited<ReturnType<typeof setup>>, moves: 1 | 2) {
  const origin = join(f.root, 'origin.git')
  await f.git('remote', 'set-url', 'origin', origin)
  // A separate writer changes the origin without moving the updater's fetched ref.
  const writer = join(f.root, '.git', 'remote-writer')
  await f.git('clone', origin, writer)
  const writeGit = (...args: string[]) => runUpdateCommand(writer, 'git', args)
  await writeGit('config', 'user.email', 'test@example.com')
  await writeGit('config', 'user.name', 'Test')
  let main = f.target
  const fetched: string[] = []
  const advertised: string[] = []
  const run = f.run.getMockImplementation()!
  f.run.mockImplementation(async (cwd, command, args) => {
    if (command === 'git' && args[0] === 'ls-remote') {
      if (advertised.length < moves) {
        await writeGit('commit', '--allow-empty', '-m', 'A later commit with the same tree')
        await writeGit('push', 'origin', 'main')
        main = await writeGit('rev-parse', 'HEAD')
      }
      advertised.push(main)
    }
    const result = await run(cwd, command, args)
    if (command === 'git' && args[0] === 'rev-parse' && args[1] === 'refs/remotes/origin/main') fetched.push(result)
    return result
  })
  return { fetched, advertised }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

it('retries a moving main and approves and verifies only the matching commit before installing', async () => {
  const f = await setup(true)
  const { fetched, advertised } = await moveMainBetweenFetchAndAdvertisement(f, 1)
  const asked = deferred<string>()
  const approve = deferred<boolean>()
  const verifying = deferred<string>()
  const trusted = deferred<void>()
  const confirmCommit = vi.fn((commit: string) => {
    asked.resolve(commit)
    return approve.promise
  })
  const verifyRelease = vi.fn((commit: string) => {
    verifying.resolve(commit)
    return trusted.promise
  })
  const updater = f.restart({ verifiedTree: undefined, confirmCommit, verifyRelease })

  const update = updater.updateNow()
  try {
    const commit = await Promise.race([asked.promise, update.then(() => undefined)])
    expect(commit).toEqual(expect.stringMatching(/^[a-f0-9]{40}$/))
    expect(commit).not.toBe(f.target)
    expect(fetched).toEqual([f.target, commit])
    expect(advertised).toEqual([commit, commit])
    expect(f.run.mock.calls.filter(([, command, args]) => command === 'git' && args[0] === 'fetch')).toHaveLength(2)
    expect(confirmCommit).toHaveBeenCalledExactlyOnceWith(commit)
    expect(verifyRelease).not.toHaveBeenCalled()
    expect(f.run.mock.calls.some(([, command]) => command === 'npm')).toBe(false)
    expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)
    expect(await readFile(join(f.root, 'out/version'), 'utf8')).toBe('old')

    approve.resolve(true)
    expect(await Promise.race([verifying.promise, update.then(() => undefined)])).toBe(commit)
    expect(f.run.mock.calls.some(([, command]) => command === 'npm')).toBe(false)
    trusted.resolve()
    await update

    expect(verifyRelease).toHaveBeenCalledExactlyOnceWith(commit)
    expect(f.run).toHaveBeenCalledWith(expect.any(String), 'npm', ['install'])
    expect(f.relaunch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: commit }))
    expect(await f.git('rev-parse', 'HEAD')).toBe(commit)
  } finally {
    approve.resolve(false)
    trusted.resolve()
    await update
  }
})

it('stops after one retry if main keeps moving before approval or installation', async () => {
  const f = await setup(true)
  const { fetched, advertised } = await moveMainBetweenFetchAndAdvertisement(f, 2)
  const confirmCommit = vi.fn(async () => true)
  const verifyRelease = vi.fn(async () => undefined)
  const updater = f.restart({ verifiedTree: undefined, confirmCommit, verifyRelease })

  await updater.updateNow()
  expect(f.run.mock.calls.filter(([, command, args]) => command === 'git' && args[0] === 'fetch')).toHaveLength(2)
  expect(fetched).toEqual([f.target, advertised[0]])
  expect(advertised).toHaveLength(2)
  expect(advertised[1]).not.toBe(advertised[0])
  expect(updater.status.updateError).toContain('Origin main changed during fetch or was not fetched.')
  expect(confirmCommit).not.toHaveBeenCalled()
  expect(verifyRelease).not.toHaveBeenCalled()
  expect(f.run.mock.calls.some(([, command, args]) => command === 'npm' || (command === 'git' && args[0] === 'worktree'))).toBe(false)
  expect(f.relaunch).not.toHaveBeenCalled()
  expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)
  expect(await readFile(join(f.root, 'out/version'), 'utf8')).toBe('old')
})

it('discards an already prepared update when main moves and the retry fails to fetch', async () => {
  const f = await setup(true)
  const updater = f.restart({ updateWhenIdle: undefined })
  await updater.check(true)
  await vi.waitFor(() => expect(updater.status.updateWaitReason).toBe('ready'))
  const checkout = f.run.mock.calls.find(([, command, args]) => command === 'npm' && args[0] === 'run')?.[0]
  expect(checkout).toBeDefined()
  const stagedBuild = join(dirname(checkout!), 'prepared-out', 'version')
  expect(await readFile(stagedBuild, 'utf8')).toBe('new')

  const { fetched, advertised } = await moveMainBetweenFetchAndAdvertisement(f, 1)
  const run = f.run.getMockImplementation()!
  let fetches = 0
  f.run.mockClear()
  f.run.mockImplementation(async (cwd, command, args) => {
    if (command === 'git' && args[0] === 'fetch' && ++fetches === 2) throw new Error('retry offline')
    return run(cwd, command, args)
  })

  await updater.check(true, true)
  expect(fetches).toBe(2)
  expect(fetched).toEqual([f.target])
  expect(advertised).toHaveLength(1)
  expect(advertised[0]).not.toBe(f.target)
  expect(updater.status.updateError).toContain('retry offline')
  expect(existsSync(stagedBuild)).toBe(false)

  await updater.applyOnQuit()
  expect(f.run.mock.calls.some(([, command, args]) => command === 'npm' || (command === 'git' && args[0] === 'merge'))).toBe(false)
  expect(f.relaunch).not.toHaveBeenCalled()
  expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)
  expect(await readFile(join(f.root, 'out/version'), 'utf8')).toBe('old')
})

it.each(['trusted', 'unsigned', 'untrusted', 'wrong commit', 'no tag', 'no signers file'] as const)(
  'runs the update build only after verifying the release tag (%s)', async scenario => {
    const f = await setup(true)
    await f.git('remote', 'set-url', 'origin', join(f.root, 'origin.git'))
    const key = join(f.root, '.git', 'release-key')
    const signers = join(f.root, '.git', 'release-signers')
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key])
    if (scenario !== 'no signers file') {
      const publicKey = await readFile(key + '.pub', 'utf8')
      const line = scenario === 'untrusted' ? '' : `runtime-release namespaces="git" ${publicKey}`
      await writeFile(signers, line)
    }
    if (scenario !== 'no tag') {
      const name = 'runtime-release-' + f.target
      const commit = scenario === 'wrong commit' ? f.old : f.target
      const mode = scenario === 'unsigned' ? '-a' : '-s'
      await f.git('-c', 'gpg.format=ssh', '-c', 'user.signingkey=' + key, 'tag', mode, '-m', 'Release', name, commit)
      await f.git('push', 'origin', 'refs/tags/' + name)
      await f.git('tag', '-d', name)
    }
    const updater = f.restart({ verifyRelease: commit => verifyUpdateTag(f.root, commit, signers) })
    await updater.check(true)
    const installed = f.run.mock.calls.some(([, command, args]) => command === 'npm' && args[0] === 'install')
    expect(installed).toBe(scenario === 'trusted')
    if (scenario === 'trusted') expect(f.relaunch).toHaveBeenCalledOnce()
    else expect(updater.status.updateError).toMatch(/verify release signature/)
  },
)

it.each(['verified', 'wrong tree', 'later commit', 'wrong author'] as const)('requires exact merge evidence before running update scripts (%s)', async scenario => {
  const f = await setup(true)
  const tree = await f.git('rev-parse', f.target + '^{tree}')
  const recordedTree = scenario === 'wrong tree' ? await f.git('rev-parse', f.old + '^{tree}') : tree
  const author = scenario === 'wrong author' ? 'builder' : 'merger'
  const evidence = { repository: 'test/runtime', commit: f.target, tree: recordedTree }
  const authored = vi.fn((_scope: string, _entity: string, id: string, writer: string) => id === f.target && writer === author ? { evidence } : {})
  const ctx = {
    nodes: { self: () => ({ id: 'local' }) },
    projects: { list: () => [{ id: 'runtime', merger: { nodeId: 'merger' } }],
      folderOrigin: () => createHash('sha256').update('github.com/test/runtime').digest('hex') },
    oplog: { authored },
  } as unknown as Parameters<typeof verifiedMergeTree>[0]
  const newer = scenario === 'later commit' ? await advanceMain(f) : f.target
  const confirmCommit = vi.fn().mockResolvedValue(false)
  const updater = f.restart({ verifiedTree: commit => verifiedMergeTree(ctx, 'git@github.com:Test/Runtime.git', commit, id => id === 'merger'), confirmCommit })

  await updater.check(true)
  expect(authored).toHaveBeenCalledWith('project:runtime', VERIFIED_MAIN_MERGE, newer, 'merger')
  expect(confirmCommit).not.toHaveBeenCalled()
  if (scenario === 'verified') {
    expect(await f.git('rev-parse', 'HEAD')).toBe(f.target)
    expect(f.run).toHaveBeenCalledWith(expect.any(String), 'npm', ['install'])
    expect(f.relaunch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: f.target }))
  } else {
    expect(await updater.requestUpdate()).toBe('unavailable')
    expect(await updater.requestIdleUpdate()).toEqual({ answer: 'unavailable' })
    expect(confirmCommit).not.toHaveBeenCalled()
    await updater.applyOnQuit()
    expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)
    expect(f.run.mock.calls.some(([, command]) => command === 'npm')).toBe(false)
    expect(f.relaunch).not.toHaveBeenCalled()
  }
})

it.each([false, true])('uses a window approval for the exact commit of a legacy merge (main advances: %s)', async advances => {
  const f = await setup(true)
  const confirmCommit = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false)
  const updater = f.restart({ verifiedTree: undefined, confirmCommit })
  f.busy()
  await updater.check(true)
  expect(updater.updating).toBe(false)
  expect(confirmCommit).not.toHaveBeenCalled()
  await updater.updateNow()
  expect(confirmCommit).toHaveBeenCalledExactlyOnceWith(f.target)
  expect(f.relaunch).not.toHaveBeenCalled()

  const latest = advances ? await advanceMain(f) : f.target
  f.idle()
  await updater.check(true, true)
  expect(await f.git('rev-parse', 'HEAD')).toBe(advances ? f.old : f.target)
  if (advances) {
    await updater.updateNow()
    expect(confirmCommit.mock.calls).toEqual([[f.target], [latest]])
    expect(f.run.mock.calls.some(([, command]) => command === 'npm')).toBe(false)
    expect(f.relaunch).not.toHaveBeenCalled()
  } else expect(f.relaunch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: f.target }))
})

it.each([false, true])('queues only the selected release and waits for work to finish (main advances: %s)', async advances => {
  const f = await setup()
  const repo = 'test/runtime'
  const run = f.run.getMockImplementation()!
  f.run.mockImplementation((cwd, command, args) => command === 'git' && args.join(' ') === 'remote get-url origin'
    ? Promise.resolve('https://github.com/' + repo + '.git') : run(cwd, command, args))
  const confirmCommit = vi.fn()
  const updater = f.restart({ releaseRepository: repo, verifiedTree: undefined, confirmCommit, updateWhenIdle: false })
  f.busy()
  await updater.check(true)
  const requested = { repository: repo, commit: f.target }
  expect(updater.status.updateRelease).toEqual(requested)
  expect(updater.status.updateWaitReason).toBe('approval')
  expect(await updater.requestUpdate({ ...requested, repository: 'other/runtime' })).toBe('unavailable')
  expect(await updater.requestUpdate(requested)).toBe('after-runs')
  await updater.check(true)
  expect(f.relaunch).not.toHaveBeenCalled()
  expect(confirmCommit).not.toHaveBeenCalled()
  const latest = advances ? await advanceMain(f) : f.target
  f.idle()
  await updater.check(true, true)
  expect(await f.git('rev-parse', 'HEAD')).toBe(advances ? f.old : f.target)
  if (advances) {
    expect(f.relaunch).not.toHaveBeenCalled()
    expect(updater.status.updateRelease).toEqual({ repository: repo, commit: latest })
    expect(updater.status.updateWaitReason).toBe('approval')
    expect(await updater.requestUpdate(requested)).toBe('unavailable')
  } else expect(f.relaunch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: f.target }))
})

it('does not restart a selected computer while Sparky still has work', async () => {
  let sparkyActive = true
  const f = await setup()
  const release = { repository: 'test/runtime', commit: f.target }
  const run = f.run.getMockImplementation()!
  f.run.mockImplementation((cwd, command, args) => command === 'git' && args.join(' ') === 'remote get-url origin'
    ? Promise.resolve('https://github.com/' + release.repository) : run(cwd, command, args))
  const updater = f.restart({ releaseRepository: release.repository, verifiedTree: undefined, sparkyInUse: () => sparkyActive })
  await updater.check(true)
  expect(await updater.requestUpdate(release)).toBe('after-runs')
  await updater.check(true)
  vi.mocked(Date.now).mockReturnValue(Date.now() + 4 * 60_000)
  await updater.check(true, true)
  expect(f.relaunch).not.toHaveBeenCalled()
  sparkyActive = false
  await updater.check(true, true)
  expect(f.relaunch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: release.commit }))
})

it('checks the build checkout still holds the selected commit before running scripts', async () => {
  const f = await setup(true)
  const run = f.run.getMockImplementation()!
  f.run.mockImplementation((cwd, command, args) => command === 'git' && cwd !== f.root && args.join(' ') === 'rev-parse HEAD'
    ? Promise.resolve(f.old) : run(cwd, command, args))

  await f.updater.check(true)
  expect(f.updater.status.updateError).toContain('The update checkout does not contain the selected commit.')
  expect(f.run.mock.calls.some(([, command]) => command === 'npm')).toBe(false)
  expect(f.relaunch).not.toHaveBeenCalled()
})

it('waits for saved Sparky drafts and an active answer to both clear', async () => {
  let answering = true
  let drafts: SparkyDrafts
  const f = await setup(false, undefined, { settleMs: 0 }, { sparkyInUse: () => drafts.hasText || answering })
  const file = join(f.root, '.git', 'sparky-drafts.json')
  drafts = new SparkyDrafts(file)
  drafts.write('home', 'An unsent question')
  drafts.write('project:coffee', '  Project notes\n')
  drafts = new SparkyDrafts(file)
  expect(drafts.read('home')).toBe('An unsent question')
  expect(drafts.read('project:coffee')).toBe('  Project notes\n')

  await f.updater.check(true)
  answering = false
  await f.updater.check(true)
  expect(f.relaunch).not.toHaveBeenCalled()

  drafts.write('home', '')
  await f.updater.check(true)
  expect(f.relaunch).not.toHaveBeenCalled()
  drafts.write('project:coffee', '')
  expect(new SparkyDrafts(file).hasText).toBe(false)
  answering = true
  await f.updater.check(true)
  expect(f.relaunch).not.toHaveBeenCalled()

  answering = false
  await f.updater.check(true)
  expect(f.relaunch).toHaveBeenCalledOnce()
})

it('relaunches after at most three minutes of waiting for Sparky', async () => {
  const f = await setup(false, undefined, { settleMs }, { sparkyInUse: () => true })
  await f.updater.check(true)
  expect(f.updater.status.updateWaitReason).toBe('settling')

  advanceClock(settleMs)
  await f.updater.check(true)
  expect(f.updater.status.updateWaitReason).toBe('sparky')

  advanceClock(3 * 60_000 - 1)
  await f.updater.check(true)
  expect(f.updater.status.updateWaitReason).toBe('sparky')
  expect(f.relaunch).not.toHaveBeenCalled()

  advanceClock(1)
  await f.updater.check(true)
  expect(f.updater.status.updateWaitReason).toBe('installing')
  expect(f.relaunch).toHaveBeenCalledOnce()
})

it('starts a waiting update immediately after the person confirms Update now', async () => {
  const confirmSparkyRestart = vi.fn().mockResolvedValue(true)
  const f = await setup(false, undefined, { settleMs: 0 }, { sparkyInUse: () => true, confirmSparkyRestart })
  await f.updater.check(true)
  expect(f.updater.status.updateWaitReason).toBe('sparky')
  expect(f.relaunch).not.toHaveBeenCalled()

  await f.updater.updateNow()
  expect(confirmSparkyRestart).toHaveBeenCalledOnce()
  expect(f.relaunch).toHaveBeenCalledOnce()
})

it('rechecks for typing and answers that start during activation and accepts explicit consent', async () => {
  let draft = false
  let answering = false
  const confirmSparkyRestart = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const f = await setup(false, undefined, { settleMs: 0 }, { sparkyInUse: () => draft || answering, confirmSparkyRestart })
  const run = f.run.getMockImplementation()!
  let watchdogStarted!: () => void
  const watchdog = new Promise<void>(resolve => { watchdogStarted = resolve })
  f.run.mockImplementation(async (cwd, command, args) => {
    if (command === 'node' && args[1]?.includes('watchdog.cjs')) {
      draft = answering = true
      watchdogStarted()
    }
    return run(cwd, command, args)
  })

  const check = f.updater.check(true)
  await watchdog
  try {
    await f.updater.updateNow()
    expect(confirmSparkyRestart).toHaveBeenCalledOnce()
    expect(f.relaunch).not.toHaveBeenCalled()

    await f.updater.updateNow()
    expect(confirmSparkyRestart).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(f.relaunch).toHaveBeenCalledOnce(), { timeout: 3_000 })
    expect(draft && answering).toBe(true)
  } finally {
    answering = draft = false
    await check
  }
  expect(f.relaunch).toHaveBeenCalledOnce()
})

// Policy checks use the injected command boundary. setup() retains real-Git
// coverage of fetching, failed builds, activation, rollback and cleanliness.
async function policySetup(current = 'old', relaunched = false, timing = { settleMs: 0, maxDelayMs: 2_700_000 }, busy = () => false, options: Partial<ConstructorParameters<typeof AutoUpdate>[0]> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'perkos-update-policy-'))
  folders.push(root)
  let target = 'target-commit'
  let built = ''
  const run = vi.fn(async (cwd: string, command: string, args: string[]) => {
    if (command === 'npm' && args.join(' ') === 'run build') throw new Error('compiler failed')
    if (command === 'git') {
      switch (args[0]) {
        case 'branch': return 'main'
        case 'status': return ''
        case 'fetch': return ''
        case 'ls-remote': return `ref: refs/heads/main\tHEAD\n${target}\tHEAD`
        case 'rev-parse': return args[1] === 'HEAD' ? (cwd === root ? current : built) : args[1] === '--is-shallow-repository' ? 'false'
          : args[1]?.endsWith('^{tree}') ? args[1].slice(0, -7) : target
        case 'rev-list': return '1234'
        case 'log': return ''
        case 'merge-base': return ''
        case 'diff': return ''
        case 'pull':
          built = args[3]!
          return ''
        case 'worktree':
          if (args[1] === 'add' && args[3]) await mkdir(args[3])
          else if (args[1] !== 'remove') throw new Error(`Unexpected worktree command: ${args}`)
          return ''
      }
    }
    throw new Error(`Unexpected update command: ${command} ${args.join(' ')}`)
  })
  const log = vi.fn()
  const relaunch = vi.fn()
  const published = vi.fn()
  const updater: AutoUpdate = new AutoUpdate({ verifyRelease: async () => undefined, root, port: 4317, recoveryLog: join(root, 'recovery.log'), version: current, enabled: true, batchMinutes: 0, updateWhenIdle: true, ...timing, relaunched, busy, changed: () => published({ ...updater.status }), relaunch, run, log, verifiedTree: commit => commit, ...options })
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_001)
  return { root, updater, run, log, relaunch, published, newer: (tip = 'newer-commit') => { target = tip; return target } }
}

it.each([undefined, 12])('batches automatic updates with batchMinutes=%s', async batchMinutes => {
  const { updater, relaunch, target } = await setup(false, undefined, { batchMinutes })
  const period = (batchMinutes ?? 60) * 60_000
  await updater.check(true)
  expect(updater.status.updatePlannedAt).toBe(Date.now() + period)
  advanceClock(period - 1)
  expect(await updater.beforeWork()).toBe(false)
  expect(relaunch).not.toHaveBeenCalled()
  advanceClock(1)
  await updater.check(true)
  expect(relaunch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target }))

  const restarted = await policySetup(target, true, undefined, () => false, { batchMinutes })
  advanceClock(3 * 60_000)
  await restarted.updater.check(true)
  advanceClock(period - 1)
  await restarted.updater.check(true)
  expect(restarted.run).not.toHaveBeenCalledWith(expect.any(String), 'npm', ['run', 'build'])
})

it.each([true, false])('keeps builders starting before the batch and keeps one drain when main moves (quiet in window: %s)', async quietInWindow => {
  let busy = true
  const { updater, newer, run, log, root } = await policySetup('old', false, undefined, () => busy, { batchMinutes: 12 })
  expect(await updater.beforeWork()).toBe(false)
  const planned = updater.status.updatePlannedAt
  advanceClock(6 * 60_000)
  const target = newer('batched-tip')
  expect(await updater.beforeWork()).toBe(false)
  expect(updater.status.updatePlannedAt).toBe(planned)
  advanceClock(6 * 60_000 - 1)
  expect(await updater.beforeWork()).toBe(false)
  advanceClock(1)
  expect(await updater.beforeWork()).toBe(true)
  expect(updater.status.updateDraining).toBe(true)

  advanceClock(60_000)
  const latest = newer('later-tip')
  await updater.check(true, true)
  expect(updater.status.updatingTo).toBe(target.slice(0, 7))
  expect(log.mock.calls.filter(([event]) => event === 'update.draining')).toHaveLength(1)
  if (!quietInWindow) {
    advanceClock(4 * 60_000)
    expect(await updater.beforeWork()).toBe(false)
    expect(log).toHaveBeenCalledWith('update.deferred', { target, drainedMs: 5 * 60_000 })
  }
  busy = false
  await updater.workFinished()
  expect(run).toHaveBeenCalledWith(expect.any(String), 'git', ['pull', '--ff-only', root, quietInWindow ? target : latest])
})

it('acknowledges an idle update before the build completes, bypassing the quiet period', async () => {
  const f = await setup(false, undefined, { settleMs: 600_000 })
  f.updater.setEnabled(false)
  const run = f.run.getMockImplementation()!
  let finishBuild!: () => void
  const build = new Promise<void>(resolve => { finishBuild = resolve })
  f.run.mockImplementation(async (cwd, command, args) => {
    if (command === 'npm' && args[0] === 'run') await build
    return run(cwd, command, args)
  })

  try {
    expect(await f.updater.requestUpdate()).toBe('updating')
    expect(f.updater.applying).toBe(true)
    expect(f.relaunch).not.toHaveBeenCalled()
  } finally {
    finishBuild()
    await f.updater.check()
  }
  expect(f.relaunch).toHaveBeenCalledOnce()
  expect(f.updater.status.keepLatest).toBe(false)
})

it('acknowledges a busy update and relaunches only after the current runs finish', async () => {
  const f = await setup(false, undefined, { settleMs: 600_000 })
  f.updater.setEnabled(false)
  f.busy()
  expect(await f.updater.requestUpdate()).toBe('after-runs')
  expect(f.run.mock.calls.some(([, command]) => command === 'npm')).toBe(false)
  expect(f.relaunch).not.toHaveBeenCalled()

  f.idle()
  await f.updater.workFinished()
  expect(f.relaunch).toHaveBeenCalledOnce()
  expect(f.updater.status.keepLatest).toBe(false)
})

it('installs an idle-only update immediately even with automatic updates off', async () => {
  const f = await setup(false, undefined, { settleMs: 600_000 })
  f.updater.setEnabled(false)
  expect(await f.updater.requestIdleUpdate()).toEqual({ answer: 'updating' })
  await f.updater.check()
  expect(f.relaunch).toHaveBeenCalledOnce()
  expect(f.updater.status.keepLatest).toBe(false)
  expect(await f.git('rev-parse', 'HEAD')).toBe(f.target)
})

it('abandons an idle-only update when work starts during the build', async () => {
  const f = await setup(false)
  f.updater.setEnabled(false)
  const run = f.run.getMockImplementation()!
  f.run.mockImplementation(async (cwd, command, args) => {
    if (command === 'npm' && args[0] === 'run') f.busy()
    return run(cwd, command, args)
  })
  expect(await f.updater.requestIdleUpdate()).toEqual({ answer: 'updating' })
  await f.updater.check()
  expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)
  f.idle()
  await f.updater.workFinished()
  expect(f.updater.updating).toBe(false)
  expect(f.relaunch).not.toHaveBeenCalled()
})

it('relaunches when the last blocking check finishes without a periodic look', async () => {
  const line = new CheckLine()
  let finish!: () => void
  const checking = new Promise<void>(resolve => { finish = resolve })
  const f = await setup(false, () => line.running > 0)
  const check = line.run({ code: 'TASK-1', kind: 'merge' }, () => checking)
  let recheck: Promise<void> | undefined
  const unsubscribe = line.onFinished(() => { recheck = f.updater.workFinished() })
  try {
    await f.updater.updateNow()
    expect(f.updater.updating).toBe(true)
    expect(f.relaunch).not.toHaveBeenCalled()
    finish()
    await check
    await recheck
    expect(f.relaunch).toHaveBeenCalledOnce()
  } finally {
    unsubscribe()
    finish()
    await check
  }
})

it('reports starts and reviews held before the drain target changes', async () => {
  const f = await setup(false, undefined, { settleMs: 0, canTakeGap: () => true })
  f.busy()
  await f.updater.check(true)
  advanceClock(40 * 60_000)
  await f.updater.check(true)
  expect(await f.updater.beforeWork()).toBe(true)
  f.updater.noteHeld('starts', 'TASK-1')
  f.updater.noteHeld('reviews', 'TASK-2')
  // Give this test its own origin so advancing it cannot affect other fixtures.
  const origin = join(f.root, 'origin.git')
  await f.git('remote', 'set-url', 'origin', origin)
  await f.git('checkout', '--detach', f.target)
  await f.git('commit', '--allow-empty', '-m', 'newer update')
  const newer = await f.git('rev-parse', 'HEAD')
  await f.git('push', 'origin', 'HEAD:main')
  await f.git('checkout', 'main')
  await f.updater.check(true, true)
  expect(f.updater.status.updatingTo).toBe(newer.slice(0, 7))
  f.updater.noteHeld('starts', 'TASK-3')
  f.idle()
  await f.updater.workFinished()
  expect(f.relaunch).toHaveBeenCalledWith({
    target: newer, waitedMs: expect.any(Number), heldStarts: 2, heldReviews: 1, beganStarts: 0,
  })
})

it('journals the running check and review task codes once for an update target', async () => {
  let finish!: () => void
  const checking = new Promise<void>(resolve => { finish = resolve })
  const check = checkLine.run({ code: 'TASK-1', kind: 'merge' }, () => checking)
  const work: Work = Object.assign(Object.create(Work.prototype), {
    ctx: { nodes: {}, projects: { task: () => ({ code: 'TASK-2' }), reviewRecord: () => ({ taskId: 'reviewed-task' }) } },
    baseChecking: new Set(),
    runs: new Map([['review-record', { review: true, state: { taskId: 'review-record', projectId: 'project', state: 'working' } }]]),
    reviewing: new Set(),
    mergeCheckStops: new Map(),
    peerMergeJobs: new Map(),
    mergeBusy: new Set(), mergeWaitNotifications: new Map(),
    merging: new Set(),
    shipping: new Map(),
    retryingPullRequests: new Set(),
    editOperations: new Map(),
  })
  const saveWaitingSince = vi.fn()
  try {
    const { updater, log } = await policySetup('old', false, undefined, () => work.computerBusy(), {
      blockingRuns: () => work.updateBlockers(), saveWaitingSince,
    })
    await updater.check(true)
    const since = Date.now()
    await updater.check(true, true)
    expect(log.mock.calls.filter(([event]) => event === 'update.waiting')).toEqual([
      ['update.waiting', { target: 'target-commit', blockingRuns: ['review TASK-2', 'check TASK-1'], since }],
    ])
    expect(saveWaitingSince).toHaveBeenCalledExactlyOnceWith({ 'target-commit': since })
  } finally {
    finish()
    await check
  }
  vi.mocked(Date.now).mockRestore()
  const restarted = await policySetup('old', false, undefined, () => true, { waitingSince: saveWaitingSince.mock.calls[0]![0] })
  await restarted.updater.check(true)
  expect(restarted.log.mock.calls.some(([event]) => event === 'update.waiting')).toBe(false)
})

describe('idle source updates', () => {
  it('publishes the fetched build with automatic updates turned off', async () => {
    const f = await policySetup('old', false, undefined, undefined, { enabled: false })
    await f.updater.check()
    expect(f.published).toHaveBeenLastCalledWith(expect.objectContaining({ latestBuild: 1234, keepLatest: false, updateTarget: 'target-' }))
    expect(f.run).toHaveBeenCalledWith(expect.any(String), 'git', ['rev-list', '--first-parent', '--count', 'target-commit'])
    expect(f.relaunch).not.toHaveBeenCalled()
  })
  it.each(['not on main', 'uncommitted changes'] as const)('publishes and journals %s only once, then clears it', async reason => {
    const f = await policySetup('target-commit')
    const run = f.run.getMockImplementation()!
    let blocked = true
    f.run.mockImplementation(async (cwd, command, args) => {
      if (blocked && command === 'git' && args[0] === 'branch') return reason === 'not on main' ? 'feature' : 'main'
      if (blocked && command === 'git' && args[0] === 'status') return ' M source'
      return run(cwd, command, args)
    })
    await f.updater.check(true, true)
    expect(f.published).toHaveBeenLastCalledWith(expect.objectContaining({ updateBlocked: reason }))
    await f.updater.check(true, true)
    expect(f.updater.status.updateBlocked).toBe(reason)
    expect(f.log.mock.calls.filter(([event]) => event === 'update.blocked')).toEqual([['update.blocked', { reason }]])
    blocked = false
    f.published.mockClear()
    await f.updater.check(true, true)
    expect(f.updater.status.updateBlocked).toBeUndefined()
    expect(f.published).toHaveBeenCalled()
    expect(f.published.mock.lastCall?.[0]).not.toHaveProperty('updateBlocked')
  })
  it('holds automatic checks after relaunch, with a bypass for a person requesting an update', async () => {
    const f = await policySetup('old', true)
    expect(await f.updater.beforeWork()).toBe(false)
    await f.updater.check(true, true)
    expect(f.run).not.toHaveBeenCalled()
    await f.updater.check(true, true, true)
    expect(f.run).toHaveBeenCalled()
  })
  it('journals only the first of ten checks that find no update', async () => {
    const f = await policySetup('target-commit')
    for (let check = 0; check < 10; check++) {
      vi.mocked(Date.now).mockReturnValue(Date.now() + 60_000)
      await f.updater.check()
    }
    expect(f.run.mock.calls.filter(([, , args]) => args[0] === 'fetch')).toHaveLength(10)
    expect(f.log.mock.calls).toEqual([['update.check', {}]])
  })
  it('journals a failed check once per reason and journals recovery once', async () => {
    const f = await setup()
    await f.git('reset', '--hard', f.target)
    const original = f.run.getMockImplementation()!
    let failure = 'offline\ntry again'
    f.run.mockImplementation(async (cwd, command, args) => {
      if (args[0] === 'fetch' && failure) throw new Error(failure)
      return original(cwd, command, args)
    })
    await f.updater.check(true, true)
    expect(f.log.mock.calls).toEqual([['update.check', { reason: 'Error: offline try again' }]])
    f.log.mockClear()
    await f.updater.check(true, true)
    expect(f.log).not.toHaveBeenCalled()
    failure = 'permission denied'
    await f.updater.check(true, true)
    expect(f.log.mock.calls).toEqual([['update.check', { reason: 'Error: permission denied' }]])
    failure = ''
    f.log.mockClear()
    await f.updater.check(true, true)
    await f.updater.check(true, true)
    expect(f.log.mock.calls).toEqual([['update.check', {}]])
  })
  it('keeps check failure reasons short and on one line', async () => {
    const f = await setup()
    f.run.mockRejectedValue(new Error('offline\n' + 'x'.repeat(500)))
    await f.updater.check()
    expect(f.log.mock.calls).toEqual([['update.check', { reason: ('Error: offline ' + 'x'.repeat(500)).slice(0, 240) }]])
  })
  it('journals a newly available version and suppresses the same target', async () => {
    const f = await setup()
    await f.git('reset', '--hard', f.target)
    await f.updater.check(true, true)
    await f.git('reset', '--hard', f.old)
    f.busy()
    await f.updater.check(true, true)
    await f.updater.check(true, true)
    expect(f.log.mock.calls.filter(([event]) => event === 'update.check')).toEqual([
      ['update.check', {}],
      ['update.check', { target: f.target }],
    ])
    expect(f.log.mock.calls.filter(([event]) => event === 'update.start')).toHaveLength(1)
  })
  it('allows dispatch while busy, then updates before work even during startup', async () => {
    const f = await setup(false, undefined, { settleMs: 0, freeBuilders: () => 4 })
    vi.mocked(Date.now).mockRestore()
    f.busy()
    expect(await f.updater.beforeWork()).toBe(false)
    expect(f.updater.status.updatingTo).toBe(f.target.slice(0, 7))
    expect(f.updater.applying).toBe(false)
    expect(f.relaunch).not.toHaveBeenCalled()
    expect(await f.updater.beforeWork()).toBe(false)
    expect(f.log.mock.calls.filter(([event]) => event === 'update.starts_allowed')).toEqual([
      ['update.starts_allowed', { target: f.target, freeBuilders: 4 }],
    ])
    f.updater.noteHeld('starts', 'TASK-2')
    f.updater.noteHeld('reviews', 'TASK-3')
    f.idle()
    expect(await f.updater.beforeWork()).toBe(true)
    expect(f.relaunch).toHaveBeenCalledWith({
      target: f.target, waitedMs: expect.any(Number), heldStarts: 0, heldReviews: 1, beganStarts: 0,
    })
    expect(f.relaunch).toHaveBeenCalledOnce()
    expect(f.updater.applying).toBe(true)
    expect(await f.updater.beforeWork()).toBe(true)
  })
  it('allows dispatch after failure without retrying or hiding the failure', async () => {
    const f = await setup()
    f.fail()
    expect(await f.updater.beforeWork()).toBe(false)
    const calls = f.run.mock.calls.length
    expect(await f.updater.beforeWork()).toBe(false)
    expect(f.run.mock.calls).toHaveLength(calls)
    expect(f.updater.status.updateError).toContain('compiler failed')
  })
  it('fetches once across repeated dispatch checks within 60 seconds', async () => {
    const f = await setup()
    await f.git('reset', '--hard', f.target)
    await Promise.all([f.updater.beforeWork(), f.updater.beforeWork()])
    await f.updater.beforeWork()
    const fetches = () => f.run.mock.calls.filter(([, command, args]) => command === 'git' && args[0] === 'fetch')
    expect(fetches()).toHaveLength(1)
    vi.mocked(Date.now).mockReturnValue(Date.now() + 60_000)
    await f.updater.beforeWork()
    expect(fetches()).toHaveLength(2)
    await f.updater.check(true, true)
    expect(fetches()).toHaveLength(3)
  })
  it('retries a failed update when origin has a newer commit', async () => {
    const f = await policySetup()
    await f.updater.beforeWork()
    const builds = () => f.run.mock.calls.filter(([, command, args]) => command === 'npm' && args[0] === 'run')
    expect(builds()).toHaveLength(1)
    const newer = f.newer()
    vi.mocked(Date.now).mockReturnValue(Date.now() + 60_000)
    expect(await f.updater.beforeWork()).toBe(false)
    expect(builds()).toHaveLength(2)
    expect(f.relaunch).not.toHaveBeenCalled()
    expect(f.updater.status.updateError).toContain(newer.slice(0, 7))
  })
  it('retries the same failed commit after 30 minutes', async () => {
    const f = await policySetup()
    await f.updater.beforeWork()
    const failedAt = Date.now()
    const builds = () => f.run.mock.calls.filter(([, command, args]) => command === 'npm' && args[0] === 'run')
    vi.mocked(Date.now).mockReturnValue(failedAt + 29 * 60_000)
    expect(await f.updater.beforeWork()).toBe(false)
    expect(builds()).toHaveLength(1)
    expect(f.updater.status.updateError).toContain('compiler failed')
    vi.mocked(Date.now).mockReturnValue(failedAt + 30 * 60_000)
    expect(await f.updater.beforeWork()).toBe(false)
    expect(builds()).toHaveLength(2)
    expect(f.relaunch).not.toHaveBeenCalled()
  })
  it('allows dispatch without checking when the setting is off', async () => {
    const f = await setup()
    f.updater.status.keepLatest = false
    expect(await f.updater.beforeWork()).toBe(false)
    expect(f.run).not.toHaveBeenCalled()
  })
  it('skips dirty checkouts and branches other than main, and discovers targets while busy', async () => {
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
    try {
      await f.updater.check()
      expect(f.updater.updating).toBe(true)
      expect(f.relaunch).not.toHaveBeenCalled()
    } finally {
      // Let background preparation finish before the fixture removes its Git checkout.
      f.updater.setEnabled(false)
      await f.updater.applyOnQuit()
    }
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
  it('leaves no temporary folder behind when the build fails and keeps records of checkouts on an unplugged disk', async () => {
    const f = await setup(true)
    const disk = f.root + '-unplugged-disk'
    const unplugged = join(disk, 'checkout')
    await f.git('worktree', 'add', '--detach', unplugged, f.old)
    await rm(disk, { recursive: true })
    f.fail()
    await f.updater.check()
    const build = f.run.mock.calls.find(([, command, args]) => command === 'npm' && args[0] === 'run')
    expect(build).toBeDefined()
    expect(existsSync(dirname(build![0]))).toBe(false)
    const records = await f.git('worktree', 'list', '--porcelain')
    expect(records).not.toContain('perkos-update-')
    expect(records).toContain(unplugged)
  })
  it('removes the temporary folder even when git cannot remove the checkout, leaving its record to housekeeping', async () => {
    const f = await setup(true)
    f.fail()
    const real = f.run.getMockImplementation()!
    f.run.mockImplementation(async (cwd, command, args) => {
      if (command === 'git' && args[0] === 'worktree' && args[1] === 'remove') throw new Error('locked')
      return real(cwd, command, args)
    })
    await f.updater.check()
    const build = f.run.mock.calls.find(([, command, args]) => command === 'npm' && args[0] === 'run')
    expect(build).toBeDefined()
    expect(existsSync(dirname(build![0]))).toBe(false)
    expect(f.run.mock.calls.some(([, command, args]) => command === 'git' && args[0] === 'worktree' && args[1] === 'prune')).toBe(false)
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
  it('leaves the checkout and build in place when the database backup fails', async () => {
    const backup = vi.fn(() => { throw new Error('Not enough free space') })
    const f = await setup(false, undefined, backup)
    await f.updater.check()
    expect(backup).toHaveBeenCalledExactlyOnceWith(f.old)
    expect(f.run.mock.calls.some(([cwd, command, args]) => cwd === f.root && command === 'git' && args[0] === 'merge')).toBe(false)
    expect(await readFile(join(f.root, 'out/version'), 'utf8')).toBe('old')
    expect(f.updater.status.updateError).toContain('failed at back up database')
    expect(f.relaunch).not.toHaveBeenCalled()
  })
  it('waits two minutes before checking upstream after startup', async () => {
    const f = await setup()
    vi.mocked(Date.now).mockRestore()
    await f.updater.check()
    expect(f.run).not.toHaveBeenCalled()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000)
    await f.updater.check()
    expect(f.run).toHaveBeenCalledWith(f.root, 'git', ['fetch', 'origin'])
  })
})

it('cleans inherited npm configuration case insensitively', () => {
  vi.stubEnv('npm_config_ignore_scripts', 'true')
  vi.stubEnv('NPM_CONFIG_OMIT', 'dev')
  vi.stubEnv('npm_execpath', '/old/npm')
  expect(Object.keys(updateEnvironment()).some(key => /^npm_/i.test(key))).toBe(false)
})

it('rejects skipped install scripts before activation', async () => {
  const f = await setup(true)
  const original = f.run.getMockImplementation()!
  f.run.mockImplementation(async (cwd, command, args) => command === 'npm' && (args[0] === 'install' || args[0] === 'ci')
    ? 'npm warn install-scripts electron scripts were skipped'
    : original(cwd, command, args))
  await f.updater.check()
  expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)
  expect(f.log).toHaveBeenCalledWith('update.step_failed', expect.objectContaining({ step: 'npm install' }))
  expect(f.updater.status.updateError).toContain('failed at npm ci')
  expect(f.relaunch).not.toHaveBeenCalled()
})

it.each(['succeeds', 'fails'] as const)('retries a failed npm install with npm ci and saves the result when it %s', async outcome => {
  const f = await setup(true)
  const registryPassword = randomUUID()
  const npmToken = randomUUID()
  const inheritedToken = randomUUID()
  const privateKeyBody = randomUUID()
  const keyLabel = ['PRIVATE', 'KEY'].join(' ')
  vi.stubEnv('REGISTRY_TOKEN', inheritedToken)
  const original = f.run.getMockImplementation()!
  f.run.mockImplementation(async (cwd, command, args) => {
    if (command === 'npm' && args[0] === 'install') {
      await writeFile(join(cwd, 'package-lock.json'), 'rewritten lock')
      throw new Error('first install failed')
    }
    if (command === 'npm' && args[0] === 'ci') {
      expect(await readFile(join(cwd, 'package-lock.json'), 'utf8')).toBe('new lock')
      if (outcome === 'fails') throw new Error([
        'old output', ...Array.from({ length: 20 }, () => 'more output'), 'verbose '.repeat(110),
        '\x1b[31mnpm error code E401\x1b[0m',
        `npm error GET https://registry-user:${registryPassword}@example.test/package`,
        `npm error _authToken=${npmToken}`, `npm error ${inheritedToken}`,
        `-----BEGIN ${keyLabel}-----`, privateKeyBody, `-----END ${keyLabel}-----`,
        'npm error registry denied access',
      ].join('\n'))
    }
    return original(cwd, command, args)
  })

  await f.updater.check()

  const installs = f.run.mock.calls.flatMap(([, command, [subcommand]]) => command === 'npm' && subcommand !== 'run' ? [subcommand] : [])
  expect(installs).toEqual(['install', 'ci'])
  expect(f.log).toHaveBeenCalledWith('update.step_failed', { step: 'npm install', reason: 'Error: first install failed' })
  const { updateError, lastUpdate } = f.updater.status
  if (outcome === 'succeeds') {
    expect(updateError).toBeUndefined()
    expect(lastUpdate).toEqual({ outcome: 'succeeded', target: f.target })
    expect(await f.git('rev-parse', 'HEAD')).toBe(f.target)
    expect(f.relaunch).toHaveBeenCalledOnce()
  } else {
    expect(lastUpdate).toEqual({ outcome: 'failed', target: f.target, error: updateError })
    const [heading, ...lines] = updateError!.split('\n')
    expect(heading).toBe(`Update to ${f.target.slice(0, 7)} failed at npm ci`)
    expect(lines.length).toBeLessThanOrEqual(12)
    expect(lines.join('\n').length).toBeLessThanOrEqual(960)
    expect(lines).toContain('npm error code E401')
    expect(lines).toContain('npm error GET https://[redacted]@example.test/package')
    expect(lines.at(-1)).toBe('npm error registry denied access')
    expect(updateError).not.toMatch(/\x1b|old output|first install failed/)
    for (const value of [registryPassword, npmToken, inheritedToken, privateKeyBody]) {
      expect(updateError).not.toContain(value)
    }
    expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)
    expect(f.relaunch).not.toHaveBeenCalled()
  }
  expect(f.restart().status).toMatchObject({ lastUpdate })
  expect(f.restart().status.updateError).toBe(updateError)
})

it('fetches the Electron binary after a fresh install and before the build', async () => {
  const f = await setup(true)
  await f.updater.check()
  const steps = f.run.mock.calls.filter(call => call[1] !== 'git').map(call => `${call[1]} ${call[2].join(' ').slice(0, 40)}`)
  expect(steps.slice(0, 3)).toEqual(['npm install', 'node node_modules/electron/install.js', 'npm run build'])
  expect(await f.git('rev-parse', 'HEAD')).toBe(f.target)
})

it('keeps the current build when the Electron download fails', async () => {
  const g = await setup(true)
  const original = g.run.getMockImplementation()!
  g.run.mockImplementation(async (cwd, command, args) => {
    if (command === 'node' && args[0] === 'node_modules/electron/install.js') throw new Error('download failed')
    return original(cwd, command, args)
  })
  await g.updater.check()
  expect(await g.git('rev-parse', 'HEAD')).toBe(g.old)
  expect(g.log).toHaveBeenCalledWith('update.step_failed', expect.objectContaining({ step: 'install Electron' }))
  expect(g.relaunch).not.toHaveBeenCalled()
})

it('does not fetch Electron when the dependencies did not change', async () => {
  const f = await setup(false)
  await f.updater.check()
  expect(f.run.mock.calls.some(call => call[1] === 'node' && call[2][0] === 'node_modules/electron/install.js')).toBe(false)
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

it('records readiness only for the updated checkout and the current data-profile owner', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'perkos-update-ready-'))
  folders.push(dataDir)
  const temporary = join(dataDir, 'generation')
  const checkpoint = join(temporary, 'startup-confirmed.json')
  const root = '/app'
  const target = 'b'.repeat(40)
  await mkdir(temporary)
  await writeFile(join(dataDir, 'update-recovery.json'), JSON.stringify({ root, target, temporary }))
  recordUpdateLaunch(dataDir, root, target)
  expect(existsSync(join(temporary, 'launch-attempt'))).toBe(true)
  recordUpdateReady(dataDir, root, target)
  expect(existsSync(checkpoint)).toBe(false)

  const release = acquireInstanceLock(dataDir)!
  try {
    recordUpdateReady(dataDir, '/other/checkout', target)
    recordUpdateReady(dataDir, root, 'a'.repeat(40))
    recordUpdateReady(join(dataDir, 'other-profile'), root, target)
    expect(existsSync(checkpoint)).toBe(false)
    recordUpdateReady(dataDir, root, target)
    expect(JSON.parse(await readFile(checkpoint, 'utf8'))).toEqual({ dataDir, root, target, temporary, pid: process.pid })
    await rm(temporary, { recursive: true })
    recordUpdateReady(dataDir, root, target)
    expect(existsSync(temporary)).toBe(false)
  } finally { release() }
})

it.each([
  ['ready', false], ['ready', true], ['missing', false], ['missing', true], ['crashed', false],
  ['starting', false], ['competing', false], ['wrong-profile', false], ['wrong-root', false],
  ['wrong-commit', false], ['wrong-backup', false],
] as const)('watchdog recovery: startup=%s, quit=%s', async (state, waitForLaunch) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'perkos-update-recovery-'))
  folders.push(dataDir)
  const temporary = join(dataDir, 'generation')
  const earlier = join(dataDir, 'prior-generation')
  const readyFile = join(temporary, 'startup-confirmed.json')
  const lockFile = join(dataDir, 'runtime.pid')
  const restartFile = join(dataDir, 'update-window.json')
  const resultFile = join(dataDir, 'update-result.json')
  const logFile = join(dataDir, 'recovery.log')
  const root = '/app'
  const target = 'b'.repeat(40)
  const readyPid = 456
  const owner = state === 'competing' ? 457 : state === 'missing' ? undefined : readyPid
  const healthy = state === 'ready'
  const rollback = state === 'missing' || state === 'crashed'
  const oldAliveUntil = healthy && !waitForLaunch ? 500 : 0
  const register = (temporary: string) => writeFileSync(join(dataDir, 'update-recovery.json'), JSON.stringify({ root, target, temporary }))
  const writeReady = () => writeFileSync(readyFile, JSON.stringify({
    dataDir: state === 'wrong-profile' ? join(dataDir, 'foreign') : dataDir,
    root: state === 'wrong-root' ? '/other/checkout' : root,
    target: state === 'wrong-commit' ? 'a'.repeat(40) : target,
    temporary: state === 'wrong-backup' ? earlier : temporary,
    pid: readyPid,
  }))
  await mkdir(temporary)
  await mkdir(earlier)
  register(earlier)
  recordUpdateLaunch(dataDir, root, target)
  register(temporary)
  recordUpdateLaunch(dataDir, root, 'a'.repeat(40))
  if (!waitForLaunch && state !== 'missing' && state !== 'starting') writeReady()
  let time = 0
  let firstCheck: number | undefined
  const run = vi.fn()
  const fs = {
    readFile: vi.fn(async (file: string) => {
      if (file === restartFile) return JSON.stringify({ hidden: true })
      if (file === lockFile && owner !== undefined) return String(owner)
      if (file === readyFile) firstCheck ??= time
      return readFile(file, 'utf8')
    }),
    access,
    rm: vi.fn(), rename: vi.fn(), appendFile: vi.fn(),
    stat: vi.fn().mockRejectedValue(new Error('missing')),
    writeFile: vi.fn().mockResolvedValue(undefined), unlink: vi.fn(),
  }
  const child = { unref: vi.fn() }
  const wrongHttpResponder = vi.fn().mockResolvedValue({ status: 404 })
  const script = recoveryScript({ root, temporary, before: 'old', target, port: 4317, logFile, parent: 123, folders: ['node_modules', 'out'], waitForLaunch })
  await runInNewContext(script, {
    require: (name: string) => name === 'node:fs/promises' ? fs : name === 'node:path' ? { join, dirname } : { execFileSync: run, spawn: run.mockReturnValue(child) },
    process: { pid: 789, kill: (pid: number) => {
      if ((pid === 123 && time < oldAliveUntil) || (pid === owner && state !== 'crashed')) return
      throw Object.assign(Error('exited'), { code: 'ESRCH' })
    } },
    Date: { now: () => time },
    setTimeout: (resolve: () => void, ms: number) => {
      time += ms
      if (time > 210_000) throw Error('Recovery exceeded the test clock')
      if (waitForLaunch && time === 120_000) {
        recordUpdateLaunch(dataDir, root, target)
        if (healthy) writeReady()
      }
      resolve()
    },
    fetch: wrongHttpResponder, console,
  })
  expect(firstCheck).toBe(waitForLaunch ? 120_000 : oldAliveUntil)
  expect(wrongHttpResponder).not.toHaveBeenCalled()
  expect(fs.rm.mock.calls.some(([file]) => file === temporary)).toBe(healthy || rollback)
  expect(fs.rename).toHaveBeenCalledTimes(rollback ? 3 : 0)
  if (!rollback) expect(run).not.toHaveBeenCalled()
  else {
    expect(time).toBe(firstCheck! + 90_000)
    expect(run).toHaveBeenCalledWith('git', ['reset', '--hard', 'old'], { cwd: root })
    expect(run).toHaveBeenCalledWith('npm', ['run', 'start'], expect.objectContaining({ detached: true }))
    expect(fs.appendFile).toHaveBeenCalledWith(logFile, expect.stringContaining('update.step_failed'))
    expect(fs.writeFile).toHaveBeenCalledWith(resultFile + '.tmp', JSON.stringify({
      outcome: 'failed', target, error: 'Update to bbbbbbb failed at relaunch\nApp did not confirm desktop startup within 90 seconds',
    }), { mode: 0o600 })
    expect(fs.rename).toHaveBeenCalledWith(resultFile + '.tmp', resultFile)
    expect(fs.writeFile).toHaveBeenCalledWith(restartFile, JSON.stringify({ hidden: true, relaunched: true }))
  }
})

it('preserves proof of an exact desktop Quit across a later launch', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'perkos-update-quit-'))
  folders.push(dataDir)
  const temporary = join(dataDir, 'generation')
  const root = '/app'
  const target = 'b'.repeat(40)
  const checkpoint = join(temporary, 'startup-confirmed.json')
  const quitMarker = join(temporary, 'quit-confirmed.json')
  const lock = join(dataDir, 'runtime.pid')
  await mkdir(temporary)
  await writeFile(join(dataDir, 'update-recovery.json'), JSON.stringify({ root, target, temporary }))
  expect(recordUpdateReady(dataDir, root, target)).toBeUndefined()
  const release = acquireInstanceLock(dataDir)!
  try {
    const quit = recordUpdateReady(dataDir, root, target)
    expect(quit).toBeTypeOf('function')
    expect(existsSync(quitMarker)).toBe(false)
    const exact = JSON.stringify({ dataDir, root, target, temporary, pid: process.pid })
    expect(await readFile(checkpoint, 'utf8')).toBe(exact)

    await writeFile(lock, String(process.pid + 1))
    quit!()
    expect(existsSync(quitMarker)).toBe(false)
    await writeFile(lock, String(process.pid))
    await writeFile(checkpoint, JSON.stringify({ dataDir, root, target, temporary, pid: process.pid + 1 }))
    quit!()
    expect(existsSync(quitMarker)).toBe(false)

    await writeFile(checkpoint, exact)
    quit!()
    expect(await readFile(quitMarker, 'utf8')).toBe(exact)
    // Simulate the pair left by an earlier owner while this process holds the next lock.
    const earlier = JSON.stringify({ dataDir, root, target, temporary, pid: process.pid + 1 })
    await writeFile(checkpoint, earlier)
    await writeFile(quitMarker, earlier)
    expect(recordUpdateReady(dataDir, root, target)).toBeUndefined()
    expect(await readFile(checkpoint, 'utf8')).toBe(earlier)
    expect(await readFile(quitMarker, 'utf8')).toBe(earlier)

    await rm(temporary, { recursive: true })
    quit!()
    expect(existsSync(temporary)).toBe(false)
  } finally { release() }
})

it.each([
  { name: 'clean Quit between probes', verdict: 'retire' },
  { name: 'clean Quit followed by a live owner', successor: true, verdict: 'retire' },
  { name: 'clean Quit at the rollback lock', atLock: true, verdict: 'retire' },
  { name: 'abrupt death between probes', noQuit: true, verdict: 'rollback' },
  { name: 'wrong Quit PID', wrong: 'pid', verdict: 'rollback' },
  { name: 'wrong Quit profile', wrong: 'dataDir', verdict: 'rollback' },
  { name: 'a Quit marker without proof of startup', noStartup: true, verdict: 'rollback' },
  { name: 'wrong Quit PID with a live owner', wrong: 'pid', successor: true, verdict: 'leave' },
] as const)('handles $name after an update', async scenario => {
  const dataDir = '/fixture/profile'
  const root = '/fixture/checkout'
  const temporary = '/fixture/backup'
  const target = 'b'.repeat(40)
  const readyPid = 456
  const nextPid = 457
  const lock = join(dataDir, 'runtime.pid')
  const ready = join(temporary, 'startup-confirmed.json')
  const quit = join(temporary, 'quit-confirmed.json')
  const logFile = join(dataDir, 'recovery.log')
  const proof = { dataDir, root, target, temporary, pid: readyPid }
  let time = 0
  let claimed = false
  const currentPid = () => (!('noStartup' in scenario) && time >= 100 && time < 400) ? readyPid
    : ('successor' in scenario && time >= 400) ? nextPid : undefined
  const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' })
  const git = vi.fn()
  const spawn = vi.fn(() => ({ unref() {} }))
  const rm = vi.fn()
  const unlink = vi.fn()
  const writeFile = vi.fn(async (file: string) => { if (file === lock) claimed = true })
  await runInNewContext(recoveryScript({ root, temporary, before: 'a'.repeat(40), target, port: 3170,
    parent: 123, folders: [], logFile }), {
    require: (name: string) => name === 'node:fs/promises' ? {
      access: async () => {}, stat: async () => { throw missing() },
      async readFile(file: string) {
        const pid = currentPid()
        if (file === lock && pid !== undefined) return String(pid)
        if (file === ready && time >= 100 && !('noStartup' in scenario)) return JSON.stringify(proof)
        if (file === quit && time >= 400 && !('noQuit' in scenario) && (!('atLock' in scenario) || claimed)) {
          return JSON.stringify({ ...proof, ...('wrong' in scenario && (scenario.wrong === 'pid'
            ? { pid: nextPid } : { dataDir: '/fixture/other-profile' })) })
        }
        throw missing()
      },
      appendFile: vi.fn(), writeFile, unlink, rm, rename: vi.fn(),
    } : name === 'node:path' ? { join, dirname } : { execFileSync: git, spawn },
    process: { pid: 789, env: {}, kill(pid: number) {
      if (pid !== currentPid()) throw Object.assign(Error('exited'), { code: 'ESRCH' })
    } },
    Date: { now: () => time }, setTimeout(resolve: () => void, ms: number) { time += ms; resolve() },
  })
  const rolledBack = scenario.verdict === 'rollback'
  expect(git).toHaveBeenCalledTimes(rolledBack ? 1 : 0)
  expect(spawn).toHaveBeenCalledTimes(rolledBack ? 1 : 0)
  expect(rm).toHaveBeenCalledTimes(scenario.verdict === 'leave' ? 0 : 1)
  expect(claimed).toBe(rolledBack || 'atLock' in scenario)
  expect(unlink).toHaveBeenCalledTimes(claimed ? 1 : 0)
  expect(time).toBe(scenario.verdict === 'retire' && !('atLock' in scenario) ? 1_000 : 90_000)
})

it('does not count looking for an update as updating', async () => {
  const f = await setup()
  // This computer already runs the newest version.
  await f.git('reset', '--hard', f.target)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let fetched!: (started: true) => void
  const fetching = new Promise<true>(resolve => { fetched = resolve })
  const real = f.run.getMockImplementation()!
  f.run.mockImplementation(async (cwd: string, command: string, args: string[]) => {
    if (command === 'git' && args[0] === 'fetch') {
      fetched(true)
      await held
    }
    return real(cwd, command, args)
  })
  const check = f.updater.check(true)
  try {
    // Fail immediately if the check finishes without reaching the held fetch.
    expect(await Promise.race([fetching, check.then(() => false)])).toBe(true)
    // The person can start or send back a task while the fetch is in flight.
    expect(f.updater.updating).toBe(false)
  } finally {
    release()
    await check
  }
  expect(f.updater.updating).toBe(false)
  expect(f.updater.status.updatingTo).toBeUndefined()
})

it('restores the old build after a failed manual relaunch and limits the retry drain', async () => {
  const f = await setup(true)
  f.relaunch.mockImplementation(() => { throw new Error('launcher failed') })
  await f.updater.updateNow()
  expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)
  expect(await readFile(join(f.root, 'out/version'), 'utf8')).toBe('old')
  expect(f.updater.updating).toBe(false)
  expect(f.updater.status.updateError).toContain('launcher failed')
  f.busy()
  advanceClock(29 * 60_000)
  expect(await f.updater.beforeWork()).toBe(false)
  advanceClock(60_000)
  expect(await f.updater.beforeWork()).toBe(false)
  advanceClock(900_000)
  expect(await f.updater.beforeWork()).toBe(false)
  expect(f.log).toHaveBeenCalledWith('update.deferred', { target: f.target, drainedMs: 900_000 })
})

it.each(['install', 'ci'])('rejects npm %s stderr warnings even when it exits successfully', async subcommand => {
  const bin = await mkdtemp(join(tmpdir(), 'perkos-fake-npm-'))
  folders.push(bin)
  await writeFile(join(bin, 'npm'), '#!/bin/sh\n[ -z "$npm_config_ignore_scripts" ] || exit 2\necho "npm warn install-scripts electron was blocked" >&2\n')
  await chmod(join(bin, 'npm'), 0o755)
  vi.stubEnv('PATH', bin + ':' + process.env.PATH)
  vi.stubEnv('npm_config_ignore_scripts', 'true')
  try {
    await expect(runUpdateCommand(bin, 'npm', [subcommand])).rejects.toThrow('Install scripts were skipped')
  } finally { vi.unstubAllEnvs() }
})

it('runs an update\'s npm with the cache in a work folder on another disk, unless the person set one', async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'perkos-update-cache-')))
  folders.push(root)
  await mkdir(join(root, 'data'))
  const bin = join(root, 'bin')
  await mkdir(bin)
  // npm answers where its cache is as its settings say (FAKE_NPMRC_CACHE stands for an npmrc file), and the install shows the one it got.
  await writeFile(join(bin, 'npm'), '#!/bin/sh\nif [ "$1" = config ]; then printf %s "${FAKE_NPMRC_CACHE:-$HOME/.npm}"; else printf %s "$npm_config_cache"; fi\n')
  await chmod(join(bin, 'npm'), 0o755)
  vi.stubEnv('PATH', bin + ':' + process.env.PATH)
  vi.stubEnv('HOME', homedir())
  vi.stubEnv('npm_config_cache', join(homedir(), '.npm'))
  const storage = new WorkFolder(join(root, 'data'))
  useWorkFolderTemp(storage)
  const folder = async (name: string): Promise<string> => { await mkdir(join(root, name)); return join(root, name) }
  let otherDisk = false
  vi.spyOn(diskProbe, 'device').mockImplementation(path => otherDisk && path === root ? 2 : 1)
  try {
    // The default work folder, on the same disk as npm's own cache: npm keeps it.
    expect(await runUpdateCommand(await folder('same disk'), 'npm', ['run', 'build'])).toBe('')
    otherDisk = true
    expect(await runUpdateCommand(await folder('other disk'), 'npm', ['run', 'build'])).toBe(join(root, '.perkos-cache', 'npm'))
    // With a cache the person set, the work folder's is not imposed.
    vi.stubEnv('FAKE_NPMRC_CACHE', join(root, 'own npm cache'))
    expect(await runUpdateCommand(await folder('own cache'), 'npm', ['run', 'build'])).toBe('')
  } finally { releaseWorkFolderTemp(storage); vi.unstubAllEnvs() }
})

it('keeps the stdout and stderr tail of a failed command', async () => {
  const output = runUpdateCommand(tmpdir(), process.execPath, ['-e', `
    for (let line = 0; line < 20; line++) console.log('old output ' + line)
    console.log('last stdout line')
    console.error('\\u001b[31mlast stderr line\\u001b[0m')
    process.exitCode = 1
  `])
  await expect(output).rejects.toThrow(/last stdout line\nlast stderr line$/)
  await expect(output).rejects.not.toThrow(/old output 0\n|\x1b/)
})


// AutoUpdate evaluates policy deadlines on check/beforeWork calls using Date.now.
// Recovery watchdog timers are controlled separately in the VM tests above.
function advanceClock(ms: number): void {
  vi.mocked(Date.now).mockReturnValue(Date.now() + ms)
}

describe('settling and bounded draining', () => {
  it.each([14, 15])('handles a new merge after %s minutes pending', async minute => {
    const f = await policySetup('old', false, { settleMs: 600_000, maxDelayMs: 2_700_000 }, () => true, {
      checkingMerges: () => true,
    })
    await f.updater.check(true)
    const pendingSince = Date.now()
    advanceClock(8 * 60_000)
    f.newer()
    await f.updater.check(true, true)
    advanceClock((minute - 8) * 60_000)
    f.newer('latest-commit')
    await f.updater.check(true, true)
    advanceClock((18 - minute) * 60_000)
    expect(await f.updater.beforeWork()).toBe(false)
    expect(f.updater.status).toMatchObject({
      updatingTo: 'latest-',
      updatePendingSince: pendingSince + minute * 60_000,
      updateWaitReason: minute === 15 ? 'merge check' : 'settling',
    })
  })

  it('starts installing the latest merge when a 45-minute wait for work ends', async () => {
    let checkingMerges = true
    // Keep the check running and isolate the settle deadline from the separate maximum-age deadline.
    const f = await policySetup('old', false, { settleMs: 600_000, maxDelayMs: 60 * 60_000 }, () => checkingMerges, {
      drainMs: 60 * 60_000,
      checkingMerges: () => checkingMerges,
    })
    await f.updater.check(true)
    let latest = ''
    for (let minute = 5; minute <= 45; minute += 5) {
      advanceClock(5 * 60_000)
      latest = f.newer(`merge-at-minute-${minute}`)
      await f.updater.check(true, true)
      if (minute === 20) expect(await f.updater.beforeWork()).toBe(false)
    }
    expect(f.updater.status).toMatchObject({ updatePendingSince: Date.now(), updateWaitReason: 'merge check' })
    expect(f.run.mock.calls.some(([, command]) => command === 'npm')).toBe(false)
    checkingMerges = false
    await f.updater.check(true)
    expect(f.run).toHaveBeenCalledWith(expect.any(String), 'git', ['pull', '--ff-only', f.root, latest])
    expect(f.run).toHaveBeenCalledWith(expect.any(String), 'npm', ['run', 'build'])
  })

  it('holds nothing until settled, releases after the limit, and retries later', async () => {
    const f = await setup(false, undefined, { settleMs: 100, drainMs: 200, retryMs: 300 })
    f.busy()
    expect(await f.updater.beforeWork()).toBe(false)
    expect(f.updater.status.updatePending).toBe(true)
    advanceClock(100)
    expect(await f.updater.beforeWork()).toBe(false)
    advanceClock(200)
    await f.updater.check(true)
    expect(f.updater.updating).toBe(false)
    expect(f.log).toHaveBeenCalledWith('update.deferred', { target: f.target, drainedMs: 200 })
    advanceClock(299)
    expect(await f.updater.beforeWork()).toBe(false)
    advanceClock(1)
    expect(await f.updater.beforeWork()).toBe(false)
    expect(f.relaunch).not.toHaveBeenCalled()
  })

  it('installs a settled target immediately when idle', async () => {
    const f = await setup(false, undefined, { settleMs: 100 })
    expect(await f.updater.beforeWork()).toBe(false)
    advanceClock(100)
    const run = f.run.getMockImplementation()!
    let buildStarted!: () => void
    let finishBuild!: () => void
    const started = new Promise<void>(resolve => { buildStarted = resolve })
    const building = new Promise<void>(resolve => { finishBuild = resolve })
    f.run.mockImplementation(async (cwd, command, args) => {
      if (command === 'npm' && args[0] === 'run') {
        buildStarted()
        await building
      }
      return run(cwd, command, args)
    })
    const installing = f.updater.beforeWork()
    try {
      await Promise.race([started, installing])
      expect(f.updater.applying).toBe(true)
      expect(f.updater.holdingStarts).toBe(true)
      expect(await f.updater.beforeWork()).toBe(true)
      expect(f.relaunch).not.toHaveBeenCalled()
    } finally {
      finishBuild()
      await installing
    }
    expect(await installing).toBe(true)
    expect(f.relaunch).toHaveBeenCalledOnce()
  })

  it('update now bypasses settling and defers if still busy at the drain limit', async () => {
    const f = await setup(false, undefined, { settleMs: 1000, drainMs: 100 })
    f.busy()
    await f.updater.updateNow()
    expect(f.updater.updating).toBe(true)
    advanceClock(100)
    await f.updater.check(true)
    expect(f.updater.updating).toBe(false)
    expect(f.log).toHaveBeenCalledWith('update.deferred', { target: f.target, drainedMs: 100 })
    expect(f.relaunch).not.toHaveBeenCalled()
  })

  it('settles and bounds the drain for a newer target after a failed Update now', async () => {
    let busy = false
    const f = await policySetup('old', false, { settleMs: 600_000, maxDelayMs: 2_700_000 }, () => busy)
    const original = f.run.getMockImplementation()!
    const commitTime = String(Math.floor(Date.now() / 1000))
    f.run.mockImplementation((cwd, command, args) => command === 'git' && args[0] === 'log'
      ? Promise.resolve(commitTime)
      : original(cwd, command, args))
    await f.updater.updateNow()
    expect(f.updater.status.updateError).toContain('compiler failed')
    expect(f.log).toHaveBeenCalledWith('update.pending', expect.objectContaining({ target: 'target-commit', restarted: false }))

    busy = true
    const latest = f.newer()
    await f.updater.check(true, true)
    expect(f.updater.status.updatePending).toBe(true)
    advanceClock(599_999)
    expect(await f.updater.beforeWork()).toBe(false)
    advanceClock(1)
    expect(await f.updater.beforeWork()).toBe(false)
    advanceClock(900_000)
    expect(await f.updater.beforeWork()).toBe(false)
    expect(f.log).toHaveBeenCalledWith('update.deferred', { target: latest, drainedMs: 900_000 })
  })

  it('restores the drain limit when a newer tip supersedes a manual target', async () => {
    const f = await policySetup('old', false, { settleMs: 600_000, maxDelayMs: 2_700_000 }, () => true)
    await f.updater.updateNow()
    advanceClock(60_000)
    const latest = f.newer()
    await f.updater.check(true, true)
    expect(f.updater.updating).toBe(true)
    advanceClock(840_000)
    expect(await f.updater.beforeWork()).toBe(false)
    expect(f.log).toHaveBeenCalledWith('update.deferred', { target: latest, drainedMs: 900_000 })
  })

  it.each([false, true])('clears pending and draining when disabled (%s)', async draining => {
    const f = await setup(false, undefined, { settleMs: draining ? 0 : 1000 })
    f.busy()
    await f.updater.beforeWork()
    f.updater.setEnabled(false)
    expect(f.updater.updating).toBe(false)
    expect(f.updater.status.updatePending).toBeUndefined()
    expect(f.updater.status.updatingTo).toBeUndefined()
  })
})


it('restarts settling for newer tips but bounds the oldest observed wait', async () => {
  const f = await policySetup('old', false, { settleMs: 100_000, maxDelayMs: 150_000 }, () => true)
  await f.updater.check(true)
  expect(f.updater.updating).toBe(false)
  advanceClock(60_000)
  f.newer()
  await f.updater.check(true, true)
  advanceClock(40_000)
  await f.updater.check(true)
  expect(f.updater.updating).toBe(false)
  advanceClock(50_000)
  await f.updater.check(true)
  expect(f.updater.updating).toBe(true)
  expect(f.log.mock.calls.filter(([event]) => event === 'update.pending')).toHaveLength(2)
})


it('keeps the drain deadline when a newer target arrives and builds that target', async () => {
  let busy = true
  const f = await policySetup('old', false, { settleMs: 0, maxDelayMs: 2_700_000 }, () => busy)
  await f.updater.check(true)
  advanceClock(60_000)
  const latest = f.newer()
  await f.updater.check(true, true)
  expect(f.updater.updating).toBe(true)
  advanceClock(840_000)
  await f.updater.check(true)
  expect(f.updater.updating).toBe(false)
  expect(f.log).toHaveBeenCalledWith('update.deferred', { target: latest, drainedMs: 900_000 })
  busy = false
  await f.updater.check(true)
  expect(f.run).toHaveBeenCalledWith(expect.any(String), 'git', ['pull', '--ff-only', expect.any(String), latest])
})

it('keeps a due merge gap across newer main tips and builds the latest tip when quiet', async () => {
  let busy = true
  const f = await policySetup('old', false, { settleMs: 600_000, maxDelayMs: 2_700_000 }, () => busy, {
    canTakeGap: () => busy, checkingMerges: () => busy,
  })
  await f.updater.check(true)
  advanceClock(600_000)
  f.newer('first-merge')
  await f.updater.check(true, true)
  expect(f.updater.takingGap).toBe(true)
  f.updater.holdMergeCheck('next')
  const heldSince = Date.now()
  advanceClock(60_000)
  const latest = f.newer('second-merge')
  await f.updater.check(true, true)
  expect(f.updater.status.mergeUpdateWaitSince).toBe(heldSince)
  expect(f.updater.takingGap).toBe(true)
  expect(f.run).not.toHaveBeenCalledWith(expect.any(String), 'npm', ['run', 'build'])
  busy = false
  await f.updater.workFinished()
  expect(f.run).toHaveBeenCalledWith(expect.any(String), 'git', ['pull', '--ff-only', f.root, latest])
  expect(f.updater.status.mergeUpdateWaitSince).toBeUndefined()
})

it('uses the oldest unapplied commit age to bound settling after restart', async () => {
  const f = await policySetup('old', false, { settleMs: 600_000, maxDelayMs: 2_700_000 }, () => true)
  const original = f.run.getMockImplementation()!
  f.run.mockImplementation((cwd, command, args) => args[0] === 'log'
    ? Promise.resolve(String(Math.floor((Date.now() - 2_800_000) / 1000)))
    : original(cwd, command, args))
  await f.updater.check(true)
  expect(f.updater.updating).toBe(true)
  expect(f.log).toHaveBeenCalledWith('update.pending', {
    target: 'target-commit',
    waitedMs: Date.now() - Math.floor((Date.now() - 2_800_000) / 1000) * 1000,
    restarted: true,
  })
})

it('retries draining on schedule when a newer tip is still settling', async () => {
  const f = await policySetup('old', false, { settleMs: 600_000, maxDelayMs: 4_000_000 }, () => true)
  await f.updater.check(true)
  advanceClock(600_000)
  await f.updater.check(true)
  advanceClock(900_000)
  await f.updater.check(true)
  expect(f.updater.updating).toBe(false)
  advanceClock(1_799_000)
  f.newer()
  await f.updater.check(true, true)
  expect(f.updater.updating).toBe(false)
  advanceClock(1_000)
  await f.updater.check(true)
  expect(f.updater.updating).toBe(true)
})

describe('idle restarts', () => {
  it.each([false, true])('never forces a busy computer to restart with the legacy setting on (idle switch %s)', async updateWhenIdle => {
    const f = await setup()
    const saved = { updateEvenWhenBusy: true, updateWhenIdle }
    const updater = f.restart(saved)
    f.busy()
    await updater.check(true)
    for (const minutes of [40, 10, 15]) {
      advanceClock(minutes * 60_000)
      await updater.check(true)
      expect(f.relaunch).not.toHaveBeenCalled()
      expect(updater.status.updateForcedUntil).toBeUndefined()
      expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)
    }
    f.idle()
    await updater.workFinished()
    expect(f.relaunch).toHaveBeenCalledTimes(updateWhenIdle ? 1 : 0)
    await updater.applyOnQuit()
  })

  it.each([
    'default', 'idle restarts on', 'fetch offline', 'ls-remote offline', 'different default branch', 'different advertised SHA',
  ])('handles a prepared update on quit (%s)', async scenario => {
    const f = await setup(true)
    const origin = join(f.root, 'origin.git')
    await f.git('remote', 'set-url', 'origin', origin)
    const updateWhenIdle = scenario === 'idle restarts on' ? true : undefined
    const updater = f.restart({ updateWhenIdle, batchMinutes: 12 })
    expect(updater.status.updateWhenIdle).toBe(updateWhenIdle === true)
    advanceClock(120_001)
    await updater.check()
    if (!updateWhenIdle) await vi.waitFor(() => expect(updater.status.updateWaitReason).toBe('ready'))
    expect(updater.holdingStarts).toBe(false)
    await updater.workFinished()
    expect(f.relaunch).not.toHaveBeenCalled()
    expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)
    expect(await readFile(join(f.root, 'out/version'), 'utf8')).toBe('old')

    const stagedBuild = await vi.waitFor(async () => {
      const checkout = f.run.mock.calls.find(([, command, args]) => command === 'npm' && args[0] === 'run')?.[0]
      expect(checkout).toBeDefined()
      const path = join(dirname(checkout!), 'prepared-out', 'version')
      expect(await readFile(path, 'utf8')).toBe('new')
      return path
    }, { timeout: 3_000 })

    const differentBranch = scenario === 'different default branch'
    const differentSha = scenario === 'different advertised SHA'
    const rejected = differentBranch || differentSha
    if (differentBranch) await f.git('--git-dir', origin, 'branch', '-m', 'main', 'other')
    if (scenario === 'fetch offline') await f.git('remote', 'set-url', 'origin', join(f.root, 'missing.git'))
    const run = f.run.getMockImplementation()!
    f.run.mockImplementation(async (cwd, command, args) => {
      if (command === 'git' && args[0] === 'ls-remote') {
        if (scenario === 'ls-remote offline') throw new Error('ls-remote offline')
        if (differentSha) return `ref: refs/heads/main\tHEAD\n${f.old}\tHEAD`
      }
      return run(cwd, command, args)
    })
    await updater.check(true, true)
    if (differentBranch) expect(updater.status.updateError).toContain('The origin default branch must be main')
    if (differentSha) expect(updater.status.updateError).toContain('Origin main changed during fetch or was not fetched.')
    if (scenario === 'fetch offline') expect(updater.status.updateError).toContain('missing.git')
    if (scenario === 'ls-remote offline') expect(updater.status.updateError).toContain('ls-remote offline')
    const keptStagedBuild = existsSync(stagedBuild)
    await updater.applyOnQuit()
    expect(f.relaunch).not.toHaveBeenCalled()
    expect(await f.git('rev-parse', 'HEAD')).toBe(rejected ? f.old : f.target)
    expect(keptStagedBuild).toBe(!rejected)
    if (!rejected) expect(JSON.parse(await readFile(join(f.root, '.git', 'update-recovery.json'), 'utf8'))).toMatchObject({ root: f.root, target: f.target })
    const entrypointVersion = await readFile(join(f.root, 'out/version'), 'utf8')
    expect(entrypointVersion).toBe(rejected ? 'old' : 'new')
    expect(f.restart({ version: entrypointVersion }).status.version).toBe(entrypointVersion)
    expect(f.run.mock.calls.filter(([, command, args]) => command === 'npm' && args[0] === 'run')).toHaveLength(1)
  })

  it('restarts automatically when the person turns on the idle switch', async () => {
    const f = await setup()
    const updater = f.restart({ updateWhenIdle: undefined })
    await updater.check(true)
    await vi.waitFor(() => expect(updater.status.updateWaitReason).toBe('ready'))
    updater.setUpdateWhenIdle(true)
    await updater.check(true)
    expect(f.relaunch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: f.target }))
    expect(f.run.mock.calls.filter(([, command, args]) => command === 'npm' && args[0] === 'run')).toHaveLength(1)
  })

  it('keeps an explicit restart request while a merge check runs with idle restarts off', async () => {
    let checking = true
    const f = await setup()
    const updater = f.restart({ updateWhenIdle: false, checkingMerges: () => checking })
    await updater.check(true)
    await vi.waitFor(() => expect(updater.status.updateWaitReason).toBe('ready'))
    await updater.updateNow()
    advanceClock(60 * 60_000)
    await updater.check(true)
    expect(f.relaunch).not.toHaveBeenCalled()
    expect(await f.git('rev-parse', 'HEAD')).toBe(f.old)

    checking = false
    await updater.workFinished()
    expect(f.relaunch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: f.target }))
  })

  it('holds builder starts during a reserved merge gap without taking a forced turn', async () => {
    let checking = true
    let canTakeGap = true
    const f = await setup(false, () => checking, {
      settleMs: 0,
      checkingMerges: () => checking,
      canTakeGap: () => canTakeGap,
    })
    expect(await f.updater.beforeWork()).toBe(true)
    expect(f.updater.takingGap).toBe(true)
    expect(f.relaunch).not.toHaveBeenCalled()
    canTakeGap = false
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 40 * 60_000)
    expect(await f.updater.beforeWork()).toBe(true)
    expect(f.updater.status.updateForcedUntil).toBeUndefined()
    checking = false
    await f.updater.workFinished()
    expect(f.relaunch).toHaveBeenCalledOnce()
  })


})

it.each(['settled', 'maximum delay'] as const)('takes a %s update between approved merge checks and resumes in order', async (deadline) => {
  const project = { id: 'project', merger: { nodeId: 'local' }, mergeAfterApproval: true } as Project
  const tasks = ['first', 'second', 'third'].map(id => ({
    id, status: 'Review', dispatchState: 'awaiting_merge', pr: id, mergeRequest: { id, state: 'ready' },
  } as Task))
  const order: string[] = []
  const deferred = () => {
    let resolve!: () => void
    const promise = new Promise<void>(done => { resolve = done })
    return { promise, resolve }
  }
  const checkStarted = deferred()
  const checkFinished = deferred()
  const mergeStarted = deferred()
  const mergeFinished = deferred()
  const acceptMerge = vi.fn(async (id: string) => {
    order.push(id)
    if (id === 'first') {
      checkStarted.resolve()
      await checkFinished.promise
      mergeStarted.resolve()
      await mergeFinished.promise
    }
    Object.assign(tasks.find(task => task.id === id)!, { status: 'Done', dispatchState: undefined })
  })
  const makeWork = (updater?: AutoUpdate): Work => Object.assign(Object.create(Work.prototype), {
    ctx: {
      nodes: { updater, self: () => ({ id: 'local' }) },
      emit: vi.fn(),
      projects: {
        list: () => [project], board: () => tasks, project: () => project,
        task: (id: string) => tasks.find(task => task.id === id),
      },
    },
    gone: () => false, braked: () => false,
    caught: () => (error: unknown) => { throw error },
    updatedRepositories: new Set(), runs: new Map(), reviewing: new Set(), shipping: new Map(),
    mergeBusy: new Set(), merging: new Set(), baseChecking: new Set(), mergeCheckStops: new Map(), mergeWaitNotifications: new Map(), peerMergeJobs: new Map(),
    editOperations: new Set(), retryingPullRequests: new Set(),
    reconcilePullRequest: async () => 'OPEN', prepareMerge: async () => {}, acceptMerge,
  })
  let work: Work
  const fixture = await setup(false, () => work.computerBusy(), {
    settleMs: deadline === 'settled' ? 1_000 : 60 * 60_000, maxDelayMs: 45 * 60_000,
    canTakeGap: () => work.canTakeUpdateGap(), checkingMerges: () => work.checkingMerges(),
  })
  work = makeWork(fixture.updater)
  fixture.relaunch.mockImplementation(() => { order.push('relaunch') })
  const pass = work.checkMerges()
  try {
    await checkStarted.promise
    await fixture.updater.check(true)
    expect(fixture.updater.draining).toBe(false)
    vi.mocked(Date.now).mockReturnValue(Date.now() + (deadline === 'settled' ? 1_000 : 45 * 60_000))
    await fixture.updater.check(true)
    expect(fixture.updater.status.updateWaitReason).toBe('merge gap')
    checkFinished.resolve()
    await mergeStarted.promise
    vi.mocked(Date.now).mockReturnValue(Date.now() + 15 * 60_000 + 1)
    await fixture.updater.check(true)
    expect(fixture.updater.takingGap).toBe(true)
    expect(order).toEqual(['first'])
    expect(fixture.updater.applying).toBe(false)
  } finally {
    checkFinished.resolve()
    mergeFinished.resolve()
    await pass
  }
  expect(order).toEqual(['first', 'relaunch'])
  expect(fixture.log).toHaveBeenCalledWith('update.took_gap', {
    target: fixture.target, heldMergeChecks: 2, heldReviews: 0, heldMs: 15 * 60_000 + 1,
  })
  work = makeWork()
  await work.checkMerges()
  expect(order).toEqual(['first', 'relaunch', 'second', 'third'])
})

it('installs a pending update while the merge scan is waiting on a project turn', async () => {
  const merge = new AbortController()
  const waitingForMergeTurn = new Set<AbortController>()
  const work: Work = Object.assign(Object.create(Work.prototype), {
    ctx: { nodes: {} }, runs: new Map(), reviewing: new Set(), merging: new Set(), mergeBusy: new Set(['task']),
    checking: new Promise(() => {}), mergeWaitNotifications: new Map([['task', () => {}]]),
    mergeCheckStops: new Map([['task', new Set([merge])]]), waitingForMergeTurn, peerMergeJobs: new Map(),
    baseChecking: new Set(), shipping: new Map(), editOperations: new Set(), retryingPullRequests: new Set(),
  })
  const { updater, relaunch } = await setup(false, () => work.computerBusy(), { settleMs: 0 })
  await updater.check(true)
  expect(updater.status.updatingTo).toBeDefined()
  expect(relaunch).not.toHaveBeenCalled()

  waitingForMergeTurn.add(merge)
  expect(work.checkingMerges()).toBe(false)
  await updater.workFinished()
  expect(relaunch).toHaveBeenCalledOnce()
})

it('installs an update while an approved conflict is only being polled', async () => {
  const project = { id: 'project' } as Project
  const task = {
    id: 'task', status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'person', pr: 'pr',
    mergeRequest: { state: 'blocked' },
  } as Task
  let finishPoll!: (state: 'OPEN') => void
  const poll = new Promise<'OPEN'>(resolve => { finishPoll = resolve })
  const reconcilePullRequest = vi.fn(() => poll)
  const prepareMerge = vi.fn(async () => {})
  const nodes: { updater?: AutoUpdate } = {}
  const work: Work = Object.assign(Object.create(Work.prototype), {
    ctx: { nodes, emit: vi.fn(), projects: { list: () => [project], board: () => [task], task: () => task } },
    runs: new Map(), reviewing: new Set(), merging: new Set(), mergeBusy: new Set(),
    mergeWaitNotifications: new Map(), peerMergeJobs: new Map(), updatedRepositories: new Set(),
    mergeCheckStops: new Map(), waitingForMergeTurn: new Set(),
    baseChecking: new Set(), shipping: new Map(), editOperations: new Set(), retryingPullRequests: new Set(),
    gone: () => false, braked: () => false,
    caught: () => (error: unknown) => { throw error },
    reconcilePullRequest, prepareMerge,
  })
  const { updater, relaunch } = await setup(false, () => work.computerBusy(), { settleMs: 0 })
  nodes.updater = updater
  const pass = work.checkMerges()
  try {
    expect(reconcilePullRequest).toHaveBeenCalledWith(task)
    expect(work.checkingMerges()).toBe(false)
    await updater.check(true)
    expect(relaunch).toHaveBeenCalledOnce()
  } finally {
    finishPoll('OPEN')
    await pass
  }
  expect(prepareMerge).not.toHaveBeenCalled()
})
