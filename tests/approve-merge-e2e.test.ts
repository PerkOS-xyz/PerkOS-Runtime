import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { watchMilestones } from '../src/main/milestones'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { gitClosePullRequest, gitMergeTurnStore, hostGithub } from '../src/main/core/git'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { reviewSource, Work } from '../src/main/core/work'
import { checkPeerMerge, githubMergeLimit, reviewedTree } from '../src/main/core/reviewer-merge'
import type { MergeCheckInput } from '../src/main/core/merge-check-computer'
import { checkLine } from '../src/main/core/check-line'
import { Log } from '../src/main/core/log'
import { projectScope, TASK } from '../src/main/core/board'
import { sharedData } from './shared-data'
import { reviewDeliveryRevision, SEND_BACK_REVIEW, taskSummary } from '../src/shared/review'
import { MERGE_TURN_WAIT_MS, type MergeTurnStore } from '../src/main/core/merge-turn'
import { MERGE_BASE_MOVED, MERGE_BASE_REWRITTEN, MERGE_TURN_RETRY_MS, MERGE_TURN_TIMED_OUT } from '../src/shared/review-exits'
import { mergeTurnLine } from '../src/shared/merges'
import { needsYou } from '../src/shared/needs-you'
import { scratchPush } from './scratch-push'

let dir: string
let seed: string
let ctx: Context | undefined
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
beforeAll(() => {
  seed = mkdtempSync(join(tmpdir(), 'perkos-approval-seed-'))
  const config = ['-c', 'init.templateDir=', '-c', 'init.defaultBranch=main']
  git(seed, ...config, 'init', '-q', '--bare', 'origin.git')
  git(seed, ...config, 'init', '-q', 'repo')
  git(join(seed, 'repo'), 'config', 'user.name', 'Test')
  git(join(seed, 'repo'), 'config', 'user.email', 'test@example.com')
})

afterAll(() => {
  if (seed) rmSync(seed, { recursive: true, force: true })
})

function copyApprovalRepos(origin: string, repo: string) {
  cpSync(join(seed, 'origin.git'), origin, { recursive: true })
  cpSync(join(seed, 'repo'), repo, { recursive: true })
  git(repo, 'remote', 'add', 'origin', origin)
}

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  vi.unstubAllEnvs()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Number.MAX_SAFE_INTEGER)
  githubMergeLimit()
  clock.mockRestore()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

