import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { CheckCache } from '../src/main/core/check-cache'
import { checkJournal, runChecks } from '../src/main/core/proof'
import { checkLine } from '../src/main/core/check-line'
import { GithubRateLimitError, gitMergeTurnStore, hostGithub, withGitTiming } from '../src/main/core/git'
import * as gitModule from '../src/main/core/git'
import { mergeChain } from '../src/main/core/merge-group'
import * as mergeGroup from '../src/main/core/merge-group'
import type { MergeCheckInput } from '../src/main/core/merge-check-computer'
import { MERGE_MEMORY_NOTICE, MERGE_TURN_LEASE_MS, MERGE_TURN_LOCAL, MergeTurnDeferred, withMergeTurn } from '../src/main/core/merge-turn'
import { journalPerformance } from '../src/main/core/perf'
import { agentEnvironment } from '../src/main/core/agent-env'
import { releaseWorkFolderTemp, useWorkFolderTemp, withTaskStep } from '../src/main/core/run-temp'
import { WORK_TMP, WorkFolder } from '../src/main/core/work-folder'
import * as shell from '../src/main/core/shell'
import * as setup from '../src/main/core/worktree-setup'
import { CATCH_UP_NOTICE, checkPeerBuildSuite, checkPeerMerge, githubMergeLimit, mergeGithubRequest, mergeReviewedTask, mergeTestCount, NOTHING_TO_MERGE, reviewedTree, TEST_REDUCTION_NOTICE, type MergeOptions } from '../src/main/core/reviewer-merge'
import { Work } from '../src/main/core/work'
import type { Project, ReviewRecord, Task } from '../src/shared/contract'
import { MERGE_BASE_MOVED, MERGE_TURN_STOP_ACTION, MERGE_TURN_WAITING, UNTOUCHED_FAILURES_STOP, mergeAgainAfter, noticeLine, reviewExit } from '../src/shared/review-exits'
import { scratchPush } from './scratch-push'
vi.mock('node:timers/promises', { spy: true })
// Real Git and check subprocesses can take longer when other checks are running.
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 })

let seed: string, seedBase: string, seedHead: string
let dir: string, repo: string, base: string, head: string
let merged: boolean
let response: (route: string, value: any) => any
let approved: () => boolean
let project: Project, task: Task, review: ReviewRecord
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const fixtureCheck = 'node -e "process.exit(0)"'
const peerLines = (tree: string) => ({ checks: [{ command: fixtureCheck, executedCommand: fixtureCheck, exitCode: 0, testTotals: null, tree }] })
function write(path: string, text: string) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text) }
function commit() { sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', 'Change'); head = sh(repo, 'rev-parse', 'HEAD') }
function advance(path: string, text: string) {
  sh(repo, 'switch', '-q', 'main'); write(path, text); commit(); base = head
  sh(repo, 'push', '-q', 'origin', 'main'); sh(repo, 'switch', '-q', 'task'); head = sh(repo, 'rev-parse', 'HEAD')
}
const github = async (args: string[]) => {
  const route = args.find(a => a.startsWith('repos/'))!
  if (args.includes('PUT')) {
    expect(args).toContain('merge_method=merge')
    expect(args).toContain(`sha=${head}`)
    if (merged) return JSON.stringify({ merged: false })
    const tree = sh(repo, 'merge-tree', '--write-tree', base, head)
    const commit = sh(repo, 'commit-tree', tree, '-p', base, '-p', head, '-m', 'Merge pull request')
    sh(repo, 'push', '-q', 'origin', `${commit}:refs/heads/main`)
    merged = true
    return JSON.stringify({ merged: true, sha: commit })
  }
  if (route.endsWith('/git/ref/heads/main')) return JSON.stringify(response(route, { object: { sha: sh(join(dir, 'origin'), 'rev-parse', 'main') } }))
  if (/\/pulls\/\d+$/.test(route)) return JSON.stringify(response(route, { state: merged ? 'closed' : 'open', number: Number(route.split('/').pop()), head: { ref: 'task', sha: head, repo: { full_name: 'a/b' } }, base: { ref: 'main', repo: { full_name: 'a/b' } } }))
  return JSON.stringify({ default_branch: 'main' })
}
/** What the merge reported while it ran; pauses between tries are skipped. */
let pauses: number[], retries: string[], failures: string[][]
const options = { pause: async (ms: number) => { pauses.push(ms) }, retried: (reason: string) => { retries.push(reason) }, failed: (checks: Array<{ check: { label: string; note?: string } }>) => { failures.push(checks.map(({ check }) => `${check.label}: ${check.note ?? ''}`)) } }
const run = (node = 'owner') => { task.reviewTree ??= sh(repo, 'rev-parse', 'HEAD^{tree}'); return mergeReviewedTask(repo, project, task, review, node, github, approved, undefined, options) }
beforeAll(() => {
  seed = mkdtempSync(join(tmpdir(), 'review-merge-seed-'))
  repo = join(seed, 'repo')
  sh(seed, 'init', '-q', '--bare', '-b', 'main', 'origin'); sh(seed, 'clone', '-q', 'origin', 'repo')
  // Each copy fetches from and pushes to its own copy of the bare origin.
  sh(repo, 'remote', 'set-url', 'origin', '../origin')
  sh(repo, 'config', 'user.name', 'Test'); sh(repo, 'config', 'user.email', 'test@example.com')
  write('readme', 'base\n'); write('perkos.json', JSON.stringify({ checks: ['node -e "process.exit(0)"'] })); commit(); seedBase = head
  sh(repo, 'push', '-qu', 'origin', 'main'); sh(repo, 'switch', '-qc', 'task'); write('feature', 'new\n'); commit()
  seedHead = head
})
afterAll(() => { if (seed) rmSync(seed, { recursive: true, force: true }) })
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'review-merge-test-'))
  cpSync(seed, dir, { recursive: true })
  repo = join(dir, 'repo')
  base = seedBase; head = seedHead
  merged = false; response = (_route, value) => value; approved = () => true
  pauses = []; retries = []; failures = []
  project = { id: 'p', orgId: 'o', name: 'P', goal: '', review: 'reviewer', access: 'full', createdAt: 1, updatedAt: 1 }
  task = { id: 't', projectId: 'p', name: 'T', prompt: '', agentId: 'author', ownerNode: 'owner', branch: 'task', pr: 'https://github.com/a/b/pull/1', pushRepo: 'a/b', status: 'Review', priority: 'Medium', createdAt: 1, updatedAt: 1 }
  review = { id: 'r', projectId: 'p', taskId: 't', round: 1, agentId: 'reviewer', agentName: 'Reviewer', nodeId: 'other', nodeName: 'Other', state: 'approved', note: '', createdAt: 1, finishedAt: 2, source: '', prompt: '' }
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) })
it('all gates pass and it merges', async () => { expect(await run()).toBe("Merged by PerkOS Runtime after Reviewer's review"); expect(merged).toBe(true); expect(sh(repo, 'worktree', 'list')).not.toContain('perkos-merge-') })

it.each([
  { name: 'deletes a test file', next: undefined, reason: 'the change deletes test file tests/example.test.ts' },
  { name: 'skips a test', next: "it.skip('example', () => {})", reason: 'the change adds a test skip in tests/example.test.ts' },
  { name: 'conditionally skips a suite', next: "describe.skipIf(flag)('example', () => {})", reason: 'the change adds a test skip in tests/example.test.ts' },
  { name: 'only mentions a skip', next: "it('example', () => {}); // it.skip('example')", reason: undefined },
])('routes the change appropriately when it $name', async ({ next, reason }) => {
  const path = 'tests/example.test.ts'
  advance(path, "it('example', () => {})\n")
  sh(repo, 'reset', '--hard', base)
  if (next === undefined) rmSync(join(repo, path))
  else write(path, next)
  commit()
  const shellRun = vi.spyOn(shell, 'runShell')
  const notice = await run()
  if (reason) {
    expect(notice).toBe(TEST_REDUCTION_NOTICE + reason)
    expect(reviewExit(notice).kind).toBe('person')
    expect(shellRun).not.toHaveBeenCalled()
  } else {
    expect(notice).toContain('Merged by PerkOS Runtime')
  }
  expect(merged).toBe(!reason)
})

it('lets an existing skipped test be edited and renamed', async () => {
  advance('tests/old.test.ts', "it.skip('existing', () => {})\n")
  sh(repo, 'reset', '--hard', base)
  sh(repo, 'mv', 'tests/old.test.ts', 'tests/new.test.ts')
  commit()
  expect(await run()).toContain('Merged by PerkOS Runtime')
  write('tests/new.test.ts', "it.skip('existing', () => { expect(true).toBe(true) })\n")
  commit()
  base = sh(join(dir, 'origin'), 'rev-parse', 'main')
  merged = false
  task.reviewTree = undefined
  expect(await run()).toContain('Merged by PerkOS Runtime')
})

const suiteCheck = { label: 'Tests', command: 'node suite.js' }
const summary = (total: number, skipped = 0) =>
  `Test Files  1 passed (1)\n     Tests  ${total} passed${skipped ? ` | ${skipped} skipped` : ''} (${total + skipped})`
const exit = (output: string, code = 0) => ({ code, signal: null, timedOut: false, output })

it.each([
  ['Test Suites: 1 passed, 1 total, Tests: 2 skipped, 8 passed, 10 total', 8],
  ['# tests 10, # pass 8, # fail 0, # skipped 2, # todo 0', 8],
  ['======= 8 passed, 2 skipped in 0.50s =======', 8],
  ['Tests  4 passed (4), Tests  3 passed (3)', undefined],
  ['# tests 10, # pass 8, # fail 0', undefined],
] as const)('counts only completed runner summaries from %s', (testTotals, total) => {
  const evidence = mergeTestCount([suiteCheck], [{ executedCommand: suiteCheck.command, exitCode: 0, testTotals }])
  expect(evidence?.total).toBe(total)
})

function testCountFixture(checks = [suiteCheck]) {
  advance('perkos.json', JSON.stringify({ checks }))
  sh(repo, 'reset', '--hard', base)
  write('discovery', 'modified\n')
  commit()
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  return { ...options, mainTestCountDir: join(dir, 'main-test-counts') }
}

it.each([
  { name: 'fewer tests', candidate: summary(7, 3), main: summary(10), stop: true },
  { name: 'the same number of tests', candidate: summary(10), main: summary(10), stop: false },
  { name: 'more tests', candidate: summary(12), main: summary(10), stop: false },
  { name: 'no candidate total', candidate: '', main: summary(10), stop: false },
  { name: 'an incomplete candidate total', candidate: 'Tests  7 passed (10)', main: summary(10), stop: false },
  { name: 'no baseline total', candidate: summary(7), main: '', stop: false },
])('handles a passing candidate that reports $name', async ({ candidate, main, stop }) => {
  const mergeOptions = testCountFixture()
  vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) =>
    exit(existsSync(join(cwd, 'discovery')) ? candidate : main))
  const notice = await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, mergeOptions)
  if (stop) {
    expect(notice).toBe(TEST_REDUCTION_NOTICE + 'the merged tree ran 7 tests and the last passing run on main ran 10')
    expect(reviewExit(notice).kind).toBe('person')
  } else expect(notice).toContain('Merged by PerkOS Runtime')
  expect(merged).toBe(!stop)
})

it('does not compare a subset of the configured test checks', async () => {
  const other = { label: 'Integration', command: 'node integrations.js' }
  const mergeOptions = testCountFixture([suiteCheck, other])
  vi.spyOn(shell, 'runShell').mockImplementation(async ({ command, cwd }) => exit(command === other.command
    ? '' : summary(existsSync(join(cwd, 'discovery')) ? 7 : 10)))
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, mergeOptions)).toContain('Merged by PerkOS Runtime')
})

it('keeps the last verified count when a newer main fails checks', async () => {
  const mergeOptions = testCountFixture()
  const candidate = vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) =>
    exit(existsSync(join(cwd, 'discovery')) ? summary(12) : summary(10)))
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, mergeOptions)).toContain('Merged by PerkOS Runtime')
  sh(repo, 'branch', '-f', 'main', sh(join(dir, 'origin'), 'rev-parse', 'main'))
  advance('external-change', 'new on main\n')
  sh(repo, 'reset', '--hard', base)
  write('another-task', 'change\n')
  commit()
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  merged = false
  candidate.mockImplementation(async ({ cwd }) => existsSync(join(cwd, 'another-task')) ? exit(summary(11)) : exit(summary(25), 1))
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, mergeOptions))
    .toBe(TEST_REDUCTION_NOTICE + 'the merged tree ran 11 tests and the last passing run on main ran 12')
  expect(merged).toBe(false)
})

it('compares again when main moves before a test-count block', async () => {
  const mergeOptions = testCountFixture()
  const runs: number[] = []
  vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) => {
    const candidate = existsSync(join(cwd, 'discovery'))
    const current = existsSync(join(cwd, 'main-moved'))
    const count = candidate || current ? 7 : 10
    runs.push(count)
    if (!candidate && !current) advance('main-moved', 'main changed during the comparison\n')
    return exit(summary(count))
  })
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, mergeOptions))
    .toContain('Merged by PerkOS Runtime')
  expect(runs).toEqual([7, 10, 7, 7])
  expect(merged).toBe(true)
})

it.each(['delegated', 'cached', 'parallel train'] as const)('uses complete %s test totals in the merge gate', async route => {
  const mergeOptions: MergeOptions = testCountFixture()
  const tree = task.reviewTree!
  const check = { ...suiteCheck, executedCommand: suiteCheck.command, exitCode: 0, testTotals: summary(8), tree }
  const runCheck = vi.spyOn(shell, 'runShell').mockResolvedValue(exit(summary(10)))
  if (route === 'delegated') {
    mergeOptions.reviewerChecks = async () => ({ name: 'Linked computer', result: { checks: [check] } })
  } else if (route === 'cached') {
    mergeOptions.checkCache = new CheckCache(dir, 'owner')
    runCheck.mockResolvedValueOnce(exit(summary(8)))
    await runChecks({ folder: repo, full: true, cache: mergeOptions.checkCache, proofProducer: 'merge' })
    runCheck.mockClear()
  } else {
    mergeOptions.beforeTurn = () => {}
    mergeOptions.runAttempt = job => job()
    mergeOptions.train = {
      eligible: async heads => heads, advance: vi.fn(), reject: vi.fn(),
      parallel: {
        has: () => false, start: async () => undefined, landed: vi.fn(),
        take: async () => ({ candidate: { parent: base, commit: head, tree, heads: [head] }, computer: 'Linked computer',
          result: 'passed', testCount: { suite: JSON.stringify([suiteCheck]), total: 8 } }),
      },
    }
  }
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, mergeOptions))
    .toBe(TEST_REDUCTION_NOTICE + 'the merged tree ran 8 tests and the last passing run on main ran 10')
  expect(runCheck).toHaveBeenCalledOnce()
  expect(merged).toBe(false)
})

it('checks the individual merge tree when tests from a group follower hide a drop', async () => {
  const mergeOptions = testCountFixture()
  const leader = head
  sh(repo, 'switch', '-qc', 'follower', base)
  write('additional-tests', 'discovered by the runner\n')
  commit()
  const follower = head
  sh(repo, 'switch', '-q', 'task')
  head = leader
  const counts: number[] = []
  vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) => {
    const count = existsSync(join(cwd, 'additional-tests')) ? 12 : existsSync(join(cwd, 'discovery')) ? 7 : 10
    counts.push(count)
    return exit(summary(count))
  })
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...mergeOptions, beforeTurn: () => {}, runAttempt: job => job(), groupFollowers: () => [follower],
  })).toBe(TEST_REDUCTION_NOTICE + 'the merged tree ran 7 tests and the last passing run on main ran 10')
  expect(counts).toEqual([12, 7, 10])
  expect(merged).toBe(false)
})

it('keeps a follower that adds a skip out of the group and routes its own merge to the person', async () => {
  const path = 'tests/example.test.ts'
  advance(path, "it('example', () => {})\n")
  const leader = head
  sh(repo, 'switch', '-qc', 'follower', base)
  write(path, "it.skip('example', () => {})\n")
  commit()
  const follower = head
  sh(repo, 'switch', '-q', 'task')
  head = leader
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const groupStarted = vi.fn()
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...options, beforeTurn: () => {}, runAttempt: job => job(), groupFollowers: () => [follower], groupStarted,
  })).toContain('Merged by PerkOS Runtime')
  expect(groupStarted).not.toHaveBeenCalled()

  sh(repo, 'switch', '-q', 'follower')
  head = follower
  base = sh(join(dir, 'origin'), 'rev-parse', 'main')
  task.reviewTree = undefined
  merged = false
  const notice = await run()
  expect(notice).toBe(TEST_REDUCTION_NOTICE + 'the change adds a test skip in ' + path)
  expect(reviewExit(notice).kind).toBe('person')
  expect(merged).toBe(false)
})

it.each([
  ['403 with a reset', 'gh: API rate limit exceeded (HTTP 403)', 1_200_000, (at: number) => `X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ${at / 1000}`],
  ['429 with Retry-After', 'gh: Too Many Requests (HTTP 429)', 90_000, () => 'Retry-After: 90'],
  ['403 without a reset', 'gh: API rate limit exceeded (HTTP 403)', 900_000, () => ''],
] as const)('parks merges across repositories after a %s', async (_name, stderr, wait, headers) => {
  const now = Date.UTC(2026, 0, 1, 16)
  const retryAt = now + wait
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const write = vi.fn(), attemptFinished = vi.fn()
  const mergeOptions = { checkTurn: { code: task.id, log: { write } as never }, attemptFinished }
  const api = (args: string[]) => hostGithub(args, async () => ({
    code: 1, stdout: `HTTP/2.0 ${stderr.includes('429') ? '429 Too Many Requests' : '403 Forbidden'}\r\n${headers(retryAt)}\r\n\r\n`, stderr,
  }))
  const nextApi = vi.fn(async () => { throw new Error('GitHub could not read pull request: Gh: Resource not accessible by integration (HTTP 403)') })
  const second = { ...task, id: 'second-task', pushRepo: 'other/repo', pr: 'https://github.com/other/repo/pull/2' }
  const secondProject = { ...project, id: 'second-project' }
  const retrySecond = () => mergeReviewedTask(repo, secondProject, second, review, 'owner', nextApi, approved, undefined, mergeOptions)
  try {
    const notice = `GitHub's limit for this account is used up; the merge tries again at ${new Date(retryAt).toTimeString().slice(0, 5)}.`
    expect(await mergeReviewedTask(repo, project, task, review, 'owner', api, approved, undefined, mergeOptions)).toBe(notice)
    expect(noticeLine(notice, true, undefined, 0)).toBe(notice)
    expect(reviewExit(notice).kind).toBe('none')
    clock.mockReturnValue(retryAt - 1)
    expect(await retrySecond()).toBe(notice)
    expect(nextApi).not.toHaveBeenCalled()
    expect(attemptFinished.mock.calls.map(([attempt]) => attempt)).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({
      outcome: 'stopped', permanent: false, retryAt, reason: notice,
    })))
    expect(write.mock.calls.filter(([, event]) => event === 'merge.github_limited')).toEqual([
      ['warn', 'merge.github_limited', expect.objectContaining({ data: { retryAt } })],
    ])

    clock.mockReturnValue(retryAt)
    expect(await retrySecond()).toContain('Waiting for you: GitHub could not read pull request:')
    expect(nextApi).toHaveBeenCalledOnce()
    expect(attemptFinished).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'blocked', permanent: true, retryAt: null }))
  } finally {
    clock.mockReturnValue(retryAt)
    githubMergeLimit()
    clock.mockRestore()
  }
})

