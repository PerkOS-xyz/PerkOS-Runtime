import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { projectScope, TASK } from '../src/main/core/board'
import { Log, type LogEntry } from '../src/main/core/log'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { ProjectChat } from '../src/main/core/project-chat'
import { Runtimes } from '../src/main/core/runtimes'
import { TEST_REDUCTION_NOTICE } from '../src/main/core/reviewer-merge'
import { Work } from '../src/main/core/work'
import type { Project, Task } from '../src/shared/contract'
import { MERGE_CARD_CONFLICT } from '../src/shared/review-exits'
import { sharedData } from './shared-data'

it('renders merge states, plain-language refusal and styled actions', () => {
  const component = readFileSync(new URL('../src/renderer/src/work/MergeApproval.tsx', import.meta.url), 'utf8')
  for (const text of ['Already merged', 'Ready to merge', 'Merge blocked', 'Merging', 'is getting', 'PerkOS could not read this pull request on GitHub', 'className="review-actions"', '>Merge</button>', '>Not now</button>', 'merge-reason']) {
    expect(component).toContain(text)
  }
})
it('places merge approval below the PR inside the card and suppresses the review line', () => {
  const board = readFileSync(new URL('../src/renderer/src/work/ProjectBoard.tsx', import.meta.url), 'utf8')
  const card = board.slice(board.indexOf('className="board-card"'), board.indexOf('</li>', board.indexOf('className="board-card"')))
  expect(card.indexOf('<MergeApproval')).toBeGreaterThan(card.indexOf('className="board-card-pr"'))
  expect(card.indexOf('<MergeApproval')).toBeLessThan(card.indexOf('{foot}'))
  expect(card).toContain("!(task.dispatchState === 'awaiting_merge' && task.mergeRequest !== undefined)")
})