it.each(['normal', 'late push', 'large diff', 'merged elsewhere', 'automatic', 'automatic lost response', 'automatic send-back during checks', 'automatic waiting for turn', 'automatic turn overruns', 'manual waiting for turn', 'manual waiting for turn with lost response', 'manual waiting for turn with stale approval', 'manual waiting for turn without signed approval', 'automatic retries twice', 'automatic late push', 'automatic sensitive', 'automatic disabled during merge', 'automatic failed checks', 'automatic remote owner', 'automatic linked check computer', 'automatic legacy check computer', 'automatic busy local computer', 'automatic remote owner failed checks', 'automatic isolated retry', 'automatic base failure', 'automatic legacy base failure', 'manual base failure', 'scheduled manual base failure', 'scheduled manual base failure with lost response', 'scheduled manual base failure without signed decision', 'automatic unhandled error', 'saved manual base move', 'saved configured base move', 'manual base move across restart', 'manual base move with stale consent', 'manual base move with foreign consent', 'manual base move rolled back', 'manual GitHub rate limit', 'manual GitHub rate limit with lost response', 'automatic GitHub rate limit', 'automatic GitHub rate limit during preparation', 'reviewer GitHub rate limit', 'automatic unstable checks'])('Approved changes respect merge gates: %s', async scenario => {
  const linkedChecks = scenario === 'automatic linked check computer'
  const legacyChecks = scenario === 'automatic legacy check computer'
  const remoteOwner = scenario.startsWith('automatic remote owner')
  const automatic = scenario.startsWith('automatic')
  const resumedLostResponse = scenario === 'manual GitHub rate limit with lost response'
  const lostRepairedResponse = scenario === 'scheduled manual base failure with lost response'
  const unsignedRepair = scenario === 'scheduled manual base failure without signed decision'
  const lostTurnResponse = scenario === 'manual waiting for turn with lost response'
  const staleTurnApproval = scenario === 'manual waiting for turn with stale approval'
  const unsignedTurnApproval = scenario === 'manual waiting for turn without signed approval'
  const lostBaseMoveResponse = scenario === 'manual base move across restart'
  const staleBaseMove = scenario === 'manual base move with stale consent'
  const foreignBaseMove = scenario === 'manual base move with foreign consent'
  const rolledBackBaseMove = scenario === 'manual base move rolled back'
  const lostResponse = scenario === 'automatic lost response' || resumedLostResponse || lostRepairedResponse || lostTurnResponse || lostBaseMoveResponse
  const rateLimited = scenario.includes('GitHub rate limit')
  const limitedDuringPrep = scenario.endsWith('during preparation')
  const byReviewer = scenario.startsWith('reviewer')
  const sentBack = scenario === 'automatic send-back during checks'
  const overrunsTurn = scenario === 'automatic turn overruns'
  const manualTurn = scenario.startsWith('manual waiting for turn')
  const waitsForTurn = manualTurn || scenario === 'automatic waiting for turn'
  let releaseTurn: (() => Promise<void>) | undefined
  const savedBaseMove = scenario === 'saved manual base move' || scenario === 'saved configured base move'
  const outsideTest = scenario === 'automatic unhandled error'
  const unhandled = 'cannot get required service "runtimes" in inactive context'
  const originFile = 'tests/router-status.test.ts'
  const outsideNotice = "Checks failed outside any test: " + unhandled + " in " + originFile + ". This is not this task's change."
  const baseFailure = scenario.includes('base failure')
  const error = 'error TS2688: Cannot find type definition file'
  const failedChecks = scenario.endsWith('failed checks')
  const isolatedRetry = scenario === 'automatic isolated retry'
  const unstableChecks = scenario === 'automatic unstable checks'
  const tail = 'x'.repeat(4_100) + ' final assertion'
  const ownFile = 'feature.test.js'
  const untouchedFile = 'existing.test.js'
  const sensitive = scenario === 'automatic sensitive'
  const latePush = scenario === 'late push' || scenario === 'automatic late push'
  const mergedElsewhere = scenario === 'merged elsewhere'
  dir = mkdtempSync(join(tmpdir(), 'perkos-approve-merge-'))
  // Keep validation worktrees, agent environments and git configuration inside this fixture.
  vi.stubEnv('TMPDIR', dir)
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  const origin = join(dir, 'origin.git'), repo = join(dir, 'repo'), worktree = join(dir, 'task')
  copyApprovalRepos(origin, repo)
  const turnStarted = join(dir, 'turn-started')
  const check = failedChecks ? { label: 'Tests', command: `node -e "console.log('FAIL ${ownFile}'); console.log('FAIL ${untouchedFile}'); console.log('x'.repeat(4100) + ' final assertion'); process.exitCode = 1"` }
    : baseFailure ? { label: 'Typecheck', command: 'node typecheck.cjs' }
    : outsideTest || unstableChecks ? { label: 'Tests', command: 'node check.cjs' }
    : overrunsTurn ? 'node check.cjs'
    : linkedChecks ? 'node -e "console.log(\'Tests  2 passed (2)\')"'
    : isolatedRetry ? { label: 'Tests', command: 'vitest run' } : 'node -e "process.exit(0)"'
  if (overrunsTurn) writeFileSync(join(repo, 'check.cjs'),
    `if (require('node:fs').existsSync(${JSON.stringify(turnStarted)})) setTimeout(() => {}, 30_000);`)
  const checking = join(dir, 'checking'), proceed = join(dir, 'proceed')
  const heldCheck = 'node held-check.cjs'
  if (sentBack) writeFileSync(join(repo, 'held-check.cjs'), `
    const fs = require('node:fs')
    fs.writeFileSync(${JSON.stringify(checking)}, '')
    const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(proceed)})) clearInterval(timer) }, 20)
  `)
  writeFileSync(join(repo, 'perkos.json'), JSON.stringify({ checks: [sentBack ? heldCheck : check] }))
  if (baseFailure) writeFileSync(join(repo, 'typecheck.cjs'), `console.error(${JSON.stringify(error)}); process.exitCode = 1;`)
  if (unstableChecks) writeFileSync(join(repo, 'check.cjs'), `
    const fs = require('node:fs')
    const marker = ${JSON.stringify(join(dir, 'first-check'))}
    if (!fs.existsSync(marker)) {
      fs.writeFileSync(marker, '')
      console.error('Tests  1 failed (1)')
      process.exitCode = 1
    }
  `)
  if (outsideTest) {
    const diagnostic = [
      'Vitest caught 1 unhandled error during the test run.',
      '⎯⎯⎯ Unhandled Rejection ⎯⎯⎯',
      'Error: ' + unhandled,
      ' ❯ ' + originFile + ':25:10',
      'This error originated in "' + originFile + '" test file.',
      ...Array<string>(60).fill('More diagnostic output'),
      ' Test Files  254 passed (254)',
      '     Errors  1 error',
    ].join('\n')
    writeFileSync(join(repo, 'check.cjs'), 'console.error(' + JSON.stringify(diagnostic) + '); process.exitCode = 1;')
  }
  if (failedChecks) writeFileSync(join(repo, untouchedFile), '')
  if (isolatedRetry) {
    writeFileSync(join(dir, 'vitest'), `#!${process.execPath}
import fs from 'node:fs';
const marker = ${JSON.stringify(join(dir, 'first-suite-run'))};
if (!process.argv.includes('./${ownFile}') && !fs.existsSync(marker)) {
  fs.writeFileSync(marker, 'failed');
  console.log('FAIL ${ownFile}');
  process.exitCode = 1;
}
`)
    chmodSync(join(dir, 'vitest'), 0o755)
  }
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'Initial')
  git(repo, 'push', '-qu', 'origin', 'main')
  const base = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'worktree', 'add', '-qb', 'task', worktree)
  writeFileSync(join(worktree, 'feature.txt'), scenario === 'large diff' ? 'A feature '.repeat(4_000) + '\n' : 'A feature\n')
  if (failedChecks || isolatedRetry) writeFileSync(join(worktree, ownFile), '// Added by the task\n')
  scratchPush(dir, origin)
  const calls = join(dir, 'gh.jsonl'), merged = join(dir, 'merged')
  const mergeVisible = join(dir, 'merge-visible'), mergeCommit = join(dir, 'merge-commit')
  const limited = join(dir, 'limited')
  const reset = Math.ceil(Date.now() / 1000) + 600
  // Read the remote head, so a late real push changes the API response too.
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.pop() !== '--include') process.exit(8);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
const head = fs.readFileSync(${JSON.stringify(join(origin, 'refs/heads/task'))}, 'utf8').trim();
const route = args[1] === '--method' ? args[3] : args[1];
if (${rateLimited} && (${limitedDuringPrep} ? route.endsWith('/files?per_page=100') : args.includes('PUT')) && !fs.existsSync(${JSON.stringify(limited)})) {
  fs.writeFileSync(${JSON.stringify(limited)}, '');
  fs.writeSync(1, 'HTTP/2.0 ${resumedLostResponse ? '429 Too Many Requests' : '403 Forbidden'}\\r\\nX-RateLimit-Remaining: 0\\r\\nX-RateLimit-Reset: ${reset}\\r\\n\\r\\n{}');
  fs.writeSync(2, 'gh: API rate limit exceeded (HTTP ${resumedLostResponse ? 429 : 403})\\n');
  process.exit(1);
}
let value;
const reported = fs.existsSync(${JSON.stringify(merged)}) && (!${lostResponse} || fs.existsSync(${JSON.stringify(mergeVisible)}));
if (args.length === 8 && JSON.stringify(args) === JSON.stringify(['api','--method','PUT','repos/a/b/pulls/1/merge','-f','merge_method=merge','-f','sha=' + head])) {
  fs.writeFileSync(${JSON.stringify(merged)}, head); value = {merged:true};
} else if (args.length === 2 && args[0] === 'api') {
  if (route === 'repos/a/b') value = {default_branch:'main'};
  else if (route === 'repos/a/b/pulls/1') value = {number:1, title:'Add feature', body:'Adds a feature.', state:reported ? 'closed' : 'open', merged:reported, merge_commit_sha:fs.existsSync(${JSON.stringify(mergeCommit)}) ? fs.readFileSync(${JSON.stringify(mergeCommit)}, 'utf8') : undefined, mergeable:true, additions:1, deletions:0, head:{sha:head,ref:'task',repo:{full_name:'a/b'}},base:{ref:'main',repo:{full_name:'a/b'}}};
  else if (route === 'repos/a/b/pulls/1/files?per_page=100') value = [{filename:${JSON.stringify(scenario === 'automatic sensitive' ? 'package.json' : 'feature.txt')},patch:'@@ -0,0 +1 @@\\n+A feature'}];
  else if (route === 'repos/a/b/commits/' + head + '/check-runs?per_page=100') value = {total_count:1,check_runs:[{name:'Tests',conclusion:'success'}]};
  else if (route === 'repos/a/b/commits/' + head + '/status') value = {total_count:1,state:'success',statuses:[{context:'Tests',state:'success'}]};
  else if (route === 'repos/a/b/git/ref/heads/main') value = {object:{sha:fs.readFileSync(${JSON.stringify(join(origin, 'refs/heads/main'))}, 'utf8').trim()}};
}
if (value === undefined) process.exit(9);
console.log('HTTP/2.0 200 OK\\r\\n\\r\\n' + JSON.stringify(value));
`)
  chmodSync(join(dir, 'gh'), 0o755)
  vi.stubEnv('PATH', `${dir}:${process.env.PATH}`)
  // Seed the existing PR's branch; Approve must commit and push the unfinished file.
  git(worktree, 'push', '-qu', 'origin', 'task')
  let closedWithoutMerge = false
  const readPr = async () => {
    const pr = JSON.parse(await hostGithub(['api', 'repos/a/b/pulls/1']))
    return { number: pr.number, url: 'https://github.com/a/b/pull/1', title: pr.title,
      state: pr.merged ? 'MERGED' : closedWithoutMerge ? 'CLOSED' : 'OPEN', headRefOid: pr.head.sha, baseRefName: pr.base.ref }
  }
  // Only PR discovery/observation uses an adapter: every read still crosses hostGithub and gh.
  const budgets: number[] = []
  let nextBase = base
  const advanceMainInTurn = () => {
    git(repo, 'commit', '--allow-empty', '-qm', 'Advance main during the merge')
    nextBase = git(repo, 'rev-parse', 'HEAD')
  }
  if (overrunsTurn) advanceMainInTurn()
  const shortLease: MergeTurnStore = {
    take: async expiresAt => {
      git(repo, 'push', '-q', 'origin', `${nextBase}:refs/heads/main`)
      writeFileSync(turnStarted, '')
      const now = Date.now()
      budgets.push(expiresAt - now)
      return { lease: { version: 'test-turn', expiresAt: now + 9_000 } }
    },
    release: async () => {},
  }
  const startContext = async () => {
    const runtime = new Context()
    await runtime.plugin(Log, { dataDir: dir })
    await runtime.plugin(Runtimes)
    await runtime.plugin(Orgs, { dataDir: dir })
    await runtime.plugin(Bots, { dataDir: dir })
    await runtime.plugin(Chats, { dataDir: dir })
    await sharedData(runtime, dir)
    await runtime.plugin(Projects, { dataDir: dir })
    await runtime.plugin(ProjectChat)
    await runtime.plugin(Work, { dataDir: dir, mergeCheckMs: 3_600_000,
      ...(overrunsTurn ? { mergeTurnStore: () => shortLease } : {}),
      pullRequests: { find: readPr, view: readPr, open: async () => { throw new Error('PR already exists') } },
    })
    // The optional summary must not depend on a runtime installed on the host.
    vi.spyOn(runtime.work, 'reviewAnswer').mockResolvedValue('')
    return runtime
  }
  ctx = await startContext()
  watchMilestones(ctx, dir)
  const merger = ctx.bots.create({ name: 'Test merger', role: '', runtime: 'codex', model: '', instructions: '' })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Merge test' })
  ctx.projects.setFolder(project.id, repo)
  ctx.projects.setAccess(project.id, 'full')
  ctx.projects.setMerger(project.id, { nodeId: ctx.nodes.self().id, agentId: merger.id, name: merger.name })
  ctx.projects.setMergeAfterApproval(project.id, automatic)
  if (overrunsTurn) ctx.projects.setMergePolicy(project.id, [], project.mergeMaxLines!, project.mergeMaxDiff, 9)
  if (waitsForTurn) {
    const holder = gitMergeTurnStore('a/b', project.id, 'TASK-343')
    const taken = await holder.take(Date.now() + 15 * 60_000, AbortSignal.timeout(10_000))
    expect(taken).toBeDefined()
    releaseTurn = () => holder.release(taken!.lease)
  }
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Add feature', agentId: merger.id })
  const attempt = { attemptId: `${task.id}:1`, runId: 'builder-run', runNumber: 1, agentId: merger.id }
  ctx.projects.record(task.id, { status: 'Review', worktree, branch: 'task', pushRepo: 'a/b', attempt })
  const window = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
  if (byReviewer) {
    const policy = ctx.projects.setReview(project.id, 'reviewer')
    const reviewer = ctx.bots.create({ name: 'Reviewer', role: '', runtime: 'codex', model: '', instructions: '' })
    const now = Date.now()
    const reviewed = ctx.projects.record(task.id, { reviewTree: await reviewedTree(worktree), reviewedBy: reviewer.name, reviewedAt: now })
    const record = { id: 'review', projectId: project.id, taskId: task.id, round: 1, agentId: reviewer.id, agentName: reviewer.name,
      nodeId: ctx.nodes.self().id, nodeName: ctx.nodes.self().name, source: reviewSource(reviewed), prompt: '', state: 'approved' as const, note: '', createdAt: now, finishedAt: now }
    ctx.projects.createReview(record)
    ctx.projects.recordReview(record, { state: 'approved', finishedAt: now })
    await ctx.work['shipAndMerge'](policy, reviewed, record)
  } else await window['tasks.approve']!(task.id)
  const approvedHead = git(worktree, 'rev-parse', 'HEAD')
  expect(approvedHead).not.toBe(base)
  expect(git(origin, 'rev-parse', 'refs/heads/task')).toBe(approvedHead)
  expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Review', dispatchState: 'awaiting_merge', approvedHead })
  const publishFixtureMerge = () => {
    const previous = git(origin, 'rev-parse', 'refs/heads/main')
    const tree = git(repo, 'merge-tree', '--write-tree', previous, approvedHead)
    const commit = git(repo, 'commit-tree', tree, '-p', previous, '-p', approvedHead, '-m', 'Approved merge')
    git(repo, 'push', '-q', 'origin', `${commit}:refs/heads/main`)
    writeFileSync(mergeCommit, commit)
    return commit
  }
  if (lostResponse && !lostRepairedResponse && !lostTurnResponse && !lostBaseMoveResponse) {
    const current = () => ctx!.projects.task(task.id)!
    const approval = current().mergeApproval!
    const retryAt = reset * 1000
    let resumeId: string | undefined
    let clock: ReturnType<typeof vi.spyOn> | undefined
    if (resumedLostResponse) {
      await ctx.work.checkMerges()
      resumeId = current().mergeRequest!.id
      await window['tasks.mergeDecision']!(task.id, resumeId, true)
      expect(current().mergeRequest).toMatchObject({ id: resumeId, state: 'retry', retryAt, resumeManualMerge: true })
      expect(current().mergeRequest?.submission).toBeUndefined()
      expect(ctx.oplog.since(projectScope(project.id), {}).find(op => op.entityId === task.id
        && op.field === 'resumeManualMerge' && op.value === true)?.id).toMatch(/:window$/)
      const firstCalls = readFileSync(calls, 'utf8')
      await ctx.fiber.dispose()
      ctx = await startContext()
      await ctx.work.checkMerges()
      expect(current().mergeRequest).toMatchObject({ id: resumeId, state: 'retry', retryAt, resumeManualMerge: true })
      expect(readFileSync(calls, 'utf8')).toBe(firstCalls)
      const now = Date.now.bind(Date)
      const offset = retryAt - now()
      clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + offset)
    }
    let observedBase = 'main'
    let observedBranch = 'task'
    let observedHead = approvedHead
    let observedRepository = 'a/b'
    let observedTip: string | undefined
    const installTransport = () => Object.assign(ctx!.work, { github: async (args: string[]) => {
      const route = args[1]!
      if (args.includes('PUT')) {
        const evidence = resumedLostResponse ? {
          actor: 'unrecorded', requestId: resumeId,
          resumedManual: { retryAt, base, repository: 'a/b', branch: 'task', approvalAt: approval.at, approvalBy: 'person', runId: attempt.runId },
        } : { actor: 'sparky', automatic: { approvalAt: approval.at, repository: 'a/b', branch: 'task' } }
        expect(current()).toMatchObject({ approvalBy: 'person', mergeApproval: approval, mergeRequest: { submission: {
          pr: 'https://github.com/a/b/pull/1', head: approvedHead, baseRef: 'main', ...evidence,
        } } })
        publishFixtureMerge()
        await hostGithub(args)
        throw new Error('Response lost after the merge')
      }
      if (route === 'repos/a/b/pulls/1' && (observedBase !== 'main' || observedBranch !== 'task'
        || observedHead !== approvedHead || observedRepository !== 'a/b')) {
        const pr = JSON.parse(await hostGithub(args))
        return JSON.stringify({ ...pr, head: { sha: observedHead, ref: observedBranch, repo: { full_name: observedRepository } },
          base: { ...pr.base, ref: observedBase } })
      }
      if (route === 'repos/a/b/git/ref/heads/main' && observedTip !== undefined) {
        return JSON.stringify({ object: { sha: observedTip } })
      }
      if (route.startsWith('repos/a/b/compare/')) {
        const [commit, tip] = route.slice('repos/a/b/compare/'.length).split('...') as [string, string]
        const ancestor = git(origin, 'merge-base', commit, tip)
        return JSON.stringify({ status: ancestor === commit ? 'ahead' : 'behind', merge_base_commit: { sha: ancestor } })
      }
      return hostGithub(args)
    } })
    try {
      installTransport()
      await ctx.work.checkMerges()
      const receipt = current().mergeRequest?.submission
      expect(current()).toMatchObject({ status: 'Review', mergeRequest: { state: 'blocked', reason: expect.stringContaining('unconfirmed') } })
      expect(resumedLostResponse ? receipt?.resumedManual : receipt?.automatic).toMatchObject({ approvalAt: approval.at })

      await ctx.fiber.dispose()
      ctx = await startContext()
      installTransport()
      expect(current().mergeRequest?.submission).toEqual(receipt)
      const before = current()
      const card = before.mergeRequest!
      const editing = vi.spyOn(ctx.work, 'finishTaskEditing')
      const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
      try {
        await expect(api.handlers[SEND_BACK_REVIEW]!(task.id, 'Revise the requested change.', reviewDeliveryRevision(before)))
          .rejects.toThrow('merge outcome is unconfirmed')
        await expect(api.handlers['tasks.sendBack']!(task.id, 'Revise the requested change.')).rejects.toThrow('merge outcome is unconfirmed')
        expect(editing).not.toHaveBeenCalled()
        await expect(api.handlers['tasks.remove']!(task.id)).rejects.toThrow('merge outcome is unconfirmed')
        await expect(api.handlers['tasks.mergeDecision']!(task.id, card.id, false)).rejects.toThrow('merge outcome is unconfirmed')
        expect(() => ctx!.projects.removeTask(task.id)).toThrow('merge outcome is unconfirmed')
        await expect(ctx.work.finishReplacedReview(task.id, 'Close this review', { kind: 'person' })).rejects.toThrow('merge outcome is unconfirmed')
        for (const replacement of [{ ...card, id: 'another-request' }, { ...card, state: 'dismissed' }]) {
          expect(() => ctx!.projects.recordMerge(before, replacement)).toThrow('merge outcome is unconfirmed')
        }
        expect(current()).toEqual(before)
      } finally { api.dispose(); editing.mockRestore() }
      closedWithoutMerge = true
      await ctx.work.checkMerges()
      expect(current()).toMatchObject({ status: 'Review', dispatchState: 'awaiting_merge', mergeRequest: { state: 'blocked' } })
      closedWithoutMerge = false

      writeFileSync(mergeVisible, '')
      observedBase = 'other'
      await ctx.work.checkMerges()
      expect(current().status).toBe('Review')
      observedBase = 'main'
      if (resumedLostResponse) {
        observedBranch = 'other-branch'
        await ctx.work.checkMerges()
        expect(current().status).toBe('Review')
        observedBranch = 'task'
        observedHead = base
        await ctx.work.checkMerges()
        expect(current().status).toBe('Review')
        observedHead = approvedHead
        observedRepository = 'a/other'
        const retry = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
        try { await retry.handlers['tasks.mergeDecision']!(task.id, resumeId!, true) } finally { retry.dispose() }
        expect(current().status).toBe('Review')
        expect(current().mergeRequest?.submission).toEqual(receipt)
        await expect(ctx.work.taskCompletion(current())).rejects.toThrow('outcome is unconfirmed')
        observedRepository = 'a/b'
      }
      observedTip = base
      await ctx.work.checkMerges()
      expect(current().status).toBe('Review')
      observedTip = undefined
      await ctx.work.checkMerges()
      expect(current()).toMatchObject({ status: 'Done', mergeApproval: approval, mergeRequest: { state: 'merged', submission: receipt } })
      expect(readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(args => args.includes('PUT')))
        .toHaveLength(resumedLostResponse ? 2 : 1)
    } finally { clock?.mockRestore() }
    return
  }
  if (overrunsTurn) {
    const self = ctx.nodes.self()
    const current = () => ctx!.projects.task(task.id)!
    const runAgain = async (count: number, state = 'retry') => {
      rmSync(turnStarted, { force: true })
      const time = current().mergeRequest?.blockedAt
      const offset = time === undefined ? 0 : Math.max(0, time + MERGE_TURN_RETRY_MS - realNow())
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
      try {
        await ctx!.work.checkMerges()
        // The retry card is saved before the merge removes its checkout.
        await expect.poll(() => ({ request: current().mergeRequest, busy: ctx!.work.computerBusy() }), { timeout: 15_000 })
          .toMatchObject({ request: { state, mergeTurnOverruns: { count } }, busy: false })
      } finally { clock?.mockRestore() }
    }
    const realNow = Date.now.bind(Date)
    await runAgain(1)
    // Replay the same main movement so all three overruns are on the same head and base.
    git(origin, 'update-ref', 'refs/heads/main', base)
    await runAgain(2)
    expect(budgets[0]).toBeLessThan(9 * 60_000)
    for (const budget of budgets) expect(Number.isSafeInteger(budget)).toBe(true)
    expect(budgets[1]).toBeGreaterThanOrEqual(9 * 60_000)
    expect(budgets[1]).toBeLessThanOrEqual(9 * 60_000 + 5_000)
    git(origin, 'update-ref', 'refs/heads/main', base)
    await runAgain(3, 'blocked')
    expect(current()).toMatchObject({ approvedHead, approvalBy: 'person', status: 'Review', dispatchState: 'awaiting_merge' })
    const stopped = current().mergeRequest!
    expect(stopped.reason).toContain(`Merge checks take longer than the project allows on ${self.name}. The last try ran for `)
    expect(stopped.reason).toMatch(/ran for \d+s\./)
    expect(needsYou(project, [current()])[0]?.taskId).toBe(task.id)
    await ctx.work.checkMerges()
    expect(current().mergeRequest).toEqual(stopped)
    expect(budgets).toHaveLength(3)

    git(repo, 'commit', '--allow-empty', '-qm', 'Advance main')
    git(repo, 'push', '-q', 'origin', 'main')
    advanceMainInTurn()
    await runAgain(1)
    expect(current().mergeRequest?.mergeTurnOverruns?.base).toBe(git(repo, 'rev-parse', 'HEAD'))

    git(worktree, 'commit', '--allow-empty', '-qm', 'Advance the task branch')
    git(worktree, 'push', '-q', 'origin', 'task')
    const newHead = git(worktree, 'rev-parse', 'HEAD')
    ctx.projects.record(task.id, { approvedHead: newHead })
    git(origin, 'update-ref', 'refs/heads/main', `${nextBase}^`)
    await runAgain(1)
    expect(current().mergeRequest?.mergeTurnOverruns?.head).toBe(newHead)
    expect(budgets).toHaveLength(5)
    return
  }
  if (latePush) {
    writeFileSync(join(worktree, 'late.txt'), 'Late change\n')
    git(worktree, 'add', '.')
    git(worktree, 'commit', '-qm', 'Late change')
    git(worktree, 'push', '-q', 'origin', 'task')
  }
  if (mergedElsewhere) {
    writeFileSync(merged, approvedHead)
    // The reviewer left a look for after the merge.
    ctx.projects.record(task.id, { lookAfterMerge: { note: 'Open the board and read the new line.', reviewer: 'Reviewer', at: 1 } })
  }
  if (scenario === 'automatic disabled during merge') {
    Object.assign(ctx.work, { github: async (args: string[]) => {
      if (ctx!.projects.task(task.id)?.mergeRequest?.state === 'merging') ctx!.projects.setMergeAfterApproval(project.id, false)
      return hostGithub(args)
    } })
  }
  if (scenario === 'automatic retries twice') {
    let checks = 0
    Object.assign(ctx.work, { github: async (args: string[]) => {
      // Main moves twice while this task holds the merge turn; the read before taking the turn sees it unchanged.
      if (args[1] === 'repos/a/b/git/ref/heads/main' && ctx!.projects.task(task.id)?.mergeTurn !== undefined && checks++ < 2) return JSON.stringify({ object: { sha: 'moved' } })
      return hostGithub(args)
    } })
  }
  if (linkedChecks || legacyChecks) {
    // The check worker has its own clone and the old computer does not recognize the probe.
    const peer = join(dir, 'peer')
    git(dir, 'clone', '-q', origin, peer)
    vi.spyOn(ctx.nodes, 'list').mockReturnValue([
      { id: 'old-computer', name: 'Old computer', state: 'online' },
      ...(linkedChecks ? [{ id: 'check-computer', name: 'Fast computer', state: 'online' }] : []),
    ] as ReturnType<Context['nodes']['list']>)
    if (linkedChecks) vi.spyOn(ctx.work, 'mergeCheckComputer').mockResolvedValue(undefined)
    const calls = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (id, method, args) => {
      if (id === 'old-computer') throw new Error('Unknown call')
      if (method === 'tasks.mergeCheckComputer') return { name: 'Fast computer', typicalMs: 10_000, cpuBusy: 12 }
      const input = args[3] as MergeCheckInput | undefined
      if (method !== 'tasks.peerMergeCheck' || !input) return undefined
      expect(input).toMatchObject({ base, head: approvedHead, full: true, executionProof: true })
      return checkPeerMerge({ ...project, folder: peer }, ctx!.projects.task(task.id)!, input,
        { code: 'peer-check', signal: AbortSignal.timeout(20_000) })
    })
    try {
      await ctx.work.checkMerges()
      await expect.poll(() => ctx!.projects.task(task.id)?.mergeRequest?.state, { timeout: 30_000 }).toBe('merged')
      expect(calls).toHaveBeenCalledWith('old-computer', 'tasks.mergeCheckComputer', [project.id], expect.anything())
      const checks = (await ctx.log.query({ eventPrefix: 'check.finished', taskId: task.id })).entries
      if (linkedChecks) {
        expect(calls).toHaveBeenCalledWith('check-computer', 'tasks.peerMergeCheck',
          [task.id, expect.any(String), expect.any(Number), expect.objectContaining({ head: approvedHead })], expect.anything())
        expect(checks).toEqual([])
        expect(ctx!.projects.task(task.id)?.mergeRequest?.mergeCheckReuse).toContain(
          `Ran on Fast computer · ${check} · Exit 0 · Tests  2 passed (2) · Tree ${git(worktree, 'merge-tree', '--write-tree', base, approvedHead)}`)
      } else {
        expect(checks).toContainEqual(expect.objectContaining({ data: expect.objectContaining({ status: 'passed' }) }))
      }
    } finally {
      calls.mockRestore()
      vi.mocked(ctx.nodes.list).mockRestore()
      if (linkedChecks) vi.mocked(ctx.work.mergeCheckComputer).mockRestore()
    }
  }
  if (scenario === 'automatic busy local computer') {
    vi.spyOn(ctx.nodes, 'list').mockReturnValue([])
    const load = ctx.work.load.bind(ctx.work)
    vi.spyOn(ctx.work, 'load').mockImplementation(() => ({ ...load(), agents: 1 }))
    ctx.projects.setMergePolicy(project.id, [], project.mergeMaxLines!, project.mergeMaxDiff, 5)
    ctx.log.write('info', 'check.finished', { projectId: project.id, taskId: 'previous-merge',
      data: { kind: 'merge', status: 'passed', tree: 'previous-tree', durationMs: 10_000 } })
  }
  if (sentBack) {
    // The merger sees the task update from its owner through the shared log.
    ctx.oplog.write(projectScope(project.id), TASK, task.id, { ownerNode: 'other-computer', ownerName: 'Other' })
    const merge = ctx.work.checkMerges()
    const current = () => ctx!.projects.task(task.id)
    const turn = gitMergeTurnStore('a/b', project.id, 'NEXT')
    try {
      await expect.poll(() => existsSync(checking), { timeout: 15_000 }).toBe(true)
      const card = current()!.mergeRequest!
      expect(card.state).toBe('merging')
      ctx.oplog.write(projectScope(project.id), TASK, task.id, {
        status: 'In progress', dispatchState: 'queued', approvedHead: null, approvalBy: null, mergeApproval: null,
      })
      await expect.poll(() => turn.observe!(AbortSignal.timeout(3_000)), { timeout: 10_000 }).toBeUndefined()
      await merge
      expect(current()?.mergeRequest).toEqual(card)
      expect(current()?.reviewNotice ?? '').not.toMatch(/merge/i)
      // A retry written by an older merger can still arrive after the send-back.
      const retry = { ...card, state: 'retry' as const, reason: MERGE_TURN_TIMED_OUT, blockedAt: Date.now() - MERGE_TURN_RETRY_MS }
      ctx.projects.recordMerge(current()!, retry)
      await ctx.work.checkMerges()
      expect(current()?.mergeRequest).toEqual(retry)
      expect(existsSync(merged)).toBe(false)
    } finally {
      writeFileSync(proceed, '')
      await merge
    }
    return
  }
  // checkMerges invokes the real private prepareMerge and summary policy.
  if (baseFailure && automatic) {
    ctx.oplog.write(projectScope(project.id), TASK, task.id, { ownerNode: 'other-computer', ownerName: 'Other' })
  }
  if (remoteOwner) {
    ctx.oplog.write(projectScope(project.id), TASK, task.id, { ownerNode: 'other-computer', ownerName: 'Other' })
    const record = vi.spyOn(ctx.projects, 'record')
    let release!: () => void
    // One slot, held by another task, so the merge has to wait for it.
    checkLine.setting = 1
    const busy = checkLine.run({ code: 'OTHER' }, () => new Promise<void>(resolve => { release = resolve }))
    const merging = ctx.work.checkMerges()
    try {
      await expect.poll(async () => (await ctx!.log.query({ eventPrefix: 'check.waiting' })).entries.filter(line => line.taskId === task.id).length, { timeout: 60_000 }).toBe(1)
    } finally {
      release()
      await busy
      checkLine.setting = 'auto'
      await merging
    }
    expect(record.mock.calls.filter(([id]) => id === task.id)).toEqual([])
    record.mockRestore()
    expect(ctx.projects.task(task.id)?.mergeRequest?.state).toBe(failedChecks ? 'blocked' : 'merged')
    expect((await ctx.log.query({ eventPrefix: 'check.started' })).entries.some(line => line.taskId === task.id)).toBe(true)
    if (!failedChecks) expect((await ctx.log.query({ eventPrefix: 'merge.blocked' })).entries).toEqual([])
    if (!failedChecks) {
      // The owner observes the merge and completes the task on its next poll.
      const self = ctx.nodes.self()
      const identity = vi.spyOn(ctx.nodes, 'self').mockReturnValue({ ...self, id: 'other-computer' })
      try { await ctx.work.checkMerges() } finally { identity.mockRestore() }
    }
  } else await ctx.work.checkMerges()
  if (rateLimited) {
    const current = () => ctx!.projects.task(task.id)!
    if (!automatic && !byReviewer) await window['tasks.mergeDecision']!(task.id, current().mergeRequest!.id, true)
    const retryAt = reset * 1000
    const reason = `GitHub's limit for this account is used up; the merge tries again at ${new Date(retryAt).toTimeString().slice(0, 5)}.`
    if (byReviewer) {
      expect(current()).toMatchObject({ reviewNotice: reason, mergeAgain: { at: retryAt } })
    } else {
      await expect.poll(() => current().mergeRequest, { timeout: 15_000 }).toMatchObject({ state: 'retry', retryAt, reason })
    }
    expect(current()).toMatchObject({ status: 'Review', approvalBy: byReviewer ? 'reviewer' : 'person', approvedHead, dispatchState: 'awaiting_merge' })
    expect(mergeTurnLine(current())).toBe(reason)
    expect(needsYou(project, [current()])).toEqual([])
    expect(JSON.parse(readFileSync(join(dir, 'work.json'), 'utf8'))).toMatchObject({ githubMergeRetryAt: retryAt })
    const pendingRequests = readFileSync(calls, 'utf8')
    await ctx.work.checkMerges()
    expect(readFileSync(calls, 'utf8')).toBe(pendingRequests)
    expect(existsSync(merged)).toBe(false)
    expect((await ctx.log.query({ eventPrefix: 'merge.github_limited' })).entries)
      .toEqual([expect.objectContaining({ data: { retryAt } })])
    if (!limitedDuringPrep) {
      const attempts = await ctx.log.query({ eventPrefix: 'merge.attempt_finished', taskId: task.id })
      expect(attempts.entries).toMatchObject([{ data: { outcome: 'stopped', permanent: false, retryAt, reason } }])
    }
    const realNow = Date.now.bind(Date)
    const offset = retryAt - realNow()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    if (byReviewer || scenario === 'manual GitHub rate limit') Object.assign(ctx.work, { github: async (args: string[]) => {
      const result = await hostGithub(args)
      return args.includes('PUT') ? JSON.stringify({ ...JSON.parse(result), sha: publishFixtureMerge() }) : result
    } })
    try {
      await ctx.work.checkMerges()
      await expect.poll(() => current().status, { timeout: 30_000 }).toBe('Done')
    } finally {
      githubMergeLimit()
      clock.mockRestore()
    }
    if (!byReviewer) expect(current().mergeRequest).toMatchObject({ state: 'merged', mergedBy: `Merged by Test merger ${automatic ? 'after your approval' : 'after you clicked Merge'}` })
    expect(current().mergeRequest?.retryAt).toBeUndefined()
    if (automatic) expect(current().mergeRequest?.submission).toMatchObject({
      actor: 'sparky', head: approvedHead, baseRef: 'main',
      automatic: { approvalAt: current().mergeApproval?.at, repository: 'a/b', branch: 'task' },
    })
    if (!automatic && !byReviewer) expect(current().mergeRequest?.submission).toMatchObject({
      actor: 'unrecorded', resumedManual: { retryAt, repository: 'a/b', branch: 'task', base },
    })
    expect(current().mergeAgain).toBeUndefined()
    return
  }
  if (waitsForTurn) {
    const current = () => ctx!.projects.task(task.id)
    const manual = automatic ? undefined : window['tasks.mergeDecision']!(task.id, current()!.mergeRequest!.id, true)
    await expect.poll(current, { timeout: 30_000 }).toMatchObject({
      status: 'Review', mergeRequest: { state: 'merging', reason: 'Waiting for the project merge turn (held by TASK-343).' },
      mergeTurnWait: { since: expect.any(Number), holder: 'TASK-343', holderSince: expect.any(Number) },
    })
    expect(ctx.work.computerBusy()).toBe(false)
    expect((await ctx.log.query({ eventPrefix: 'merge.attempt_finished', taskId: task.id })).entries).toEqual([])
    expect((await ctx.log.query({ eventPrefix: 'check.finished', taskId: task.id })).entries)
      .toContainEqual(expect.objectContaining({ data: expect.objectContaining({ status: 'passed' }) }))

    const now = performance.now.bind(performance)
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + MERGE_TURN_WAIT_MS)
    try {
      await expect.poll(() => current()?.mergeRequest, { timeout: 12_000 }).toMatchObject({ state: 'retry', reason: MERGE_TURN_TIMED_OUT })
    } finally { clock.mockRestore() }
    await manual
    expect(current()).toMatchObject({ status: 'Review', dispatchState: 'awaiting_merge', approvedHead })
    expect(current()?.mergeTurnWait).toBeUndefined()
    expect((await ctx.log.query({ eventPrefix: 'merge.blocked', taskId: task.id })).entries).toEqual([])
    const attempts = await ctx.log.query({ eventPrefix: 'merge.attempt_finished', taskId: task.id })
    expect(attempts.entries).toMatchObject([{ data: { outcome: 'stopped', permanent: false, retryAt: expect.any(Number) } }])

    const scope = projectScope(project.id)
    const waiting = current()?.mergeRequest
    const approval = ctx.oplog.since(scope, {}).find(op => op.entityId === task.id && op.field === 'turnApproval')
    if (manualTurn) expect(approval).toMatchObject({ id: expect.stringMatching(/:window$/), value: expect.stringMatching(/^[0-9a-f]{64}$/) })
    if (unsignedTurnApproval) {
      ctx.oplog.approveAtWindow(task.id, () => ctx!.oplog.write(scope, 'merge-request', task.id, { turnApproval: null }))
      ctx.oplog.write(scope, 'merge-request', task.id, { turnApproval: approval!.value })
      expect(ctx.oplog.manualMergeResumeConsent(scope, task.id, String(approval!.value))).toBeUndefined()
    }
    if (staleTurnApproval) {
      ctx.projects.record(task.id, { attempt: { ...attempt, attemptId: task.id + ':2', runNumber: 2 } })
    }

    let observedBranch = 'main'
    let wrongBaseParent = false
    let wrongTree = false
    const installTurnTransport = () => Object.assign(ctx!.work, { github: async (args: string[]) => {
      if (args.includes('PUT')) {
        expect(current()?.mergeRequest?.submission).toMatchObject({ actor: 'unrecorded', requestId: waiting?.id, pr: waiting?.pr,
          head: approvedHead, baseRef: 'main', resumedManual: { repository: 'a/b', branch: 'task', base, runId: attempt.runId,
            turn: { approval: approval?.value, consent: approval?.id, tree: git(repo, 'merge-tree', '--write-tree', base, approvedHead) },
          },
        })
        const sha = publishFixtureMerge()
        const result = await hostGithub(args)
        if (lostTurnResponse) throw new Error('Response lost after updating the checked-out branch')
        return JSON.stringify({ ...JSON.parse(result), sha })
      }
      const commits = 'repos/a/b/git/commits/'
      if (args[1]?.startsWith(commits)) {
        const sha = args[1].slice(commits.length)
        const parents = git(origin, 'show', '-s', '--format=%P', sha).split(' ').map(parent => ({ sha: parent }))
        if (wrongBaseParent) parents[0] = { sha: approvedHead }
        const tree = git(origin, 'rev-parse', (wrongTree ? base : sha) + '^{tree}')
        return JSON.stringify({ parents, tree: { sha: tree } })
      }
      if (args[1]?.startsWith('repos/a/b/compare/')) return JSON.stringify({ status: 'behind' })
      if (observedBranch !== 'main' && args[1] === 'repos/a/b/pulls/1') {
        const pr = JSON.parse(await hostGithub(args))
        return JSON.stringify({ ...pr, base: { ...pr.base, ref: observedBranch } })
      }
      return hostGithub(args)
    } })
    await releaseTurn!()
    await ctx.work.checkMerges()
    expect(current()?.mergeRequest?.state).toBe('retry')
    if (lostTurnResponse) {
      await ctx.fiber.dispose()
      ctx = await startContext()
      expect(current()?.mergeRequest).toEqual(waiting)
      expect(ctx.oplog.manualMergeResumeConsent(scope, task.id, String(approval!.value))).toBe(approval?.id)
    }
    if (manualTurn) installTurnTransport()
    const date = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MERGE_TURN_RETRY_MS)
    try { await ctx.work.checkMerges() } finally { date.mockRestore() }
    if (staleTurnApproval || unsignedTurnApproval) {
      expect(current()).toMatchObject({ status: 'Review', mergeRequest: { id: waiting?.id, state: 'ready' } })
      expect(current()?.mergeRequest?.submission).toBeUndefined()
      expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(base)
      expect(existsSync(merged)).toBe(false)
      return
    }
    if (lostTurnResponse) {
      const receipt = current()?.mergeRequest?.submission
      const commit = git(origin, 'rev-parse', 'refs/heads/main')
      expect(git(origin, 'rev-parse', commit + '^1')).toBe(base)
      expect(git(origin, 'rev-parse', commit + '^2')).toBe(approvedHead)
      expect(current()).toMatchObject({ status: 'Review', mergeRequest: { state: 'blocked', reason: expect.stringContaining('unconfirmed') } })
      await ctx.fiber.dispose()
      ctx = await startContext()
      installTurnTransport()
      await ctx.work.checkMerges()
      expect(current()?.mergeRequest?.submission).toEqual(receipt)
      expect(current()?.status).toBe('Review')

      writeFileSync(mergeVisible, '')
      observedBranch = 'elsewhere'
      await ctx.work.checkMerges()
      expect(current()?.status).toBe('Review')
      observedBranch = 'main'
      wrongBaseParent = true
      await ctx.work.checkMerges()
      expect(current()?.status).toBe('Review')
      wrongBaseParent = false
      wrongTree = true
      await ctx.work.checkMerges()
      expect(current()?.status).toBe('Review')
      wrongTree = false
      await ctx.work.checkMerges()
      expect(current()).toMatchObject({ status: 'Done', mergeRequest: { state: 'merged', submission: receipt } })
      expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(commit)
      expect(readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(args => args.includes('PUT'))).toHaveLength(1)
      return
    }
    await expect.poll(() => ctx!.projects.task(task.id)?.status, { timeout: 30_000 }).toBe('Done')
  }
  if (savedBaseMove) {
    const pending = ctx.projects.task(task.id)!
    expect(pending.mergeRequest?.state).toBe('ready')
    ctx.projects.recordMerge(pending, { ...pending.mergeRequest!, state: 'blocked',
      reason: 'GitHub could not merge pull request: Gh: Base branch was modified. Review and try the merge again. (HTTP 405)' })
    if (scenario === 'saved configured base move') {
      ctx.projects.setMergeAfterApproval(project.id, true)
      Object.assign(ctx.work, { github: async (args: string[]) => {
        if (!args.includes('PUT')) return hostGithub(args)
        const sha = publishFixtureMerge()
        return JSON.stringify({ ...JSON.parse(await hostGithub(args)), sha })
      } })
      await ctx.work.checkMerges()
      expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Done', mergeRequest: { submission: {
        automatic: { repository: 'a/b', branch: 'task' }, head: approvedHead,
      } } })
    } else {
      await ctx.work.checkMerges()
      expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Review', mergeRequest: { id: pending.mergeRequest?.id, state: 'ready' } })
      expect(ctx.projects.task(task.id)?.mergeRequest?.submission).toBeUndefined()
      expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(base)
      expect(existsSync(merged)).toBe(false)
    }
    return
  }
  if (lostBaseMoveResponse || staleBaseMove || foreignBaseMove || rolledBackBaseMove) {
    const current = () => ctx!.projects.task(task.id)!
    const scope = projectScope(project.id)
    const original = current().mergeRequest!
    let submissions = 0
    let replacement: string | undefined
    let unblock!: () => void
    const stopped = new Promise<void>(resolve => { unblock = resolve })
    Object.assign(ctx.work, { github: async (args: string[]) => {
      if (args.includes('PUT')) {
        expect(++submissions).toBe(1)
        expect(current().mergeRequest?.submission).toMatchObject({ requestId: original.id, head: approvedHead, baseRef: 'main' })
        git(repo, 'commit', '--allow-empty', '-qm', 'Move main before the checked merge')
        replacement = git(repo, 'rev-parse', 'HEAD')
        git(repo, 'push', '-q', 'origin', 'main')
        return JSON.stringify({ merged: false, message: 'Base branch was modified.' })
      }
      if (current().mergeRequest?.reason === MERGE_BASE_MOVED) {
        await stopped
        throw new Error('Computer restarted before rechecking the merge')
      }
      return hostGithub(args)
    } })
    const merge = window['tasks.mergeDecision']!(task.id, original.id, true)
    try {
      await expect.poll(() => current().mergeRequest, { timeout: 15_000 }).toMatchObject({ state: 'merging', reason: MERGE_BASE_MOVED })
      expect(current().mergeRequest?.submission).toBeUndefined()
      await ctx.fiber.dispose()
    } finally {
      unblock()
      await merge
    }
    ctx = await startContext()
    const consent = ctx.oplog.since(scope, {}).find(op => op.field === 'baseMoveApproval' && op.value !== null)
    expect(consent).toMatchObject({ id: expect.stringMatching(/:window$/), value: {
      approval: expect.stringMatching(/^[a-f0-9]{64}$/), baseRef: 'main', previousBase: base, observedBase: replacement,
    } })
    if (staleBaseMove || foreignBaseMove) {
      if (staleBaseMove) {
        ctx.projects.record(task.id, { attempt: { ...attempt, attemptId: task.id + ':2', runNumber: 2 } })
      } else {
        ctx.oplog.approveAtWindow(task.id, () => ctx!.oplog.write(scope, 'merge-request', task.id, { baseMoveApproval: null }))
        ctx.oplog.approveAtWindow('another-task', () => ctx!.oplog.write(scope, 'merge-request', task.id, { baseMoveApproval: consent!.value }))
      }
      await ctx.work.checkMerges()
      expect(current().mergeRequest).toMatchObject({ id: original.id, state: 'ready' })
      expect(current().mergeRequest?.submission).toBeUndefined()
      expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(replacement)
      expect(existsSync(merged)).toBe(false)
      return
    }
    if (rolledBackBaseMove) {
      git(origin, 'update-ref', 'refs/heads/main', base)
      await ctx.work.checkMerges()
      expect(current().mergeRequest).toMatchObject({ state: 'blocked', reason: MERGE_BASE_REWRITTEN })
      expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(base)
      expect(existsSync(merged)).toBe(false)
      return
    }
    git(repo, 'commit', '--allow-empty', '-qm', 'Advance main after the restart')
    git(repo, 'push', '-q', 'origin', 'main')
    const checkedBase = git(repo, 'rev-parse', 'HEAD')
    const expectedTree = git(repo, 'merge-tree', '--write-tree', checkedBase, approvedHead)
    let wrong = ''
    const installTransport = () => Object.assign(ctx!.work, { github: async (args: string[]) => {
      const route = args[1]!
      if (args.includes('PUT')) {
        expect(++submissions).toBe(2)
        expect(current().mergeRequest?.submission).toMatchObject({ requestId: original.id, pr: original.pr, head: approvedHead, baseRef: 'main',
          resumedManual: { repository: 'a/b', branch: 'task', base: checkedBase,
            baseMove: { ...(consent!.value as object), consent: consent!.id, tree: expectedTree } },
        })
        publishFixtureMerge()
        await hostGithub(args)
        throw new Error('The reply was lost after publishing main')
      }
      const commits = 'repos/a/b/git/commits/'
      if (route.startsWith(commits)) {
        const commit = route.slice(commits.length)
        const parents = git(origin, 'show', '-s', '--format=%P', commit).split(' ').map(sha => ({ sha }))
        if (wrong === 'parent') parents[0] = { sha: base }
        const tree = git(origin, 'rev-parse', (wrong === 'tree' ? base : commit) + '^{tree}')
        return JSON.stringify({ parents, tree: { sha: tree } })
      }
      const result = await hostGithub(args)
      if (route === 'repos/a/b/pulls/1' && ['pr', 'head', 'branch'].includes(wrong)) {
        const pr = JSON.parse(result)
        if (wrong === 'pr') pr.number = 2
        if (wrong === 'head') pr.head.sha = base
        if (wrong === 'branch') pr.base.ref = 'other'
        return JSON.stringify(pr)
      }
      return result
    } })
    installTransport()
    await ctx.work.checkMerges()
    const receipt = current().mergeRequest?.submission
    expect(receipt?.resumedManual?.baseMove).toMatchObject({ observedBase: replacement, tree: expectedTree })
    expect(current()).toMatchObject({ status: 'Review', mergeRequest: { state: 'blocked', reason: expect.stringContaining('unconfirmed') } })
    const published = git(origin, 'rev-parse', 'refs/heads/main')
    await ctx.fiber.dispose()
    ctx = await startContext()
    installTransport()
    await ctx.work.checkMerges()
    expect(current().mergeRequest?.submission).toEqual(receipt)
    expect(current().status).toBe('Review')
    writeFileSync(mergeVisible, '')
    for (wrong of ['pr', 'head', 'branch', 'tree', 'parent']) {
      await ctx.work.checkMerges()
      expect(current().status).toBe('Review')
    }
    wrong = ''
    await ctx.work.checkMerges()
    expect(current()).toMatchObject({ status: 'Done', mergeRequest: { state: 'merged', submission: receipt } })
    expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(published)
    expect(readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(args => args.includes('PUT'))).toHaveLength(1)
    return
  }
  if (baseFailure && !automatic) {
    await window['tasks.mergeDecision']!(task.id, ctx.projects.task(task.id)!.mergeRequest!.id, true)
  }
  if (scenario === 'automatic busy local computer') {
    const { entries } = await ctx.log.query({ eventPrefix: 'merge.turn_', taskId: task.id })
    const taken = entries.find(entry => entry.event === 'merge.turn_taken')!
    const released = entries.find(entry => entry.event === 'merge.turn_released')!
    for (const event of [taken, released]) {
      expect(event).toMatchObject({ taskId: task.id, nodeId: ctx.nodes.self().id, computer: ctx.nodes.self().name })
    }
    expect(ctx.projects.task(task.id)?.mergeTurn).toBeUndefined()
    const { expiresAt } = taken.data as { expiresAt: number }
    expect(expiresAt - Date.parse(taken.ts)).toBeGreaterThan(35_000)
    expect(expiresAt - Date.parse(taken.ts)).toBeLessThanOrEqual(40_000)
    expect(Date.parse(released.ts)).toBeLessThan(expiresAt)
    expect((await ctx.log.query({ eventPrefix: 'check.finished', taskId: task.id })).entries)
      .toContainEqual(expect.objectContaining({ data: expect.objectContaining({ status: 'passed' }) }))
  }
  const card = ctx.projects.task(task.id)!.mergeRequest!
  if (scenario === 'automatic retries twice') expect(card.mergeCheckReuse).toContain('Merge checks ran again because main moved.')
  if (unstableChecks) expect(card.mergeCheckReuse).toContain(
    `Unstable test: Tests failed before passing on retry (tree ${git(worktree, 'merge-tree', '--write-tree', base, approvedHead)}).`)
  if (failedChecks) {
    expect(card.state).toBe('blocked')
    expect(card.reason).toMatch(/^checks:/)
    expect(card.mergeCheckOutput).toBe((tail + '\n').slice(-4_000))
    if (remoteOwner) expect(ctx.projects.task(task.id)?.mergeCheckOutput).toBeUndefined()
    else if (typeof check !== 'string') expect(ctx.projects.task(task.id)?.mergeCheckOutput).toBe(`Tests (${check.command})\n${tail.slice(-2_000)}`)
    const { entries: failures } = await ctx.log.query({ eventPrefix: 'merge.checks_failed' })
    expect(failures.length).toBeGreaterThan(0)
    for (const failure of failures) expect(failure.data).toEqual({
      ownFailedFiles: [ownFile], untouchedFailedFiles: [untouchedFile], output: (tail + '\n').slice(-900),
    })
    expect(ctx.projects.task(task.id)!.dispatchState).toBe('awaiting_merge')
  } else if (outsideTest) {
    expect(card).toMatchObject({ state: 'blocked', reason: outsideNotice })
    const first = ctx.projects.task(task.id)!
    expect(first).toMatchObject({ reviewNotice: outsideNotice, status: 'Review', dispatchState: 'awaiting_merge' })
    expect(first.failures).toBeUndefined()
    expect(taskSummary(first)).toMatchObject({ line: outsideNotice, failed: false })
    const second = ctx.projects.createTask({ projectId: project.id, name: 'Another change', agentId: merger.id })
    ctx.projects.record(second.id, { status: 'Review', worktree, branch: 'task', pushRepo: 'a/b' })
    await window['tasks.approve']!(second.id)
    await ctx.work.checkMerges()
    await ctx.work.checkMerges()
    expect(ctx.projects.task(task.id)?.mergeRequest).toEqual(card)
    expect(ctx.projects.task(second.id)?.reviewNotice).toBe(outsideNotice)
    const repairs = ctx.projects.board(project.id).filter(candidate => candidate.healthCause?.startsWith('merge-check-outside-test:'))
    expect(repairs).toHaveLength(1)
    expect(repairs[0]?.prompt).toContain(unhandled)
    expect(repairs[0]?.prompt).toContain(originFile)
    expect(repairs[0]?.notes?.map(note => note.text)).toEqual(['Blocked task: ' + first.code, 'Blocked task: ' + second.code])
    const attempts = (await ctx.log.query({ eventPrefix: 'merge.attempt_finished' })).entries
    for (const blocked of [first, second]) {
      expect(attempts.filter(line => line.taskId === blocked.id)).toHaveLength(2)
    }
    for (const eventPrefix of ['merge.blocked', 'merge.checks_failed']) {
      expect((await ctx.log.query({ eventPrefix })).entries).toEqual([])
    }
  } else if (baseFailure) {
    expect(card).toMatchObject({ state: 'blocked', head: approvedHead, reason: `Checks fail without this change: Typecheck: ${error}` })
    const { entries } = await ctx.log.query({ eventPrefix: 'merge.', taskId: task.id })
    expect(entries.filter(line => line.event === 'merge.attempt_finished')).toEqual([
      expect.objectContaining({ data: {
        attempt: 1, head: approvedHead, durationMs: expect.any(Number), outcome: 'blocked',
        reason: card.reason, permanent: true, retryAt: null,
      } }),
    ])
    expect(entries.some(line => line.event === 'merge.blocked')).toBe(true)
    expect(entries.some(line => line.event === 'merge.merged')).toBe(false)
    expect(card.checksWithout).toMatchObject({ base, checks: ['Typecheck'], firstError: error, key: expect.any(String), at: expect.any(Number) })
    if (automatic) expect(ctx.projects.task(task.id)?.checksWithout).toBeUndefined()
    const before = await ctx.log.query({ eventPrefix: 'merge.checks_failed' })
    await ctx.work.checkMerges()
    expect(ctx.projects.task(task.id)?.mergeRequest).toEqual(card)
    expect((await ctx.log.query({ eventPrefix: 'merge.checks_failed' })).entries).toEqual(before.entries)
    writeFileSync(join(repo, 'typecheck.cjs'), 'process.exitCode = 0;')
    git(repo, 'add', 'typecheck.cjs')
    git(repo, 'commit', '-qm', 'Fix the typecheck on main')
    git(repo, 'push', '-q', 'origin', 'main')
    if (scenario === 'automatic legacy base failure') {
      ctx.projects.recordMerge(task, { ...card, checksWithout: undefined })
    }
    const current = () => ctx!.projects.task(task.id)!
    const scope = projectScope(project.id)
    let observedTip: string | undefined
    const recoveredBase = git(origin, 'rev-parse', 'refs/heads/main')
    const approval = current().mergeApproval
    const consent = ctx.oplog.manualMergeResumeConsent(scope, task.id)
    const installRepairTransport = () => Object.assign(ctx!.work, { github: async (args: string[]) => {
      const route = args[1]!
      if (args.includes('PUT')) {
        expect(current().mergeRequest?.submission).toMatchObject({ actor: 'unrecorded', requestId: card.id, pr: card.pr,
          head: approvedHead, baseRef: 'main', resumedManual: { approvalAt: approval?.at, runId: attempt.runId, approvalBy: 'person',
            repository: 'a/b', branch: 'task', base: recoveredBase, repairedChecks: { consent, failedKey: card.checksWithout?.key,
              failedBase: base, failedAt: card.checksWithout?.at, checkedBase: recoveredBase, checkedAt: expect.any(Number),
              approval: expect.stringMatching(/^[0-9a-f]{64}$/), labels: ['Typecheck'] },
          } })
        const sha = publishFixtureMerge()
        const result = await hostGithub(args)
        if (lostRepairedResponse) throw new Error('Response lost after the merge')
        return JSON.stringify({ ...JSON.parse(result), sha })
      }
      if (observedTip !== undefined && route === 'repos/a/b/git/ref/heads/main') return JSON.stringify({ object: { sha: observedTip } })
      if (route.startsWith('repos/a/b/compare/')) {
        const [commit, tip] = route.slice('repos/a/b/compare/'.length).split('...') as [string, string]
        const ancestor = git(origin, 'merge-base', commit, tip)
        return JSON.stringify({ status: ancestor === commit ? 'ahead' : 'behind', merge_base_commit: { sha: ancestor } })
      }
      return hostGithub(args)
    } })
    if (scenario === 'manual base failure') {
      await window['tasks.mergeDecision']!(task.id, card.id, true)
    } else {
      if (unsignedRepair) {
        ctx.oplog.write(scope, 'merge-request', task.id, { resumeManualMerge: null })
        ctx.oplog.write(scope, 'merge-request', task.id, { resumeManualMerge: true })
        expect(current().mergeRequest?.resumeManualMerge).toBe(true)
        expect(ctx.oplog.manualMergeResumeConsent(scope, task.id)).toBeUndefined()
      }
      if (scenario === 'scheduled manual base failure' || lostRepairedResponse) {
        expect(consent).toMatch(/:window$/)
        installRepairTransport()
      }
      vi.useFakeTimers({ toFake: ['Date'], now: card.blockedAt! + 10 * 60_000 })
      try {
        await ctx.work.recheckBase(project.id)
        if (lostRepairedResponse) {
          const receipt = current().mergeRequest?.submission
          expect(receipt?.resumedManual?.repairedChecks).toMatchObject({ consent, checkedBase: recoveredBase })
          expect(current()).toMatchObject({ status: 'Review', mergeRequest: { state: 'blocked', reason: expect.stringContaining('unconfirmed') } })
          await ctx.fiber.dispose()
          ctx = await startContext()
          installRepairTransport()
          await ctx.work.checkMerges()
          expect(current().mergeRequest?.submission).toEqual(receipt)

          writeFileSync(mergeVisible, '')
          observedTip = recoveredBase
          await ctx.work.checkMerges()
          expect(current().status).toBe('Review')
          observedTip = undefined
          ctx.projects.record(task.id, { attempt: { ...attempt, runNumber: 2, attemptId: task.id + ':2' } })
          await ctx.work.checkMerges()
          expect(current().status).toBe('Review')
          ctx.projects.record(task.id, { attempt })
          await ctx.work.checkMerges()
          expect(current()).toMatchObject({ status: 'Done', mergeRequest: { state: 'merged', submission: receipt } })
          expect(readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(args => args.includes('PUT'))).toHaveLength(1)
        }
      } finally { vi.useRealTimers() }
    }
    if (unsignedRepair) {
      expect(current().mergeRequest).toMatchObject({ state: 'blocked', reason: card.reason })
      expect(current().mergeRequest?.submission).toBeUndefined()
      expect(existsSync(merged)).toBe(false)
      return
    }
    expect(current().mergeRequest?.state).toBe('merged')
    expect(current().mergeRequest?.checksWithout).toBeUndefined()
  } else if (sensitive) {
    expect(card).toMatchObject({ state: 'blocked', reason: 'Needs a manual merge on GitHub: changes package.json (a sensitive path)' })
    expect(ctx.projects.task(task.id)!.dispatchState).toBe('awaiting_merge')
  } else if (latePush) {
    expect(card).toMatchObject({ state: 'blocked', reason: 'The pull request changed after you approved it. Review it again.' })
    await window['tasks.mergeDecision']!(task.id, card.id, true)
    await ctx.work.checkMerges()
    expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Review', dispatchState: 'awaiting_merge', mergeRequest: { state: 'blocked', reason: card.reason } })
  } else if (mergedElsewhere) {
    expect(card).toMatchObject({ state: 'merged', reason: '' })
    expect(card.checksPassed).toBeUndefined()
    expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Done' })
    expect(existsSync(worktree)).toBe(true)
    // Once Done, the person reads what to look at in the project chat, once.
    await ctx.work.checkMerges()
    const code = ctx.projects.task(task.id)!.code
    expect(ctx.projectChat.history(project.id).filter(message => message.content.startsWith(`${code} merged:`))).toEqual([
      expect.objectContaining({ source: 'Sparky', content: `${code} merged: ${card.summary || 'Add feature'} https://github.com/a/b/pull/1 Look at: Open the board and read the new line. Screenshots: 0.` }),
    ])
  } else if (automatic || waitsForTurn) {
    if (isolatedRetry) expect((await ctx.log.query({ eventPrefix: 'merge.retried' })).entries).toEqual([
      expect.objectContaining({ data: { attempt: 1 } }),
      expect.objectContaining({ data: { files: [ownFile], passed: true } }),
    ])
    expect(card).toMatchObject({ state: 'merged', head: approvedHead, mergedBy: `Merged by Test merger ${!automatic && waitsForTurn ? 'after you clicked Merge' : 'after your approval'}` })
    expect(ctx.projects.task(task.id)!.status).toBe('Done')
    if (scenario === 'automatic disabled during merge') {
      expect(ctx.projects.project(project.id)!.mergeAfterApproval).toBe(false)
      expect((await ctx.log.query({ eventPrefix: 'merge.retried' })).entries).toEqual([
        expect.objectContaining({ taskCode: task.code, data: { attempt: 1, settings: ['mergeAfterApproval'] } }),
      ])
    }
    const line = ctx.projectChat.history(project.id).at(-1)
    if (remoteOwner) {
      expect(line).toMatchObject({ source: 'PerkOS Runtime', content: expect.stringMatching(/Merged by Test merger after your approval/) })
    } else {
      expect(line).toMatchObject({ source: 'Sparky', content: expect.stringMatching(/^TASK-\d+ merged: .+ https:\/\/github\.com\/a\/b\/pull\/1$/) })
    }
  } else {
    expect(card).toMatchObject({ state: 'ready', head: approvedHead, summary: 'Add feature · 1 files, +1/-0', reason: '' })
    ctx.projects.record(task.id, { attempt: { ...attempt, attemptId: `${task.id}:2`, runNumber: 2, runId: 'later-run' } })
    await window['tasks.mergeDecision']!(task.id, card.id, true)
    expect(ctx.projects.board(project.id).find(t => t.id === task.id)).toMatchObject({
      status: 'Done', mergeRequest: { state: 'merged', checksPassed: 1, submission: { head: approvedHead, baseRef: 'main' } },
    })
    expect(existsSync(worktree)).toBe(true)
  }
  if (!baseFailure && ctx.projects.task(task.id)?.status === 'Done') {
    const { entries } = await ctx.log.query({ eventPrefix: 'merge.', taskId: task.id })
    const via = mergedElsewhere ? 'github' : automatic ? 'automatic' : 'manual'
    const reran = unstableChecks || isolatedRetry || scenario === 'automatic disabled during merge' || scenario === 'automatic retries twice'
    const tries = reran ? 2 : mergedElsewhere ? 0 : 1
    const identity = { attemptId: attempt.attemptId, runId: attempt.runId, agentId: attempt.agentId, taskId: task.id, projectId: project.id, pr: 'https://github.com/a/b/pull/1' }
    expect(entries.filter(line => line.event === 'merge.merged')).toEqual([
      expect.objectContaining({ ...identity, data: { via, attempts: tries, sinceApprovedMs: expect.any(Number), durationMs: mergedElsewhere ? null : expect.any(Number) } }),
    ])
    expect(entries.filter(line => line.event === 'merge.attempt_finished' && (line.data as { reason?: string } | undefined)?.reason !== MERGE_TURN_TIMED_OUT).reverse()).toEqual(
      Array.from({ length: tries }, (_, index) => {
        const blocked = index + 1 < tries
        return expect.objectContaining({ ...identity, data: {
          attempt: index + 1, head: approvedHead, durationMs: expect.any(Number), outcome: blocked ? 'blocked' : 'merged',
          reason: blocked ? expect.any(String) : null, permanent: false, retryAt: blocked ? expect.any(Number) : null,
        } })
      }),
    )
    expect((await ctx.log.query({ eventPrefix: 'task.pr_merged', taskId: task.id })).entries).toEqual([expect.objectContaining(identity)])
  }
  const requests: string[][] = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(requests.every(args => args[0] === 'api')).toBe(true)
  expect(requests.filter(args => args.includes('PUT'))).toEqual(latePush || mergedElsewhere || sensitive || failedChecks || outsideTest ? [] : [['api', '--method', 'PUT', 'repos/a/b/pulls/1/merge', '-f', 'merge_method=merge', '-f', `sha=${approvedHead}`]])
  expect(existsSync(merged)).toBe(!latePush && !sensitive && !failedChecks && !outsideTest)
}, 120_000)

