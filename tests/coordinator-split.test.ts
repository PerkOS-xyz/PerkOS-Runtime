import { roundLimitRethinking } from '../src/shared/review-rounds'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { beyondAnAgent } from '../src/shared/auto-run-check'
import { readTask } from '../src/main/core/board'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Coordinator } from '../src/main/core/coordinator'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import type { BotRuntime } from '../src/main/core/runtime'
import { workContext, reviewPrompt, Work } from '../src/main/core/work'
import * as mergePolicy from '../src/main/core/reviewer-merge'
import { sharedData } from './shared-data'

const machines: Array<{ ctx: Context; dir: string }> = []
let verdict = 'Add the missing test.\nVERDICT: send back'
afterEach(async () => {
  vi.restoreAllMocks()
  for (const { ctx, dir } of machines.splice(0)) { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) }
  verdict = 'Add the missing test.\nVERDICT: send back'
})

async function machine(): Promise<Context> {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-rethink-'))
  vi.spyOn(mergePolicy, 'reviewedTree').mockResolvedValue('review-tree')
  const ctx = new Context()
  machines.push({ ctx, dir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  await ctx.plugin(Work, { dataDir: dir, github: async () => { throw new Error('Fake GitHub: unexpected call') } })
  await ctx.plugin(Roster)
  await ctx.plugin(Coordinator)
  for (const id of ['ollama', 'builtin']) {
    const runtime: BotRuntime = {
      id,
      status: async () => ({ id, label: id, where: 'Test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
      async *chat(request) { yield { type: 'text', delta: request.reviewOnly ? verdict : 'Author result' } },
    }
    ctx.effect(() => ctx.runtimes.add(runtime))
  }
  return ctx
}

function board(ctx: Context, prompt = 'Do the change', acceptance = 'Screenshots at three widths and tests pass') {
  ctx.bots.create({ name: 'Sparky', role: 'coordinator', runtime: 'builtin', model: '', instructions: '' })
  const author = ctx.bots.create({ name: 'Author', role: 'builder', runtime: 'ollama', model: '', instructions: '' })
  ctx.bots.create({ name: 'Reviewer', role: 'reviewer', runtime: 'builtin', model: '', instructions: '' })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project', goal: '' })
  ctx.projects.setReview(project.id, 'reviewer')
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Change', prompt, acceptance, agentId: author.id, ownerNode: ctx.nodes.self().id })
  ctx.projects.record(task.id, { worktree: process.cwd() })
  return { project, task, author }
}

it('writes code-derived files on both split build cards', async () => {
  const ctx = await machine()
  const { project, task } = board(ctx, 'Update Shared. Update other.', 'Caller works. Other works.')
  const { dir } = machines.at(-1)!
  ctx.projects.record(task.id, { worktree: dir })
  writeFileSync(join(dir, 'shared.ts'), 'export type Shared = { value: number }')
  writeFileSync(join(dir, 'caller.ts'), 'import type { Shared } from "./shared"')
  writeFileSync(join(dir, 'caller.test.ts'), 'import "./caller"')
  writeFileSync(join(dir, 'other.ts'), 'export const other = 1')
  const proposal = { action: 'split' as const, note: 'Separate changes.', tasks: [
    { name: 'Shared type', prompt: 'Update Shared.', acceptance: 'Caller works.', files: ['shared.ts'] },
    { name: 'Other change', prompt: 'Update other.', acceptance: 'Other works.', files: ['other.ts'] },
  ] }
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify(proposal))
  const current = ctx.projects.task(task.id)!
  expect(await ctx.coordinator.splitOversized(project, current, 'Too large.', proposal, new AbortController().signal)).toBeDefined()
  const cards = ctx.projects.board(project.id)
  expect(cards.find(card => card.id === task.id)?.files?.toSorted()).toEqual(['caller.test.ts', 'caller.ts', 'shared.ts'])
  expect(cards.find(card => card.id !== task.id)?.files).toEqual(['other.ts'])
})

it.each([[false, false], [true, true]])('creates split parts with only original requirements (proposed additions: %s, omission: %s)', async (withAdditions, withOmission) => {
  const ctx = await machine()
  const proof = 'Run the proof tests.'
  const { project, task } = board(ctx, '1. Update the parser.\n2. Update the caller.',
    'Parser tests pass. Caller tests pass.' + (withOmission ? ' ' + proof : ''))
  const extraWork = 'Reuse the screenshot list.'
  const extraCheck = 'Leave the screenshot list unchanged.'
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({ action: 'split', tasks: [
    { name: 'Parser', prompt: 'Update the parser.', acceptance: 'Parser tests pass.', files: ['package.json'] },
    { name: 'Caller', prompt: 'Update the caller.' + (withAdditions ? ' ' + extraWork : ''),
      acceptance: 'Caller tests pass.' + (withAdditions ? ' ' + extraCheck : ''), files: ['package.json'] },
  ], note: 'Two changes.' }))
  vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  ctx.projects.record(task.id, { status: 'Review' })
  expect(await ctx.coordinator.rethink(task.id, extraWork)).toBe(true)
  expect(ctx.projects.board(project.id)).toEqual([
    expect.objectContaining({ name: 'Parser', prompt: 'Update the parser.', acceptance: 'Parser tests pass.' }),
    expect.objectContaining({ name: 'Caller', prompt: 'Update the caller.', acceptance: 'Caller tests pass.' + (withOmission ? '\n- ' + proof : '') }),
  ])
  const [message] = ctx.coordinator.messages(project.id)
  if (withAdditions) {
    expect(message?.text).toContain(`removed “${extraWork}” because it was not found in the original task`)
    expect(message?.text).toContain(`removed “${extraCheck}” because it was not found in the original task`)
  } else {
    expect(message?.text).not.toContain('removed')
  }
  if (withOmission) expect(message?.text).toContain(`added “${proof}” to “Caller”`)
  else expect(message?.text).not.toContain('Sparky added')
})

it.each([false, true])('inherits the builder only when eligible (excluded: %s)', async excluded => {
  const ctx = await machine()
  const { project, task, author } = board(ctx, 'Update the parser. Update the caller. Update the exporter.', 'Tests pass.')
  if (excluded) ctx.projects.update(project.id, { excludedBuildAgents: [ctx.nodes.self().id + ':' + author.id] })
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({ action: 'split', tasks: [
    { name: 'Parser', prompt: 'Update the parser.', acceptance: 'Tests pass.', files: ['package.json'] },
    { name: 'Caller', prompt: 'Update the caller.', acceptance: 'Tests pass.', files: ['package.json'] },
    { name: 'Exporter', prompt: 'Update the exporter.', acceptance: 'Tests pass.', files: ['package.json'] },
  ], note: 'Three changes.' }))
  vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  ctx.projects.record(task.id, { status: 'Review' })
  expect(await ctx.coordinator.rethink(task.id, 'Too big.')).toBe(true)

  const parts = ctx.projects.board(project.id).filter(each => each.id !== task.id)
  expect(parts).toHaveLength(2)
  for (const part of parts) {
    expect(part.agentId).toBe(excluded ? undefined : author.id)
    expect(part.ownerNode).toBe(task.ownerNode)
  }
  expect(ctx.projects.task(task.id)?.agentId).toBe(author.id)
})

it.each([{ files: ['tests/check.ts'] }, { files: [] }])('folds a third part without code files (%j)', async ({ files }) => {
  const ctx = await machine(); const { project, task } = board(ctx, 'First change. Second change. Run tests and check the layout', 'Works. Checked')
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({ action: 'split', tasks: [
    { name: 'First', prompt: 'First change.', acceptance: 'Works', files: ['package.json'] },
    { name: 'Second', prompt: 'Second change.', acceptance: 'Works.', files: ['package.json'] },
    { name: 'Check', prompt: 'Run tests and check the layout', acceptance: 'Checked', files },
  ], note: 'Smaller changes.' }))
  vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  ctx.projects.record(task.id, { status: 'Review' })
  expect(await ctx.coordinator.rethink(task.id, 'Too big.')).toBe(true)
  expect(ctx.projects.board(project.id)).toHaveLength(2)
  expect(ctx.projects.board(project.id).find(each => each.name === 'Second')?.acceptance)
    .toBe('Works.\n\nAlso check:\nRun tests and check the layout\n- Checked')
})

