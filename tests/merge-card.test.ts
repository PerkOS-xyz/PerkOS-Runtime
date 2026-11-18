import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import type { Project, Task } from '../src/shared/contract'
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

it.each([false, true])('prepares the same head after a line limit raise (sensitive path block: %s)', async sensitive => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-merge-card-'))
  const ctx = new Context()
  const repo = { full_name: 'test/repo' }
  const github = vi.fn(async (args: string[]) => {
    switch (args[1]) {
      case 'repos/test/repo/pulls/1':
        return JSON.stringify({ number: 1, state: 'open', mergeable: true, title: 'Change', additions: 1000, deletions: 315, head: { ref: 'task', sha: 'head', repo }, base: { ref: 'main', repo } })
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