it('checks the shared GitHub limit again after waiting before dispatch', async () => {
  const now = Date.UTC(2026, 0, 1, 16)
  const retryAt = now + 90_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const attemptFinished = vi.fn()
  const request = vi.fn(github)
  const beforeGithubRequest = vi.fn(async () => {
    const other = mergeGithubRequest(async () => { throw new GithubRateLimitError('Rate limit', retryAt) }, {})
    await expect(other).rejects.toMatchObject({ retryAt })
  })
  try {
    await mergeReviewedTask(repo, project, task, review, 'owner', request, approved, undefined, { beforeGithubRequest, attemptFinished })
    expect(beforeGithubRequest).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled()
    expect(attemptFinished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: 'stopped', permanent: false, retryAt }))
  } finally {
    clock.mockReturnValue(retryAt)
    githubMergeLimit()
    clock.mockRestore()
  }
})

it('extends the shared GitHub limit to the later reset reported by an in-flight request', async () => {
  const now = Date.UTC(2026, 0, 1, 16)
  const initial = now + 60_000
  const extended = now + 120_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const write = vi.fn()
  const journal = { log: { write } as never }
  let firstResponse!: (error: Error) => void
  let secondResponse!: (error: Error) => void
  const first = mergeGithubRequest(() => new Promise<never>((_resolve, reject) => { firstResponse = reject }), journal)
  const second = mergeGithubRequest(() => new Promise<never>((_resolve, reject) => { secondResponse = reject }), journal)
  const request = vi.fn(async () => 'sent')
  try {
    firstResponse(new GithubRateLimitError('Rate limit', initial))
    await expect(first).rejects.toMatchObject({ retryAt: initial })
    secondResponse(new GithubRateLimitError('Rate limit', extended))
    await expect(second).rejects.toMatchObject({ retryAt: extended })
    clock.mockReturnValue(initial)
    await expect(mergeGithubRequest(request, journal)).rejects.toMatchObject({ retryAt: extended })
    expect(request).not.toHaveBeenCalled()
    expect(write).toHaveBeenCalledExactlyOnceWith('warn', 'merge.github_limited', expect.objectContaining({ data: { retryAt: initial } }))

    clock.mockReturnValue(extended)
    await expect(mergeGithubRequest(request, journal)).resolves.toBe('sent')
    expect(request).toHaveBeenCalledOnce()
  } finally {
    clock.mockReturnValue(extended)
    githubMergeLimit()
    clock.mockRestore()
  }
})

it('checks the shared GitHub limit before retrying a transient transport failure', async () => {
  const now = Date.UTC(2026, 0, 1, 16)
  const retryAt = now + 90_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const runner = vi.fn(async () => ({ code: 1, stdout: '', stderr: 'The connection timed out.' }))
  vi.mocked(delay).mockImplementationOnce(async () => {
    const other = mergeGithubRequest(async () => { throw new GithubRateLimitError('Rate limit', retryAt) }, {})
    await expect(other).rejects.toMatchObject({ retryAt })
  })
  try {
    const pending = mergeGithubRequest(() => hostGithub(['api', 'repos/a/b/pulls/1'], runner), {})
    await expect(pending).rejects.toMatchObject({ retryAt })
    expect(runner).toHaveBeenCalledOnce()
  } finally {
    clock.mockReturnValue(retryAt)
    githubMergeLimit()
    clock.mockRestore()
  }
})

it('parks a checked merge-train follower at the turn and lets it land after the reset', async () => {
  const now = Date.now()
  const retryAt = now + 90_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  try {
    task.approvedHead = head
    task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
    const candidate = { ...(await mergeChain(repo, base, [head]))!, parent: base }
    const origin = join(dir, 'origin')
    let front = false
    let preparingTurn = false
    let tookTurn = 0
    const api = vi.fn(async (args: string[]) => {
      if (preparingTurn && args[1]?.endsWith('/git/ref/heads/main') && Date.now() < retryAt) {
        return hostGithub(args, async () => ({
          code: 1, stdout: 'HTTP/2.0 403 Forbidden\r\nRetry-After: 90\r\n\r\n', stderr: 'gh: API rate limit exceeded (HTTP 403)',
        }))
      }
      return github(args)
    })
    response = (route, value) => route.endsWith('/pulls/1') ? { ...value, mergeable: true, mergeable_state: 'clean' } : value
    const advance = vi.fn(async () => {
      sh(repo, 'push', '-q', 'origin', `${candidate.commit}:refs/heads/main`)
      return 'advanced' as const
    })
    const take = vi.fn(async () => ({ candidate, computer: 'Peer', result: 'passed' as const }))
    const landed = vi.fn()
    const attemptFinished = vi.fn()
    const mergeOptions: MergeOptions = {
      ...options, attemptFinished,
      beforeTurn: () => {}, waitForEarlier: () => !front,
      runAttempt: async (finish, validate, _waiting, _fullTime, beforeTake, _id, _idle, finishOnly) => {
        validate()
        front = true
        preparingTurn = finishOnly === true
        await beforeTake?.(new AbortController().signal)
        expect(finishOnly).toBe(true)
        tookTurn += 1
        return finish()
      },
      train: { advance, eligible: async heads => heads, reject: () => false, parallel: {
        has: (sha, frontOnly) => sha === head && (!frontOnly || front), take, start: async () => undefined, landed,
      } },
    }
    const merge = () => mergeReviewedTask(repo, project, task, review, 'owner', api, approved, undefined, mergeOptions)
    const notice = `GitHub's limit for this account is used up; the merge tries again at ${new Date(retryAt).toTimeString().slice(0, 5)}.`
    expect(await merge()).toBe(notice)
    expect(take).toHaveBeenCalledExactlyOnceWith(base, head)
    expect(attemptFinished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: 'stopped', permanent: false, retryAt }))
    expect(tookTurn).toBe(0)
    expect(advance).not.toHaveBeenCalled()
    expect(landed).not.toHaveBeenCalled()
    expect(sh(origin, 'rev-parse', 'main')).toBe(base)

    api.mockClear()
    clock.mockReturnValue(retryAt - 1)
    expect(await merge()).toBe(notice)
    expect(api).not.toHaveBeenCalled()
    clock.mockReturnValue(retryAt)
    expect(await merge()).toContain('Merged by PerkOS Runtime')
    expect(tookTurn).toBe(1)
    expect(advance).toHaveBeenCalledExactlyOnceWith(repo, 'a/b', 'main', base, candidate.commit, undefined)
    expect(landed).toHaveBeenCalledExactlyOnceWith(head)
    expect(sh(origin, 'rev-parse', 'main^{tree}')).toBe(candidate.tree)
  } finally {
    clock.mockReturnValue(retryAt)
    githubMergeLimit()
    clock.mockRestore()
  }
})

it.each([
  ['matching tree', undefined],
  ['matching tree and a stale GitHub ref', undefined],
  ['matching tree after two stale reads from both refs', undefined],
  ['matching tree with both refs still stale after all retries', undefined],
  ['different tree', 'passed'],
  ['different tree with a failing check', 'failed'],
  ['different tree after person approval', 'passed'],
  ['different tree with both refs still stale after all retries', 'passed'],
  ['different tree with no configured checks', 'not-configured'],
  ['different tree with a cancelled recheck', 'cancelled'],
  ['different tree with skipped setup', 'setup-skipped'],
  ['different tree with unreadable check settings', 'unavailable'],
  ['different tree with a check that could not start', 'unavailable'],
  ['different tree with a missing executable', 'unavailable'],
  ['different tree with a check terminated without an exit code', 'unavailable'],
] as const)('verifies main after a single merge with a %s', async (scenario, mainStatus) => {
  const moved = mainStatus !== undefined
  const fails = mainStatus === 'failed'
  const skipsSetup = mainStatus === 'setup-skipped'
  const startupError = scenario.includes('could not start')
  const missingExecutable = scenario.includes('missing executable')
  const terminated = scenario.includes('without an exit code')
  const personApproved = scenario === 'different tree after person approval'
  const staleReads = scenario.includes('all retries') ? Infinity : scenario.includes('two stale reads') ? 2 : 0
  const checkedBase = base
  const checkedTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  task.reviewTree = checkedTree
  if (personApproved) {
    task.approvedHead = head
    project.review = 'person'
    response = (route, value) => route.endsWith('/pulls/1') ? { ...value, mergeable: true } : value
  }
  const commandOnMain = `node -e "process.exit(${fails ? 1 : 0})" -- main`
  const configOnMain = scenario.includes('unreadable') ? '{' : JSON.stringify({
    checks: mainStatus === 'not-configured' ? [] : [commandOnMain],
    ...(skipsSetup && { setup: 'node prepare.cjs' }),
  })
  let postMergeReads = 0
  const host = vi.fn(async (args: string[]) => {
    // Another merge lands after the last pre-merge read of main.
    if (moved && args.includes('PUT')) advance('perkos.json', configOnMain)
    if (merged && args[1]?.endsWith('/git/ref/heads/main')) {
      postMergeReads += 1
      if (postMergeReads <= staleReads || scenario.includes('stale GitHub ref')) return JSON.stringify({ object: { sha: checkedBase } })
    }
    return github(args)
  })
  const git = gitModule.git
  vi.spyOn(gitModule, 'git').mockImplementation(async (folder, args, ...options) => {
    const result = await git(folder, args, ...options)
    return merged && postMergeReads <= staleReads && args[0] === 'ls-remote'
      ? { ...result, stdout: `${checkedBase}\trefs/heads/main\n` }
      : result
  })
  let holdingTurn = false
  const runs: { head: string; tree: string; command: string; afterMerge: boolean }[] = []
  vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd, command }) => {
    if (merged) expect(holdingTurn).toBe(false)
    runs.push({ head: sh(cwd, 'rev-parse', 'HEAD'), tree: sh(cwd, 'write-tree'), command, afterMerge: merged })
    if (merged && startupError) return { code: 127, signal: null, timedOut: false, output: 'tsc: command not found' }
    if (merged && missingExecutable) return { code: 127, signal: null, timedOut: false, output: 'sh: task-check: not found' }
    if (merged && terminated) return { code: null, signal: 'SIGTERM', timedOut: false, output: '' }
    return { code: merged && fails ? 1 : 0, signal: null, timedOut: false, output: '' }
  })
  const stop = new AbortController()
  const reusedChecks = vi.fn((note: string) => {
    if (mainStatus === 'cancelled' && note === 'Merged, not the checked code.') stop.abort()
  })
  const checksMerged = vi.fn()
  const mainChecked = vi.fn()
  const notice = await mergeReviewedTask(repo, project, task, review, 'owner', host, approved, task.approvedHead, {
    ...options, reusedChecks, checksMerged, mainChecked, checkTurn: { code: task.id, signal: stop.signal },
    ...(skipsSetup && { currentProject: () => merged ? { ...project, access: 'ask' } : project }),
    runAttempt: async finish => {
      holdingTurn = true
      try { return await finish() } finally { holdingTurn = false }
    },
  })
  const main = sh(join(dir, 'origin'), 'rev-parse', 'main')
  const mainTree = sh(join(dir, 'origin'), 'rev-parse', 'main^{tree}')
  expect(main).not.toBe(head)
  const retries = Math.min(staleReads, 3)
  expect(postMergeReads).toBe(1 + retries)
  expect(pauses).toEqual(Array(retries).fill(2_000))
  expect(host.mock.calls.at(-1)?.[0]).toContain('repos/a/b/git/ref/heads/main')
  const ranOnMain = mainStatus === 'passed' || fails || startupError || missingExecutable || terminated
  expect(runs).toEqual([
    { head: checkedBase, tree: checkedTree, command: 'node -e "process.exit(0)"', afterMerge: false },
    ...(ranOnMain ? [{ head: main, tree: mainTree, command: commandOnMain, afterMerge: true }] : []),
  ])
  const success = "Merged by PerkOS Runtime after Reviewer's review"
  if (moved) {
    expect(mainTree).not.toBe(checkedTree)
    expect(notice).toBe(`${success}\n\nMerged, not the checked code.`)
    const warning = 'Merged, not the checked code.' + (personApproved ? ' GitHub reported no checks.' : '')
    expect(reusedChecks).toHaveBeenLastCalledWith(`${warning}\nChecks on main ${mainStatus === 'passed' ? 'passed' : 'did not pass'}.`)
    expect(mainChecked).toHaveBeenCalledExactlyOnceWith(mainStatus === 'passed' ? { status: mainStatus, count: 1 } : { status: mainStatus })
  } else {
    expect(mainTree).toBe(checkedTree)
    expect(notice).toBe(success)
    expect(reusedChecks.mock.calls.flat().filter(Boolean)).toEqual([])
    expect(mainChecked).not.toHaveBeenCalled()
  }
  if (moved && mainStatus !== 'passed') expect(checksMerged).not.toHaveBeenCalled()
  else expect(checksMerged).toHaveBeenCalledExactlyOnceWith(1)
  expect(sh(repo, 'worktree', 'list')).not.toContain('perkos-base-recheck-')
})

it('reports when GitHub confirms the merge before main shows it', async () => {
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const host = (args: string[]) => args.includes('PUT') ? Promise.resolve('{"merged":true}') : github(args)
  const check = vi.spyOn(shell, 'runShell').mockResolvedValue({ code: 0, signal: null, timedOut: false, output: '' })
  const reusedChecks = vi.fn()
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', host, approved, undefined, { reusedChecks }))
    .toBe("Merged by PerkOS Runtime after Reviewer's review")
  expect(reusedChecks).toHaveBeenLastCalledWith('Main could not be verified after this merge.')
  expect(check).toHaveBeenCalledOnce()
})

it('runs the complete suite before sampling affected tests for an automatic merge', async () => {
  vi.stubEnv('PERKOS_AFFECTED_TESTS', 'enforce')
  advance('perkos.json', '{}')
  advance('package.json', JSON.stringify({ name: 'perkos-runtime', scripts: { typecheck: 'tsc', test: 'vitest run' } }))
  const file = 'tests/account-name.test.ts'
  advance(file, '// Original test')
  sh(repo, 'reset', '--hard', base)
  write(file, '// Updated test')
  commit()
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const command = vi.spyOn(shell, 'runShell').mockResolvedValue({ code: 0, signal: null, timedOut: false, output: '' })
  const journal = vi.fn()
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...options, checkTurn: { code: 'T', log: { write: journal } as never },
  })).toContain('Merged by PerkOS Runtime')
  expect(command.mock.calls.map(([input]) => input.command)).toEqual([
    'npm run typecheck', expect.stringMatching(/^npm test(?: -- --maxWorkers=\d+(?: --minWorkers=1)?)?$/),
    expect.stringMatching(/^npm test -- .*'\.\/tests\/account-name\.test\.ts'$/),
    expect.stringMatching(/^npm test -- .*tests\/account-name\.test\.ts$/),
  ])
  expect(journal).toHaveBeenCalledWith('info', 'merge.affected_tests', expect.objectContaining({
    data: expect.objectContaining({ base, mode: 'shadow', files: [file], selectedStatus: 'passed', fullStatus: 'passed' }),
  }))
})

it('correlates candidate phases, both queues and the final outcome', async () => {
  const write = vi.fn()
  const attemptFinished = vi.fn()
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...options,
    checkTurn: { code: 'T', log: { write } as never },
    beforeTurn: () => {},
    runAttempt: run => run(),
    attemptFinished,
  })).toContain('Merged by PerkOS Runtime')
  const id = attemptFinished.mock.calls[0]?.[0]?.mergeAttemptId
  expect(id).toEqual(expect.any(String))
  const entries = write.mock.calls.filter(([, event]) => ['merge.phase', 'check.started', 'check.finished'].includes(event))
  expect(entries.every(([, , entry]) => entry.mergeAttemptId === id)).toBe(true)
  const phases = entries.filter(([, event]) => event === 'merge.phase').map(([, , entry]) => entry.data)
  expect(phases.map(data => data.phase)).toEqual(['preflight', 'checkout', 'dependency-preparation', 'cleanup', 'project-queue', 'github-merge', 'finalization'])
  expect(phases[1]).toMatchObject({ approvalAt: 2, head, base, tree: task.reviewTree, durationMs: expect.any(Number) })
  expect(entries.find(([, event]) => event === 'check.started')?.[2].data)
    .toMatchObject({ waitMs: expect.any(Number), workerCap: expect.any(Number), slots: expect.any(Number) })
  expect(entries.find(([, event, entry]) => event === 'check.finished' && entry.data.phase === 'setup')?.[2].data)
    .toMatchObject({ setupMode: 'none' })
})

it.each(['already equal', 'catches up while waiting', 'gets the same tree while waiting'])('skips the turn when main is %s', async scenario => {
  if (scenario === 'already equal') {
    sh(repo, 'reset', '--hard', base)
    head = base
  }
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const take = vi.fn()
  const runAttempt: NonNullable<Parameters<typeof mergeReviewedTask>[8]>['runAttempt'] = async (run, _validate, _waiting, _fullTime, beforeTake) => {
    if (scenario === 'gets the same tree while waiting') advance('feature', 'new\n')
    response = (_route, value) => ({ ...value, base: { ...value.base, sha: scenario === 'catches up while waiting' ? head : base } })
    await beforeTake?.(new AbortController().signal)
    take()
    return run()
  }
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...options, beforeTurn: () => {}, runAttempt,
  })).toBe(NOTHING_TO_MERGE)
  expect(take).not.toHaveBeenCalled()
  expect(merged).toBe(false)
})

it('takes the turn when the pull request shows an older base but main did not move', async () => {
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const take = vi.fn()
  const runAttempt: NonNullable<Parameters<typeof mergeReviewedTask>[8]>['runAttempt'] = async (run, _validate, _waiting, _fullTime, beforeTake) => {
    // GitHub keeps the base it computed before later merges; main itself is where the checks left it.
    response = (route, value) => /\/pulls\/\d+$/.test(route) ? { ...value, base: { ...value.base, sha: '0'.repeat(40) } } : value
    await beforeTake?.(new AbortController().signal)
    take()
    return run()
  }
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...options, beforeTurn: () => {}, runAttempt,
  })).toMatch(/^Merged by PerkOS Runtime/)
  expect(take).toHaveBeenCalledOnce()
  expect(merged).toBe(true)
})