it.each(['line limit', 'sensitive path', 'test reduction', 'untouched failures', 'unapproved head', 'mergeable after retry', 'conflict after retry', 'still unknown', 'unknown without a card', 'old ownership refusal', 'owner merging'] as const)('prepares a merge card: %s', async scenario => {
  const sensitive = scenario === 'sensitive path'
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-merge-card-'))
  const ctx = new Context()
  let head = 'head'
  const mergeabilityReads: (boolean | null)[] = []
  const repo = { full_name: 'test/repo' }
  const github = vi.fn(async (args: string[]) => {
    switch (args[1]) {
      case 'repos/test/repo/pulls/1':
        return JSON.stringify({ number: 1, state: 'open', mergeable: mergeabilityReads.length ? mergeabilityReads.shift() : true, title: 'Change', additions: 1000, deletions: 315, head: { ref: 'task', sha: head, repo }, base: { ref: 'main', repo } })
      case 'repos/test/repo': return JSON.stringify({ default_branch: 'main' })
      case 'repos/test/repo/commits/head/check-runs?per_page=100': return JSON.stringify({ check_runs: [] })
      case 'repos/test/repo/commits/head/status': return JSON.stringify({ total_count: 0 })
      case 'repos/test/repo/pulls/1/files?per_page=100': return JSON.stringify([{ filename: 'feature.txt', patch: '+text' }])
      default: throw new Error('Unexpected GitHub call: ' + args.join(' '))
    }
  })
  try {
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Work, { dataDir, github })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Change' })
    ctx.projects.setMerger(project.id, { nodeId: ctx.nodes.self().id, agentId: 'merger', name: 'Merger' })
    ctx.projects.setMergePolicy(project.id, sensitive ? ['feature.txt'] : [], sensitive ? 1500 : 1000)
    ctx.projects.record(task.id, { status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'person', approvedHead: 'head', pr: 'https://github.com/test/repo/pull/1', pushRepo: 'test/repo', branch: 'task' })
    const work = ctx.work as unknown as { prepareMerge(project: Project, task: Task): Promise<void> }
    const prepare = () => work.prepareMerge(ctx.projects.project(project.id)!, ctx.projects.task(task.id)!)
    if (scenario === 'test reduction') {
      const approved = ctx.projects.task(task.id)!
      const card = { id: 'card', pr: approved.pr!, head, state: 'blocked' as const,
        reason: TEST_REDUCTION_NOTICE + 'the change adds a test skip in tests/example.test.ts', summary: '' }
      ctx.projects.recordMerge(approved, card)
      await prepare()
      expect(ctx.projects.task(task.id)?.mergeRequest).toMatchObject(card)
      expect(github.mock.calls.map(([args]) => args[1])).toEqual(['repos/test/repo/pulls/1'])
      return
    }
    if (scenario === 'old ownership refusal' || scenario === 'owner merging') {
      await ctx.plugin(ProjectChat)
      ctx.projects.setMergePolicy(project.id, [], 2000)
      const approved = ctx.projects.task(task.id)!
      if (scenario === 'old ownership refusal') {
        ctx.projects.recordMerge(approved, { id: 'card', pr: approved.pr!, head, state: 'blocked', reason: 'Other does this task, so only it records the work.', summary: '' })
      }
      ctx.oplog.write(projectScope(project.id), TASK, task.id, {
        ownerNode: 'other-computer', ownerName: 'Other',
        ...(scenario === 'owner merging' ? { approvalBy: 'reviewer' } : {}),
      })
      const reachable = vi.spyOn(ctx.nodes, 'reachable').mockReturnValue(new Set(['other-computer']))
      const notice = vi.spyOn(ctx.projectChat, 'manualMerge')
      try {
        github.mockClear()
        await prepare()
        if (scenario === 'owner merging') {
          expect(github).not.toHaveBeenCalled()
          expect(notice).not.toHaveBeenCalled()
          expect(ctx.projects.task(task.id)?.mergeRequest).toBeUndefined()
          reachable.mockReturnValue(new Set())
          await prepare()
          expect(ctx.projects.task(task.id)?.mergeRequest).toMatchObject({ state: 'ready', head })
        } else {
          expect(ctx.projects.task(task.id)?.mergeRequest).toMatchObject({ id: 'card', state: 'ready', head, reason: '' })
        }
      } finally {
        notice.mockRestore()
        reachable.mockRestore()
      }
      return
    }
    if (scenario === 'mergeable after retry' || scenario === 'conflict after retry' || scenario === 'still unknown' || scenario === 'unknown without a card') {
      ctx.projects.setMergePolicy(project.id, [], 2000)
      if (scenario === 'still unknown') {
        const current = ctx.projects.task(task.id)!
        ctx.projects.recordMerge(current, { id: 'card', pr: current.pr!, head, state: 'blocked', reason: MERGE_CARD_CONFLICT, summary: '', blockedAt: Date.now() - 5 * 60_000 })
      }
      const previous = ctx.projects.task(task.id)?.mergeRequest
      const outcome = scenario === 'mergeable after retry' ? true : scenario === 'conflict after retry' ? false : null
      mergeabilityReads.push(null, null, null, outcome)
      const recordMerge = vi.spyOn(ctx.projects, 'recordMerge')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        github.mockClear()
        const preparing = prepare()
        for (let reads = 1; reads <= 3; reads++) {
          await vi.advanceTimersByTimeAsync(2_999)
          expect(github).toHaveBeenCalledTimes(reads)
          expect(recordMerge).not.toHaveBeenCalled()
          await vi.advanceTimersByTimeAsync(1)
        }
        await preparing
        expect(github.mock.calls.filter(([args]) => args[1] === 'repos/test/repo/pulls/1')).toHaveLength(4)
        if (outcome === null) {
          expect(github).toHaveBeenCalledTimes(4)
          expect(recordMerge).not.toHaveBeenCalled()
          expect(ctx.projects.task(task.id)?.mergeRequest).toEqual(previous)
        } else {
          expect(recordMerge).toHaveBeenCalledTimes(1)
          expect(ctx.projects.task(task.id)?.mergeRequest).toMatchObject(outcome
            ? { state: 'ready', head }
            : { state: 'blocked', head, reason: MERGE_CARD_CONFLICT })
        }
      } finally {
        vi.useRealTimers()
        recordMerge.mockRestore()
      }
      return
    }
    if (scenario === 'untouched failures' || scenario === 'unapproved head') {
      await ctx.plugin(Log, { dataDir })
      const events: LogEntry[] = []
      ctx.on('log/entry', entry => { if (entry.event === 'merge.again') events.push(entry) })
      ctx.projects.setMergePolicy(project.id, [], 2000)
      const reason = 'Merge checks failed in tests this task did not change: tests/other.test.ts'
      const approved = ctx.projects.task(task.id)!
      let now = Date.now()
      ctx.projects.recordMerge(approved, { id: 'card', pr: approved.pr!, head, state: 'blocked', reason, summary: '', blockedAt: now })
      const clock = vi.spyOn(Date, 'now')
      try {
        if (scenario === 'unapproved head') {
          head = 'different-head'
          clock.mockReturnValue(now + 60 * 60_000)
          await prepare()
          expect(ctx.projects.task(task.id)?.mergeRequest).toMatchObject({ state: 'blocked', head, reason: expect.stringContaining('changed after you approved it') })
          expect(events).toEqual([])
          return
        }
        for (const [index, minutes] of [15, 30, 60].entries()) {
          const due = now + minutes * 60_000
          clock.mockReturnValue(due - 1)
          github.mockClear()
          await prepare()
          expect(github).toHaveBeenCalledTimes(1)
          expect(ctx.projects.task(task.id)?.mergeRequest?.state).toBe('blocked')

          clock.mockReturnValue(due)
          await prepare()
          const current = ctx.projects.task(task.id)!
          expect(current.mergeRequest).toMatchObject({ id: 'card', state: 'ready', head, tries: index + 1 })
          expect(current.approvedHead).toBe(head)
          expect(github.mock.calls.map(([args]) => args[1])).toContain('repos/test/repo/pulls/1/files?per_page=100')
          expect(events.at(-1)?.data).toMatchObject({ card: true, attempt: index + 1 })

          now = due
          ctx.projects.recordMerge(current, { ...current.mergeRequest!, state: 'blocked', reason, blockedAt: now })
        }
        clock.mockReturnValue(now + 24 * 60 * 60_000)
        github.mockClear()
        await prepare()
        expect(github).toHaveBeenCalledTimes(1)
        expect(events).toHaveLength(3)
        expect(ctx.projects.task(task.id)?.mergeRequest).toMatchObject({ state: 'blocked', tries: 3, reason })
      } finally { clock.mockRestore() }
      return
    }
    await prepare()
    const blocked = ctx.projects.task(task.id)?.mergeRequest
    expect(blocked).toMatchObject({
      state: 'blocked', head: 'head',
      reason: expect.stringContaining(sensitive ? 'changes feature.txt (a sensitive path)' : '1315 changed lines, over the 1000-line limit'),
    })
    if (!sensitive) {
      ctx.projects.setMergePolicy(project.id, [], 1200)
      github.mockClear()
      await prepare()
      expect(ctx.projects.task(task.id)?.mergeRequest).toEqual(blocked)
      expect(github).toHaveBeenCalledTimes(1)
    }

    ctx.projects.setMergePolicy(project.id, [], 2000)
    github.mockClear()
    await prepare()
    if (sensitive) {
      expect(ctx.projects.task(task.id)?.mergeRequest).toEqual(blocked)
      expect(github).toHaveBeenCalledTimes(1)
    } else {
      expect(ctx.projects.task(task.id)?.mergeRequest).toMatchObject({ id: blocked?.id, state: 'ready', head: 'head' })
      expect(github.mock.calls.map(([args]) => args[1])).toEqual([
        'repos/test/repo/pulls/1', 'repos/test/repo', 'repos/test/repo/commits/head/check-runs?per_page=100',
        'repos/test/repo/commits/head/status', 'repos/test/repo/pulls/1/files?per_page=100',
      ])
    }
  } finally {
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