it.each([true, false])('keeps the task together when first cannot build or only one remains (%s)', async firstMissing => {
  const ctx = await machine(); const { project, task } = board(ctx, 'First change. Run tests', 'Works. Checked')
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({ action: 'split', tasks: [
    { name: 'First', prompt: 'First change.', acceptance: 'Works.', files: firstMissing ? [] : ['package.json'] },
    { name: 'Check', prompt: 'Run tests', acceptance: 'Checked', files: [] },
  ], note: 'Smaller changes.' }))
  ctx.projects.record(task.id, { status: 'Review' })
  // Returning false leaves the caller to deliver the original reviewer note.
  expect(await ctx.coordinator.rethink(task.id, 'Fix the change.')).toBe(false)
  expect(ctx.projects.board(project.id)).toHaveLength(1)
  expect(ctx.projects.task(task.id)?.prompt).toBe(task.prompt)
  expect(ctx.coordinator.messages(project.id)).toEqual([expect.objectContaining({
    ok: true, answer: expect.stringContaining(firstMissing ? 'first part names no file' : 'fewer than two parts'),
  })])
})


it.each(['Run git commit and gh pr create', 'Run gh pr edit', 'Open a pull request', 'Update the PR', 'Create a pull request'])('keeps a split part while removing its Git instruction (%s)', async prompt => {
  const ctx = await machine(); const { project, task } = board(ctx, 'Edit the failing test. Fix the regression introduced in PR #312.', 'Passes. Tests pass.')
  const consult = vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({ action: 'split', tasks: [
    { files: ['package.json'], name: 'Fix test', prompt: 'Edit the failing test.', acceptance: 'Passes.' },
    { files: ['package.json'], name: 'Handle PR #312', prompt: 'Fix the regression introduced in PR #312. ' + prompt, acceptance: 'Tests pass. PR opened.' },
  ], note: 'Fix the test first.' }))
  const back = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  ctx.projects.record(task.id, { status: 'Review' })
  expect(await ctx.coordinator.rethink(task.id, 'Fix the test.')).toBe(true)
  expect(ctx.projects.board(project.id)).toHaveLength(2)
  expect(ctx.projects.task(task.id)).toMatchObject({ name: 'Fix test', prompt: 'Edit the failing test.' })
  expect(ctx.projects.board(project.id).find(each => each.name === 'Handle PR #312')).toMatchObject({
    prompt: 'Fix the regression introduced in PR #312.', acceptance: 'Tests pass.', parents: [task.id],
  })
  expect(ctx.coordinator.messages(project.id)).toContainEqual(expect.objectContaining({
    text: expect.stringContaining('removed the app-managed Git instruction “' + prompt + '”'),
  }))
  expect(back.mock.calls[0]![1]).toContain('Fix the test.')
  expect(consult.mock.calls[0]![0]).toContain('If the task requires any of those Git steps, choose "rewrite" and remove that requirement.')
})