it('journals the turn taken by the local merge queue', async () => {
  const journal = vi.fn()
  const acquired = vi.fn()
  const released = vi.fn()
  const result = await withMergeTurn(undefined, new AbortController().signal, () => {}, () => {}, journal,
    async turn => {
      turn?.assertHeld()
      return 'merged'
    }, { prepare: async () => ({ computer: 'Workshop', limitMs: 60_000 }), acquired, released })
  expect(result).toBe('merged')
  expect(acquired).toHaveBeenCalledOnce()
  expect(released).toHaveBeenCalledOnce()
  expect(journal.mock.calls.map(([event]) => event)).toEqual(['merge.turn_taken', 'merge.turn_released'])
})

it('expires an idle turn, releases its shared lease and journals both transitions', async () => {
  vi.useFakeTimers()
  try {
    const lease = { version: 'shared', expiresAt: Date.now() + 15 * 60_000 }
    const store = { take: async () => ({ lease }), release: vi.fn(async () => {}) }
    const journal = vi.fn()
    const started = vi.fn()
    let progress: (() => void) | undefined
    const result = withMergeTurn(store, new AbortController().signal, () => {}, () => {}, journal, async turn => {
      progress = turn?.progress
      started()
      return new Promise<void>(() => {})
    }, { prepare: async () => ({ computer: 'Workshop', limitMs: 15 * 60_000 }) })
    const rejected = expect(result).rejects.toThrow(/exceeded the project merge turn limit/)
    await vi.advanceTimersByTimeAsync(4 * 60_000)
    expect(started).toHaveBeenCalledOnce()
    progress?.()
    await vi.advanceTimersByTimeAsync(4 * 60_000)
    expect(store.release).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60_000)
    await rejected
    expect(store.release).toHaveBeenCalledWith(lease, expect.any(AbortSignal))
    expect(journal.mock.calls).toEqual([
      ['merge.turn_taken', lease], ['merge.turn_expired', lease], ['merge.turn_released', lease],
    ])
  } finally {
    vi.useRealTimers()
  }
})

it('stops after a held turn gives way for the same head three times, with a notice', async () => {
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  task.approvedHead = head
  const notices: string[] = []
  for (let attempt = 0; attempt < 3; attempt++) {
    notices.push(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
      ...options,
      turnOverruns: value => { task.mergeTurnOverruns = value },
      runAttempt: (finish, validate) => withMergeTurn(undefined, new AbortController().signal, validate, vi.fn(), vi.fn(), async () => {
        throw new MergeTurnDeferred(MERGE_MEMORY_NOTICE)
      }, { prepare: async () => ({ computer: 'Workshop', limitMs: 60_000 }) }),
    }))
  }
  expect(notices.slice(0, 2)).toEqual([new MergeTurnDeferred(MERGE_MEMORY_NOTICE).message, new MergeTurnDeferred(MERGE_MEMORY_NOTICE).message])
  expect(notices[2]).toBe(`Merge checks take longer than the project allows on Workshop. The last try gave up the turn: ${MERGE_MEMORY_NOTICE} ${MERGE_TURN_STOP_ACTION}`)
  expect(merged).toBe(false)
})

it.each(['combined', 'wrong tree', 'conflict', 'too many heads', 'single head'])(
  'checks a peer request with %s',
  async scenario => {
    vi.spyOn(gitModule, 'hostGithub').mockResolvedValue(JSON.stringify({ default_branch: 'main' }))
    const first = head
    const branch = (name: string, path: string) => {
      sh(repo, 'switch', '-qc', name, 'main')
      write(path, name + '\n')
      commit()
      return head
    }
    const second = branch('second', 'second.txt')
    const third = branch('third', 'third.txt')
    const heads = [first, second, third]
    const chain = await mergeChain(repo, base, heads)
    expect(chain?.heads).toEqual(heads)

    const single = scenario === 'single head'
    const singleTree = sh(repo, 'rev-parse', first + '^{tree}')
    const tree = single || scenario === 'wrong tree' ? singleTree : chain!.tree
    if (scenario === 'conflict') heads[1] = branch('conflict', 'feature')
    if (scenario === 'too many heads') heads.unshift(...Array<string>(8).fill(first))
    sh(repo, 'push', '-q', 'origin', '--all')

    const check = vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) => {
      expect(existsSync(join(cwd, 'feature'))).toBe(true)
      expect(existsSync(join(cwd, 'second.txt'))).toBe(!single)
      expect(existsSync(join(cwd, 'third.txt'))).toBe(!single)
      expect(sh(cwd, 'rev-parse', 'HEAD^{tree}')).toBe(single ? sh(repo, 'rev-parse', base + '^{tree}') : tree)
      return { code: 0, signal: null, timedOut: false, output: '' }
    })
    const pass = single || scenario === 'combined'
    expect(await checkPeerMerge({ ...project, folder: repo }, task, {
      base, head: single ? first : third, tree, full: true, ...(single ? {} : { heads }),
    }, { code: 'peer-check', signal: AbortSignal.timeout(20_000) })).toEqual(pass ? peerLines(tree) : false)
    expect(check).toHaveBeenCalledTimes(pass ? 1 : 0)
  },
)

it('runs build proof on the peer only after reconstructing the unpublished task tree', async () => {
  vi.spyOn(gitModule, 'hostGithub').mockResolvedValue(JSON.stringify({ default_branch: 'main' }))
  const command = 'npm test'
  advance('perkos.json', JSON.stringify({ checks: [{ label: 'Tests', command }] }))
  write('unpublished', 'only on the builder\n')
  const tree = await reviewedTree(repo)
  const patch = execFileSync('git', ['diff', '--binary', base, tree], { cwd: repo, encoding: 'utf8' })
  const runner = vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) => {
    expect(cwd).not.toBe(repo)
    expect(await reviewedTree(cwd)).toBe(tree)
    expect(existsSync(join(cwd, 'unpublished'))).toBe(true)
    return { code: 0, signal: null, timedOut: false, output: 'Finished the suite' }
  })
  const input = { base, head: base, tree, full: true, buildSuite: { patch, command, runId: 'build' } }
  const turn = { code: 'peer-build', kind: 'build' as const, signal: AbortSignal.timeout(20_000) }
  const linkedProject = { ...project, folder: repo }
  expect(await checkPeerBuildSuite(linkedProject, task, { ...input, tree: '0'.repeat(40) }, turn, 20)).toBeUndefined()
  expect(runner).not.toHaveBeenCalled()
  expect(await checkPeerBuildSuite(linkedProject, task, input, turn, 20)).toMatchObject({
    label: 'Tests', command, tree, status: 'passed', note: expect.stringContaining('Finished the suite'),
  })
  expect(runner).toHaveBeenCalledOnce()
  expect(sh(repo, 'worktree', 'list')).not.toContain('perkos-merge-peer-')
})

it('reuses its own merge proof with execution lines on the check computer', async () => {
  vi.spyOn(gitModule, 'hostGithub').mockResolvedValue(JSON.stringify({ default_branch: 'main' }))
  sh(repo, 'push', '-q', 'origin', 'task')
  const cache = new CheckCache(dir, 'reviewer')
  const tree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  await runChecks({ folder: repo, full: true, cache, proofProducer: 'build', expectedTree: tree })
  const check = vi.spyOn(shell, 'runShell')
  const prepare = vi.spyOn(setup, 'runWorktreeSetup')
  const turn = { code: 'peer-check', signal: AbortSignal.timeout(20_000) }
  const input = { base, head, tree, full: true, reuseLocalProof: true }
  expect(await checkPeerMerge({ ...project, folder: repo }, task, input, turn, cache)).toEqual(peerLines(tree))
  expect(prepare).toHaveBeenCalledOnce()
  expect(check).toHaveBeenCalledOnce()
  expect(await checkPeerMerge({ ...project, folder: repo }, task, input, turn, cache)).toEqual(peerLines(tree))
  expect(prepare).toHaveBeenCalledOnce()
  expect(check).toHaveBeenCalledOnce()
  expect(await checkPeerMerge({ ...project, folder: repo }, task, { ...input, reuseLocalProof: false }, turn, cache)).toEqual(peerLines(tree))
  expect(prepare).toHaveBeenCalledTimes(2)
  expect(check).toHaveBeenCalledTimes(2)
})

it('makes a merge check for another computer in its step\'s folder of the task and removes it after the check', async () => {
  vi.spyOn(gitModule, 'hostGithub').mockResolvedValue(JSON.stringify({ default_branch: 'main' }))
  sh(repo, 'push', '-q', 'origin', 'task')
  const data = join(dir, 'data')
  mkdirSync(data)
  const storage = new WorkFolder(data)
  useWorkFolderTemp(storage)
  try {
    const taskFolder = storage.taskTmp(task.id)
    const checkouts: string[] = []
    const runShell = shell.runShell
    vi.spyOn(shell, 'runShell').mockImplementation(async args => {
      checkouts.push(args.cwd)
      expect(existsSync(args.cwd)).toBe(true)
      return runShell(args)
    })
    const tree = sh(repo, 'rev-parse', 'HEAD^{tree}')
    const passed = await withTaskStep(task.id, 'merge', () => storage.taskTmp(task.id), () => checkPeerMerge({ ...project, folder: repo }, task,
      { base, head, tree, full: true }, { code: 'peer-check', signal: AbortSignal.timeout(20_000) }, new CheckCache(dir, 'peer')))
    expect(passed).toEqual(peerLines(tree))
    expect(checkouts).toHaveLength(1)
    expect(dirname(dirname(checkouts[0]!))).toBe(taskFolder)
    await expect.poll(() => existsSync(dirname(checkouts[0]!))).toBe(false)
    expect(existsSync(taskFolder)).toBe(true)
    expect(sh(repo, 'worktree', 'list')).not.toContain('perkos-merge-peer-')
  } finally { releaseWorkFolderTemp(storage) }
})

it.each([
  { scenario: 'merger linked', worker: 'studio' },
  { scenario: 'the linked worker sends only a passing verdict', worker: 'studio', peerResult: 'verdict only' },
  { scenario: 'the linked worker sends passing lines for the wrong tree', worker: 'studio', peerResult: 'wrong tree' },
  { scenario: 'no merger set', worker: 'peer', mergerSet: false },
  { scenario: 'linked worker fails a check this task broke', worker: 'studio', peerResult: 'fails', here: 'fails' },
  { scenario: 'linked worker fails because main is broken', worker: 'studio', peerResult: 'fails', here: 'main broken' },
  { scenario: 'linked worker times out', worker: 'studio', peerResult: 'times out' },
  { scenario: 'the merger is offline', worker: 'peer', mergerOffline: true },
  { scenario: 'the merger does not answer the capability probe', worker: 'peer', mergerUnresponsive: true },
  { scenario: 'the linked computers were online minutes ago and stay offline', worker: 'builder', mergerOffline: true, peerOffline: true, peerSeenMinutesAgo: 1 },
  { scenario: 'no linked computer was online in the last ten minutes', worker: 'builder', mergerOffline: true, peerOffline: true, peerSeenMinutesAgo: 11 },
  { scenario: 'the merger built the task', worker: 'builder', builderIsMerger: true },
])('routes reviewer merge checks when $scenario', async ({
  worker, mergerSet = true, peerResult = 'passes', here = 'passes', mergerOffline, mergerUnresponsive, peerOffline, peerSeenMinutesAgo, builderIsMerger,
}) => {
  advance('main-only', 'Changed after review\n')
  const origin = join(dir, 'origin')
  const studio = { id: 'studio', name: 'Mac Studio', state: mergerOffline ? 'offline' : 'online', folder: join(dir, 'studio') }
  const peer = { id: 'peer', name: 'Peer', state: peerOffline ? 'offline' : 'online', folder: join(dir, 'peer'),
    ...(peerSeenMinutesAgo !== undefined && { lastSeenAt: Date.now() - peerSeenMinutesAgo * 60_000 }) }
  const selected = [studio, peer].find(computer => computer.id === worker)
  const computers = mergerSet && !builderIsMerger ? [peer, studio] : [peer]
  const builderName = builderIsMerger ? studio.name : 'Builder'
  const waits = !!peerOffline && peerSeenMinutesAgo! < 10
  const ranHere = !selected || peerResult !== 'passes'
  const verdictOnly = peerResult === 'verdict only' || peerResult === 'wrong tree'
  const merges = here === 'passes'
  if (builderIsMerger) task.ownerNode = studio.id
  // A short check limit keeps the peer's time limit apart from the ten-minute wait for a linked computer.
  if (peerResult === 'times out') project.checkMinutes = 7
  for (const { folder } of computers) {
    sh(dir, 'clone', '-q', '--single-branch', origin, folder)
    expect(() => sh(folder, 'cat-file', '-e', head)).toThrow()
  }
  sh(repo, 'push', '-q', 'origin', 'task')
  project = { ...project, folder: repo, ...(mergerSet && { merger: { nodeId: studio.id, agentId: 'merger', name: 'Merger' } }) }
  Object.assign(task, { approvalBy: 'reviewer', dispatchState: 'awaiting_merge', approvedHead: head, reviewTree: sh(repo, 'rev-parse', 'HEAD^{tree}') })
  task.reviewedAt = review.finishedAt
  const earlier: Task = { ...task, id: 'earlier', reviewedAt: review.finishedAt! - 1 }
  const board = mergerSet && !builderIsMerger ? [task] : [earlier, task]

  vi.spyOn(gitModule, 'hostGithub').mockImplementation(github)
  const realGit = gitModule.git
  vi.spyOn(gitModule, 'git').mockImplementation(async (folder, args, ...rest) =>
    computers.some(computer => computer.folder === folder) && args.join(' ') === 'remote get-url origin'
      ? { code: 0, stdout: 'https://github.com/a/b.git', stderr: '' }
      : realGit(folder, args, ...rest))
  const workOn = (computer: typeof peer): Work => Object.assign(Object.create(Work.prototype), {
    ctx: {
      projects: { task: () => task, project: () => ({ ...project, folder: computer.folder }) },
      nodes: { self: () => computer }, get: () => undefined,
    },
    peerMergeJobs: new Map(), freeForMergeChecks: () => 0, workFinished: () => {},
    recentMergeCheckTime: async () => computer === studio ? 10_000 : 1_000,
  })
  const workers = new Map(computers.map(computer => [computer.id, workOn(computer)]))
  const call = vi.fn(async (id: string, method: string, args: unknown[]) => {
    if (method === 'tasks.mergeCheckComputer' && id === studio.id && mergerUnresponsive) return new Promise(() => {})
    const worker = workers.get(id)!
    if (method === 'tasks.mergeCheckComputer') return worker.mergeCheckComputer(task.projectId, true)
    const [taskId, token, expiresAt, input] = args as [string, string, number, MergeCheckInput | undefined]
    if (input && verdictOnly) return peerResult === 'verdict only' ? 'passed' : peerLines('0'.repeat(40))
    return worker.peerMergeCheck(task.ownerNode!, taskId, token, expiresAt, input)
  })
  const take = vi.fn(async () => ({ lease: { version: 'lease', expiresAt: Date.now() + 60_000 } }))
  const peerLimit = new AbortController()
  const builderGit = realpathSync(join(repo, '.git'))
  const runs: string[] = []
  const check = vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd, signal }) => {
    expect(take).not.toHaveBeenCalled()
    const gitDir = sh(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir')
    const where = gitDir === builderGit ? /perkos-(?:merge-base|base-recheck)-/.test(cwd) ? 'base here' : 'here'
      : computers.find(computer => realpathSync(join(computer.folder, '.git')) === gitDir)!.id
    runs.push(where)
    expect(existsSync(join(cwd, 'feature'))).toBe(where !== 'base here')
    expect(existsSync(join(cwd, 'main-only'))).toBe(true)
    earlier.status = 'Done'
    if (where === 'here' || where === 'base here') {
      const failed = where === 'here' ? here !== 'passes' : here === 'main broken'
      return { code: failed ? 1 : 0, signal: null, timedOut: false,
        output: failed ? 'Error: check failed' : where === 'base here' && selected && !ranHere ? 'Tests  2 passed (2)' : '' }
    }
    // The builder is not parked while a linked computer runs its checks, so it stays awake and out of updates.
    expect((builder as unknown as { waitingForMergeTurn: Set<AbortController> }).waitingForMergeTurn.size).toBe(0)
    if (peerResult === 'times out') {
      // The builder's limit for this peer ends while its check still runs; the peer's check then stops too.
      peerLimit.abort()
      await new Promise(resolve => signal!.addEventListener('abort', resolve, { once: true }))
      return { code: null, signal: null, timedOut: false, output: '' }
    }
    const passed = peerResult === 'passes'
    return { code: passed ? 0 : 1, signal: null, timedOut: false, output: passed ? 'Tests  2 passed (2)' : 'Tests  1 failed | 1 passed (2)' }
  })
  const record = vi.fn()
  const builder = Object.assign(Object.create(Work.prototype), {
    ctx: {
      nodes: { self: () => ({ id: task.ownerNode, name: builderName }), list: () => computers, call },
      projects: { task: () => task, project: () => project, board: () => board, owns: () => true, record },
      oplog: { write: vi.fn() }, get: () => undefined,
    },
    mergeCheckStops: new Map(), waitingForMergeTurn: new Set(), mergeLineHolder: new Map(), mergeWaitNotifications: new Map(),
    mergeTurnStore: () => ({ take, release: async () => {} }),
    recentMergeCheckTime: async () => undefined, freeForMergeChecks: () => 0, workFinished: () => {},
    mergeOptions: () => ({ builderComputer: builderName }),
  }) as { inMergeLine<T>(task: Task, job: (options: MergeOptions) => Promise<T>): Promise<T> }
  const reusedChecks = vi.fn()
  const workerWait = new AbortController()
  const realTimeout = AbortSignal.timeout.bind(AbortSignal)
  let limitTaken = false
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    if (ms === 600_000 && waits) return workerWait.signal
    if (ms === 7 * 60_000 && peerResult === 'times out' && !limitTaken) {
      limitTaken = true
      return peerLimit.signal
    }
    return realTimeout(ms)
  })
  const pending = builder.inMergeLine(task, routing => mergeReviewedTask(repo, project, task, review, task.ownerNode!, github, approved, undefined, {
    ...options, ...routing, attempts: 1, reusedChecks,
  }))
  let notice: string
  try {
    if (waits) {
      await expect.poll(() => record.mock.lastCall?.[1]?.reviewNotice, { timeout: 10_000 }).toBe('Waiting for checks on a linked computer with the project folder')
      expect(timeout).toHaveBeenCalledWith(600_000)
      expect(check).not.toHaveBeenCalled()
      expect(take).not.toHaveBeenCalled()
    }
  } finally {
    workerWait.abort()
    notice = await pending
  }
  if (here === 'main broken') expect(notice).toMatch(/^Checks fail without this change:/)
  else expect(notice).toBe(merges ? "Merged by PerkOS Runtime after Reviewer's review" : 'Waiting for you: checks: node -e "process.exit(0)"')
  expect(notice).not.toContain('linked computer could not pass')
  const probed = call.mock.calls.filter(([, method]) => method === 'tasks.mergeCheckComputer').map(([id]) => id)
  expect(probed).toEqual(mergerUnresponsive ? [studio.id, peer.id] : selected ? [selected.id] : [])
  expect(call.mock.calls.filter(([, method, args]) => method === 'tasks.peerMergeCheck' && args[3]).map(([id]) => id)).toEqual(selected ? [selected.id] : [])
  expect(runs).toEqual([...selected && !verdictOnly ? [selected.id] : [], ...ranHere ? ['here'] : [],
    ...(!ranHere || !merges) ? ['base here'] : []])
  expect(take).toHaveBeenCalledTimes(merges ? 1 : 0)
  expect(limitTaken).toBe(peerResult === 'times out')
  if (peerOffline) expect(record.mock.calls.some(([, fields]) => fields?.reviewNotice?.startsWith('Waiting for checks'))).toBe(waits)
  const checkNote = selected && !verdictOnly ? peerResult === 'passes' ? `Merge checks ran on ${selected.name}.` : `Merge checks failed on ${selected.name}; ran here to find which.`
    : peerOffline || verdictOnly ? "No linked computer could run the merge checks; they ran on the builder's computer."
      : `Merge checks ran on the builder's computer (${builderName}).`
  const tree = sh(repo, 'merge-tree', '--write-tree', base, head)
  const details = selected && (peerResult === 'passes' || peerResult === 'fails')
    ? `\nRan on ${selected.name} · ${fixtureCheck} · ${peerResult === 'passes' ? 'Exit 0 · Tests  2 passed (2)' : 'Exit 1 · Tests  1 failed | 1 passed (2)'} · Tree ${tree}` : ''
  const failure = merges ? '' : `\nMerge checks failed on tree ${tree}: ${fixtureCheck}`
  expect(reusedChecks).toHaveBeenLastCalledWith(checkNote + failure + details)
})

