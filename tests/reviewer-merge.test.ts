import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { CheckCache } from '../src/main/core/check-cache'
import { checkJournal, runChecks } from '../src/main/core/proof'
import { checkLine } from '../src/main/core/check-line'
import { hostGithub, withGitTiming } from '../src/main/core/git'
import { openDatabase, transactor } from '../src/main/core/db'
import { OpLog } from '../src/main/core/oplog'
import { projectScope } from '../src/main/core/board'
import { oplogMergeTurnStore, serveMergeTurn, voteMergeTurn, withMergeTurn } from '../src/main/core/merge-turn'
import { journalPerformance } from '../src/main/core/perf'
import * as shell from '../src/main/core/shell'
import * as setup from '../src/main/core/worktree-setup'
import { CATCH_UP_NOTICE, mergeReviewedTask, reviewedTree } from '../src/main/core/reviewer-merge'
import type { Project, ReviewRecord, Task } from '../src/shared/contract'
import { MERGE_BASE_MOVED, MERGE_BASE_MOVED_BLOCK, noticeLine, reviewExit } from '../src/shared/review-exits'
import { scratchPush } from './scratch-push'
// Real Git and check subprocesses can take longer when other checks are running.
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 })

let seed: string, seedBase: string, seedHead: string
let dir: string, repo: string, base: string, head: string
let merged: boolean
let response: (route: string, value: any) => any
let approved: () => boolean
let project: Project, task: Task, review: ReviewRecord
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
function write(path: string, text: string) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text) }
function commit() { sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', 'Change'); head = sh(repo, 'rev-parse', 'HEAD') }
function advance(path: string, text: string) {
  sh(repo, 'switch', '-q', 'main'); write(path, text); commit(); base = head
  sh(repo, 'push', '-q', 'origin', 'main'); sh(repo, 'switch', '-q', 'task'); head = sh(repo, 'rev-parse', 'HEAD')
}
const github = async (args: string[]) => {
  const route = args.find(a => a.startsWith('repos/'))!
  if (args.includes('PUT')) { expect(args).toContain('merge_method=merge'); expect(args).toContain(`sha=${head}`); if (merged) return JSON.stringify({ merged: false }); merged = true; return JSON.stringify({ merged: true }) }
  if (route.endsWith('/git/ref/heads/main')) return JSON.stringify(response(route, { object: { sha: base } }))
  if (route.endsWith('/pulls/1')) return JSON.stringify(response(route, { state: merged ? 'closed' : 'open', number: 1, head: { ref: 'task', sha: head, repo: { full_name: 'a/b' } }, base: { ref: 'main', repo: { full_name: 'a/b' } } }))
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

it.each([false, true])('keeps the merge pending through three TLS retries (recovers: %s)', async recovers => {
  const error = 'Post "https://api.github.com/graphql": tls: failed to verify certificate: x509: OSStatus -26276'
  const write = vi.fn()
  const stop = journalPerformance({ write })
  let finishLast!: () => void
  const last = new Promise<void>(resolve => { finishLast = resolve })
  const attempts: number[] = []
  const route = 'repos/a/b/pulls/1'
  const api = (args: string[]) => hostGithub(args, async command => {
    if (command[1] === route && attempts.length < 4) {
      attempts.push(performance.now())
      if (attempts.length === 4) await last
      if (attempts.length < 4 || !recovers) return { code: 1, stdout: '', stderr: error }
    }
    return { code: 0, stdout: await github(command), stderr: '' }
  })
  task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const finished = vi.fn((notice: string) => notice)
  const pending = withGitTiming({ projectId: task.projectId, taskId: task.id },
    () => mergeReviewedTask(repo, project, task, review, 'owner', api, approved, undefined, options)).then(finished)
  try {
    await expect.poll(() => attempts.length, { timeout: 10_000 }).toBe(4)
    for (const [index, pauseMs] of [500, 1_000, 2_000].entries()) {
      expect(attempts[index + 1]! - attempts[index]!).toBeGreaterThanOrEqual(pauseMs - 20)
    }
    expect(finished).not.toHaveBeenCalled()
    expect(write.mock.calls.filter(([, event]) => event === 'network.retry').map(([, , fields]) => fields)).toEqual(
      [500, 1_000, 2_000].map((pauseMs, index) => expect.objectContaining({
        taskId: task.id, data: { op: 'gh.api', retry: index + 1, pauseMs, error },
      })),
    )
  } finally {
    finishLast()
    try { await pending } finally { stop() }
  }
  const notice = await pending
  expect(notice).toBe(recovers ? "Merged by PerkOS Runtime after Reviewer's review" : `Waiting for you: GitHub could not read pull request: Network retries exhausted: ${error}`)
  if (!recovers) expect(reviewExit(notice).kind).toBe('person')
  expect(merged).toBe(recovers)
})
it.each(['unchanged', 'same content', 'different content'])('compares the actual merge tree when main is %s', async moved => {
  const tree = sh(repo, 'rev-parse', 'HEAD^{tree}')
  const command = 'node -e "process.exit(0)"'
  const cache = new CheckCache(dir, 'owner')
  const [built] = await runChecks({ folder: repo, full: true, cache })
  task.proof = [{ status: 'passed', label: command, command, tree, at: 123 }]
  if (moved === 'same content') advance('feature', 'new\n')
  if (moved === 'different content') advance('base-change', 'new on main')
  const write = vi.fn()
  const shellRun = vi.spyOn(shell, 'runShell')
  const reusedChecks = vi.fn()
  task.reviewTree = tree
  task.attempt = { attemptId: 't:2', runId: 'new-run', runNumber: 2, agentId: 'author' }
  task.mergeApproval = { at: 100, attempt: { ...task.attempt, attemptId: 't:1', runNumber: 1, runId: 'approved-run' } }
  expect(await mergeReviewedTask(repo, project, task, review, 'owner', github, approved, undefined, {
    checkCache: new CheckCache(dir, 'owner'), reusedChecks, checkTurn: { code: 'T', log: { write } as never },
  })).toContain('Merged by PerkOS Runtime')
  const finished = write.mock.calls.filter(([, event]) => event === 'check.finished')
  expect(finished).toHaveLength(1)
  expect(finished[0]?.[2]).toMatchObject({ attemptId: 't:1', runId: 'approved-run' })
  const data = finished[0]![2].data
  expect(data).toMatchObject({ phase: 'merge', kind: 'merge', startLoad: expect.any(Array), status: 'passed', tree: expect.stringMatching(/^[a-f0-9]{40}$/), durationMs: expect.any(Number) })
  if (moved === 'different content') {
    expect(shellRun).toHaveBeenCalledOnce()
    expect(data.tree).not.toBe(tree)
    expect(data.reused).toBeUndefined()
  } else {
    expect(shellRun).not.toHaveBeenCalled()
    expect(data).toMatchObject({ tree, reused: true, proofAt: built!.at, durationMs: 0, savedMs: expect.any(Number),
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
  expect(write.mock.calls.filter(([, event]) => event === 'check.finished').map(([, , fields]) => fields.data.reused))
    .toEqual([undefined, true])
})

it('measures build to merge reuse across five tasks on this computer', async () => {
  const commands = ['Typecheck', 'Tests'].map(label => ({ label, command: 'node -e "setTimeout(() => {}, 100)" ' + label }))
  advance('perkos.json', JSON.stringify({ checks: commands }))
  // Start each task from the same base and give it its own tree.
  const cache = new CheckCache(dir, 'owner')
  const write = vi.fn()
  const log = { write } as never
  for (let index = 1; index <= 5; index++) {
    sh(repo, 'reset', '--hard', base)
    writeFileSync(join(repo, 'task.txt'), String(index))
    commit()
    merged = false
    const current = { ...task, id: `fixture-${index}`, reviewTree: sh(repo, 'rev-parse', 'HEAD^{tree}') }
    const fields = { taskId: current.id }
    const built = await runChecks({ folder: repo, full: true, cache, onFinished: checkJournal(log, fields) })
    expect(built.every(check => check.status === 'passed' && check.reusedFrom === undefined)).toBe(true)
    expect(await mergeReviewedTask(repo, project, current, review, 'owner', github, approved, undefined, {
      checkCache: cache, checkTurn: { code: current.id, fields, log },
    })).toContain('Merged by PerkOS Runtime')
  }
  const finished = write.mock.calls.filter(([, event]) => event === 'check.finished').map(([, , fields]) => fields.data)
  const reused = finished.filter(data => data.reused === true)
  expect(finished).toHaveLength(20)
  expect(reused).toHaveLength(10)
  expect(reused.every(data => data.phase === 'merge' && data.status === 'passed' && data.durationMs === 0)).toBe(true)
  const savedMs = reused.reduce((total, data) => total + Number(data.savedMs), 0)
  expect(savedMs).toBeGreaterThan(0)
  console.info(`Five fixture tasks: ${reused.length} of ${finished.length} checks reused, ${(savedMs / 60_000).toFixed(3)} minutes of check time saved`)
})

it('author is reviewer', async () => { review.agentId = 'author'; expect(await run()).toContain('Waiting for you: reviewer is the author'); expect(merged).toBe(false) })
it('reports when the default branch started failing after the task pulled it', async () => {
  advance('perkos.json', JSON.stringify({ checks: ['node -e "process.exit(require(\'fs\').existsSync(\'break-check\') ? 1 : 0)"'] }))
  execFileSync('node', ['-e', "process.exit(require('fs').existsSync('break-check') ? 1 : 0)"], { cwd: repo })
  advance('break-check', 'yes'); expect(await run()).toMatch(/^Checks fail without this change:/); expect(merged).toBe(false)
  expect(sh(repo, 'worktree', 'list')).not.toContain('perkos-merge-')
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

function turnPeers(id: string, ...nodeIds: string[]) {
  const authority = nodeIds[0]!
  const scope = projectScope(id)
  const databases = nodeIds.map(() => openDatabase(':memory:'))
  const logs = databases.map((db, index) => new OpLog(db, nodeIds[index]!, transactor(db)))
  const primary = logs[0]!
  primary.write(scope, 'project', id, { mergeTurnAuthority: authority })
  const offline = new Set<string>()
  const sync = () => {
    for (const sender of logs) for (const peer of logs) {
      if (sender !== peer) peer.apply(scope, sender.since(scope, peer.vector(scope)))
    }
  }
  sync()
  const onError = vi.fn()
  const contexts = nodeIds.map(node => ({
    oplog: logs[nodeIds.indexOf(node)]!,
    nodes: {
      self: () => ({ id: node } as ReturnType<import('../src/main/core/nodes').Nodes['self']>),
      list: () => nodeIds.filter(id => id !== node).map(id => ({ id } as import('../src/shared/contract').NodeView)),
      call: async (destination: string, method: string, [projectId, request, releaseReason]: unknown[]): Promise<unknown> => {
        if (offline.has(destination) || offline.has(node)) throw new Error('Peer offline')
        if (method === 'projects.overview') return [{ projectId: id }]
        expect(projectId).toBe(id)
        const remote = contexts[nodeIds.indexOf(destination)]!
        if (method === 'oplog.mergeTurnVote') return voteMergeTurn(remote, project, node, request)
        expect(method).toBe('oplog.mergeTurn')
        return serveMergeTurn(remote, project, node, request, releaseReason as string | undefined)
      },
    },
  }))
  const stores = contexts.map(ctx => oplogMergeTurnStore(ctx, project, onError))
  return {
    primary, scope, logs, sync, offline, onError, close: () => databases.forEach(db => db.close()),
    store: (node: string) => stores[nodeIds.indexOf(node)]!,
  }
}

it('two owner computers take turns and the second checks the first merge on main', async () => {
  const origin = join(dir, 'origin'), other = join(dir, 'second'), main = join(dir, 'main')
  vi.stubEnv('TMPDIR', dir)
  scratchPush(dir, origin)
  sh(repo, 'push', 'origin', 'task')
  sh(dir, 'clone', '-q', 'origin', 'second')
  sh(dir, 'clone', '-q', 'origin', 'main')
  for (const folder of [other, main]) {
    sh(folder, 'config', 'user.name', 'Test')
    sh(folder, 'config', 'user.email', 'test@example.com')
  }
  sh(other, 'switch', '-qc', 'second')
  writeFileSync(join(other, 'second'), 'second change')
  sh(other, 'add', 'second'); sh(other, 'commit', '-qm', 'Second change'); sh(other, 'push', 'origin', 'second')
  const second = { ...task, id: 'second', code: 'TASK-2', ownerNode: 'second-node', branch: 'second', pr: 'https://github.com/a/b/pull/2', mergeApproval: { at: 2 }, reviewTree: sh(other, 'rev-parse', 'HEAD^{tree}') }
  const first = { ...task, code: 'TASK-1', mergeApproval: { at: 1 }, reviewTree: sh(repo, 'rev-parse', 'HEAD^{tree}') }
  const heads = [head, sh(other, 'rev-parse', 'HEAD')]
  const api = async (args: string[]) => {
    if (args.includes('PUT')) {
      const branch = args.some(arg => arg.endsWith('/pulls/1/merge')) ? 'task' : 'second'
      sh(main, 'fetch', 'origin', branch)
      sh(main, 'merge', '--no-ff', '-m', 'Merge approved task', 'FETCH_HEAD')
      sh(main, 'push', 'origin', 'main')
      return JSON.stringify({ merged: true })
    }
    const route = args[1]!
    if (route.endsWith('/git/ref/heads/main')) return JSON.stringify({ object: { sha: sh(origin, 'rev-parse', 'main') } })
    if (route === 'repos/a/b') return JSON.stringify({ default_branch: 'main' })
    const number = Number(route.split('/').pop())
    return JSON.stringify({ number, state: 'open', head: { ref: number === 1 ? 'task' : 'second', sha: heads[number - 1], repo: { full_name: 'a/b' } }, base: { ref: 'main', repo: { full_name: 'a/b' } } })
  }
  const checked: string[] = []
  let finishFirst!: () => void
  const holdFirst = new Promise<void>(resolve => { finishFirst = resolve })
  vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) => {
    checked.push(sh(cwd, 'rev-parse', 'HEAD'))
    if (checked.length === 1) await holdFirst
    return { code: 0, signal: null, timedOut: false, output: '' }
  })
  const events = vi.fn(), attemptFinished = vi.fn()
  const peers = turnPeers(project.id, first.ownerNode!, second.ownerNode!)
  const stop = new AbortController()
  const start = (folder: string, item: Task) => mergeReviewedTask(folder, project, item, review, item.ownerNode!, api, undefined, undefined, {
    checkTurn: { code: item.code!, signal: stop.signal },
    attemptFinished,
    runAttempt: (_current, run) => withMergeTurn(peers.store(item.ownerNode!), item, stop.signal, events, run, peers.onError, 10),
  })
  const pending = [start(repo, first)]
  const checkSlots = checkLine.setting
  checkLine.setting = 2
  try {
    await expect.poll(() => checked, { timeout: 10_000 }).toEqual([base])
    pending.push(start(other, second))
    await expect.poll(() => events.mock.calls.flat().filter(event => event.event === 'merge.turn_waiting'), { timeout: 10_000 })
      .toContainEqual(expect.objectContaining({ position: 2, ahead: 'TASK-1', notice: 'Waiting for its merge turn: 2nd, behind TASK-1' }))
    expect(checked).toEqual([base])
    peers.sync()
    expect(peers.logs[1]!.get(peers.scope, 'merge-turn', project.id)?.queue).toMatchObject({
      holder: { nodeId: first.ownerNode }, waiting: [{ nodeId: second.ownerNode }],
    })
    finishFirst()
    expect(await Promise.all(pending)).toEqual([expect.stringMatching(/^Merged by/), expect.stringMatching(/^Merged by/)])
    expect(checked).toEqual([base, sh(origin, 'rev-parse', 'main^1')])
    expect(attemptFinished.mock.calls.map(([attempt]) => attempt.outcome)).toEqual(['merged', 'merged'])
    expect(peers.onError).not.toHaveBeenCalled()
    const turns = events.mock.calls.flat().filter(event => event.event !== 'merge.turn_waiting')
    expect(turns.map(event => [event.event, event.entry.taskCode])).toEqual([
      ['merge.turn_taken', 'TASK-1'], ['merge.turn_freed', 'TASK-1'],
      ['merge.turn_taken', 'TASK-2'], ['merge.turn_freed', 'TASK-2'],
    ])
  } finally {
    stop.abort()
    finishFirst()
    await Promise.allSettled(pending)
    checkLine.setting = checkSlots
    peers.close()
  }
})

it('orders registered waiters by approval time rather than arrival time', async () => {
  const peers = turnPeers(project.id, 'TASK-1', 'TASK-2', 'TASK-3')
  const controller = new AbortController()
  const events = vi.fn()
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  const start = (code: string, at: number, work = async () => 'Merged by test') =>
    withMergeTurn(peers.store(code), { ...task, id: code, code, mergeApproval: { at } }, controller.signal, events, work, peers.onError, 10)
  const pending = [start('TASK-1', 1, async () => { await hold; return 'Merged by test' })]
  try {
    await expect.poll(() => events.mock.calls.flat()).toContainEqual(expect.objectContaining({ event: 'merge.turn_taken' }))
    pending.push(start('TASK-3', 3))
    await expect.poll(() => events.mock.calls.flat()).toContainEqual(expect.objectContaining({ event: 'merge.turn_waiting', ahead: 'TASK-1' }))
    pending.push(start('TASK-2', 2))
    await expect.poll(() => events.mock.calls.flat()).toContainEqual(expect.objectContaining({
      event: 'merge.turn_waiting', position: 3, ahead: 'TASK-2', notice: 'Waiting for its merge turn: 3rd, behind TASK-2',
    }))
    release()
    await Promise.all(pending)
    expect(events.mock.calls.flat().filter(event => event.event === 'merge.turn_taken').map(event => event.entry.taskCode))
      .toEqual(['TASK-1', 'TASK-2', 'TASK-3'])
  } finally {
    controller.abort()
    release()
    await Promise.allSettled(pending)
    peers.close()
  }
})

it('reaps an offline holder from the oplog after its lease expires', async () => {
  const peers = turnPeers(project.id, 'authority', 'gone', 'here')
  const events = vi.fn()
  const request = { token: 'offline', taskId: 'older', taskCode: 'TASK-1', approvedAt: 1 }
  const clock = vi.spyOn(performance, 'now')
  const now = performance.now()
  try {
    const grant = await peers.store('gone')(request)
    expect(grant.leaseMs).toBeGreaterThan(0)
    const waiting = await peers.store('here')({ ...request, token: 'second' })
    expect(waiting.leaseMs).toBeUndefined()
    clock.mockReturnValue(now + grant.leaseMs! + 1_000)
    const run = async () => { throw new Error('checks failed') }
    await expect(withMergeTurn(peers.store('here'), task, new AbortController().signal, events, run, peers.onError, 1))
      .rejects.toThrow('checks failed')
    expect(events.mock.calls.flat()).toEqual([
      expect.objectContaining({ event: 'merge.turn_freed', entry: expect.objectContaining({ nodeId: 'gone' }), reason: 'lease expired' }),
      expect.objectContaining({ event: 'merge.turn_taken' }),
      expect.objectContaining({ event: 'merge.turn_freed', reason: 'checks failed' }),
    ])
    expect(peers.primary.get(peers.scope, 'merge-turn', project.id)?.queue).toEqual({ waiting: [] })
  } finally {
    clock.mockRestore()
    peers.close()
  }
})

it('serializes simultaneous acquisitions and fences a late release', async () => {
  const peers = turnPeers(project.id, 'authority', 'other')
  const first = { token: 'first', taskId: 'one', taskCode: 'TASK-1', approvedAt: 1 }
  const second = { token: 'second', taskId: 'two', taskCode: 'TASK-2', approvedAt: 2 }
  try {
    const [a, b] = await Promise.all([peers.store('authority')(first), peers.store('other')(second)])
    expect(a.leaseMs).toBeGreaterThan(0)
    expect(b.leaseMs).toBeUndefined()
    await peers.store('authority')(first, 'merged')
    expect((await peers.store('other')(second)).leaseMs).toBeGreaterThan(0)
    expect((await peers.store('authority')(first, 'merged')).events).toEqual([])
    expect(peers.primary.get(peers.scope, 'merge-turn', project.id)?.queue).toMatchObject({ holder: { token: 'second' } })
  } finally {
    peers.close()
  }
})

it('elects a replacement after the original authority goes offline and fences the returning authority', async () => {
  const peers = turnPeers(project.id, 'original', 'backup', 'third', 'fourth')
  const first = { token: 'first', taskId: 'one', taskCode: 'TASK-1', approvedAt: 1 }
  const second = { token: 'second', taskId: 'two', taskCode: 'TASK-2', approvedAt: 2 }
  const third = { token: 'third', taskId: 'three', taskCode: 'TASK-3', approvedAt: 3 }
  const clock = vi.spyOn(performance, 'now')
  const start = performance.now()
  try {
    const old = await peers.store('original')(first)
    expect(old.leaseMs).toBeGreaterThan(0)
    peers.sync()
    // Create a late delivery from the original term with a Lamport clock ahead of the backup's.
    for (let i = 0; i < 20; i++) peers.primary.write('global', 'clock', 'test', { step: i })
    await peers.store('original')(first, 'merged')
    peers.offline.add('original')
    expect((await peers.store('backup')(second)).leaseMs).toBeUndefined()
    clock.mockReturnValue(start + old.leaseMs! + 20_000)
    const [a, b] = await Promise.all([peers.store('backup')(second), peers.store('third')(third)])
    expect(a.leaseMs).toBeGreaterThan(0)
    expect(a.events).toContainEqual(expect.objectContaining({ event: 'merge.turn_freed', reason: 'lease expired' }))
    expect(b.leaseMs).toBeUndefined()
    peers.sync()
    expect(peers.logs[1]!.get(peers.scope, 'merge-turn', project.id)?.queue).toEqual({ waiting: [] })
    expect((await peers.store('third')(third)).leaseMs).toBeUndefined()
    await peers.store('backup')(second, 'merged')
    expect((await peers.store('third')(third)).leaseMs).toBeGreaterThan(0)
    peers.offline.delete('original')
    expect((await peers.store('original')(first)).leaseMs).toBeUndefined()
  } finally {
    clock.mockRestore()
    peers.close()
  }
})

it('keeps a waiter in line through a transient poll failure', async () => {
  const peers = turnPeers(project.id, 'owner', 'waiter')
  const holder = { token: 'first', taskId: 'one', taskCode: 'TASK-1', approvedAt: 1 }
  const events = vi.fn()
  const poll = peers.store('waiter')
  let polls = 0
  try {
    await peers.store('owner')(holder)
    const run = vi.fn(async () => 'Merged by test')
    await expect(withMergeTurn(async (request, releaseReason) => {
      if (releaseReason === undefined && ++polls === 2) {
        await peers.store('owner')(holder, 'merged')
        throw new Error('temporary peer error')
      }
      return poll(request, releaseReason)
    }, task, new AbortController().signal, events, run, peers.onError, 1)).resolves.toBe('Merged by test')
    const [waiting, taken] = events.mock.calls.flat()
    expect(waiting).toMatchObject({ event: 'merge.turn_waiting', position: 2 })
    expect(taken).toMatchObject({ event: 'merge.turn_taken', entry: { token: waiting.entry.token } })
    expect(run).toHaveBeenCalledOnce()
  } finally {
    peers.close()
  }
})

it.each(['missing', 'throwing'] as const)('merges normally after a %s standalone oplog write', async failure => {
  const peers = turnPeers(project.id, task.ownerNode!)
  const error = new Error('storage unavailable')
  vi.spyOn(peers.primary, 'write').mockImplementation(() => {
    if (failure === 'throwing') throw error
    return []
  })
  try {
    task.reviewTree = sh(repo, 'rev-parse', 'HEAD^{tree}')
    const stop = new AbortController()
    const result = await mergeReviewedTask(repo, project, task, review, task.ownerNode!, github, approved, undefined, {
      ...options, checkTurn: { code: task.id, signal: stop.signal },
      runAttempt: (_current, run) => withMergeTurn(peers.store(task.ownerNode!), task, stop.signal, vi.fn(), run, peers.onError),
    })
    expect(result).toMatch(/^Merged by/)
    expect(merged).toBe(true)
    expect(peers.onError).toHaveBeenCalledWith(expect.any(Error))
  } finally {
    peers.close()
  }
})

it('does not start shared checks when the authority cannot write the grant', async () => {
  const peers = turnPeers(project.id, 'authority', 'other')
  const onReleaseError = vi.fn()
  const run = vi.fn()
  try {
    vi.spyOn(peers.primary, 'write').mockReturnValue([])
    await expect(withMergeTurn(peers.store('other'), task, new AbortController().signal, vi.fn(), run, onReleaseError))
      .rejects.toThrow('merge turn expired or is unavailable')
    expect(run).not.toHaveBeenCalled()
    expect(peers.primary.get(peers.scope, 'merge-turn', project.id)).toBeUndefined()
  } finally {
    peers.close()
  }
})

it('reports a failed turn release and preserves the landed result', async () => {
  const peers = turnPeers(project.id, 'owner', 'linked')
  const error = new Error('storage unavailable')
  const onReleaseError = vi.fn()
  try {
    await expect(withMergeTurn(peers.store('owner'), task, new AbortController().signal, vi.fn(), async () => {
      vi.spyOn(peers.primary, 'write').mockImplementation(() => { throw error })
      return 'Merged by test'
    }, onReleaseError)).resolves.toBe('Merged by test')
    expect(onReleaseError).toHaveBeenCalledExactlyOnceWith(error)
  } finally {
    peers.close()
  }
})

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
  const peers = turnPeers(project.id, 'owner')
  const events = vi.fn()
  const stop = new AbortController()
  let notice: string
  try {
    notice = await mergeReviewedTask(repo, project, task, review, 'owner', api, approved, undefined, {
      ...options, waitingToRetry, checkTurn: { code: task.id, log: { write } as never },
      runAttempt: (_current, run) => withMergeTurn(peers.store('owner'), task, stop.signal, events, run, peers.onError),
    })
    expect(events.mock.calls.map(([event]) => event.event)).toEqual([
      'merge.turn_taken', 'merge.turn_freed', 'merge.turn_taken', 'merge.turn_freed',
    ])
    expect(events.mock.calls[1]?.[0]).toMatchObject({ reason: MERGE_BASE_MOVED })
  } finally {
    peers.close()
  }
  expect(notice).toContain('Merged by PerkOS Runtime')
  expect(puts).toBe(2)
  expect(checkedMain).toEqual([seedBase, base])
  expect(waitingToRetry).toHaveBeenCalledExactlyOnceWith(MERGE_BASE_MOVED)
  expect(write.mock.calls.filter(([, event]) => event === 'merge.base_moved')).toEqual([
    ['info', 'merge.base_moved', expect.objectContaining({ data: { attempt: 1 } })],
  ])
})

it.each([
  ['Base branch was modified. Review and try the merge again.', 5],
  ['Resource not accessible by integration (HTTP 403)', 1],
  ['Required pull request review has not been approved', 1],
  ['Required status check is failing', 1],
] as const)('handles "%s" after %i merge calls', async (reason, limit) => {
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
  expect(api.mock.calls.filter(([args]) => args.includes('PUT'))).toHaveLength(limit)
  expect(waitingToRetry).toHaveBeenCalledTimes(limit - 1)
  expect(notice).toBe(limit === 5 ? MERGE_BASE_MOVED_BLOCK : 'Waiting for you: ' + refusal)
  expect(reviewExit(notice).kind).toBe('person')
  if (limit === 5) expect(noticeLine(notice)).toBe('Main moved during five merge attempts. Try the merge again.')
  expect(write.mock.calls.filter(([, event]) => event === 'merge.base_moved').map(([, , fields]) => fields.data.attempt))
    .toEqual(limit === 5 ? [1, 2, 3, 4, 5] : [])
})
it('runs a check that failed once more, and reports what it printed', async () => {
  // A check that fails the first time it runs and passes after, like a test that fails now and then.
  const script = join(dir, 'flaky.cjs')
  writeFileSync(script, `const fs = require('fs'); const seen = ${JSON.stringify(join(dir, 'seen'))}; if (!fs.existsSync(seen)) { fs.writeFileSync(seen, '1'); console.error('boom: 1 test failed'); process.exit(1) }`)
  advance('perkos.json', JSON.stringify({ checks: [`node ${JSON.stringify(script)}`] }))
  expect(await run()).toBe("Merged by PerkOS Runtime after Reviewer's review")
  expect(retries).toHaveLength(1)
  expect(retries[0]).toMatch(/^checks: /)
  expect(failures).toHaveLength(1)
  expect(failures[0]![0]).toContain('boom: 1 test failed')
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
  expect(await run()).toMatch(/^Waiting for you: checks: /)
  expect(merged).toBe(false)
  expect(retries).toHaveLength(1)
  expect(failures).toHaveLength(2)
  expect(failures[1]![0]).toContain('still broken')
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
it('prunes stale worktree registrations before adding validation worktree', async () => {
  const stale = join(dir, 'stale')
  sh(repo, 'worktree', 'add', '--detach', stale, base)
  rmSync(stale, { recursive: true })
  expect(await run()).toContain('Merged by')
  expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain(stale)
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
it('a person approval runs the gates and merges on the selected computer', async () => {
  project.review = 'person'
  const personGithub = async (args: string[]) => {
    if (args.some(arg => arg.includes('/check-runs'))) return JSON.stringify({ check_runs: [] })
    const value = JSON.parse(await github(args))
    if (args.some(arg => arg.endsWith('/pulls/1'))) value.mergeable = true
    return JSON.stringify(value)
  }
  task.approvedHead = head
  expect(await mergeReviewedTask(repo, project, task, review, 'merger', personGithub, approved, head)).toContain('Merged by')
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