it.each([
  ["Fix the login bug and open a pull request.", "Fix the login bug.", "open a pull request."],
  ["Update the parser and commit the change.", "Update the parser.", "commit the change."],
  ["Done means: npm run typecheck and the whole test suite pass, the change is committed on the task's branch, and the result says what changed", "Done means: npm run typecheck and the whole test suite pass, and the result says what changed", "the change is committed on the task's branch"],
])('keeps the other work in a split clause (%s)', async (prompt, kept, removed) => {
  const ctx = await machine(); const { project, task } = board(ctx, 'Add a regression test.\n' + kept, 'Tests pass')
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({ action: 'split', tasks: [
    { files: ['package.json'], name: 'First part', prompt: 'Add a regression test.', acceptance: 'Tests pass' },
    { files: ['package.json'], name: 'Second part', prompt, acceptance: 'Tests pass' },
  ], note: 'Two parts.' }))
  vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  ctx.projects.record(task.id, { status: 'Review' })
  expect(await ctx.coordinator.rethink(task.id, 'Too big.')).toBe(true)
  expect(ctx.projects.board(project.id).find(each => each.name === 'Second part')?.prompt).toBe(kept)
  expect(ctx.coordinator.messages(project.id)).toContainEqual(expect.objectContaining({
    text: expect.stringContaining('“' + removed + '”'),
  }))
})

it('reports and declines a split that would leave a builder with an empty prompt', async () => {
  const ctx = await machine(); const { project, task } = board(ctx, 'Edit the failing test', 'Tests pass')
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({ action: 'split', tasks: [
    { files: ['package.json'], name: 'Fix test', prompt: 'Edit the failing test', acceptance: 'Tests pass' },
    { files: ['package.json'], name: 'Publish', prompt: 'Open a PR.', acceptance: 'PR opened.' },
  ], note: 'Two parts.' }))
  ctx.projects.record(task.id, { status: 'Review' })
  expect(await ctx.coordinator.rethink(task.id, 'Fix the test.')).toBe(false)
  expect(ctx.projects.board(project.id)).toHaveLength(1)
  expect(ctx.projects.task(task.id)?.prompt).toBe(task.prompt)
  expect(ctx.coordinator.messages(project.id)).toContainEqual(expect.objectContaining({
    text: expect.stringMatching(/empty prompt.*Open a PR\./),
  }))
})

