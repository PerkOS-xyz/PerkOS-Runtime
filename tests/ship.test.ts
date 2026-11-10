import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitPullRequest } from '../src/shared/contract'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { commitMessage, type PullRequests, pullRequestText } from '../src/main/core/ship'
import { Work } from '../src/main/core/work'
import { sharedData } from './shared-data'

import { scratchPush } from './scratch-push'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-ship-'))
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

describe('the texts of shipped work', () => {
  it('names the commit and the pull request after the task, and says what the work did and how its checks went', () => {
    expect(commitMessage({ name: 'Write the opening-day menu' })).toBe('Write the opening-day menu')
    const long = commitMessage({ name: 'Write the opening-day menu with prices, allergens and a short story for every single dish' })
    expect(long.length).toBeLessThanOrEqual(72)
    expect(long.endsWith(' ')).toBe(false)
    expect(pullRequestText({
      name: 'Write the menu',
      prompt: 'Eight dishes.',
      result: '## Summary\n**Added** `menu.md` with eight dishes. Then checked the prices.\n- more',
      proof: [{ status: 'passed', label: 'Tests', command: 'npm test', at: 1 }, { status: 'failed', label: 'Lint', at: 1 }, { status: 'passed', label: 'Pull request #3', at: 1 }],
    })).toEqual({ title: 'Write the menu', body: 'Added menu.md with eight dishes. Then checked the prices.\n\nChecks: Tests passed, Lint failed.' })
    expect(pullRequestText({ name: 'Write the menu', prompt: 'Eight dishes. Short ones. Third one.' }).body).toBe('Eight dishes. Short ones.')
  })

  it('takes the summary from the end of a result, after its progress lines', () => {
    const body = (result: string): string => pullRequestText({ name: 'T', prompt: 'Do it.', result }).body
    expect(body("I'll check X.\n\nNow let me look at Y.\n\nAdded X. Tests pass.")).toBe('Added X. Tests pass.')
    expect(body('Looking around.\n\nAdded X. Tests pass. Nothing left.')).toBe('Added X. Tests pass.')
    expect(body('Working.\n\n## Summary\nChanged ship.ts. Added tests.\n\nMore detail here.')).toBe('Changed ship.ts. Added tests.')
    expect(body('## Done\nShipped it.\n\n## Notes\nOther.')).toBe('Shipped it.')
    expect(body('Working.\n\n3 files changed. All pass.')).toBe('3 files changed. All pass.')
    expect(body('Working.\n\n```\nnpm test\n```\n\nFixed the bug.\n\n```\n7 passed\n```\n\n| a | b |\n|---|---|')).toBe('Fixed the bug.')
    expect(body('')).toBe('Do it.')
  })
})