it.each(['empty', 'in main', 'real change', 'local branch', 'missing destination'] as const)('Ships a reviewer approval with %s', async scenario => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-empty-approval-'))
  vi.stubEnv('TMPDIR', dir)
  const origin = join(dir, 'origin.git'), repo = join(dir, 'repo'), worktree = join(dir, 'task')
  const local = scenario === 'local branch'
  const missingDestination = scenario === 'missing destination'
  copyApprovalRepos(origin, repo)
  git(repo, 'commit', '-qm', 'Initial', '--allow-empty')
  git(repo, 'push', '-qu', 'origin', 'main')
  if (local) git(repo, 'remote', 'remove', 'origin')
  git(repo, 'worktree', 'add', '-qb', 'task', worktree)
  if (scenario !== 'empty') {
    writeFileSync(join(worktree, 'feature.txt'), 'Feature\n')
    git(worktree, 'add', '.')
    git(worktree, 'commit', '-qm', 'Task change')
  }
  const head = git(worktree, 'rev-parse', 'HEAD')
  const pr = { number: 1, url: 'https://github.com/a/b/pull/1', state: 'OPEN', title: 'Add feature', headRefOid: head }
  if (scenario === 'in main') {
    git(worktree, 'push', '-q', 'origin', 'task')
    // Push from a separate clone so the task's origin/main starts out stale.
    const upstream = join(dir, 'upstream')
    git(dir, 'clone', '-q', origin, upstream)
    writeFileSync(join(upstream, 'feature.txt'), 'Feature\n')
    writeFileSync(join(upstream, 'other.txt'), 'Unrelated change\n')
    git(upstream, 'add', '.')
    git(upstream, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Feature landed elsewhere')
    git(upstream, 'push', '-q', 'origin', 'main')
    expect(git(upstream, 'rev-parse', 'HEAD')).not.toBe(head)
  }
  if (!local) {
    scratchPush(dir, origin)
    git(repo, 'remote', 'set-url', 'origin', 'https://github.com/a/b.git')
  }
  const closedWith = join(dir, 'closed-with.json')
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] !== 'pr') process.exit(1);
if (args[1] === 'view') console.log(${JSON.stringify(JSON.stringify({ ...pr, baseRefName: 'main' }))});
else if (args[1] === 'close') writeFileSync(${JSON.stringify(closedWith)}, JSON.stringify(args));
else process.exit(1);
`)
  chmodSync(join(dir, 'gh'), 0o755)
  vi.stubEnv('PATH', `${dir}:${process.env.PATH}`)
  const open = vi.fn(async () => pr)
  const find = async () => scenario === 'in main' ? pr : undefined
  ctx = new Context()
  await ctx.plugin(Log, { dataDir: dir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  await ctx.plugin(ProjectChat)
  await ctx.plugin(Work, { dataDir: dir, mergeCheckMs: 3_600_000, pullRequests: { open, find, view: find, close: gitClosePullRequest } })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Shipping test' })
  const task = ctx.projects.createTask(scenario === 'empty'
    ? { projectId: project.id, name: 'Check for a defect', prompt: 'Investigate and only change files if there is a defect.' }
    : { projectId: project.id, name: 'Add feature' })
  ctx.projects.record(task.id, { status: 'Review', reviewedBy: 'Reviewer', reviewedAt: Date.now(), worktree, branch: 'task',
    ...(scenario === 'empty' ? { result: 'Checked and found no defect.' } : {}),
    ...(local || missingDestination ? {} : { pushRepo: 'a/b' }), ...(scenario === 'in main' ? { pr: pr.url } : {}) })

  const result = await ctx.work.approve(task.id, true)
  const closed = (await ctx.log.query({ eventPrefix: 'task.closed_empty', taskId: task.id })).entries
  if (missingDestination) {
    expect(result).toMatchObject({ status: 'Review', reviewNotice: 'Waiting for you: no GitHub destination' })
    expect(result.pr).toBeUndefined()
    expect(open).not.toHaveBeenCalled()
    expect(closed).toEqual([])
  } else if (scenario === 'real change') {
    expect(result).toMatchObject({ status: 'Review', dispatchState: 'awaiting_merge', pr: pr.url, approvedHead: head })
    expect(open).toHaveBeenCalledTimes(1)
    expect(git(origin, 'rev-parse', 'refs/heads/task')).toBe(head)
    expect(closed).toEqual([])
  } else if (local) {
    expect(result).toMatchObject({ status: 'Review', completion: { kind: 'closed-without-merge' } })
    expect(result.pr).toBeUndefined()
    expect(open).not.toHaveBeenCalled()
    expect(git(repo, 'rev-parse', 'refs/heads/task')).toBe(head)
    expect(git(repo, 'rev-parse', 'refs/heads/main')).not.toBe(head)
    expect(result.proof).toContainEqual(expect.objectContaining({
      label: 'Committed', status: 'passed', note: expect.stringContaining('On the branch task.'),
    }))
    expect(closed).toEqual([expect.objectContaining({ data: { reason: 'The repository has no GitHub origin.' } })])
    expect((await ctx.log.query({ eventPrefix: 'merge.turn_', taskId: task.id })).entries).toEqual([])
    expect(ctx.projectChat.history(project.id).filter(message => message.content.startsWith(`${task.code} is done:`))).toHaveLength(0)
  } else {
    expect(result.status).toBe('Done')
    expect(result.pr).toBeUndefined()
    expect(open).not.toHaveBeenCalled()
    const reason = 'Nothing to merge: the branch has no change over main.'
    expect(result.proof).toContainEqual(expect.objectContaining({ label: 'Nothing to merge', status: 'passed', note: reason }))
    expect(closed).toEqual([expect.objectContaining({ data: { reason } })])
    expect((await ctx.log.query({ eventPrefix: 'merge.turn_', taskId: task.id })).entries).toEqual([])
    expect(ctx.projectChat.history(project.id).filter(message => message.content.startsWith(`${task.code} is done:`))).toHaveLength(1)
  }
  if (scenario === 'in main') {
    expect(JSON.parse(readFileSync(closedWith, 'utf8'))).toEqual(['pr', 'close', '1', '--repo', 'a/b', '--comment', 'Nothing left to merge: main already has this change.'])
  } else expect(existsSync(closedWith)).toBe(false)
}, 60_000)