it('lets rethink rewrite away an app-managed Git requirement while keeping checks', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  const consult = vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({
    action: 'rewrite', prompt: 'Do the change', acceptance: 'Tests pass', note: 'The app opens the pull request.',
  }))
  vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  ctx.projects.updateTask(task.id, { acceptance: 'Tests pass and the change is in a pull request' })
  ctx.projects.record(task.id, { status: 'Review' })
  expect(await ctx.coordinator.rethink(task.id, 'Add the missing test.')).toBe(true)
  expect(consult.mock.calls[0]![0]).toContain('choose "rewrite" and remove that requirement')
  expect(ctx.projects.task(task.id)?.acceptance).toBe('Tests pass')
})

it.each(['Second part', 'Add push notifications', 'Add a commit-message field', 'Explain git diff'])('preserves the whole task and keeps valid second part %s with waiter dependencies', async secondName => {
  const ctx = await machine(); const { project, task, author } = board(ctx, 'First change. Second change', 'Tests pass')
  const later = ctx.projects.createTask({ projectId: project.id, name: 'Later', parents: [task.id] })
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({ action: 'split', tasks: [
    { files: ['package.json'], name: 'First part', prompt: 'First change.', acceptance: 'Tests pass' },
    { files: ['package.json'], name: secondName, prompt: 'Second change', acceptance: 'Tests pass' },
  ], note: 'Two changes.' }))
  vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  ctx.projects.record(task.id, { status: 'Review' })
  await ctx.coordinator.rethink(task.id, 'Too big.')
  const first = ctx.projects.task(task.id)!
  expect(first.splitFrom).toEqual({ name: task.name, prompt: task.prompt, acceptance: task.acceptance })
  const second = ctx.projects.board(project.id).find(each => each.name === secondName)!
  expect(second.parents).toEqual([task.id])
  expect(ctx.projects.task(later.id)?.parents).toEqual([task.id, second.id])
  for (const prompt of [workContext({ project, business: 'Business', task: first, agent: author }).map(each => each.text).join('\n'), reviewPrompt(first, 'diff')]) {
    expect(prompt).toContain('Part of:')
    expect(prompt).toContain(task.prompt)
  }
  expect(reviewPrompt(first, 'diff')).toContain('Judge the current part.')
  // The executing reviewer rebuilds the prompt from the queued JSON evidence.
  const evidence = JSON.parse(reviewPrompt(first, 'diff').split('\n\n').find(part => part.startsWith('{'))!)
  expect(reviewPrompt(evidence, evidence.diff)).toContain(`Part of: ${task.name}. The whole task was: ${task.prompt}`)
})

it.each(['git merge', 'git rebase', 'git push', 'git pull', 'git fetch', 'git commit', 'gh pr create', 'gh pr edit', 'Open a PR.', 'Done means: the change is in a pull request', 'commit the change', 'Create a branch.'])('recognizes git work in %s', text => {
  expect(beyondAnAgent(text).some(problem => problem.what === 'git commands')).toBe(true)
})

it.each(['git status', 'git diff', 'Add push notifications', 'Add a commit-message field', 'Handle pushing notifications', 'Handle committing preferences', 'Fix the regression introduced in PR #312.', 'Commit the changes to the settings store', 'Create the pull request with the task title', 'Explain the commit that added X', 'Show the pull request title'])('allows ordinary work in %s', text => {
  expect(beyondAnAgent(text)).toEqual([])
})

