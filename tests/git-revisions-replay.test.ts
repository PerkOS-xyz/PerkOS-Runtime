import { AsyncLocalStorage } from 'node:async_hooks'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { git, gitFresh, gitStatus, gitTaskDiff } from '../src/main/core/git'
import { journalPerformance, MINUTE_MS, PerfJournal } from '../src/main/core/perf'
import { shipTask } from '../src/main/core/ship'

// PERKOS_REVISION_REPLAY=1 npm test -- tests/git-revisions-replay.test.ts
// Compare identical workloads, bypassing only the revision cache for the baseline.
const windowMs = 30_000
const waveMs = 2_000
const taskCount = 6
const reasons = {
  board: 'Home board checks whether the project folder is inside a worktree.',
  status: 'Status checks whether each task folder is inside a worktree.',
  diff: 'Task diff verifies the worktree root and resolves HEAD for the comparison.',
  merge: 'Merge gate resolves the base ref, verifies HEAD twice and resolves the reviewed tree.',
  ship: 'Ship locates the excludes file twice, checks worktree status and resolves the approved HEAD.',
}
type Caller = keyof typeof reasons
type Sample = { processes: number; totalMs: number; cacheHits: number }
const callerScope = new AsyncLocalStorage<Caller>()
let bypassCache = false
vi.mock('../src/main/core/git-revisions', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/main/core/git-revisions')>()
  return {
    ...actual,
    readRevision: (...args: Parameters<typeof actual.readRevision>) => bypassCache ? args[4]() : actual.readRevision(...args),
  }
})

async function measure(mode: 'before' | 'after', repo: string, folders: string[], head: string) {
  bypassCache = mode === 'before'
  const samples = new Map<Caller, Sample>()
  const write = vi.fn()
  // Keep real time for cache expiry and subprocess latency.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const stop = journalPerformance({ write })
  const start = PerfJournal.prototype.start
  const spy = vi.spyOn(PerfJournal.prototype, 'start').mockImplementation(function (this: PerfJournal, name, fields) {
    const since = performance.now()
    const finish = start.call(this, name, fields)
    if (name !== 'git.rev-parse' && name !== 'git.rev-parse.cache-hit') return finish
    const caller = callerScope.getStore()
    if (!caller) throw new Error(`Unattributed revision operation: ${name}`)
    const sample = samples.get(caller) ?? { processes: 0, totalMs: 0, cacheHits: 0 }
    samples.set(caller, sample)
    return (outcome, synchronous) => {
      finish(outcome, synchronous)
      if (name === 'git.rev-parse') {
        sample.processes += 1
        sample.totalMs += performance.now() - since
      } else sample.cacheHits += 1
    }
  })
  const verify = async (folder: string, expected: string, args: string[], read = git) => {
    const result = await read(folder, ['rev-parse', ...args])
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe(expected)
  }
  try {
    const started = performance.now()
    for (let wave = 0; wave < windowMs / waveMs; wave++) {
      await delay(Math.max(0, wave * waveMs - (performance.now() - started)))
      await Promise.all([
        callerScope.run('board', () => verify(repo, 'true', ['--is-inside-work-tree'])),
        ...folders.flatMap(folder => [
          callerScope.run('status', async () => expect((await gitStatus(folder)).repo).toBe(true)),
          callerScope.run('diff', async () => expect((await gitTaskDiff(folder)).head).toBe(head)),
        ]),
      ])
      if (wave % 5 === 0) {
        const folder = folders[wave / 5]!
        // Replay merge's live revision reads without publishing or merging a PR.
        await callerScope.run('merge', async () => {
          await verify(folder, head, ['refs/remotes/origin/main'], gitFresh)
          const current = await gitFresh(folder, ['rev-parse', 'HEAD'])
          expect(current).toMatchObject({ code: 0, stdout: head + '\n' })
          const tree = await gitFresh(folder, ['rev-parse', head + '^{tree}'])
          expect(tree.code).toBe(0)
          expect(tree.stdout.trim()).toMatch(/^[0-9a-f]{40,64}$/)
          await verify(folder, head, ['HEAD'], gitFresh)
        })
        await callerScope.run('ship', async () => {
          const unexpected = async (): Promise<never> => { throw new Error('Unexpected pull request operation') }
          expect(await shipTask(folder, { name: 'Replay', prompt: '' }, {
            find: unexpected, view: unexpected, open: unexpected,
          })).toEqual({ kind: 'nothing' })
        })
      }
    }
    expect(performance.now() - started).toBeLessThan(windowMs)
    await delay(Math.max(0, windowMs - (performance.now() - started)))
    const elapsedMs = performance.now() - started
    vi.advanceTimersByTime(MINUTE_MS)
    const journal = write.mock.calls.find(([, event]) => event === 'perf.counters')?.[2]?.data
    const processes = journal?.['git.rev-parse']
    expect(processes?.count).toBe([...samples.values()].reduce((sum, sample) => sum + sample.processes, 0))
    expect(processes?.failures).toBe(0)
    const cacheHits = journal?.['git.rev-parse.cache-hit']?.count ?? 0
    expect(cacheHits).toBe([...samples.values()].reduce((sum, sample) => sum + sample.cacheHits, 0))
    const rates = (count: number, totalMs: number) => ({
      callsPerMinute: count * MINUTE_MS / elapsedMs,
      secondsPerMinute: totalMs * MINUTE_MS / elapsedMs / 1000,
    })
    return {
      mode, elapsedMs, total: { ...processes, ...rates(processes.count, processes.totalMs) }, cacheHits,
      callers: Object.fromEntries([...samples].sort(([a], [b]) => a.localeCompare(b)).map(([caller, sample]) => [
        caller, { reason: reasons[caller], ...sample, ...rates(sample.processes, sample.totalMs) },
      ])),
    }
  } finally {
    stop()
    spy.mockRestore()
    vi.useRealTimers()
    bypassCache = false
  }
}