it('merges on a legacy computer and then on an updated computer sharing the same project', async () => {
  const origin = join(dir, 'origin')
  scratchPush(dir, origin)
  const success = "Merged by PerkOS Runtime after Reviewer's review"
  const legacy = gitMergeTurnStore(task.pushRepo!, project.id, 'TASK-1')
  const stop = AbortSignal.timeout(20_000)
  const checkHolders: unknown[] = []
  vi.spyOn(shell, 'runShell').mockImplementation(async () => {
    checkHolders.push(await legacy.observe!(stop))
    return { code: 0, signal: null, timedOut: false, output: '' }
  })
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...options, runAttempt: (check, validate) => withMergeTurn(legacy, stop, validate, vi.fn(), vi.fn(), async turn => {
      expect(await legacy.observe!(stop)).toEqual({ code: 'TASK-1', startedAt: expect.any(Number) })
      return check(turn)
    }, { pollMs: 10 }),
  })).toBe(success)
  expect(merged).toBe(true)
  expect(checkHolders).toEqual([{ code: 'TASK-1', startedAt: expect.any(Number) }])
  expect(sh(origin, 'tag', '--list', 'perkos-merge-turn/*')).toBe('')
  base = sh(origin, 'rev-parse', 'main')

  const second = join(dir, 'second-computer')
  sh(dir, 'clone', origin, second)
  repo = second
  sh(repo, 'config', 'user.name', 'Test')
  sh(repo, 'config', 'user.email', 'test@example.com')
  sh(repo, 'switch', '-c', 'task')
  write('second-feature', 'new on the updated computer\n')
  commit()
  task = { ...task, id: 'second-task', ownerNode: 'updated', pr: 'https://github.com/a/b/pull/2', reviewTree: sh(repo, 'rev-parse', 'HEAD^{tree}') }
  merged = false
  const store = gitMergeTurnStore(task.pushRepo!, project.id)
  const journal = vi.fn()
  expect(await mergeReviewedTask(repo, project, task, review, 'updated', github, approved, undefined, {
    ...options, beforeTurn: vi.fn(), runAttempt: (check, validate) => withMergeTurn(store, stop, validate, vi.fn(), journal, check, {
      pollMs: 10, prepare: async () => ({ computer: 'Updated', limitMs: 30_000 }),
    }),
  })).toBe(success)
  expect(merged).toBe(true)
  expect(checkHolders).toEqual([{ code: 'TASK-1', startedAt: expect.any(Number) }, undefined])
  expect(journal.mock.calls.map(([event]) => event)).toEqual(['merge.turn_taken', 'merge.turn_released'])
})

it.each([false, true])('checks while another computer holds the turn and rechecks only if main moves (%s)', async moved => {
  const origin = join(dir, 'origin')
  scratchPush(dir, origin)
  const holder = gitMergeTurnStore(task.pushRepo!, project.id, 'TASK-1')
  const store = gitMergeTurnStore(task.pushRepo!, project.id, 'TASK-2')
  const stop = AbortSignal.timeout(20_000)
  const occupied = await holder.take(Date.now() + 30_000, stop)
  expect(occupied).toBeDefined()
  const checked: { base: string; holder?: string; feature: string }[] = []
  vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) => {
    const owner = await store.observe!(stop)
    checked.push({
      base: sh(cwd, 'rev-parse', 'HEAD'),
      holder: typeof owner === 'object' ? owner.code : owner,
      feature: sh(cwd, 'show', ':feature'),
    })
    return { code: 0, signal: null, timedOut: false, output: '' }
  })
  const waiting = vi.fn()
  const reusedChecks = vi.fn()
  const journal = vi.fn()
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const api = async (args: string[]) => {
    if (args.includes('PUT')) expect(await store.observe!(stop)).toMatchObject({ code: 'TASK-2' })
    return github(args)
  }
  const result = mergeReviewedTask(repo, project, task, review, 'owner', api, approved, undefined, {
    ...options, beforeTurn: vi.fn(), reusedChecks, waitingToRetry: waiting,
    runAttempt: (finish, validate, notice) => withMergeTurn(store, stop, validate, notice!, journal, finish, { pollMs: 30 }),
  })
  try {
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(
      `${MERGE_TURN_WAITING} (held by TASK-1).`, expect.objectContaining({ holder: 'TASK-1', since: expect.any(Number), holderSince: expect.any(Number) }),
    ), { timeout: 15_000 })
    expect(checked).toEqual([{ base: seedBase, holder: 'TASK-1', feature: 'new' }])
    expect(merged).toBe(false)
    if (moved) advance('main-only.txt', 'A different task merged\n')
  } finally {
    await holder.release(occupied!.lease)
    await result
  }
  expect(await result).toContain('Merged by PerkOS Runtime')
  expect(checked).toEqual([
    { base: seedBase, holder: 'TASK-1', feature: 'new' },
    ...(moved ? [{ base, holder: 'TASK-2', feature: 'new' }] : []),
  ])
  expect(reusedChecks).toHaveBeenLastCalledWith(moved ? 'Merge checks ran again because main moved.' : '')
  if (moved) expect(waiting).toHaveBeenCalledWith(MERGE_BASE_MOVED)
  expect(journal.mock.calls.map(([event]) => event)).toEqual(['merge.turn_taken', 'merge.turn_released'])
  expect(sh(origin, 'tag', '--list', 'perkos-merge-turn/*')).toBe('')
})

it('merges a second task while the first task is still running merge checks', async () => {
  const origin = join(dir, 'origin')
  scratchPush(dir, origin)
  const firstStore = gitMergeTurnStore(task.pushRepo!, project.id, 'TASK-1')
  const secondStore = gitMergeTurnStore(task.pushRepo!, project.id, 'TASK-2')
  const second = join(dir, 'second-computer')
  sh(dir, 'clone', '-q', origin, second)
  sh(second, 'switch', '-qc', 'second-task')
  writeFileSync(join(second, 'second-feature'), 'a separate change\n')
  sh(second, 'add', 'second-feature')
  sh(second, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Second task')
  const secondHead = sh(second, 'rev-parse', 'HEAD')
  const secondTask = { ...task, id: 't2', branch: 'second-task', pr: 'https://github.com/a/b/pull/2', reviewTree: sh(second, 'rev-parse', 'HEAD^{tree}') }
  const stop = AbortSignal.timeout(20_000)
  let secondMerged = false
  const secondApi = async (args: string[]) => {
    if (args.includes('PUT')) {
      expect(args).toContain('repos/a/b/pulls/2/merge')
      expect(args).toContain(`sha=${secondHead}`)
      expect(await secondStore.observe!(stop)).toMatchObject({ code: 'TASK-2' })
      secondMerged = true
      return JSON.stringify({ merged: true })
    }
    if (args.includes('repos/a/b/pulls/2')) {
      const pr = JSON.parse(await github(args))
      return JSON.stringify({ ...pr, head: { ...pr.head, ref: secondTask.branch, sha: secondHead } })
    }
    return github(args)
  }
  let releaseChecks!: () => void
  const finishChecks = new Promise<void>(resolve => { releaseChecks = resolve })
  const firstCheck = vi.spyOn(shell, 'runShell').mockImplementation(async () => {
    await finishChecks
    return { code: 0, signal: null, timedOut: false, output: '' }
  })
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const first = mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...options, beforeTurn: vi.fn(),
    runAttempt: (finish, validate) => withMergeTurn(firstStore, stop, validate, vi.fn(), vi.fn(), finish, { pollMs: 10 }),
  })
  try {
    await vi.waitFor(() => expect(firstCheck).toHaveBeenCalled(), { timeout: 15_000 })
    expect(await firstStore.observe!(stop)).toBeUndefined()
    expect(await mergeReviewedTask(second, project, secondTask, { ...review, taskId: secondTask.id }, 'owner', secondApi, approved, undefined, {
      ...options, beforeTurn: vi.fn(),
      // The second task's checks pass on a peer with its own check slots.
      peerChecks: async ({ tree }) => ({ name: 'Peer', result: peerLines(tree) }),
      runAttempt: (finish, validate) => withMergeTurn(secondStore, stop, validate, vi.fn(), vi.fn(), finish, { pollMs: 10 }),
    })).toContain('Merged by PerkOS Runtime')
    expect(secondMerged).toBe(true)
    expect(merged).toBe(false)
  } finally {
    releaseChecks()
    await first
  }
  expect(await first).toContain('Merged by PerkOS Runtime')
})

it('holds the merge turn for the check rerun when main moves during the initial checks', async () => {
  const stop = new AbortController().signal
  let holdingTurn = false
  const checked: { base: string; holdingTurn: boolean }[] = []
  vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) => {
    checked.push({ base: sh(cwd, 'rev-parse', 'HEAD'), holdingTurn })
    if (checked.length === 1) advance('main-only.txt', 'main moved during checks\n')
    return { code: 0, signal: null, timedOut: false, output: '' }
  })
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...options, beforeTurn: vi.fn(),
    runAttempt: (finish, validate) => withMergeTurn(undefined, stop, validate, vi.fn(), vi.fn(), finish, {
      prepare: async () => ({ computer: 'Local', limitMs: 60_000 }),
      acquired: () => { holdingTurn = true },
      released: () => { holdingTurn = false },
    }),
  })).toContain('Merged by PerkOS Runtime')
  expect(checked).toEqual([
    { base: seedBase, holdingTurn: false },
    { base, holdingTurn: true },
  ])
  expect(holdingTurn).toBe(false)
})

it.each([false, true])('rechecks with the follower outside the turn when main moves (moves twice: %s)', async movesTwice => {
  const origin = join(dir, 'origin')
  scratchPush(dir, origin)
  const store = gitMergeTurnStore(task.pushRepo!, project.id, 'TASK-1')
  const stop = AbortSignal.timeout(30_000)
  sh(repo, 'switch', '-qc', 'follower', 'main')
  write('follower.txt', 'follower change\n')
  commit()
  const follower = head
  sh(repo, 'switch', '-q', 'task')
  head = sh(repo, 'rev-parse', 'HEAD')
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')

  const checked: unknown[] = []
  vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) => {
    checked.push({
      holder: await store.observe!(stop),
      feature: existsSync(join(cwd, 'feature')),
      follower: existsSync(join(cwd, 'follower.txt')),
      newMain: existsSync(join(cwd, 'main-only.txt')),
      latestMain: existsSync(join(cwd, 'latest-main.txt')),
    })
    if (checked.length === 1) advance('main-only.txt', 'main moved during checks\n')
    if (checked.length === 2 && movesTwice) advance('latest-main.txt', 'main moved again\n')
    return { code: 0, signal: null, timedOut: false, output: '' }
  })
  const waitingToRetry = vi.fn()
  const attemptFinished = vi.fn()
  const journal = vi.fn()
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...options, attempts: 1, beforeTurn: vi.fn(), groupFollowers: () => [follower], waitingToRetry, attemptFinished,
    runAttempt: (finish, validate, notice) => withMergeTurn(store, stop, validate, notice!, journal, finish, { pollMs: 10 }),
  })).toContain('Merged by PerkOS Runtime')
  expect(merged).toBe(true)
  expect(checked).toEqual([
    { holder: undefined, feature: true, follower: true, newMain: false, latestMain: false },
    { holder: undefined, feature: true, follower: true, newMain: true, latestMain: false },
    ...(movesTwice ? [{
      holder: { code: 'TASK-1', startedAt: expect.any(Number) },
      feature: true, follower: false, newMain: true, latestMain: true,
    }] : []),
  ])
  expect(waitingToRetry.mock.calls).toEqual(movesTwice ? [[MERGE_BASE_MOVED], [MERGE_BASE_MOVED]] : [[MERGE_BASE_MOVED]])
  expect(retries).toEqual(['Main moved. Checking together with the approved tasks behind it.'])
  expect(attemptFinished.mock.calls.map(([{ attempt, outcome, reason, permanent }]) => ({ attempt, outcome, reason, permanent }))).toEqual([
    { attempt: 1, outcome: 'blocked', reason: MERGE_BASE_MOVED, permanent: false },
    { attempt: 2, outcome: 'merged', reason: null, permanent: false },
  ])
  expect(journal.mock.calls.map(([event]) => event)).toEqual([
    'merge.turn_taken', 'merge.turn_released', 'merge.turn_taken', 'merge.turn_released',
  ])
  expect(sh(origin, 'tag', '--list', 'perkos-merge-turn/*')).toBe('')
})

it.each([
  { outcome: 'peer-passed group', checked: [], passed: true, peerPasses: true },
  { outcome: 'passing group', checked: [true], passed: true },
  { outcome: 'failing group', checked: [true, false], passed: false },
  { outcome: 'conflicting follower', checked: [false], passed: undefined },
])('checks a $outcome before taking the merge turn', async ({ checked, passed, peerPasses }) => {
  sh(repo, 'switch', '-qc', 'follower', 'main')
  write('follower.txt', 'follower change\n')
  if (passed === undefined) write('feature', 'conflicting change\n')
  commit()
  const follower = head
  sh(repo, 'switch', '-q', 'task')
  head = sh(repo, 'rev-parse', 'HEAD')
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')

  const groupFollowers = vi.fn(() => [follower])
  const groupStarted = vi.fn()
  const groupChecked = vi.fn()
  const reusedChecks = vi.fn()
  const waitingToRetry = vi.fn()
  const beforeTurn = vi.fn()
  const peerChecks = vi.fn(async ({ tree }: MergeCheckInput) => peerPasses ? { name: 'Peer', result: peerLines(tree) } : false as const)
  const writeJournal = vi.fn()
  const runAttempt = vi.fn()
  const check = vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) => {
    expect(runAttempt).not.toHaveBeenCalled()
    expect(existsSync(join(cwd, 'feature'))).toBe(true)
    const hasFollower = existsSync(join(cwd, 'follower.txt'))
    if (hasFollower) {
      expect(groupStarted).toHaveBeenCalledExactlyOnceWith([follower])
      expect(peerChecks).toHaveBeenCalledTimes(1)
    }
    expect(hasFollower).toBe(checked[check.mock.calls.length - 1])
    return { code: hasFollower && passed === false ? 1 : 0, signal: null, timedOut: false, output: '' }
  })

  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...options, attempts: 1, beforeTurn, groupFollowers, groupStarted, groupChecked, reusedChecks, waitingToRetry, peerChecks,
    checkTurn: { code: task.id, log: { write: writeJournal } as never },
    runAttempt: finish => { runAttempt(); return finish() },
  })).toContain('Merged by PerkOS Runtime')
  expect(merged).toBe(true)
  expect(check).toHaveBeenCalledTimes(checked.length)
  expect(groupFollowers).toHaveBeenCalledTimes(1)
  expect(runAttempt).toHaveBeenCalledTimes(1)
  expect(peerChecks).toHaveBeenCalledTimes(passed === false ? 2 : 1)
  expect(waitingToRetry).not.toHaveBeenCalled()
  const events = writeJournal.mock.calls.filter(([, event]) => event === 'merge.group_checked')
  if (passed === undefined) {
    expect(groupStarted).not.toHaveBeenCalled()
    expect(groupChecked).not.toHaveBeenCalled()
    expect(events).toEqual([])
  } else {
    expect(groupChecked).toHaveBeenCalledExactlyOnceWith({ base, heads: [head, follower], tree: expect.any(String), passed,
      ...(peerPasses && { checkComputer: 'Peer', checkNotes: [expect.stringContaining('Ran on Peer')] }) })
    const [{ tree }] = groupChecked.mock.calls[0]!
    expect(peerChecks).toHaveBeenNthCalledWith(1, { base, head: follower, tree, full: project.access === 'full', heads: [head, follower], mergeAttemptId: expect.any(String) }, undefined, undefined)
    expect(events).toEqual([['info', 'merge.group_checked', expect.objectContaining({ data: { tree, heads: 2, passed } })]])
  }
  if (passed) expect(reusedChecks).toHaveBeenLastCalledWith(expect.stringContaining('Merge checks ran once for this task and 1 more approved tasks.'))
  expect(retries).toEqual(passed === false
    ? ['Merge checks failed for the approved tasks checked together. Checking this task alone.']
    : [])
})