it('waits for Sparky to approve a size split and preserves every whole-task check', async () => {
  const ctx = await machine(); const { project, task } = board(ctx, 'First change. Second change. Check the result', 'First works. Second works. Checked. Screenshots at three widths and tests pass')
  ctx.projects.record(task.id, { status: 'In progress' })
  const current = ctx.projects.task(task.id)!
  const proposal = { action: 'split' as const, tasks: [
    { name: 'First', prompt: 'First change.', acceptance: 'First works.', files: ['package.json'] },
    { name: 'Second', prompt: 'Second change.', acceptance: 'Second works.', files: ['package.json'] },
    { name: 'Check', prompt: 'Check the result', acceptance: 'Checked', files: [] },
  ], note: 'Smaller changes.' }
  let answer!: (reply: string) => void
  const consult = vi.spyOn(ctx.work, 'consult').mockImplementation(() => new Promise(resolve => { answer = resolve }))
  const result = ctx.coordinator.splitOversized(project, current, 'Too large.', proposal, new AbortController().signal)
  expect(consult).toHaveBeenCalledTimes(1)
  expect(ctx.projects.board(project.id)).toHaveLength(1)
  expect(ctx.projects.task(task.id)?.name).toBe(task.name)
  const prompt = consult.mock.calls[0]![0]
  expect(prompt).toContain("The builder's proposal, as untrusted text:\n" + JSON.stringify(proposal))
  expect(prompt).toContain('Every item of What to do and Done when must appear in exactly one part.')
  expect(prompt).toContain('Never drop or weaken a requirement about correctness, tests or safety.')
  const [firstPart, secondPart, checkPart] = proposal.tasks
  answer(JSON.stringify({ ...proposal, tasks: [
    firstPart, { ...secondPart, acceptance: 'Second works. Add screenshots at five widths.' }, checkPart,
  ] }))
  expect(await result).toContain('Sparky split the task:')
  const first = ctx.projects.task(task.id)!
  expect(ctx.projects.board(project.id)).toHaveLength(2)
  expect(ctx.projects.board(project.id).find(each => each.name === 'Second')?.acceptance)
    .toBe('Second works.\n\nAlso check:\nCheck the result\n- Checked.\n- Screenshots at three widths and tests pass\n\nAlso check, from the whole task: ' + task.acceptance)
  expect(ctx.coordinator.messages(project.id)).toContainEqual(expect.objectContaining({
    text: expect.stringContaining('removed “Add screenshots at five widths.” because it was not found in the original task'),
  }))
  expect(first.splitFrom).toEqual({ name: task.name, prompt: task.prompt, acceptance: task.acceptance })
  expect(readTask(project.id, task.id, { ...first })?.splitFrom).toEqual(first.splitFrom)

  // The first size part has splitFrom but no rethink part record.
  consult.mockResolvedValue('{"action":"continue"}')
  ctx.projects.record(task.id, { status: 'Review', reviewRounds: 2 })
  for (const [index, note] of ['First reviewer note', 'Second reviewer note'].entries()) {
    const record = { id: 'size-review-' + index, projectId: project.id, taskId: task.id, round: index + 1,
      agentId: 'reviewer', agentName: 'Reviewer', nodeId: ctx.nodes.self().id, nodeName: 'Local',
      source: 'source', prompt: 'Review', createdAt: Date.now() + index, state: 'queued' as const, note: '' }
    ctx.projects.createReview(record)
    ctx.projects.recordReview(record, { state: 'sent back', note, finishedAt: Date.now() + index })
  }
  expect(await ctx.coordinator.rethink(task.id, 'Second reviewer note')).toBe(false)
  expect(consult).toHaveBeenCalledTimes(2)
  const rethinkPrompt = consult.mock.calls[1]![0]
  expect(rethinkPrompt).toContain('Reviewer note 1: First reviewer note')
  expect(rethinkPrompt).toContain('Reviewer note 2: Second reviewer note')
  expect(rethinkPrompt).not.toContain('- "split":')
  expect(rethinkPrompt).not.toContain('"action":"split"')
  expect(await ctx.coordinator.rethink(task.id, 'Second reviewer note')).toBe(false)
  expect(consult).toHaveBeenCalledTimes(2)
})

it.each(['rethink', 'roundLimit'] as const)('includes project size limits in %s split choices', async path => {
  for (const maxLines of [1000, 600, 0]) {
    const ctx = await machine(); const { project, task } = board(ctx)
    ctx.projects.setMergePolicy(project.id, [], maxLines, 200000)
    const consult = vi.spyOn(ctx.work, 'consult').mockResolvedValue('{"action":"continue"}')
    ctx.projects.record(task.id, { status: 'Review', reviewRounds: 3, reviewNotice: roundLimitRethinking(3) })
    if (path === 'rethink') await ctx.coordinator.rethink(task.id, 'Too big.')
    else await ctx.coordinator.roundLimit(task.id)
    const prompt = consult.mock.calls[0]![0]
    if (maxLines === 0) expect(prompt).not.toContain('Each task must fit in')
    else expect(prompt).toContain(`Each task must fit in ${maxLines.toLocaleString('en-US')} changed lines and 200,000 characters of diff, tests included. If a piece of work is larger, make it two or more tasks with an order between them.`)
  }
})
