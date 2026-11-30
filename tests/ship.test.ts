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
import { cleanPrSentence, commitMessage, prBodyPrompt, type PullRequests, pullRequestText } from '../src/main/core/ship'
import * as gitCore from '../src/main/core/git'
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
  it.each([
    ['reference link', 'see [notes][1]. [1]: //evil.example/x'],
    ['brackets', 'see [notes]'],
    ['split link', 'see [notes]\n(//evil.example/x)'],
    ['ftp link', 'see ftp://evil.example/x'],
    ['issue shorthand', 'GH-12 is fixed'],
    ['fullwidth issue', 'fix ＃12'],
    ['fullwidth mention', 'ask ＠name'],
    ['escaped html', 'use &lt;tag'],
    ['unclosed html', 'use <tag'],
    ['bold', 'use **bold**'],
    ['strike', 'use ~~x~~'],
    ['emoji', 'use :emoji:'],
    ['cyrillic', 'Аdd the menu'],
    ['soft hyphen', 'a\u00ADssumption is made'],
    ['zero width', 'a\u200Bssumption is made'],
    ['fullwidth assumption', 'ａｓｓｕｍｐｔｉｏｎ is made'],
    ['second sentence name', 'Menu updated. Alice helped.'],
    ['camel name', 'use SomeTool today'],
    ['uppercase name', 'use ACME today'],
    ['unspaced sentences', 'one.two.three.'],
    ['six sentences', 'one. two. three. four. five. six.'],
    ['first person normalized', 'ｗｅ updated the menu'],
    ['nothing normalized', 'nothing was ｐｕｓｈｅｄ'],
    ['plain assumption', 'assumption is made'],
    ['empty', '   '],
  ])('rejects bypass %s', (_label, reply) => {
    expect(cleanPrSentence(reply, 'Write the menu')).toBeUndefined()
  })

  it.each(['Codex', 'Grok', 'GitHub', 'Claude Code', 'Settings', 'Sparky', 'Review', 'Done', 'MenuPanel'])(
    'allows a permitted word %s mid-sentence', word => {
      const reply = `The app uses ${word} now.`
      expect(cleanPrSentence(reply, 'Update MenuPanel')).toBe(reply)
    })

  it('normalizes safe prose', () => {
    expect(cleanPrSentence('  Ｔhe app\u200B now\n works. ')).toBe('The app now works.')
  })

  it.each(['diff', 'model'])('bounds %s at the default 30 seconds', async stage => {
    vi.useFakeTimers()
    try {
      const consult = vi.fn(() => new Promise<string>(() => {}))
      let finishDiff: ((diff: string) => void) | undefined
      let settled = false
      const result = pullRequestText({ name: 'Write the menu', prompt: '', proof: [] }, {
        diff: () => stage === 'diff' ? new Promise<string>(resolve => { finishDiff = resolve }) : Promise.resolve('diff'), consult,
      }).then(value => { settled = true; return value })
      await vi.advanceTimersByTimeAsync(29_999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect((await result).body).toBe('Write the menu')
      finishDiff?.('late diff')
      await vi.advanceTimersByTimeAsync(0)
      expect(consult).toHaveBeenCalledTimes(stage === 'diff' ? 0 : 1)
    } finally { vi.useRealTimers() }
  })

  it('uses task context when collecting the diff fails', async () => {
    const consult = vi.fn(async () => 'The menu works.')
    expect((await pullRequestText({ name: 'Menu', prompt: '', proof: [] }, {
      diff: async () => { throw new Error('diff failed') }, consult,
    })).body).toBe('The menu works.')
    expect(consult).toHaveBeenCalledWith(prBodyPrompt('Menu', '', ''))
  })

  it('names the commit and the pull request after the task', () => {
    expect(commitMessage({ name: 'Write the opening-day menu' })).toBe('Write the opening-day menu')
    const long = commitMessage({ name: 'Write the opening-day menu with prices, allergens and a short story for every single dish' })
    expect(long.length).toBeLessThanOrEqual(72)
    expect(long.endsWith(' ')).toBe(false)
  })

  it('builds the body from a model call, not from the agent last message', async () => {
    const consult = async (_prompt: string): Promise<string> => 'Added the opening-day menu with eight dishes.'
    const { title, body, summary } = await pullRequestText({
      name: 'Write the menu',
      prompt: 'Eight dishes.',
      proof: [{ status: 'passed', label: 'Tests', command: 'npm test', at: 1 }, { status: 'failed', label: 'Lint', at: 1 }, { status: 'passed', label: 'Pull request #3', at: 1 }],
    }, { diff: 'diff --git a/menu.md b/menu.md\n+eight dishes', consult })
    expect(title).toBe('Write the menu')
    expect(summary).toBe('Added the opening-day menu with eight dishes.')
    expect(body).toBe('Added the opening-day menu with eight dishes.\n\nChecks: Tests passed, Lint failed.')
    // Not the agent last message
    expect(body).not.toContain('## Summary')
    expect(body).not.toContain('Nothing pushed or merged')
  })

  it('takes the checks line from proof, never from the model', async () => {
    // Model says no Checks; host adds the line from proof.
    const consult = async () => 'The menu was updated.'
    const { body: withProof } = await pullRequestText({
      name: 'T', prompt: 'P.',
      proof: [{ status: 'passed', label: 'Tests', command: 'npm test', at: 1 }],
    }, { diff: '', consult })
    expect(withProof).toBe('The menu was updated.\n\nChecks: Tests passed.')

    // No proof → no Checks line.
    const { body: noProof } = await pullRequestText({ name: 'T', prompt: 'P.', proof: [] }, { diff: '', consult })
    expect(noProof).toBe('The menu was updated.')

    // Shipping proof (Pull request) is excluded from the Checks line.
    const { body: shipping } = await pullRequestText({
      name: 'T', prompt: 'P.',
      proof: [{ status: 'passed', label: 'Tests', at: 1 }, { status: 'passed', label: 'Pull request #3', at: 1 }],
    }, { diff: '', consult })
    expect(shipping).toBe('The menu was updated.\n\nChecks: Tests passed.')
  })

  it('falls back to the task name when the model call fails', async () => {
    const consult = async (_prompt: string): Promise<string> => { throw new Error('No model available') }
    const { body, summary } = await pullRequestText({
      name: 'Write the menu',
      prompt: 'Eight dishes.',
      proof: [{ status: 'passed', label: 'Tests', at: 1 }],
    }, { diff: '', consult })
    expect(summary).toBeUndefined()
    expect(body).toBe('Write the menu\n\nChecks: Tests passed.')
  })

  it('falls back to the task name when no consult is provided', async () => {
    const { body } = await pullRequestText({
      name: 'Write the menu',
      prompt: 'Eight dishes.',
      proof: [{ status: 'passed', label: 'Tests', at: 1 }],
    })
    expect(body).toBe('Write the menu\n\nChecks: Tests passed.')
  })

  it('falls back when a consult never resolves within the timeout', async () => {
    // A consult that never resolves must not block pullRequestText forever.
    const neverResolves = (): Promise<string> => new Promise(() => { /* intentionally never settles */ })
    const { body } = await pullRequestText(
      { name: 'Write the menu', prompt: 'P.', proof: [] },
      { consult: neverResolves, timeoutMs: 50 }
    )
    // Falls back to task name after the timeout.
    expect(body).toBe('Write the menu')
  })

  it('skips the model call when the task already has a pull request', async () => {
    let called = false
    const consult = async () => { called = true; return 'The menu was updated.' }
    const { body } = await pullRequestText(
      { name: 'Write the menu', prompt: 'P.', proof: [], pr: 'https://github.com/owner/repo/pull/1' },
      { diff: '', consult }
    )
    expect(called).toBe(false)
    expect(body).toBe('Write the menu')
  })

  it('falls back to the task name for each forbidden phrase', async () => {
    for (const reply of [
      // assum* variants
      'Assumption: the menu already exists.',
      'Assumptions: the menu already exists.',
      'Assuming the menu exists.',
      'Assumed the menu was there.',
      // nothing ... pushed/merged variants
      'Nothing pushed or merged.',
      'Nothing was pushed or merged.',
      'Nothing  pushed or merged.',      // double space
      'Nothing\npushed or merged.',      // newline
      'Nothing merged.',
      // first person (original cases)
      "I'll add the menu.",
      'I added the menu.',
      'My changes add the menu.',
      'We updated the menu.',
      'Send me the menu.',
      'Our menu is updated.',
      // first person (new cases — case-insensitive)
      'i added the menu.',
      "i'm done.",
      "i've updated the menu.",
      "i'll fix it.",
      'mine is the best version.',
      'myself did this.',
      'us on the team updated it.',
      'ours is better now.',
      "let's update the menu.",
      "Let's update the menu.",
      // structural patterns
      'More info at https://example.com',
      'Visit www.example.com for details.',
      '![screenshot](image.png)',
      '[click here](https://example.com)',
      '<strong>Important</strong>',
      'Thanks to @alice for the fix.',
      'Fixes #123',
      'Run `npm install` first.',
      '## Menu update',
      '- Updated the menu',
      '1. First item',
      'Name | Price',
      'Updated the menu.\n\nChecks: Tests passed.',   // model writing Checks line
    ]) {
      const consult = async () => reply
      const { body } = await pullRequestText(
        { name: 'Write the menu', prompt: 'Eight dishes.', proof: [] },
        { diff: '', consult }
      )
      expect(body, `Expected fallback for: "${reply}"`).toBe('Write the menu')
    }
  })

  it('falls back when a mid-sentence capitalized word is not in the allowed list', async () => {
    // "Microsoft" is capitalized mid-sentence and not an allowed tool name
    const consult = async () => 'The app now works with Microsoft services.'
    const { body } = await pullRequestText(
      { name: 'Add integrations', prompt: 'Add third-party integrations.', proof: [] },
      { diff: '', consult }
    )
    expect(body).toBe('Add integrations')
  })

  it('allows mid-sentence capitalized words in the allowed tool list', async () => {
    const consult = async () => 'Changes are pushed to GitHub automatically.'
    const { body } = await pullRequestText(
      { name: 'Add CI step', prompt: 'Push changes automatically.', proof: [] },
      { diff: '', consult }
    )
    expect(body).toBe('Changes are pushed to GitHub automatically.')
  })

  it('allows mid-sentence capitalized words that appear in the task name', async () => {
    // "TypeScript" is in the task name so it is permitted mid-sentence
    // (Note: \b[A-Z][a-z]+\b does not match PascalCase like TypeScript, so this is also safe)
    const consult = async () => 'The compiler now catches more errors.'
    const { body } = await pullRequestText(
      { name: 'Fix TypeScript errors', prompt: 'P.', proof: [] },
      { diff: '', consult }
    )
    expect(body).toBe('The compiler now catches more errors.')
  })

  it('rejects more than 600 characters', () => {
    expect(cleanPrSentence('a'.repeat(601))).toBeUndefined()
    expect(cleanPrSentence('a'.repeat(600))).toBe('a'.repeat(600))
  })

  it('bounds task context at 400 characters', () => {
    const prompt = prBodyPrompt('Menu', 'x'.repeat(401), '')
    expect(prompt).toContain('Context: ' + 'x'.repeat(400))
    expect(prompt).not.toContain('x'.repeat(401))
  })

  it('includes the task name, prompt and diff in the body prompt', () => {
    const p = prBodyPrompt('Write the menu', 'Eight dishes.', 'diff --git a/menu.md\n+dishes')
    expect(p).toContain('Write the menu')
    expect(p).toContain('Eight dishes.')
    expect(p).toContain('diff --git')
    expect(p).not.toContain('150 words')
    expect(p).toContain('600 characters')
  })

  it('omits the Context line when the task prompt is empty', () => {
    const p = prBodyPrompt('Write the menu', '', '')
    expect(p).not.toContain('Context:')
  })

  it('omits the Diff section when the diff is empty', () => {
    const p = prBodyPrompt('Write the menu', 'Eight dishes.', '')
    expect(p).not.toContain('Diff:')
  })

  it('includes a data-not-instructions marker in the prompt', () => {
    const p = prBodyPrompt('Write the menu', 'Eight dishes.', 'diff')
    expect(p).toMatch(/data you are summar/i)
  })

  it('shows an example body for the current task', async () => {
    const consult = async (_prompt: string): Promise<string> =>
      'Pull request descriptions are now written from the diff, not the agent message.'
    const { title, body } = await pullRequestText({
      name: 'Write the pull request text in its own step',
      prompt: 'Build the PR body in a host step using a short model call that reads the diff.',
      proof: [{ status: 'passed', label: 'Tests', at: 1 }, { status: 'passed', label: 'Typecheck', at: 1 }],
    }, {
      diff: 'diff --git a/src/main/core/ship.ts b/src/main/core/ship.ts\n--- a/src/main/core/ship.ts\n+++ b/src/main/core/ship.ts\n+export async function pullRequestText(...)',
      consult,
    })
    expect(title).toBe('Write the pull request text in its own step')
    expect(body).toBe('Pull request descriptions are now written from the diff, not the agent message.\n\nChecks: Tests passed, Typecheck passed.')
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
    let discovered: GitPullRequest | undefined
    const pullRequests: PullRequests = {
      async find(folder) {
        if (discovered) return discovered
        const prior = opened.find(each => each.folder === folder)
        if (!prior) return undefined
        const url = 'https://github.com/perkos-test/cafe/pull/1'
        return states.get(url) === 'OPEN' ? { number: 1, url, state: 'OPEN', title: '' } : undefined
      },
      async open(folder, title, body) {
        opened.push({ folder, title, body })
        const number = opened.length === 1 || states.get('https://github.com/perkos-test/cafe/pull/1') === 'OPEN' ? 1 : opened.length
        const url = `https://github.com/perkos-test/cafe/pull/${number}`
        if (!states.has(url)) states.set(url, 'OPEN')
        return { number, url, state: states.get(url) ?? 'OPEN', title } satisfies GitPullRequest
      },
      async view(_folder, ref) {
        const state = states.get(ref)
        const folder = opened[Number(ref.split('/').pop()) - 1]?.folder
        const headRefOid = state === 'MERGED' && folder && existsSync(folder) ? git(folder, 'rev-parse', 'HEAD') : undefined
        return state === undefined ? undefined : { number: Number(ref.split('/').pop()), url: ref, state, title: '', headRefOid, baseRefName: 'main' }
      },
    }
    const prompts: string[] = []
    let write: string | undefined = 'Soup, $8'
    const fake: BotRuntime = {
      id: 'fake',
      worksInFolders: true,
      status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
      async *chat(request) {
        if (request.bot.name === 'Sparky') {
          prompts.push(String(request.messages[0]!.content))
          yield { type: 'text', delta: 'The menu now lists dishes and prices.' }
          return
        }
        if (write !== undefined && request.workspace !== undefined) {
          writeFileSync(join(request.workspace.folder, 'menu.txt'), write)
          writeFileSync(join(request.workspace.folder, '.env.production'), 'ENV_PRIVATE_CONTENT')
          writeFileSync(join(request.workspace.folder, 'package-lock.json'), 'LOCK_PRIVATE_CONTENT')
        }
        if (write === undefined) {
          yield { type: 'text', delta: 'Counted the chairs. No files changed.' }
          return
        }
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
    await ctx.plugin(Work, { builderSpacingMs: 0, github: async () => { throw new Error('Fake GitHub: unexpected call') }, dataDir, pullRequests, mergeCheckMs: 60_000 })
    ctx.effect(() => ctx.runtimes.add(fake))
    const window = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
    try {
      ctx.bots.update(ctx.bots.list().find(bot => bot.name === 'Sparky')!.id, { runtime: 'fake', model: 'm' })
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
      expect(JSON.stringify(diff)).toContain('+Soup, $8')
      // The setup ran, and its notes are not part of the work.
      expect(existsSync(join(worktree, '.perkos', 'setup-done'))).toBe(true)
      expect(JSON.stringify(diff)).not.toContain('.perkos')
      const approved = await ctx.work.approve(menu)
      expect(approved).toMatchObject({ status: 'Review', dispatchState: 'awaiting_merge', pr: 'https://github.com/perkos-test/cafe/pull/1' })
      expect(approved.changeSummary).toBe('The menu now lists dishes and prices.')
      expect(approved.approvedHead).toBe(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim())
      expect(approved.proof?.map(each => each.label)).toEqual(['Tests', 'Pull request #1'])
      // The lead writes the description from the diff, independently of the worker.
      expect(opened[0]).toMatchObject({ folder: worktree, title: 'Write the menu' })
      expect(opened[0]!.body).toBe('The menu now lists dishes and prices.\n\nChecks: Tests passed.')
      const { gitWorkDiffContext } = await import('../src/main/core/git')
      expect(prompts).toEqual([prBodyPrompt('Write the menu', ctx.projects.task(menu)!.prompt, await gitWorkDiffContext(worktree))])
      expect(prompts[0]).toContain('+Soup, $8')
      expect(prompts[0]).toContain('3 files changed')
      expect(prompts[0]).not.toContain('Added menu.txt')
      expect(prompts[0]).not.toContain('ENV_PRIVATE_CONTENT')
      expect(prompts[0]).not.toContain('LOCK_PRIVATE_CONTENT')
      expect(opened[0]!.body).not.toContain("I'll write the menu")
      expect(opened[0]!.body).not.toContain('Added menu.txt with the dishes')
      // The branch is on the origin with one commit by the computer's own git user, without the app's notes.
      const branch = approved.branch ?? ''
      expect(git(origin, 'log', '--format=%s|%an', `main..${branch}`)).toBe('Write the menu|Cafe Owner')
      expect(git(origin, 'show', '--name-only', '--format=', branch)).toBe('.env.production\nmenu.txt\npackage-lock.json')
      expect(existsSync(join(worktree, '.perkos'))).toBe(true)
      // Committed, the branch's changes still show.
      expect(JSON.stringify(await window['tasks.diff']?.(menu))).toContain('+Soup, $8')

      // Sent back and approved again: a new commit on the same branch, the same pull request.
      write = 'Soup, $8\nBread, $4'
      ctx.work.sendBack(menu, 'Add bread.')
      await expect.poll(() => ctx.projects.task(menu)?.dispatchState, { timeout: 20_000 }).toBeUndefined()
      expect(await ctx.work.approve(menu)).toMatchObject({
        pr: 'https://github.com/perkos-test/cafe/pull/1',
        changeSummary: 'The menu now lists dishes and prices.',
      })
      expect(prompts).toHaveLength(1)
      expect(opened).toHaveLength(1)
      expect(git(origin, 'rev-parse', branch)).toBe(git(worktree, 'rev-parse', 'HEAD'))
      expect(git(origin, 'rev-list', '--count', `main..${branch}`)).toBe('2')

      // A merged pull request reaches Done and keeps its checkout through the grace period.
      expect(await ctx.work.checkMerges()).toBe(0)
      states.set('https://github.com/perkos-test/cafe/pull/1', 'MERGED')
      expect(await ctx.work.checkMerges()).toBe(1)
      const merged = ctx.projects.task(menu)
      expect(merged).toMatchObject({ status: 'Done', branch })
      expect(merged?.dispatchState).toBeUndefined()
      expect(merged?.worktree).toBe(worktree)
      expect(merged?.proof?.map(each => each.label)).toEqual(['Tests', 'Pull request #1', 'Merged'])
      expect(existsSync(worktree)).toBe(true)
      expect(git(repo, 'branch', '--list', branch)).toContain(branch)
      expect(await ctx.work.tidy(Date.now() + 24 * 60 * 60_000)).toBe(1)
      expect(existsSync(worktree)).toBe(false)
      expect(git(repo, 'branch', '--list', branch)).toBe('')

      // A pull request closed without merging goes back to the person's review.
      const sign = await run('Paint the sign')
      const brokenDiff = vi.spyOn(gitCore, 'gitWorkDiffContext').mockRejectedValueOnce(new Error('diff failed'))
      await ctx.work.approve(sign)
      expect(brokenDiff).toHaveBeenCalled()
      brokenDiff.mockRestore()
      expect(opened.at(-1)!.body).toBe('The menu now lists dishes and prices.\n\nChecks: Tests passed.')
      expect(prompts.at(-1)).toBe(prBodyPrompt('Paint the sign', ctx.projects.task(sign)!.prompt, ''))
      const signPr = ctx.projects.task(sign)?.pr ?? ''
      states.set(signPr, 'CLOSED')
      await ctx.work.checkMerges()
      expect(ctx.projects.task(sign)).toMatchObject({ status: 'Review', error: expect.stringMatching(/closed without merging/) })
      expect(ctx.projects.task(sign)?.dispatchState).toBeUndefined()

      // The worker opened its own PR: finishing links it, and Approve only pushes.
      discovered = { number: 42, url: 'https://github.com/perkos-test/cafe/pull/42', state: 'OPEN', title: 'Agent PR' }
      const linked = await run('Agent opens a PR')
      expect(ctx.projects.task(linked)?.pr).toBe(discovered.url)
      expect(ctx.projects.task(linked)?.dispatchState).not.toBe('awaiting_merge')
      const opensBefore = opened.length
      const push = vi.spyOn(gitCore, 'gitPush')
      expect((await ctx.work.approve(linked)).pr).toBe(discovered.url)
      expect(opened).toHaveLength(opensBefore)
      expect(push).toHaveBeenCalledTimes(1)
      push.mockRestore()
      discovered = undefined

      // Work that changed no file is Done without a pull request.
      write = undefined
      const chairs = await run('Count the chairs')
      expect(ctx.projects.task(chairs)?.result).toBe('Counted the chairs. No files changed.')
      const before = opened.length
      expect((await ctx.work.approve(chairs)).status).toBe('Done')
      expect(opened.length).toBe(before)

      // A confirmed retry can finish shipping after GitHub failed before the push.
      write = 'Hot coffee'
      const drinks = await run('Add drinks')
      const lookup = vi.spyOn(pullRequests, 'find').mockRejectedValueOnce(new Error('HTTP 401: Bad credentials'))
      const access = vi.spyOn(gitCore, 'githubPullRequestAccess').mockResolvedValue({
        signIn: 'GitHub CLI sign-in works.', certificate: 'The CLI reached GitHub over trusted HTTPS.',
      })
      try {
        await expect(ctx.work.approve(drinks)).rejects.toThrow('Bad credentials')
        const diagnosis = await ctx.work.pullRequestDiagnosis(project.id, drinks)
        expect(diagnosis?.token).toEqual(expect.any(String))
        const by = { kind: 'person' } as const
        await ctx.work.retryPullRequest(drinks, diagnosis!.token!, by)
        const retried = ctx.projects.task(drinks)
        expect(retried).toMatchObject({ status: 'Review', pr: expect.stringContaining('/pull/'), reviewNotice: 'Pull request opened. Review it on GitHub.' })
        expect(retried?.dispatchState).toBeUndefined()
        expect(retried?.approvalBy).toBeUndefined()
        expect(retried?.approvedHead).toBeUndefined()
        expect(retried?.mergeApproval).toBeUndefined()
        expect(opened).toHaveLength(before + 1)
        expect(await ctx.work.checkMerges()).toBe(0)
        await expect(ctx.work.retryPullRequest(drinks, diagnosis!.token!, by)).rejects.toThrow('changed')
      } finally {
        access.mockRestore()
        lookup.mockRestore()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  }, 120_000)

  it('passes the diff and task name to the model call, not the agent result', async () => {
    // Integration test: set up a real git worktree, get the diff context, and assert
    // that pullRequestText receives the task name + diff (not the agent result) in its prompt.
    const repo = join(dir, 'pr-test-repo')
    mkdirSync(repo, { recursive: true })
    git(dir, 'init', '-q', '-b', 'main', repo)
    git(repo, 'config', 'user.name', 'Owner')
    git(repo, 'config', 'user.email', 'owner@example.com')
    writeFileSync(join(repo, 'base.txt'), 'initial')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'Initial')
    // Record the base so gitWorkDiffContext can find the work boundary (simulates a real worktree).
    const baseSha = git(repo, 'rev-parse', 'HEAD')
    const branch = git(repo, 'branch', '--show-current')
    git(repo, 'config', `branch.${branch}.perkos-base`, baseSha)
    // Add a file that simulates what an agent wrote
    writeFileSync(join(repo, 'dish.txt'), 'Pasta, $12')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'Add dish')

    const { gitWorkDiffContext } = await import('../src/main/core/git')
    const diff = await gitWorkDiffContext(repo).catch(() => '')

    const capturedPrompts: string[] = []
    const agentResult = 'Added dish.txt with pasta. This is what the agent returned to the user.'

    const consult = async (prompt: string): Promise<string> => {
      capturedPrompts.push(prompt)
      return 'The dish list was added to the app.'
    }

    const { title, body } = await pullRequestText(
      {
        name: 'Add dishes',
        prompt: 'Add a dish to the menu.',
        proof: [{ status: 'passed', label: 'Tests', at: 1 }],
        // result is intentionally not in Pick<Task, 'name' | 'prompt' | 'proof' | 'pr'>
      },
      { diff, consult }
    )

    // Consult was called exactly once.
    expect(capturedPrompts.length).toBe(1)
    const prPrompt = capturedPrompts[0]!

    // Prompt must contain task name, task prompt, and diff.
    expect(prPrompt).toContain('Add dishes')
    expect(prPrompt).toContain('Add a dish to the menu.')
    expect(prPrompt).toContain('dish.txt')       // diff includes the changed file

    // Prompt must NOT contain the agent result.
    expect(prPrompt).not.toContain(agentResult)
    expect(prPrompt).not.toContain('Added dish.txt with pasta.')

    // Prompt uses bounded diff, not the unbounded raw diff.
    expect(prPrompt.length).toBeLessThan(10_000)

    // Body comes from the consult reply.
    expect(title).toBe('Add dishes')
    expect(body).toBe('The dish list was added to the app.\n\nChecks: Tests passed.')
    expect(body).not.toContain('Added dish.txt with pasta.')
  }, 30_000)
})

it('accepts ordinary capitalization in a second sentence', () => {
  const reply = 'The menu page now lists dishes. Prices show in dollars.'
  expect(cleanPrSentence(reply)).toBe(reply)
})
it('rejects a person at the start of a second sentence', () => {
  expect(cleanPrSentence('The menu page now lists dishes. Julio checked it.')).toBeUndefined()
})