it.each([
  { scenario: 'the first task before its turn', first: true, firstMerged: false, precheck: true },
  { scenario: 'the follower before the first task merges', first: false, firstMerged: false, precheck: true },
  { scenario: 'the follower after the first task merges', first: false, firstMerged: true, precheck: true },
  { scenario: 'the follower built and checked by the merger', first: false, firstMerged: true, precheck: true, builderIsMerger: true },
  { scenario: 'the follower inside its turn', first: false, firstMerged: true, precheck: false },
  { scenario: 'the follower after the leader changed the check command', first: false, firstMerged: true, precheck: true, differentChecks: true },
])('evaluates passing group proof for $scenario', async ({ first, firstMerged, precheck, builderIsMerger, differentChecks }) => {
  const changedCommand = 'npx vitest run'
  if (differentChecks) { write('perkos.json', JSON.stringify({ checks: [changedCommand] })); commit() }
  const leader = head
  sh(repo, 'switch', '-qc', 'follower', 'main')
  write('follower.txt', 'follower change\n')
  commit()
  const follower = head
  const chain = await mergeChain(repo, base, [leader, follower])
  expect(chain?.heads).toEqual([leader, follower])
  const record = { base, heads: chain!.heads, tree: chain!.tree, note: 'Merge checks passed for both tasks.' }
  if (firstMerged) {
    sh(repo, 'switch', '-q', 'main')
    sh(repo, 'merge', '--no-ff', '-m', 'Merge first pull request', leader)
    sh(repo, 'push', '-q', 'origin', 'main')
    base = sh(repo, 'rev-parse', 'HEAD')
  }
  task.branch = first ? 'task' : 'follower'
  sh(repo, 'switch', '-q', task.branch)
  head = sh(repo, 'rev-parse', 'HEAD')
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  response = (route, value) => /\/pulls\/\d+$/.test(route)
    ? { ...value, head: { ...value.head, ref: task.branch } } : value

  const reusedChecks = vi.fn()
  const groupProof = vi.fn(() => record)
  const groupFollowers = vi.fn(() => first ? [follower] : [])
  const peerChecks = vi.fn(async () => false as const)
  const writeJournal = vi.fn()
  const check = vi.spyOn(shell, 'runShell').mockResolvedValue({ code: 0, signal: null, timedOut: false, output: '' })
  scratchPush(dir, join(dir, 'origin'))
  const store = gitMergeTurnStore(task.pushRepo!, project.id)
  const stop = AbortSignal.timeout(20_000)

  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...options, attempts: 1, beforeTurn: precheck ? vi.fn() : undefined, groupProof, groupFollowers, reusedChecks, peerChecks,
    reviewerChecks: builderIsMerger ? 'builder' : undefined,
    checkTurn: { code: task.id, log: { write: writeJournal } as never },
    runAttempt: (finish, validate, notice) => withMergeTurn(store, stop, validate, notice!, vi.fn(), finish, { pollMs: 10 }),
  })).toContain('Merged by PerkOS Runtime')
  expect(merged).toBe(true)
  expect(groupProof).toHaveBeenCalledExactlyOnceWith(head)
  const events = writeJournal.mock.calls.filter(([, event]) => event === 'merge.group_reused')
  if ((first || firstMerged) && !differentChecks) {
    expect(check).not.toHaveBeenCalled()
    expect(groupFollowers).not.toHaveBeenCalled()
    expect(peerChecks).not.toHaveBeenCalled()
    expect(reusedChecks).toHaveBeenCalledExactlyOnceWith(record.note)
    expect(events).toEqual([['info', 'merge.group_reused', expect.objectContaining({ data: { tree: record.tree, heads: 2 } })]])
  } else {
    expect(check).toHaveBeenCalledTimes(1)
    if (differentChecks) {
      expect(sh(repo, 'merge-tree', '--write-tree', base, head)).toBe(record.tree)
      expect(check).toHaveBeenCalledWith(expect.objectContaining({ command: expect.stringContaining(changedCommand) }))
    }
    expect(peerChecks).toHaveBeenCalledTimes(1)
    expect(reusedChecks).not.toHaveBeenCalledWith(record.note)
    expect(events).toEqual([])
  }
})

it.each(['stale pull request base', 'refused push', 'different train tree'])('merges two approved tasks with %s on unchanged main', async scenario => {
  const leader = head
  advance('main-only.txt', 'Already on main\n')
  const checkedBase = base
  sh(repo, 'switch', '-qc', 'follower', seedBase)
  write('follower.txt', 'Follower change\n')
  commit()
  const follower = head
  sh(repo, 'switch', '-qc', 'later', seedBase)
  write('later.txt', 'Later approved change\n')
  commit()
  const later = head
  const buildChain = mergeChain
  const combined = (await buildChain(repo, base, [leader, follower]))!
  const leaderTree = (await buildChain(repo, base, [leader]))!.tree
  const origin = join(dir, 'origin')
  scratchPush(dir, origin)
  const rawSecret = 'example-user:example-password'
  const basicSecret = Buffer.from(rawSecret).toString('base64')
  if (scenario === 'refused push') {
    writeFileSync(join(origin, 'hooks', 'pre-receive'), `#!/bin/sh
read before next ref
if [ "$(git show -s --format=%s "$next")" = 'PerkOS combined check' ]; then
  # The request id differs on each push, as GitHub's does: equal failures are still recognised.
  echo "Direct updates require a pull request (request $$)" >&2
  echo 'https://${rawSecret}@example.com/repo' >&2
  echo 'Authorization: Basic ${basicSecret}' >&2
  exit 1
fi
`, { mode: 0o755 })
  }
  if (scenario === 'different train tree') {
    vi.spyOn(mergeGroup, 'mergeChain').mockImplementation(async (folder, start, heads, settings) => {
      const chain = await buildChain(folder, start, heads, settings)
      return chain && start === checkedBase && heads.length === 1 ? { ...chain, tree: combined.tree } : chain
    })
  }
  const api = vi.fn(async (args: string[]) => {
    const route = args.find(arg => arg.startsWith('repos/'))!
    const live = sh(origin, 'rev-parse', 'main')
    if (route.includes('/git/ref/')) return JSON.stringify({ object: { sha: live } })
    if (args.includes('PUT')) {
      const chain = (await buildChain(repo, live, [head]))!
      const commit = sh(repo, 'commit-tree', chain.tree, '-p', live, '-p', head, '-m', 'GitHub merge')
      sh(repo, 'push', '-q', 'origin', commit + ':refs/heads/main')
      return JSON.stringify({ merged: true })
    }
    if (route.includes('/pulls/')) return JSON.stringify({
      number: Number(route.split('/').pop()), state: 'open', mergeable_state: 'clean',
      head: { sha: head, ref: task.branch, repo: { full_name: 'a/b' } },
      base: { sha: seedBase, ref: 'main', repo: { full_name: 'a/b' } },
    })
    return JSON.stringify({ default_branch: 'main' })
  })
  const advanceCheckedMain = vi.fn(gitModule.gitAdvanceCheckedMain)
  const journal = vi.fn()
  const waitingToRetry = vi.fn()
  const checks: boolean[] = []
  vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) => {
    checks.push(existsSync(join(cwd, 'feature')) && existsSync(join(cwd, 'follower.txt')))
    if (checks.length <= (scenario === 'stale pull request base' ? 1 : 3)) expect(sh(origin, 'rev-parse', 'main')).toBe(checkedBase)
    return { code: 0, signal: null, timedOut: false, output: '' }
  })
  let proof: ReturnType<NonNullable<MergeOptions['groupProof']>>
  for (const [index, branch] of ['task', 'follower'].entries()) {
    sh(repo, 'switch', '-q', branch)
    head = sh(repo, 'rev-parse', 'HEAD')
    task = { ...task, branch, pr: 'https://github.com/a/b/pull/' + (index + 1), approvedHead: head, reviewTree: sh(repo, 'rev-parse', 'HEAD^{tree}') }
    expect(await mergeReviewedTask(repo, project, task, review, 'owner', api, approved, undefined, {
      ...options, beforeTurn: () => {}, groupFollowers: () => index === 0 ? [follower] : [later],
      runAttempt: async (finish, _validate, _waiting, _fullTime, beforeTake) => {
        await beforeTake?.(new AbortController().signal)
        return finish()
      },
      groupProof: () => proof,
      groupChecked: group => { if (group.passed) proof = { ...group, note: 'Group checks passed.' } },
      train: { advance: advanceCheckedMain, eligible: async heads => heads, reject: () => false, invalidate: () => { proof = undefined } },
      checkTurn: { code: task.id, log: { write: journal } as never }, waitingToRetry,
    })).toContain('Merged by PerkOS Runtime')
  }
  expect(sh(origin, 'rev-parse', 'main^{tree}')).toBe(combined.tree)
  const failures = journal.mock.calls.filter(([, event]) => event === 'merge.base_moved').map(([, , fields]) => fields.data)
  const pushes = api.mock.calls.filter(([args]) => args.includes('PUT'))
  if (scenario === 'stale pull request base') {
    expect(failures).toEqual([])
    expect(checks).toEqual([true])
    expect(advanceCheckedMain).toHaveBeenCalledTimes(2)
    expect(pushes).toHaveLength(0)
  } else {
    expect(checks).toEqual([true, true, false, true])
    expect(advanceCheckedMain).toHaveBeenCalledTimes(scenario === 'refused push' ? 2 : 0)
    expect(pushes).toHaveLength(2)
    expect(failures.map(data => data.attempt)).toEqual([1, 2])
    expect(failures).toEqual(Array(2).fill(expect.objectContaining(scenario === 'refused push' ? {
      comparison: 'guarded update', expected: checkedBase, actual: checkedBase, actualBase: checkedBase,
      pushOutput: expect.arrayContaining([
        expect.stringContaining('Direct updates require a pull request'),
        expect.stringContaining('https://[redacted]@example.com'),
        expect.stringContaining('Authorization: Basic [redacted]'),
      ]),
    } : { comparison: 'train tree', expected: leaderTree, actual: combined.tree, actualBase: checkedBase })))
    expect(JSON.stringify(failures)).not.toContain(rawSecret)
    expect(JSON.stringify(failures)).not.toContain(basicSecret)
    if (scenario === 'refused push') {
      expect(waitingToRetry).toHaveBeenNthCalledWith(1, expect.stringContaining('Direct updates require a pull request'))
    }
    expect(waitingToRetry).toHaveBeenLastCalledWith(expect.stringContaining('Merging the approved tasks one at a time.'))
  }
  expect(waitingToRetry).not.toHaveBeenCalledWith(MERGE_BASE_MOVED)
})

it('lets the next computer take an abandoned turn at expiry and fences off stale releases', async () => {
  const origin = join(dir, 'origin')
  scratchPush(dir, origin)
  const first = gitMergeTurnStore('a/b', project.id)
  const next = gitMergeTurnStore('a/b', project.id)
  const stop = AbortSignal.timeout(10_000)
  const now = vi.spyOn(Date, 'now')
  const expiry = Date.now() + 60_000
  const race = await Promise.allSettled([first.take(expiry, stop), next.take(expiry, stop)])
  const winners = race.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value.lease] : [])
  expect(winners).toHaveLength(1)
  const abandoned = winners[0]!
  now.mockReturnValue(expiry - 1)
  expect(await next.take(expiry + 60_000, stop)).toBeUndefined()
  now.mockReturnValue(expiry)
  const journal = vi.fn()
  await withMergeTurn(next, stop, () => {}, vi.fn(), journal, async () => {
    await expect(first.release(abandoned)).rejects.toThrow()
    expect(await first.take(expiry + 60_000, stop)).toBeUndefined()
  }, { pollMs: 10 })
  expect(journal.mock.calls.map(([event]) => event)).toEqual(['merge.turn_expired', 'merge.turn_taken', 'merge.turn_released'])
  expect(journal.mock.calls[0]?.[1]).toEqual(abandoned)
  expect(sh(origin, 'tag', '--list', 'perkos-merge-turn/*')).toBe('')
})

it('replaces an unknown lease after observing it for one lease period', async () => {
  const origin = join(dir, 'origin')
  scratchPush(dir, origin)
  const name = 'perkos-merge-turn/' + createHash('sha256').update(project.id).digest('hex')
  sh(origin, 'tag', name, base)
  const store = gitMergeTurnStore('a/b', project.id)
  const stop = AbortSignal.timeout(10_000)
  const start = Date.now()
  const now = vi.spyOn(Date, 'now').mockReturnValue(start)
  expect(await store.take(start + MERGE_TURN_LEASE_MS, stop)).toBeUndefined()
  const expiry = start + MERGE_TURN_LEASE_MS
  now.mockReturnValue(expiry - 1)
  expect(await store.take(expiry + MERGE_TURN_LEASE_MS, stop)).toBeUndefined()
  now.mockReturnValue(expiry)
  const journal = vi.fn()
  const check = vi.fn()
  await withMergeTurn(store, stop, () => {}, vi.fn(), journal, check, { pollMs: 10 })
  expect(check).toHaveBeenCalledOnce()
  expect(journal.mock.calls[0]).toEqual(['merge.turn_expired', { version: base, expiresAt: expiry }])
  expect(sh(origin, 'tag', '--list', name)).toBe('')
})

it('takes over a turn whose expiry was written with a fraction of a millisecond, once it has passed', async () => {
  const origin = join(dir, 'origin')
  scratchPush(dir, origin)
  const name = 'perkos-merge-turn/' + createHash('sha256').update(project.id).digest('hex')
  const start = Date.now()
  const expiry = start + 60_000
  const tree = sh(origin, 'hash-object', '-w', '-t', 'tree', '/dev/null')
  const abandoned = execFileSync('git', ['commit-tree', tree, '-m', `PerkOS merge turn v1 ${expiry}.5 58beb25d-c692-44fd-98b9-3bcada0fb888`], {
    cwd: origin, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'PerkOS merge turn TASK-424', GIT_AUTHOR_EMAIL: 'merge-turn@perkos.invalid', GIT_COMMITTER_NAME: 'PerkOS', GIT_COMMITTER_EMAIL: 'merge-turn@perkos.invalid' },
  }).trim()
  sh(origin, 'tag', name, abandoned)
  const stop = AbortSignal.timeout(10_000)
  const now = vi.spyOn(Date, 'now').mockReturnValue(expiry - 1)
  const holders: unknown[] = []
  expect(await gitMergeTurnStore('a/b', project.id).take(expiry + 60_000, stop, holder => { holders.push(holder) })).toBeUndefined()
  expect(holders).toEqual([expect.objectContaining({ code: 'TASK-424' })])
  now.mockReturnValue(expiry)
  const journal = vi.fn()
  const check = vi.fn()
  await withMergeTurn(gitMergeTurnStore('a/b', project.id), stop, () => {}, vi.fn(), journal, check, { pollMs: 10 })
  expect(check).toHaveBeenCalledOnce()
  expect(journal.mock.calls[0]).toEqual(['merge.turn_expired', { version: abandoned, expiresAt: expiry }])
  expect(sh(origin, 'tag', '--list', name)).toBe('')
})

it('replaces a turn nobody can read after one lease period, though each merge attempt has its own store', async () => {
  const origin = join(dir, 'origin')
  scratchPush(dir, origin)
  const name = 'perkos-merge-turn/' + createHash('sha256').update(project.id).digest('hex')
  const tree = sh(origin, 'hash-object', '-w', '-t', 'tree', '/dev/null')
  const unknown = sh(origin, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', tree, '-m', 'A turn written in a form no computer reads')
  sh(origin, 'tag', name, unknown)
  const stop = AbortSignal.timeout(10_000)
  const start = Date.now()
  const now = vi.spyOn(Date, 'now').mockReturnValue(start)
  expect(await gitMergeTurnStore('a/b', project.id).take(start + MERGE_TURN_LEASE_MS, stop)).toBeUndefined()
  const expiry = start + MERGE_TURN_LEASE_MS
  now.mockReturnValue(expiry - 1)
  expect(await gitMergeTurnStore('a/b', project.id).take(expiry + MERGE_TURN_LEASE_MS, stop)).toBeUndefined()
  now.mockReturnValue(expiry)
  const journal = vi.fn()
  const check = vi.fn()
  await withMergeTurn(gitMergeTurnStore('a/b', project.id), stop, () => {}, vi.fn(), journal, check, { pollMs: 10 })
  expect(check).toHaveBeenCalledOnce()
  expect(journal.mock.calls[0]).toEqual(['merge.turn_expired', { version: unknown, expiresAt: expiry }])
  expect(sh(origin, 'tag', '--list', name)).toBe('')
})

it('recovers its own lease when the server wrote the tag but the push reply was lost', async () => {
  const origin = join(dir, 'origin')
  scratchPush(dir, origin, { loseTurnReply: true })
  const store = gitMergeTurnStore('a/b', project.id)
  const stop = AbortSignal.timeout(10_000)
  const expiry = Date.now() + MERGE_TURN_LEASE_MS
  await expect(store.take(expiry, stop)).rejects.toThrow()
  const tag = sh(origin, 'tag', '--list', 'perkos-merge-turn/*')
  const version = sh(origin, 'rev-parse', tag)
  const journal = vi.fn()
  const check = vi.fn()
  await withMergeTurn(store, stop, () => {}, vi.fn(), journal, check, { pollMs: 10 })
  expect(check.mock.calls[0]?.[0]).toBeDefined()
  expect(journal.mock.calls).toEqual([
    ['merge.turn_taken', { version, expiresAt: expiry }],
    ['merge.turn_released', { version, expiresAt: expiry }],
  ])
  expect(sh(origin, 'tag', '--list', 'perkos-merge-turn/*')).toBe('')
})

it('merges through the local path when the server persistently rejects turn tag pushes', async () => {
  const origin = join(dir, 'origin')
  scratchPush(dir, origin)
  writeFileSync(join(origin, 'hooks', 'pre-receive'), `#!/bin/sh
while read -r old new ref; do
  case "$ref" in refs/tags/perkos-merge-turn/*) exit 1 ;; esac
done
`, { mode: 0o755 })
  const store = gitMergeTurnStore('a/b', project.id)
  const take = vi.spyOn(store, 'take')
  const stop = AbortSignal.timeout(10_000)
  const notice = vi.fn()
  const journal = vi.fn()
  const storeError = vi.fn()
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...options, runAttempt: (check, validate) => withMergeTurn(store, stop, validate, notice, journal, check, {
      pollMs: 10, storeError, waitingHolder: () => 'Workshop',
    }),
  })).toBe("Merged by PerkOS Runtime after Reviewer's review")
  expect(merged).toBe(true)
  expect(take).toHaveBeenCalledTimes(3)
  expect(storeError.mock.calls).toEqual(Array.from({ length: 3 }, () => ['take', expect.any(Error)]))
  expect(notice).toHaveBeenCalledWith(`${MERGE_TURN_WAITING} (held by Workshop).`, { holder: 'Workshop', since: expect.any(Number) })
  expect(notice).toHaveBeenLastCalledWith(MERGE_TURN_LOCAL)
  expect(journal).not.toHaveBeenCalled()
})