describe('approving work done in a repository', () => {
  it('commits, pushes and opens a pull request, reuses it after a send-back, and is Done once it is merged', async () => {
    // A GitHub-looking origin on disk: pushes are real, the pull request is the test's.
    const origin = join(dir, 'github.com', 'perkos-test', 'cafe.git')
    mkdirSync(origin, { recursive: true })
    const repo = join(dir, 'repo')
    git(dir, 'init', '-q', '--bare', '-b', 'main', origin)
    git(dir, 'clone', '-q', origin, repo)
    git(repo, 'config', 'user.name', 'Cafe Owner')
    git(repo, 'config', 'user.email', 'owner@example.com')
    writeFileSync(join(repo, 'perkos.json'), JSON.stringify({ setup: 'npm --version', checks: [{ label: 'Tests', command: 'node -e "process.exit(0)"' }] }))
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'Initial')
    git(repo, 'push', '-qu', 'origin', 'main')
    scratchPush(dir, origin)
    git(repo, 'remote', 'set-url', 'origin', 'https://github.com/perkos-test/cafe.git')
    git(repo, 'config', 'url.' + origin + '.insteadOf', 'https://github.com/perkos-test/cafe.git')

    const opened: Array<{ folder: string; title: string; body: string }> = []
    const states = new Map<string, string>()
    const pullRequests: PullRequests = {
      async open(folder, title, body) {
        opened.push({ folder, title, body })
        const number = opened.length === 1 || states.get('https://github.com/perkos-test/cafe/pull/1') === 'OPEN' ? 1 : opened.length
        const url = `https://github.com/perkos-test/cafe/pull/${number}`
        if (!states.has(url)) states.set(url, 'OPEN')
        return { number, url, state: states.get(url) ?? 'OPEN', title } satisfies GitPullRequest
      },
      async view(_folder, ref) {
        const state = states.get(ref)
        return state === undefined ? undefined : { number: Number(ref.split('/').pop()), url: ref, state, title: '' }
      },
    }
    let write: string | undefined = 'Soup, $8'
    const fake: BotRuntime = {
      id: 'fake',
      worksInFolders: true,
      status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
      async *chat(request) {
        if (write !== undefined && request.workspace !== undefined) writeFileSync(join(request.workspace.folder, 'menu.txt'), write)
        yield { type: 'text', delta: "I'll write the menu." }
        yield { type: 'tool', tool: { id: 't1', name: 'write', title: 'menu.txt', state: 'done' } }
        yield { type: 'text', delta: 'Added menu.txt with the dishes. Prices are in dollars. Third one.' }
      },
    }
    const dataDir = join(dir, 'data')
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Work, { dataDir, pullRequests, mergeCheckMs: 60_000 })
    ctx.effect(() => ctx.runtimes.add(fake))
    const window = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
    try {
      const cook = ctx.bots.create({ name: 'Cook', role: 'cook', runtime: 'fake', model: '', instructions: '' })
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day' })
      ctx.projects.setFolder(project.id, repo)
      ctx.projects.setAccess(project.id, 'full')
      const run = async (name: string): Promise<string> => {
        const task = ctx.projects.createTask({ projectId: project.id, name, agentId: cook.id })
        ctx.work.start(task.id)
        await expect.poll(() => ctx.projects.task(task.id)?.status, { timeout: 20_000 }).toBe('Review')
        return task.id
      }

      const menu = await run('Write the menu')
      const worktree = ctx.projects.task(menu)?.worktree ?? ''
      const diff = await window['tasks.diff']?.(menu)
      expect(diff).toContain('+Soup, $8')
      // The setup ran, and its notes are not part of the work.
      expect(existsSync(join(worktree, '.perkos', 'setup-done'))).toBe(true)
      expect(diff).not.toContain('.perkos')
      const approved = await ctx.work.approve(menu)
      expect(approved).toMatchObject({ status: 'Review', dispatchState: 'awaiting_merge', pr: 'https://github.com/perkos-test/cafe/pull/1' })
      expect(approved.proof?.map(each => each.label)).toEqual(['Tests', 'Pull request #1'])
      expect(opened[0]).toEqual({ folder: worktree, title: 'Write the menu', body: 'Added menu.txt with the dishes. Prices are in dollars.\n\nChecks: Tests passed.' })
      // The branch is on the origin with one commit by the computer's own git user, without the app's notes.
      const branch = approved.branch ?? ''
      expect(git(origin, 'log', '--format=%s|%an', `main..${branch}`)).toBe('Write the menu|Cafe Owner')
      expect(git(origin, 'show', '--name-only', '--format=', branch)).toBe('menu.txt')
      expect(existsSync(join(worktree, '.perkos'))).toBe(true)
      // Committed, the branch's changes still show.
      expect(await window['tasks.diff']?.(menu)).toContain('+Soup, $8')

      // Sent back and approved again: a new commit on the same branch, the same pull request.
      write = 'Soup, $8\nBread, $4'
      ctx.work.sendBack(menu, 'Add bread.')
      await expect.poll(() => ctx.projects.task(menu)?.dispatchState, { timeout: 20_000 }).toBeUndefined()
      expect((await ctx.work.approve(menu)).pr).toBe('https://github.com/perkos-test/cafe/pull/1')
      expect(git(origin, 'rev-parse', branch)).toBe(git(worktree, 'rev-parse', 'HEAD'))
      expect(git(origin, 'rev-list', '--count', `main..${branch}`)).toBe('2')

      // Open: nothing changes. Merged: Done, and the working copy goes while the branch stays.
      expect(await ctx.work.checkMerges()).toBe(0)
      states.set('https://github.com/perkos-test/cafe/pull/1', 'MERGED')
      expect(await ctx.work.checkMerges()).toBe(1)
      const merged = ctx.projects.task(menu)
      expect(merged).toMatchObject({ status: 'Done', branch })
      expect(merged?.dispatchState).toBeUndefined()
      expect(merged?.worktree).toBeUndefined()
      expect(merged?.proof?.map(each => each.label)).toEqual(['Tests', 'Pull request #1', 'Merged'])
      expect(existsSync(worktree)).toBe(false)
      expect(git(repo, 'branch', '--list', branch)).toContain(branch)

      // A pull request closed without merging goes back to the person's review.
      const sign = await run('Paint the sign')
      await ctx.work.approve(sign)
      const signPr = ctx.projects.task(sign)?.pr ?? ''
      states.set(signPr, 'CLOSED')
      await ctx.work.checkMerges()
      expect(ctx.projects.task(sign)).toMatchObject({ status: 'Review', error: expect.stringMatching(/closed without merging/) })
      expect(ctx.projects.task(sign)?.dispatchState).toBeUndefined()

      // Work that changed no file is Done without a pull request.
      write = undefined
      const chairs = await run('Count the chairs')
      const before = opened.length
      expect((await ctx.work.approve(chairs)).status).toBe('Done')
      expect(opened.length).toBe(before)
    } finally {
      await ctx.fiber.dispose()
    }
  }, 60_000)
})