it.skipIf(process.env.PERKOS_REVISION_REPLAY !== '1')('measures revision processes on six linked task worktrees', async () => {
  const proof = join(process.cwd(), '.perkos', 'proof')
  mkdirSync(proof, { recursive: true })
  const root = mkdtempSync(join(proof, 'git-revisions-'))
  try {
    const repo = join(root, 'repo')
    const homeDir = join(root, 'git-home')
    mkdirSync(repo)
    mkdirSync(homeDir)
    vi.stubEnv('HOME', homeDir)
    vi.stubEnv('XDG_CONFIG_HOME', homeDir)
    const sh = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
    sh('init', '-qb', 'main')
    sh('-c', 'user.name=Replay', '-c', 'user.email=replay@example.com', 'commit', '-qm', 'Start', '--allow-empty')
    const head = sh('rev-parse', 'HEAD')
    sh('update-ref', 'refs/remotes/origin/main', head)
    sh('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '.perkos/\nproof/\n')
    const folders = Array.from({ length: taskCount }, (_, index) => {
      const name = `task-${index + 1}`
      const folder = join(root, name)
      sh('worktree', 'add', '-qb', name, folder)
      return folder
    })
    const before = await measure('before', repo, folders, head)
    const after = await measure('after', repo, folders, head)
    const report = { platform: platform(), arch: arch(), cpu: cpus()[0]?.model, git: sh('--version'), taskCount, windowMs, waveMs, before, after }
    const output = JSON.stringify(report, null, 2)
    writeFileSync(join(proof, 'git-revisions-replay.json'), output + '\n')
    console.log(output)
    expect(before.cacheHits).toBe(0)
    expect(after.cacheHits).toBeGreaterThan(0)
    expect(after.total.count).toBeLessThan(before.total.count / 2)
  } finally {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)