it.each([false, true])('keeps the merge pending through three TLS retries (recovers: %s)', async recovers => {
  const error = 'Post "https://api.github.com/graphql": tls: failed to verify certificate: x509: OSStatus -26276'
  const write = vi.fn()
  const stop = journalPerformance({ write })
  let finishLast!: () => void
  const last = new Promise<void>(resolve => { finishLast = resolve })
  let attempts = 0
  const backoffs: Array<[number | undefined, number]> = []
  vi.mocked(delay).mockImplementation(async ms => { backoffs.push([ms, attempts]) })
  const route = 'repos/a/b/pulls/1'
  const api = (args: string[]) => hostGithub(args, async command => {
    if (command[1] === route && attempts < 4) {
      attempts++
      if (attempts === 4) await last
      if (attempts < 4 || !recovers) return { code: 1, stdout: '', stderr: error }
    }
    return { code: 0, stdout: await github(command), stderr: '' }
  })
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const finished = vi.fn((notice: string) => notice)
  const pending = withGitTiming({ projectId: task.projectId, taskId: task.id },
    () => mergeReviewedTask(repo, project, task, review, 'owner', api, approved, undefined, options)).then(finished)
  try {
    await expect.poll(() => attempts, { timeout: 10_000 }).toBe(4)
    expect(backoffs).toEqual([[500, 1], [1_000, 2], [2_000, 3]])
    expect(finished).not.toHaveBeenCalled()
    expect(write.mock.calls.filter(([, event]) => event === 'network.retry').map(([, , fields]) => fields)).toEqual(
      [500, 1_000, 2_000].map((pauseMs, index) => expect.objectContaining({
        taskId: task.id, data: { op: 'gh.api', retry: index + 1, pauseMs, error },
      })),
    )
  } finally {
    finishLast()
    try { await pending } finally { vi.mocked(delay).mockReset(); stop() }
  }
  const notice = await pending
  expect(notice).toBe(recovers ? "Merged by PerkOS Runtime after Reviewer's review" : `Waiting for you: GitHub could not read pull request: Network retries exhausted: ${error}`)
  if (!recovers) expect(reviewExit(notice).kind).toBe('person')
  expect(merged).toBe(recovers)
})
it.each(['unchanged', 'same content', 'different content'])('compares the actual merge tree when main is %s', async moved => {
  if (moved === 'same content') {
    writeFileSync(join(repo, 'extra'), 'still needs to merge')
    commit()
  }
  const tree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const command = 'node -e "process.exit(0)"'
  const cache = new CheckCache(dir, 'owner')
  const [checked] = await runChecks({ folder: repo, full: true, cache, proofProducer: 'merge' })
  task.proof = [{ status: 'passed', label: command, command, tree, at: 123 }]
  if (moved === 'same content') advance('feature', 'new\n')
  if (moved === 'different content') advance('base-change', 'new on main')
  const write = vi.fn()
  const shellRun = vi.spyOn(shell, 'runShell')
  const reusedChecks = vi.fn()
  task.reviewTree = tree
  task.attempt = { attemptId: 't:2', runId: 'new-run', runNumber: 2, agentId: 'author' }
  task.mergeApproval = { at: 100, attempt: { ...task.attempt, attemptId: 't:1', runNumber: 1, runId: 'approved-run' } }
  const checksMerged = vi.fn()
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    checkCache: new CheckCache(dir, 'owner'), reusedChecks, checksMerged, checkTurn: { code: 'T', log: { write } as never },
  })).toContain('Merged by PerkOS Runtime')
  expect(checksMerged).toHaveBeenCalledExactlyOnceWith(1)
  const finished = write.mock.calls.filter(([, event, entry]) => event === 'check.finished' && entry.data.phase !== 'setup')
  expect(finished).toHaveLength(1)
  expect(finished[0]?.[2]).toMatchObject({ attemptId: 't:1', runId: 'approved-run' })
  const data = finished[0]![2].data
  const setupEvents = write.mock.calls.filter(([, event, entry]) => event === 'check.finished' && entry.data.phase === 'setup')
  expect(data).toMatchObject({ phase: 'merge', kind: 'merge', startLoad: expect.any(Array), status: 'passed', tree: expect.stringMatching(/^[a-f0-9]{40}$/), durationMs: expect.any(Number) })
  if (moved === 'different content') {
    expect(setupEvents).toHaveLength(1)
    expect(shellRun).toHaveBeenCalledOnce()
    expect(data.tree).not.toBe(tree)
    expect(data.reused).toBeUndefined()
  } else {
    expect(setupEvents).toHaveLength(0)
    expect(shellRun).not.toHaveBeenCalled()
    expect(data).toMatchObject({ tree, reused: true, proofProducer: 'merge', proofAt: checked!.at, durationMs: 0, savedMs: expect.any(Number),
      note: expect.stringMatching(/^Reused the passing run from \d{2}:\d{2} \(same code\)$/) })
    expect(reusedChecks).toHaveBeenLastCalledWith(`${command} · ${data.note}`)
  }
})

it('runs locally despite matching task proof and reuses that local pass after an unchanged merge block', async () => {
  const tree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const command = 'node -e "process.exit(0)"'
  task.reviewTree = tree
  task.proof = [{ status: 'passed', label: command, command, tree, at: Date.now() }]
  const cache = new CheckCache(dir, 'owner')
  const shellRun = vi.spyOn(shell, 'runShell')
  const write = vi.fn()
  const mergeOptions = { ...options, checkCache: cache, checkTurn: { code: 'T', log: { write } as never } }
  const refuses = (args: string[]) => args.includes('PUT') ? Promise.resolve('{"merged":false}') : github(args)
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', refuses, approved, undefined, mergeOptions))
    .toContain('GitHub refused the merge')
  expect(shellRun).toHaveBeenCalledOnce()
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, mergeOptions))
    .toContain('Merged by PerkOS Runtime')
  expect(shellRun).toHaveBeenCalledOnce()
  expect(write.mock.calls.filter(([, event, entry]) => event === 'check.finished' && entry.data.phase !== 'setup').map(([, , fields]) => fields.data.reused))
    .toEqual([undefined, true])
})

it('runs both merge checks even when the same tree passed both build checks', async () => {
  const commands = ['Typecheck', 'Tests'].map(label => ({ label, command: 'node -e "setTimeout(() => {}, 100)" ' + label }))
  advance('perkos.json', JSON.stringify({ checks: commands }))
  // Start each task from the same base and give it its own tree.
  const cache = new CheckCache(dir, 'owner')
  const write = vi.fn()
  const log = { write } as never
  for (let index = 1; index <= 5; index++) {
    sh(join(dir, 'origin'), 'update-ref', 'refs/heads/main', base)
    sh(repo, 'reset', '--hard', base)
    writeFileSync(join(repo, 'task.txt'), String(index))
    commit()
    merged = false
    const current = { ...task, id: `fixture-${index}`, reviewTree: sh(repo, 'rev-parse', 'HEAD^{tree}') }
    const fields = { taskId: current.id }
    const built = await runChecks({ folder: repo, full: true, cache, proofProducer: 'build', onFinished: checkJournal(log, fields) })
    expect(built.every(check => check.status === 'passed' && check.reusedFrom === undefined)).toBe(true)
    expect(await mergeReviewedTask(repo, project, current, review, 'owner', github, approved, undefined, {
      checkCache: cache, checkTurn: { code: current.id, fields, log },
    })).toContain('Merged by PerkOS Runtime')
  }
  const finished = write.mock.calls.filter(([, event, entry]) => event === 'check.finished' && entry.data.phase !== 'setup').map(([, , fields]) => fields.data)
  expect(finished).toHaveLength(20)
  expect(finished.filter(data => data.phase === 'merge')).toEqual(Array.from({ length: 10 }, () =>
    expect.objectContaining({ proofProducer: 'merge', proofSource: 'fresh', status: 'passed' })))
})

it('author is reviewer', async () => { review.agentId = 'author'; expect(await run()).toContain('Waiting for you: reviewer is the author'); expect(merged).toBe(false) })
it('reports when the default branch started failing after the task pulled it', async () => {
  advance('perkos.json', JSON.stringify({ checks: ['node -e "process.exit(require(\'fs\').existsSync(\'break-check\') ? 1 : 0)"'] }))
  execFileSync('node', ['-e', "process.exit(require('fs').existsSync('break-check') ? 1 : 0)"], { cwd: repo })
  advance('break-check', 'yes'); expect(await run()).toMatch(/^Checks fail without this change:/); expect(merged).toBe(false)
  expect(sh(repo, 'worktree', 'list')).not.toContain('perkos-merge-')
})
it('reuses a clean npm checkout across fresh solo checks and installs again when the lock changes', async () => {
  advance('package.json', '{"name":"warm-fixture","version":"1.0.0"}')
  const lock = '{"lockfileVersion":3,"packages":{"":{"name":"warm-fixture","version":"1.0.0"}}}'
  advance('package-lock.json', lock)
  const paths: string[] = []
  const installs: string[] = []
  const runShell = shell.runShell
  vi.spyOn(shell, 'runShell').mockImplementation(async args => {
    if (!args.command.startsWith('npm ci ')) {
      paths.push(args.cwd)
      return runShell(args)
    }
    installs.push(args.cwd)
    mkdirSync(join(args.cwd, 'node_modules'), { recursive: true })
    writeFileSync(join(args.cwd, 'node_modules', 'installed'), 'dependency')
    return { code: 0, signal: null, output: '', timedOut: false }
  })
  const writeLog = vi.fn()
  const merge = async () => {
    sh(join(dir, 'origin'), 'update-ref', 'refs/heads/main', base)
    merged = false
    task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
    expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
      ...options, checkTurn: { code: 'T', log: { write: writeLog } as never },
    })).toContain('Merged by PerkOS Runtime')
  }
  try {
    await merge()
    await merge()
    expect(paths).toEqual([installs[0], installs[0]])
    expect(installs).toHaveLength(1)
    expect(writeLog.mock.calls.filter(([, event, entry]) => event === 'merge.phase' && entry.data.phase === 'checkout')
      .map(([, , entry]) => entry.data.worktreeReused)).toEqual([false, true])
    expect(writeLog.mock.calls.filter(([, event, entry]) => event === 'merge.phase' && entry.data.phase === 'cleanup')
      .map(([, , entry]) => entry.data.worktreeRetained)).toEqual([true, true])
    expect(writeLog.mock.calls.some(([, event, entry]) => event === 'check.finished' && entry.data.setupMode === 'warm')).toBe(true)
    sh(join(dir, 'origin'), 'update-ref', 'refs/heads/main', base)
    advance('package-lock.json', lock + '\n')
    await merge()
    expect(installs).toEqual([paths[0], paths[0]])
  } finally {
    // Remove the retained checkout before removing the test repository.
    const path = paths[0] ?? installs[0]
    if (path && existsSync(path)) sh(repo, 'worktree', 'remove', '--force', path)
  }
})

it('runs a merge check in its step\'s folder of the task and keeps the warm checkout beside the task folders for the next merge', async () => {
  advance('package.json', '{"name":"warm-fixture","version":"1.0.0"}')
  advance('package-lock.json', '{"lockfileVersion":3,"packages":{"":{"name":"warm-fixture","version":"1.0.0"}}}')
  // A short work folder path, so the step's folder is short enough to be its programs' TMPDIR.
  const disk = realpathSync(mkdtempSync(join('/tmp', 'pk-')))
  const data = join(dir, 'data')
  mkdirSync(data)
  const storage = new WorkFolder(data)
  storage.select(disk)
  useWorkFolderTemp(storage)
  const checks: Array<{ cwd: string; tmp: string | undefined }> = []
  const runShell = shell.runShell
  vi.spyOn(shell, 'runShell').mockImplementation(async args => {
    if (args.command.startsWith('npm ci ')) {
      mkdirSync(join(args.cwd, 'node_modules'), { recursive: true })
      writeFileSync(join(args.cwd, 'node_modules', 'installed'), 'dependency')
      return { code: 0, signal: null, output: '', timedOut: false }
    }
    const isolated = agentEnvironment()
    checks.push({ cwd: args.cwd, tmp: isolated.env['TMPDIR'] })
    isolated.dispose()
    return runShell(args)
  })
  const writeLog = vi.fn()
  const merge = () => withTaskStep(task.id, 'merge', () => storage.taskTmp(task.id), async () => {
    sh(join(dir, 'origin'), 'update-ref', 'refs/heads/main', base)
    merged = false
    task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
    expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
      ...options, checkTurn: { code: 'T', log: { write: writeLog } as never },
    })).toContain('Merged by PerkOS Runtime')
  })
  try {
    const taskFolder = storage.taskTmp(task.id)
    await merge()
    await merge()
    expect(checks).toHaveLength(2)
    for (const { cwd, tmp } of checks) {
      // The checks' programs write in the step's folder inside the task's folder; that folder went with the step.
      expect(dirname(tmp!)).toBe(taskFolder)
      expect(tmp!.startsWith(join(taskFolder, 'm-'))).toBe(true)
      await expect.poll(() => existsSync(tmp!)).toBe(false)
      // The checkout the warm pool keeps is beside the task folders, never in one.
      expect(dirname(cwd)).toBe(join(disk, WORK_TMP))
    }
    expect(checks[1]!.cwd).toBe(checks[0]!.cwd)
    expect(checks[1]!.tmp).not.toBe(checks[0]!.tmp)
    expect(writeLog.mock.calls.filter(([, event, entry]) => event === 'merge.phase' && entry.data.phase === 'checkout')
      .map(([, , entry]) => entry.data.worktreeReused)).toEqual([false, true])
    expect(existsSync(checks[0]!.cwd)).toBe(true)
  } finally {
    const path = checks[0]?.cwd
    if (path && existsSync(path)) sh(repo, 'worktree', 'remove', '--force', path)
    releaseWorkFolderTemp(storage)
    rmSync(disk, { recursive: true, force: true })
  }
})

it('prepares locked npm dependencies for both merge check copies without a setup command', async () => {
  advance('perkos.json', '{}')
  const dependencies = { 'fixture-dependency': 'file:fixture-dependency' }
  advance('package.json', JSON.stringify({ scripts: { test: 'node vitest.config.cjs' }, devDependencies: dependencies }))
  advance('package-lock.json', JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { devDependencies: dependencies },
      'node_modules/fixture-dependency': { resolved: 'fixture-dependency', link: true },
      'fixture-dependency': { version: '1.0.0', dev: true },
    },
  }))
  advance('fixture-dependency/package.json', '{"name":"fixture-dependency","version":"1.0.0"}')
  advance('fixture-dependency/index.js', 'module.exports = true')
  advance('vitest.config.cjs', "require('fixture-dependency'); process.exit(require('node:fs').existsSync('feature') ? 1 : 0)")
  project.folder = join(dir, 'main')
  sh(repo, 'worktree', 'add', '--detach', project.folder, base)
  const runShell = shell.runShell
  const installed = new Set<string>()
  const checked: string[] = []
  vi.spyOn(shell, 'runShell').mockImplementation(async args => {
    if (args.command === 'npm ci --include=dev --ignore-scripts --no-audit --no-fund') {
      const result = await runShell({ ...args, env: { ...args.env, npm_config_cache: join(dir, 'npm-cache') } })
      expect(result.output, 'npm ci output').not.toMatch(/npm error/i)
      expect(result.code).toBe(0)
      installed.add(args.cwd)
      return result
    }
    if (process.platform !== 'darwin') expect(installed.has(args.cwd)).toBe(true)
    expect(existsSync(join(args.cwd, 'node_modules', 'fixture-dependency', 'index.js'))).toBe(true)
    checked.push(args.cwd)
    return runShell(args)
  })

  expect(await run()).toContain('Waiting for you: checks: Tests')
  expect(checked.some(path => path.includes('perkos-merge-base-'))).toBe(true)
  expect(checked.some(path => /perkos-merge-(?!base-)/.test(path))).toBe(true)
  // Retrying the candidate creates another copy. On macOS copies can reuse the first install.
  expect(installed.size).toBeGreaterThan(0)
  expect(existsSync(join(repo, 'node_modules'))).toBe(false)
  expect(merged).toBe(false)
})

it.each([
  'failed to load config from /tmp/vitest.config.ts',
  "Error: Cannot find package 'vitest' imported from /tmp/vitest.config.ts",
  'sh: vitest: command not found',
])('reports a shared startup failure as setup: %s', async output => {
  const check = vi.spyOn(shell, 'runShell').mockResolvedValue({ code: 1, signal: null, timedOut: false, output })
  const failedWithout = vi.fn()
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...options, failedWithout,
  })).toBe('Merge check setup failed. Could not run node -e "process.exit(0)" in the temporary copies: ' + output)
  expect(check).toHaveBeenCalledTimes(2)
  expect(failedWithout).not.toHaveBeenCalled()
  expect(merged).toBe(false)
})

it('reports a missing module in an unchanged test file as setup before attempting a base comparison', async () => {
  advance('perkos.json', JSON.stringify({ checks: [{ label: 'Tests', command: 'npm test' }] }))
  const error = "Error: Cannot find package '@perkos/shared-types' imported from tests/conv-registry.test.ts"
  const check = vi.spyOn(shell, 'runShell').mockResolvedValue({ code: 1, signal: null, timedOut: false, output: [
    ' ❯ tests/conv-registry.test.ts (0 test)',
    ' FAIL  tests/conv-registry.test.ts [ tests/conv-registry.test.ts ]',
    error,
    ' ❯ resolveId node_modules/vite/dist/node/chunks/config.js:10:12',
    ' Test Files  1 failed | 5 passed (6)',
  ].join('\n') })
  expect(await run()).toBe('Merge check setup failed. Could not load Tests in the temporary copy: ' + error)
  expect(check).toHaveBeenCalledOnce()
  expect(failures).toEqual([])
  expect(pauses).toEqual([])
  expect(merged).toBe(false)
})

it('stops before running checks and names the git dependency whose prepare failed', async () => {
  const notice = 'Could not build git dependency @perkos/shared-types'
  vi.spyOn(setup, 'runWorktreeSetup').mockRejectedValue(new Error(notice))
  const check = vi.spyOn(shell, 'runShell')
  expect(await run()).toBe('Waiting for you: ' + notice)
  expect(check).not.toHaveBeenCalled()
  expect(failures).toEqual([])
  expect(merged).toBe(false)
})

it('still reports a TypeScript diagnostic reproduced on the base', async () => {
  const output = "src/index.ts(1,1): error TS2307: Cannot find module './missing' or its corresponding type declarations."
  vi.spyOn(shell, 'runShell').mockResolvedValue({ code: 1, signal: null, timedOut: false, output })
  expect(await run()).toMatch(/^Checks fail without this change:/)
  expect(merged).toBe(false)
})

it.each([false, true])('retries on an idle check line after a timeout (baseline: %s)', async baseline => {
  project.checkMinutes = 20
  const command = 'node -e "process.exit(0)"'
  const runShell = vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) => {
    const timedOut = !baseline || cwd.includes('perkos-merge-base-')
    return { code: timedOut ? null : 1, signal: null, timedOut, output: timedOut ? '' : 'Check failed' }
  })
  const slots = vi.spyOn(checkLine, 'run')
  const failedWithout = vi.fn()
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const notice = await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, { ...options, failedWithout })
  expect(notice).toBe(`Merge checks${baseline ? ' without this change' : ''}: Stopped after 20 minutes (${command})`)
  expect(notice).not.toContain('Checks fail without this change')
  expect(failedWithout).not.toHaveBeenCalled()
  expect(pauses).toEqual([10 * 60_000])
  expect(slots.mock.calls.map(([turn]) => turn.whenIdle)).toEqual([false, true])
  expect(runShell).toHaveBeenCalledTimes(baseline ? 4 : 2)
  for (const [check] of runShell.mock.calls) expect(check.timeoutMs).toBe(20 * 60_000)
  expect(merged).toBe(false)
})
it('conflict', async () => { write('readme', 'task\n'); commit(); advance('readme', 'main\n'); expect(await run()).toBe(CATCH_UP_NOTICE); expect(merged).toBe(false) })
it('sensitive path', async () => { write('.github/workflows/test.yml', 'changed'); commit(); expect(await run()).toContain('Needs a manual merge on GitHub: changes .github/workflows/test.yml'); expect(merged).toBe(false) })
it('too large', async () => { write('large', 'line\n'.repeat(601)); commit(); expect(await run()).toContain('Needs a manual merge on GitHub: 602 changed lines, over the 600-line limit'); expect(merged).toBe(false) })
it('secret', async () => { write('credentials', 'api_key = "' + 'sk-' + 'a'.repeat(48) + '"\n'); commit(); expect(await run()).toContain('Waiting for you: secret scan:'); expect(merged).toBe(false) })
it('person project never merges', async () => { project.review = 'person'; expect(await run()).toContain('Waiting for you: person review required'); expect(merged).toBe(false) })
it('two computers do not both merge', async () => { const results = await Promise.all([run('other'), run()]); expect(results[0]).toContain('only the owner computer'); expect(results[1]).toContain('Merged by PerkOS Runtime'); expect(merged).toBe(true) })

it('rejects content changed after review', async () => {
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  write('late', 'late'); commit()
  expect(await run()).toContain('changed after review'); expect(merged).toBe(false)
})
it('rejects branch rewriting check configuration', async () => {
  write('perkos.json', JSON.stringify({ checks: [] })); commit()
  expect(await run()).toContain('sensitive path'); expect(merged).toBe(false)
})
it('requires at least one default branch check', async () => {
  advance('perkos.json', JSON.stringify({ checks: [] }))
  expect(await run()).toContain('no project checks'); expect(merged).toBe(false)
})
it('uses checks from default branch even with custom sensitive paths', async () => {
  project.mergeSensitivePaths = []
  advance('perkos.json', JSON.stringify({ checks: ['node -e "process.exit(1)"'] }))
  sh(repo, 'merge', '-q', 'main')
  write('perkos.json', JSON.stringify({ checks: ['node -e "process.exit(0)"'] })); commit()
  expect(await run()).toContain('sensitive path'); expect(merged).toBe(false)
})
it('matches sensitive paths without regard to case', async () => {
  write('.GitHub/workflows/x.yml', 'changed'); commit()
  expect(await run()).toContain('sensitive path'); expect(merged).toBe(false)
})
it.each(['state', 'finishedAt'])('requires approval %s', async field => {
  if (field === 'state') review.state = 'reviewing'
  else delete review.finishedAt
  expect(await run()).toContain('reviewer approval missing'); expect(merged).toBe(false)
})
it('counts deleted lines', async () => {
  advance('large', 'line\n'.repeat(601))
  sh(repo, 'merge', '-q', 'main'); sh(repo, 'rm', 'large'); commit()
  expect(await run()).toContain('changed lines, over the 600-line limit'); expect(merged).toBe(false)
})
it('allows exactly 600 lines', async () => {
  write('large', 'line\n'.repeat(599)); commit()
  expect(await run()).toContain('Merged by'); expect(merged).toBe(true)
})
it('rejects binary changes', async () => {
  write('binary', '\0binary'); commit()
  expect(await run()).toContain('binary change'); expect(merged).toBe(false)
})
it('detects renaming out of a sensitive directory', async () => {
  advance('.github/workflows/x.yml', 'same\n')
  sh(repo, 'merge', '-q', 'main'); sh(repo, 'mv', '.github/workflows/x.yml', 'safe'); commit()
  expect(await run()).toContain('sensitive path'); expect(merged).toBe(false)
})

it.each(['number', 'state', 'head ref', 'head repo', 'base repo', 'base ref', 'head sha'])('pins PR identity: %s', async kind => {
  response = (route, value) => {
    if (!route.endsWith('/pulls/1')) return value
    if (kind === 'number') value.number = 2
    if (kind === 'state') value.state = 'closed'
    if (kind === 'head ref') value.head.ref = 'other'
    if (kind === 'head repo') value.head.repo.full_name = 'other/repo'
    if (kind === 'base repo') value.base.repo.full_name = 'other/repo'
    if (kind === 'base ref') value.base.ref = 'other'
    if (kind === 'head sha') value.head.sha = base
    return value
  }
  expect(await run()).toContain('Waiting for you:'); expect(merged).toBe(false)
})
it('requires GitHub merged flag', async () => {
  const result = await mergeReviewedTask(repo, project, { ...task, reviewTree: sh(repo, 'rev-parse', 'HEAD^{tree}') }, review, 'owner', async args => args.includes('PUT') ? '{"merged":false}' : github(args))
  expect(result).toContain('GitHub refused'); expect(merged).toBe(false)
})
it('rechecks person decision after checks', async () => {
  approved = () => false
  expect(await run()).toContain('task changed during checks'); expect(merged).toBe(false)
})
it('restarts a timed-out check under the new time limit without waiting for an idle retry', async () => {
  project.checkMinutes = 10
  let current = project
  const runShell = vi.spyOn(shell, 'runShell').mockImplementation(async ({ timeoutMs }) => {
    if (timeoutMs === 10 * 60_000) {
      current = { ...project, checkMinutes: 20 }
      return { code: null, signal: null, timedOut: true, output: '' }
    }
    return { code: 0, signal: null, timedOut: false, output: '' }
  })
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const notice = await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    ...options, attempts: 1, currentProject: () => current,
  })
  expect(notice).toContain('Merged by PerkOS Runtime')
  expect(runShell.mock.calls.map(([check]) => check.timeoutMs)).toEqual([10 * 60_000, 20 * 60_000])
  expect(pauses).toEqual([])
})
it('rechecks the default branch after checks', async () => {
  response = (route, value) => route.includes('/git/ref/') ? { object: { sha: 'moved' } } : value
  expect(await run()).toContain('default branch changed'); expect(merged).toBe(false)
  // It keeps moving: three tries in all, then the person hears about it.
  expect(retries).toEqual(['default branch changed during checks', 'default branch changed during checks'])
})
it('leaves a remote branch update during checks to the person', async () => {
  let checked = false
  response = (route, value) => {
    if (route.includes('/git/ref/')) checked = true
    if (checked && route.endsWith('/pulls/1')) value.head.sha = base
    return value
  }
  expect(await run()).toBe('Waiting for you: task branch changed during checks')
  expect(merged).toBe(false)
  expect(retries).toEqual([])
})
it('tries again by itself when another merge moved the default branch during the checks', async () => {
  let moved = true
  response = (route, value) => {
    if (!route.includes('/git/ref/') || !moved) return value
    moved = false
    return { object: { sha: 'moved' } }
  }
  expect(await run()).toBe("Merged by PerkOS Runtime after Reviewer's review")
  expect(merged).toBe(true)
  expect(retries).toEqual(['default branch changed during checks'])
  expect(sh(repo, 'worktree', 'list')).not.toContain('perkos-merge-')
})

it.each([
  ['Base branch was modified. Review and try the merge again.', false],
  ['The head branch is out of date.', true],
  ['Head branch is not up to date with the base branch.', false],
] as const)('fetches main and reruns checks after the merge host says "%s"', async (message, inResponse) => {
  const write = vi.fn(), waitingToRetry = vi.fn()
  const checkedMain: string[] = []
  vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) => {
    checkedMain.push(sh(cwd, 'rev-parse', 'HEAD'))
    return { code: 0, signal: null, timedOut: false, output: '' }
  })
  let puts = 0
  const api = (args: string[]) => hostGithub(args, async command => {
    if (command.includes('PUT') && ++puts === 1) {
      advance('other.txt', 'Another PR landed\n')
      return inResponse
        ? { code: 0, stdout: JSON.stringify({ merged: false, message }), stderr: '' }
        : { code: 1, stdout: JSON.stringify({ message }), stderr: `gh: ${message} (HTTP 405)` }
    }
    return { code: 0, stdout: await github(command), stderr: '' }
  })
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const notice = await mergeReviewedTask(repo, project, task, review, 'owner', api, approved, undefined, {
    ...options, waitingToRetry, checkTurn: { code: task.id, log: { write } as never },
  })
  expect(notice).toContain('Merged by PerkOS Runtime')
  expect(puts).toBe(2)
  expect(checkedMain).toEqual([seedBase, base])
  expect(waitingToRetry).toHaveBeenCalledExactlyOnceWith(MERGE_BASE_MOVED)
  expect(write.mock.calls.filter(([, event]) => event === 'merge.base_moved')).toEqual([
    ['info', 'merge.base_moved', expect.objectContaining({ data: expect.objectContaining({
      attempt: 1, comparison: 'GitHub merge', expected: seedBase, actual: base, actualBase: base,
    }) })],
  ])
})

it.each([
  ['Base branch was modified. Review and try the merge again.', true],
  ['Resource not accessible by integration (HTTP 403)', false],
  ['Required pull request review has not been approved', false],
  ['Required status check is failing', false],
] as const)('reports the merge refusal when main is unchanged and GitHub says "%s"', async (reason, mentionsBase) => {
  const write = vi.fn(), waitingToRetry = vi.fn()
  const refusal = 'GitHub could not merge pull request: ' + reason
  const api = vi.fn(async (args: string[]) => {
    if (args.includes('PUT')) throw new Error(refusal)
    return github(args)
  })
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const notice = await mergeReviewedTask(repo, project, task, review, 'owner', api, approved, undefined, {
    ...options, waitingToRetry, checkTurn: { code: task.id, log: { write } as never },
  })
  // An out-of-date answer on an unchanged main is asked again after 5 and 20 seconds before it reaches the person.
  expect(api.mock.calls.filter(([args]) => args.includes('PUT'))).toHaveLength(mentionsBase ? 3 : 1)
  expect(pauses).toEqual(mentionsBase ? [5_000, 20_000] : [])
  expect(waitingToRetry).not.toHaveBeenCalled()
  expect(notice).toBe('Waiting for you: ' + (mentionsBase ? 'GitHub declined to merge the pull request: ' + reason : refusal))
  expect(reviewExit(notice).kind).toBe('person')
  expect(noticeLine(notice)).not.toContain('Main moved')
  if (mentionsBase) expect(noticeLine(notice)).toContain(reason)
  expect(write.mock.calls.filter(([, event]) => event === 'merge.base_moved').map(([, , fields]) => fields.data))
    .toEqual(mentionsBase ? [expect.objectContaining({ attempt: 1, comparison: 'GitHub merge', expected: base, actual: base, actualBase: base })] : [])
})

it.each([true, false])('merges after GitHub declines once as out of date on an unchanged main (answer in response: %s)', async inResponse => {
  const write = vi.fn(), waitingToRetry = vi.fn()
  const message = 'Base branch was modified. Review and try the merge again.'
  let puts = 0
  const api = (args: string[]) => hostGithub(args, async command => {
    if (command.includes('PUT') && ++puts === 1) {
      return inResponse
        ? { code: 0, stdout: JSON.stringify({ merged: false, message }), stderr: '' }
        : { code: 1, stdout: JSON.stringify({ message }), stderr: `gh: ${message} (HTTP 405)` }
    }
    return { code: 0, stdout: await github(command), stderr: '' }
  })
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const notice = await mergeReviewedTask(repo, project, task, review, 'owner', api, approved, undefined, {
    ...options, waitingToRetry, checkTurn: { code: task.id, log: { write } as never },
  })
  expect(notice).toBe("Merged by PerkOS Runtime after Reviewer's review")
  expect(puts).toBe(2)
  expect(pauses).toEqual([5_000])
  expect(waitingToRetry).not.toHaveBeenCalled()
  expect(retries).toEqual([])
  expect(write.mock.calls.filter(([, event]) => event === 'merge.base_moved')).toEqual([])
  expect(write.mock.calls.filter(([, event]) => event === 'merge.retry')).toEqual([
    ['info', 'merge.retry', expect.objectContaining({ data: { reason: expect.stringMatching(/^GitHub declined to merge the pull request: .*Base branch was modified/) } })],
  ])
})
it('marks a check that passes on the second try as an unstable test', async () => {
  // A check that fails the first time it runs and passes after, like a test that fails now and then.
  const script = join(dir, 'flaky.cjs')
  writeFileSync(script, `const fs = require('fs'); const seen = ${JSON.stringify(join(dir, 'seen'))}; if (!fs.existsSync(seen)) { fs.writeFileSync(seen, '1'); console.error('boom: 1 test failed'); process.exit(1) }`)
  advance('perkos.json', JSON.stringify({ checks: [{ label: 'Tests', command: `node ${JSON.stringify(script)}` }] }))
  const reusedChecks = vi.fn()
  const tree = sh(repo, 'merge-tree', '--write-tree', base, head)
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, { ...options, reusedChecks }))
    .toBe("Merged by PerkOS Runtime after Reviewer's review")
  expect(retries).toHaveLength(1)
  expect(retries[0]).toMatch(/^checks: /)
  expect(failures).toHaveLength(1)
  expect(failures[0]![0]).toContain('boom: 1 test failed')
  expect(reusedChecks).toHaveBeenLastCalledWith(`Unstable test: Tests failed before passing on retry (tree ${tree}).`)
})
it.each(['same tree', 'changed tree', 'legacy notice'])('attributes an idle retry to the recorded checked tree (%s)', async history => {
  const failedTree = sh(repo, 'merge-tree', '--write-tree', base, head)
  if (history === 'changed tree') advance('main-change', 'Changed while waiting for an idle slot.')
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  task.reviewNotice = 'Merge checks failed in tests this task did not change: existing.test.ts'
  if (history !== 'legacy notice') task.mergeCheckReuse = `Merge checks failed on tree ${failedTree}: Tests`
  const reusedChecks = vi.fn()
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, { ...options, idle: true, reusedChecks }))
    .toBe("Merged by PerkOS Runtime after Reviewer's review")
  if (history === 'same tree') {
    expect(reusedChecks).toHaveBeenLastCalledWith(`Unstable test: Tests failed before passing on retry (tree ${failedTree}).`)
  } else {
    expect(reusedChecks).not.toHaveBeenCalledWith(expect.stringContaining('Unstable test'))
  }
})

it.each(['alternating failures', 'persistent failure', 'changed tree', 'changed command', 'cancelled'] as const)(
  'bounds full-suite retries after an untouched failure (%s)', async scenario => {
    const command = 'npx vitest run'
    const config = (command: string) => JSON.stringify({ checks: [{ label: 'Tests', command }] })
    advance('perkos.json', config(command))
    const newCommand = 'npx vitest run --reporter=dot'
    if (scenario === 'changed command') {
      sh(repo, 'rebase', 'main')
      write('perkos.json', config(newCommand))
      commit()
    }
    task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
    const tree = sh(repo, 'merge-tree', '--write-tree', base, head)
    const controller = new AbortController()
    const fullRuns: { tree: string; command: string }[] = []
    const diagnostic = vi.fn()
    const failed = vi.fn()
    const attempts = vi.fn()
    const suiteFailure = (file: string) => ({ code: 1, signal: null, timedOut: false, output: `FAIL ${file}\nAssertionError: broken\nTest Files 1 failed` })
    const baseline = vi.fn(() => suiteFailure('tests/baseline.test.ts'))
    vi.spyOn(shell, 'runShell').mockImplementation(async ({ command, cwd }) => {
      if (cwd.includes('perkos-merge-base-')) return baseline()
      if (command.includes("'./tests/")) {
        diagnostic(command)
        return { code: 0, signal: null, timedOut: false, output: 'Test Files 1 passed' }
      }
      fullRuns.push({ tree: sh(cwd, 'write-tree'), command })
      return suiteFailure(fullRuns.length % 2 || scenario === 'persistent failure' ? 'tests/a.test.ts' : 'tests/b.test.ts')
    })
    const pause = vi.fn(async () => {
      if (pause.mock.calls.length !== 1) return
      if (scenario === 'changed tree') advance('elsewhere.txt', 'main changed\n')
      if (scenario === 'changed command') advance('perkos.json', config(newCommand))
      if (scenario === 'cancelled') controller.abort()
    })
    const notice = await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
      ...options, pause, failed, attemptFinished: attempts, checkTurn: { code: task.id, signal: controller.signal },
      ...(scenario === 'changed command' && { sensitivePaths: ['perkos.json'] }),
    })
    expect(merged).toBe(false)
    const changed = scenario === 'changed tree' || scenario === 'changed command'
    const cancelled = scenario === 'cancelled'
    const count = cancelled ? 1 : changed ? 3 : 2
    expect(fullRuns, notice).toHaveLength(count)
    expect(pause).toHaveBeenCalledTimes(changed ? 2 : 1)
    expect(failed).toHaveBeenCalledTimes(count)
    expect(baseline).toHaveBeenCalledTimes(cancelled ? 0 : 1)
    expect(diagnostic).toHaveBeenCalledTimes(cancelled ? 0 : 1)
    if (cancelled) expect(attempts).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'stopped' }))
    const lastFile = count % 2 || scenario === 'persistent failure' ? 'tests/a.test.ts' : 'tests/b.test.ts'
    expect(notice).toBe(cancelled ? 'Merge stopped by the person.' : `${UNTOUCHED_FAILURES_STOP} ${lastFile}`)
    expect(mergeAgainAfter(notice, 0)).toBeUndefined()
    expect(failed).toHaveBeenLastCalledWith([expect.objectContaining({ output: suiteFailure(lastFile).output, files: { own: [], untouched: [lastFile] } })])
    const latestTree = sh(repo, 'merge-tree', '--write-tree', base, head)
    expect(latestTree === tree).toBe(scenario !== 'changed tree')
    expect(fullRuns.map(run => run.tree)).toEqual([tree, ...Array.from({ length: count - 1 }, () => latestTree)])
    expect(fullRuns.map(run => run.command.includes('--reporter=dot'))).toEqual(scenario === 'changed command' ? [false, true, true] : Array(count).fill(false))
  },
)

it('marks the full-suite pass after an untouched failure as unstable', async () => {
  advance('perkos.json', JSON.stringify({ checks: [{ label: 'Tests', command: 'npx vitest run' }] }))
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const tree = sh(repo, 'merge-tree', '--write-tree', base, head)
  const reusedChecks = vi.fn()
  const check = vi.spyOn(shell, 'runShell')
    .mockResolvedValueOnce({ code: 1, signal: null, timedOut: false, output: 'FAIL tests/a.test.ts\nTest Files 1 failed' })
    .mockResolvedValue({ code: 0, signal: null, timedOut: false, output: 'Test Files 2 passed (2)' })
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, { ...options, reusedChecks })).toContain('Merged by')
  expect(check).toHaveBeenCalledTimes(2)
  expect(check.mock.calls.map(([run]) => run.command)).toEqual(Array(2).fill(expect.stringMatching(/^npx vitest run(?: --maxWorkers=\d+)?$/)))
  expect(reusedChecks).toHaveBeenLastCalledWith(`Unstable test: Tests failed before passing on retry (tree ${tree}).`)
})

it('blocks an own-file failure on the idle retry even when the file passes alone', async () => {
  advance('perkos.json', JSON.stringify({ checks: [{ label: 'Tests', command: 'npx vitest run' }] }))
  write('tests/own.test.ts', '// changed by this task\n')
  commit()
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const filesRetried = vi.fn()
  let suites = 0
  const check = vi.spyOn(shell, 'runShell').mockImplementation(async ({ command }) => {
    if (command.includes("'./tests/own.test.ts'")) return { code: 0, signal: null, timedOut: false, output: 'Test Files 1 passed' }
    const file = ++suites === 1 ? 'tests/untouched.test.ts' : 'tests/own.test.ts'
    return { code: 1, signal: null, timedOut: false, output: `FAIL ${file}\nTest Files 1 failed` }
  })
  const notice = await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, { ...options, filesRetried })
  expect(suites).toBe(2)
  expect(check).toHaveBeenCalledTimes(4)
  expect(filesRetried).toHaveBeenCalledExactlyOnceWith(['tests/own.test.ts'], true)
  expect(reviewExit(notice).kind).toBe('send back')
  expect(merged).toBe(false)
})

it.each([true, false])('takes its first check turn only when the line is idle if asked to (idle: %s)', async idle => {
  const turns: Array<boolean | undefined> = []
  const real = checkLine.run.bind(checkLine)
  vi.spyOn(checkLine, 'run').mockImplementation(((turn: any, job: any) => { turns.push(turn.whenIdle); return real(turn, job) }) as typeof checkLine.run)
  task.reviewTree ??= sh(repo, 'rev-parse', 'HEAD^{tree}')
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, { ...options, ...(idle ? { idle } : {}) })).toContain('Merged by')
  expect(turns[0]).toBe(idle)
})
it('sends a check failure back when it fails twice on the merged tree and passes on the base', async () => {
  advance('perkos.json', JSON.stringify({ checks: ['node -e "if (require(\'node:fs\').existsSync(\'feature\')) { console.error(\'still broken\'); process.exit(1) }"'] }))
  const reusedChecks = vi.fn()
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, { ...options, reusedChecks }))
    .toMatch(/^Waiting for you: checks: /)
  expect(merged).toBe(false)
  expect(retries).toHaveLength(1)
  expect(failures).toHaveLength(2)
  expect(failures[1]![0]).toContain('still broken')
  expect(reusedChecks).not.toHaveBeenCalledWith(expect.stringContaining('Unstable test'))
})
it('waits for GitHub to work out whether a pull request can merge', async () => {
  project.review = 'person'
  let asked = 0
  const slowGithub = async (args: string[]) => {
    if (args.some(arg => arg.includes('/check-runs'))) return JSON.stringify({ check_runs: [] })
    const value = JSON.parse(await github(args))
    // Right after the default branch moves, GitHub answers "not known yet" for a few seconds.
    if (args.some(arg => arg.endsWith('/pulls/1'))) value.mergeable = ++asked > 2 ? true : null
    return JSON.stringify(value)
  }
  task.approvedHead = head
  expect(await mergeReviewedTask(repo, project, task, review, 'merger', slowGithub, approved, head, options)).toContain('Merged by')
  expect(merged).toBe(true)
  expect(pauses).toEqual([4000, 4000])
})
it('requires setup permission', async () => {
  vi.spyOn(setup, 'runWorktreeSetup').mockResolvedValue('skipped')
  expect(await run()).toContain('dependency setup needs permission'); expect(merged).toBe(false)
})
it('keeps the setup permission gate when matching proof exists', async () => {
  const command = 'npm test'
  advance('perkos.json', JSON.stringify({ setup: 'node prepare.cjs', checks: [command] }))
  sh(repo, 'merge', '-q', 'main')
  head = sh(repo, 'rev-parse', 'HEAD')
  project.access = 'ask'
  task.proof = [{ status: 'passed', label: command, command, tree: sh(repo, 'rev-parse', 'HEAD^{tree}'), at: 123 }]
  expect(await run()).toContain('dependency setup needs permission')
  expect(merged).toBe(false)
})
it('rejects checks modifying tracked files', async () => {
  advance('perkos.json', JSON.stringify({ checks: ['node -e "require(\'fs\').writeFileSync(\'readme\', \'changed\')"'] }))
  expect(await run()).toContain('checks changed tracked files'); expect(merged).toBe(false)
})
it('rejects task branch movement during checks', async () => {
  const command = 'git -C ' + JSON.stringify(repo) + ' commit --allow-empty -qm moved'
  advance('perkos.json', JSON.stringify({ checks: [command] }))
  expect(await run()).toContain('task branch changed'); expect(merged).toBe(false)
})
it('captures staged and untracked reviewed content without changing the index', async () => {
  const before = sh(repo, 'write-tree')
  write('untracked', 'new'); write('feature', 'edited')
  const tree = await reviewedTree(repo)
  expect(tree).not.toBe(sh(repo, 'rev-parse', 'HEAD^{tree}'))
  expect(sh(repo, 'write-tree')).toBe(before)
  commit(); expect(tree).toBe(sh(repo, 'rev-parse', 'HEAD^{tree}'))
})
it('rejects package script rewrites', async () => {
  advance('package.json', JSON.stringify({ scripts: { test: 'node -e "process.exit(1)"' } }))
  sh(repo, 'merge', '-q', 'main')
  write('package.json', JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } })); commit()
  expect(await run()).toContain('sensitive path'); expect(merged).toBe(false)
})
it('requires a check to pass instead of being skipped', async () => {
  project.access = 'ask'
  expect(await run()).toContain('checks:'); expect(merged).toBe(false)
})

it('rejects 601 changed lines at the default boundary', async () => {
  write('large', 'line\n'.repeat(600)); commit()
  expect(await run()).toContain('601 changed lines, over the 600-line limit'); expect(merged).toBe(false)
})
it('rejects a missing reviewed tree', async () => {
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github)).toContain('changed after review')
  expect(merged).toBe(false)
})
it.each([
  { maxDiff: undefined, budget: 90_000, expected: 'limit', limit: 60_000 },
  { maxDiff: 80_000, budget: 90_000, expected: 'merge' },
  { maxDiff: 80_000, budget: 65_000, expected: 'reviewer' },
  { maxDiff: 50_000, budget: 90_000, expected: 'limit', limit: 50_000 },
  { maxDiff: 50_000, budget: 65_000, expected: 'reviewer' },
])('applies project ceiling $maxDiff and reviewer budget $budget', async ({ maxDiff, budget, expected, limit }) => {
  project.mergeMaxDiff = maxDiff
  review.diffLimit = budget
  write('large', 'x'.repeat(70_000) + '\n'); commit()
  const length = sh(repo, 'diff', base, head).length + 1
  const notice = await run()
  if (expected === 'limit') expect(notice).toBe(`Waiting for you: the diff has ${length} characters, over the ${limit}-character limit for automatic merge`)
  else if (expected === 'reviewer') expect(notice).toBe('Waiting for you: diff too large for the reviewer')
  else expect(notice).toContain('Merged by')
  expect(merged).toBe(expected === 'merge')
})

function proveDiff(chars: number) {
  write('large', 'x\n')
  commit()
  const overhead = sh(repo, 'diff', base, head).length
  write('large', 'x'.repeat(chars - overhead) + '\n')
  commit()
  const diff = sh(repo, 'diff', base, head) + '\n'
  expect(diff).toHaveLength(chars)
  review.covers = review.read = { chars, sha: createHash('sha256').update(diff).digest('hex') }
}

it.each([89_000, 150_000])('allows a proved %i-character diff up to the project ceiling', async chars => {
  project.mergeMaxDiff = 200_000
  review.diffLimit = 60_000
  proveDiff(chars)
  expect(await run()).toContain('Merged by')
  expect(merged).toBe(true)
})

it('keeps the default project limit for a proved diff', async () => {
  proveDiff(89_000)
  expect(await run()).toBe('Waiting for you: the diff has 89000 characters, over the 60000-character limit for automatic merge')
  expect(merged).toBe(false)
})

it.each([
  { read: undefined, counts: '0 of 89000' },
  { read: { chars: 89_000, sha: '0'.repeat(64) }, counts: '89000 of 89000' },
  { chars: 88_999, counts: '88999 of 89000' },
  { covers: null, counts: '89000 of 0' },
  ...[1e9, -1, NaN, '60000', 1.5, Infinity].map(chars => ({ chars, counts: `${chars} of ${chars}`, invalid: true })),
])('requires proof of the whole diff ($counts)', async ({ counts, ...evidence }) => {
  project.mergeMaxDiff = 200_000
  proveDiff(89_000)
  if ('read' in evidence) review.read = evidence.read
  if ('covers' in evidence) review.covers = evidence.covers
  if ('chars' in evidence) {
    review.read = { ...review.read!, chars: evidence.chars as number }
    if ('invalid' in evidence) review.covers = review.read
  }
  expect(await run()).toBe(`Waiting for you: the reviewer did not confirm reading the whole diff (${counts} characters)`)
  expect(merged).toBe(false)
})

it.each([
  { chars: 89_000, covered: 87_000, passes: true },
  { chars: 89_000, covered: 86_999, passes: false },
  { chars: 153_000, covered: 150_000, passes: true },
  { chars: 153_001, covered: 150_000, passes: false },
])('checks the growth allowance for $chars characters with $covered covered', async ({ chars, covered, passes }) => {
  project.mergeMaxDiff = 200_000
  proveDiff(chars)
  review.covers = review.read = { ...review.read!, chars: covered }
  const result = await run()
  if (passes) expect(result).toContain('Merged by')
  else expect(result).toBe(`Waiting for you: the change is larger than what the reviewer read (${chars} of ${covered} characters)`)
  expect(merged).toBe(passes)
})

it('rejects a proved record for another tree', async () => {
  project.mergeMaxDiff = 200_000
  proveDiff(89_000)
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD~1^{tree}')
  expect(await run()).toBe('Waiting for you: changed after review')
  expect(merged).toBe(false)
})

it('rejects one long line the reviewer could not see', async () => {
  write('long', 'x'.repeat(40_000)); commit()
  expect(await run()).toContain('diff too large for the reviewer'); expect(merged).toBe(false)
})
it.each(['approved', 'sent back', 'incomplete'] as const)('requires every multipart verdict before merging a large diff: %s', async state => {
  project.mergeMaxDiff = 200_000
  write('first.css', 'x'.repeat(40000) + '\n')
  write('second.css', 'x'.repeat(40000) + '\n')
  commit()
  review.part = { group: review.id, index: 1, total: 2, files: ['first.css'] }
  review.parts = ['first.css', 'second.css'].map(file => ({
    files: [file], state: 'approved', reviewer: 'Reviewer', node: 'Here', durationMs: 100, note: 'Checked',
  }))
  if (state === 'sent back') review.parts[1]!.state = 'sent back'
  if (state === 'incomplete') review.parts.pop()
  expect(await run()).toContain(state === 'approved' ? 'Merged by' : 'multipart review approval incomplete')
  expect(merged).toBe(state === 'approved')
})
it('rejects owner recorded truncated evidence even with a proved record', async () => {
  project.mergeMaxDiff = 200_000
  proveDiff(89_000)
  task.reviewDiffCut = true
  expect(await run()).toContain('diff too large for the reviewer'); expect(merged).toBe(false)
})
it.each(['package.json', 'perkos.json'])('always protects check commands in %s', async path => {
  project.mergeSensitivePaths = []
  write(path, '{}'); commit()
  expect(await run()).toContain('sensitive path'); expect(merged).toBe(false)
})
it('keeps the records of checkouts on an unplugged work-folder disk while adding the validation worktree', async () => {
  const unplugged = join(dir, 'unplugged disk', 'data-worktrees', 'p', 'task')
  sh(repo, 'worktree', 'add', '--detach', unplugged, base)
  rmSync(join(dir, 'unplugged disk'), { recursive: true })
  expect(await run()).toContain('Merged by')
  expect(sh(repo, 'worktree', 'list', '--porcelain')).toContain(unplugged)
})

it.each([200_001, 0, -1, NaN, '60000', undefined, 1.5, Infinity, 60_000])('bounds untrusted review diffLimit %s on the host', async limit => {
  project.mergeMaxDiff = 100_000
  review.diffLimit = limit as number
  write('large', 'x'.repeat(40000) + '\n'); commit()
  const result = await run()
  expect(result).toContain(limit === 60000 ? 'Merged by' : 'diff too large for the reviewer')
  expect(merged).toBe(limit === 60000)
})

it('a person approval is bound to the displayed head', async () => {
  project.review = 'person'
  task.approvedHead = 'outdated-head'
  const notice = await mergeReviewedTask(repo, project, task, review, 'merger', github, approved, 'outdated-head')
  expect(notice).toContain('The pull request changed after you looked at it')
  expect(merged).toBe(false)
})
it.each(['no check', 'a check run', 'a legacy status'])('a person-approved merge reports GitHub check coverage when GitHub has %s', async coverage => {
  project.review = 'person'
  const personGithub = async (args: string[]) => {
    if (args.some(arg => arg.includes('/check-runs'))) return JSON.stringify(coverage === 'a check run'
      ? { total_count: 1, check_runs: [{ name: 'Tests', conclusion: 'success' }] }
      : { total_count: 0, check_runs: [] })
    if (args.some(arg => arg.endsWith('/status'))) return JSON.stringify(coverage === 'a legacy status'
      ? { total_count: 1, state: 'success', statuses: [{ context: 'Tests', state: 'success' }] }
      : { total_count: 0, state: 'pending', statuses: [] })
    const value = JSON.parse(await github(args))
    if (args.some(arg => arg.endsWith('/pulls/1'))) value.mergeable = true
    return JSON.stringify(value)
  }
  task.approvedHead = head
  const reusedChecks = vi.fn()
  expect(await mergeReviewedTask(repo, project, task, review, 'merger', personGithub, approved, head, { reusedChecks })).toContain('Merged by')
  expect(reusedChecks.mock.calls.flat().filter(Boolean)).toEqual(coverage === 'no check' ? ['GitHub reported no checks.'] : [])
  expect(merged).toBe(true)
})
it('person approval cannot bypass sensitive paths', async () => {
  write('.github/test', 'change'); commit()
  const personGithub = async (args: string[]) => {
    if (args.some(arg => arg.includes('/check-runs'))) return JSON.stringify({ check_runs: [] })
    const value = JSON.parse(await github(args))
    if (args.some(arg => arg.endsWith('/pulls/1'))) value.mergeable = true
    return JSON.stringify(value)
  }
  task.approvedHead = head
  expect(await mergeReviewedTask(repo, project, task, review, 'merger', personGithub, approved, head)).toContain('sensitive path')
  expect(merged).toBe(false)
})
it('sends a read-only pull request workflow to the person even with custom sensitive paths', async () => {
  project.mergeSensitivePaths = ['custom/**']
  write('.github/workflows/check.yml', 'on: pull_request\npermissions: read-all\njobs: {}\n')
  commit()
  expect(await run()).toContain('Needs a manual merge on GitHub: changes .github/workflows/check.yml')
  expect(merged).toBe(false)
})
it('allows an explicitly accepted workflow path and still runs the merge gates', async () => {
  write('.github/workflows/check.yml', 'on: pull_request\npermissions: read-all\njobs: {}\n')
  commit()
  task.approvedHead = head
  const personGithub = async (args: string[]) => {
    const value = JSON.parse(await github(args))
    if (args.some(arg => arg.endsWith('/pulls/1'))) value.mergeable = true
    return JSON.stringify(value)
  }
  expect(await mergeReviewedTask(repo, project, task, review, 'merger', personGithub, approved, head, {
    sensitivePaths: ['.github/workflows/check.yml'],
  })).toContain('Merged by')
  expect(merged).toBe(true)
})
it('blocks failed GitHub checks and shows their names', async () => {
  const personGithub = async (args: string[]) => {
    if (args.some(arg => arg.includes('/check-runs'))) return JSON.stringify({ check_runs: [{ name: 'Tests', conclusion: 'failure' }] })
    const value = JSON.parse(await github(args))
    if (args.some(arg => arg.endsWith('/pulls/1'))) value.mergeable = true
    return JSON.stringify(value)
  }
  task.approvedHead = head
  expect(await mergeReviewedTask(repo, project, task, review, 'merger', personGithub, approved, head)).toContain('Tests')
  expect(merged).toBe(false)
})
it('a merge click cannot approve a head that Approve never shipped', async () => {
  task.approvedHead = 'previously-approved-head'
  expect(await mergeReviewedTask(repo, project, task, review, 'merger', github, approved, head)).toContain('The pull request changed after you approved it. Review it again.')
  expect(merged).toBe(false)
})

it.each([false, true])('person approval ignores reviewer size limits (truncated evidence: %s)', async truncated => {
  write('long', 'A feature '.repeat(4_000) + '\n'); commit()
  task.reviewDiffCut = truncated
  task.approvedHead = head
  project.review = 'person'
  response = (route, value) => route.endsWith('/pulls/1') ? { ...value, mergeable: true } : value
  const result = await mergeReviewedTask(repo, project, task, review, 'merger', github, approved, head)
  expect(result).toContain('Merged by')
  expect(merged).toBe(true)
})
it('recognizes a PR merged elsewhere before testing open-state gates', async () => {
  response = (route, value) => route.endsWith('/pulls/1') ? { ...value, state: 'closed', merged: true } : value
  expect(await run()).toBe('Already merged')
  expect(merged).toBe(false)
})

it('person approval still enforces the changed-line limit', async () => {
  write('large', 'line\n'.repeat(600)); commit()
  task.approvedHead = head
  response = (route, value) => route.endsWith('/pulls/1') ? { ...value, mergeable: true } : value
  expect(await mergeReviewedTask(repo, project, task, review, 'merger', github, approved, head)).toContain('601 changed lines, over the 600-line limit')
  expect(merged).toBe(false)
})

it.each(['github', 'local'])('the person\'s Merge card keeps the old manual-merge line for a %s conflict', async kind => {
  if (kind === 'local') { write('readme', 'task\n'); commit(); advance('readme', 'main\n') }
  const answer = async (args: string[]) => {
    if (args.some(arg => arg.includes('/check-runs'))) return JSON.stringify({ check_runs: [] })
    const value = JSON.parse(await github(args))
    if (args.some(arg => arg.endsWith('/pulls/1'))) value.mergeable = kind === 'github' ? false : true
    return JSON.stringify(value)
  }
  task.approvedHead = head
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const line = await mergeReviewedTask(repo, project, task, review, 'merger', answer, approved, head, options)
  expect(line).toContain('Needs a manual merge on GitHub:')
  expect(line).toContain('conflicts')
  expect(line).not.toBe(CATCH_UP_NOTICE)
  expect(merged).toBe(false)
})

it('GitHub conflicts give the manual merge reason', async () => {
  response = (route, value) => route.endsWith('/pulls/1') ? { ...value, mergeable: false } : value
  expect(await run()).toBe(CATCH_UP_NOTICE)
  expect(merged).toBe(false)
})
