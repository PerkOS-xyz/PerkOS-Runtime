import { expect, it, vi } from 'vitest'
import { Work } from '../src/main/core/work'

function fixture() {
  const request = { id: 'request', head: 'sha-on-card', pr: 'https://github.com/a/b/pull/81', summary: 'Adds a feature. Updates its view.', state: 'ready', reason: '' }
  const task = { id: 'task', projectId: 'project', dispatchState: 'awaiting_merge', pr: request.pr, pushRepo: 'a/b', approvedHead: 'sha-on-card', branch: 'task', mergeRequest: request }
  const project = { id: 'project', merger: { nodeId: 'studio', agentId: 'codex', name: 'Codex on Mac Studio' } }
  const recordMerge = vi.fn((_task, value) => { task.mergeRequest = value })
  const github = vi.fn(async (args: string[]) => {
    if (args[1]?.endsWith('/pulls/81')) return JSON.stringify({ title: 'Add feature', body: 'PR body', head: { sha: 'sha-on-card', ref: 'task', repo: { full_name: 'a/b' } }, base: { ref: 'main', repo: { full_name: 'a/b' } }, state: 'open', mergeable: true, additions: 1, deletions: 0 })
    if (args[1]?.includes('/files?')) return JSON.stringify([{ filename: 'feature', patch: '+feature' }])
    if (args[1]?.includes('/check-runs')) return JSON.stringify({ check_runs: [] })
    return JSON.stringify({ default_branch: 'main' })
  })
  const work = Object.assign(Object.create(Work.prototype), { ctx: { emit: vi.fn(), get: () => undefined, bots: { get: () => ({ id: 'codex', runtime: 'builtin' }) }, projects: { task: () => task, project: () => project, recordMerge }, nodes: { self: () => ({ id: 'studio' }) } }, mergeBusy: new Set(), mergeCheckStops: new Map(), github, reviewAnswer: vi.fn(async () => 'Adds a feature. Updates its view.') })
  return { work, task, project, github, recordMerge }
}
it('Not now consumes the card and leaves the task waiting', async () => {
  const { work, task, github } = fixture()
  await work.mergeDecision('task', 'request', false)
  expect(task.mergeRequest.state).toBe('dismissed')
  expect(work.ctx.emit).toHaveBeenCalledWith('work/finished')
  expect(task.dispatchState).toBe('awaiting_merge')
  await work.mergeDecision('task', 'request', true)
  expect(github).not.toHaveBeenCalled()
})
it('a stale request id and chat text cannot authorize a merge', async () => {
  const { work, github, recordMerge } = fixture()
  await work.mergeDecision('task', 'merge', true)
  expect(github).not.toHaveBeenCalled()
  expect(recordMerge).not.toHaveBeenCalled()
})
it('preparation captures the PR head and never merges', async () => {
  const { work, task, github } = fixture()
  delete (task as { mergeRequest?: unknown }).mergeRequest
  await work.prepareMerge({ id: 'project' }, task)
  expect(github).not.toHaveBeenCalled()
  const project = { id: 'project', merger: { nodeId: 'studio', agentId: 'codex', name: 'Codex on Mac Studio' } }
  await work.prepareMerge(project, task)
  expect(task.mergeRequest.head).toBe('sha-on-card')
  expect(task.mergeRequest.state).toBe('ready')
  expect(github.mock.calls.every(([args]) => !args.includes('PUT'))).toBe(true)
})
it('a changed PR expires the existing approval', async () => {
  const { work, task, project } = fixture()
  task.mergeRequest.head = 'previous-head'
  await work.prepareMerge(project, task)
  expect(task.mergeRequest.state).toBe('blocked')
  expect(task.mergeRequest.reason).toBe('The pull request changed after you looked at it')
})
it('repeated acceptance consumes the request once', async () => {
  const { work, recordMerge } = fixture()
  await Promise.all([work.mergeDecision('task', 'request', true), work.mergeDecision('task', 'request', true)])
  expect(recordMerge.mock.calls.filter(([, value]) => value.state === 'merging')).toHaveLength(1)
})

it('a card blocked by checks recovers without a new commit', async () => {
  const { work, task, project, github } = fixture()
  delete (task as { mergeRequest?: unknown }).mergeRequest
  const normal = github.getMockImplementation()!
  let pending = true
  github.mockImplementation(async args => {
    const value = JSON.parse(await normal(args))
    if (pending && args[1]?.includes('/check-runs')) value.check_runs = [{ name: 'Tests', conclusion: null }]
    return JSON.stringify(value)
  })
  await work.prepareMerge(project, task)
  expect(task.mergeRequest.state).toBe('blocked')
  const id = task.mergeRequest.id
  pending = false
  await work.prepareMerge(project, task)
  expect(task.mergeRequest).toMatchObject({ id, head: 'sha-on-card', state: 'ready' })
})
it('a push after Approve blocks the card on every pass', async () => {
  const { work, task, project } = fixture()
  task.approvedHead = 'person-reviewed-head'
  for (let pass = 0; pass < 2; pass++) {
    await work.prepareMerge(project, task)
    expect(task.mergeRequest.state).toBe('blocked')
    expect(task.mergeRequest.reason).toBe('The pull request changed after you approved it. Review it again.')
  }
})

it('rechecks a host-refused card on the next pass', async () => {
  const { work, task, project } = fixture()
  task.mergeRequest.state = 'blocked'
  task.mergeRequest.reason = 'Unsupported host GitHub operation.'
  await work.prepareMerge(project, task)
  expect(task.mergeRequest).toMatchObject({ id: 'request', state: 'ready', reason: '' })
})

it('rechecks a legacy ownership refusal once on the same approved head', async () => {
  const { work, task, project, recordMerge } = fixture()
  task.mergeRequest.state = 'blocked'
  task.mergeRequest.reason = 'Other computer does this task, so only it records the work.'
  await work.prepareMerge(project, task)
  expect(task.mergeRequest).toMatchObject({ id: 'request', state: 'ready', reason: '' })
  await work.prepareMerge(project, task)
  expect(recordMerge).toHaveBeenCalledOnce()
})

it('an unsupported summary runtime heals a summary-only block without a model call', async () => {
  const { work, task, project } = fixture()
  work.ctx.bots.get = () => ({ id: 'codex', runtime: 'hermes' })
  task.mergeRequest.state = 'blocked'
  task.mergeRequest.reason = 'hermes cannot guarantee a review without commands or writes.'
  await work.prepareMerge(project, task)
  expect(task.mergeRequest).toMatchObject({ id: 'request', state: 'ready', reason: '', summary: 'Add feature · 1 files, +1/-0' })
  expect(work.reviewAnswer).not.toHaveBeenCalled()
})
it('a summary timeout still offers Merge with the PR fallback', async () => {
  vi.useFakeTimers()
  try {
    const { work, task, project } = fixture()
    task.mergeRequest.state = 'retry'
    work.reviewAnswer = Work.prototype.reviewAnswer
    const pick = vi.fn(() => new Promise(() => {}))
    work.ctx.chats = { pick }
    const preparation = work.prepareMerge(project, task)
    await vi.advanceTimersByTimeAsync(120_000)
    await preparation
    expect(pick).toHaveBeenCalledOnce()
    expect(task.mergeRequest).toMatchObject({ id: 'request', state: 'ready', reason: '', summary: 'Add feature · 1 files, +1/-0' })
  } finally { vi.useRealTimers() }
})
it('a failed summary still offers Merge', async () => {
  const { work, task, project } = fixture()
  task.mergeRequest.state = 'retry'
  work.reviewAnswer.mockRejectedValue(new Error('Runtime unavailable'))
  await work.prepareMerge(project, task)
  expect(task.mergeRequest).toMatchObject({ state: 'ready', reason: '', summary: 'Add feature · 1 files, +1/-0' })
})
it.each(['sensitive path', 'failed checks'])('%s still blocks before requesting a summary', async gate => {
  const { work, task, project, github } = fixture()
  task.mergeRequest.state = 'retry'
  const normal = github.getMockImplementation()!
  github.mockImplementation(async args => {
    if (gate === 'sensitive path' && args[1]?.includes('/files?')) return JSON.stringify([{ filename: 'package.json', patch: '+feature' }])
    if (gate === 'failed checks' && args[1]?.includes('/check-runs')) return JSON.stringify({ check_runs: [{ name: 'Tests', conclusion: 'failure' }] })
    return normal(args)
  })
  await work.prepareMerge(project, task)
  expect(task.mergeRequest.state).toBe('blocked')
  expect(task.mergeRequest.reason).toMatch(gate === 'sensitive path' ? /Needs a manual merge on GitHub: changes/ : /Tests/)
  expect(work.reviewAnswer).not.toHaveBeenCalled()
})

it.each(['ready', 'blocked', 'dismissed'])('recognizes an externally merged PR with an existing %s card', async state => {
  const { work, task, project, github } = fixture()
  task.mergeRequest.state = state
  const normal = github.getMockImplementation()!
  github.mockImplementation(async args => {
    const value = JSON.parse(await normal(args))
    if (args[1]?.endsWith('/pulls/81')) Object.assign(value, { state: 'closed', merged: true })
    return JSON.stringify(value)
  })
  await work.prepareMerge(project, task)
  expect(task.mergeRequest).toMatchObject({ state: 'merged', reason: '' })
  expect(work.reviewAnswer).not.toHaveBeenCalled()
})
it('offers a large character diff within the person line limit', async () => {
  const { work, task, project, github } = fixture()
  task.mergeRequest.state = 'retry'
  const normal = github.getMockImplementation()!
  github.mockImplementation(async args => args[1]?.includes('/files?')
    ? JSON.stringify([{ filename: 'feature', patch: '+' + 'A feature '.repeat(4_000) }]) : normal(args))
  await work.prepareMerge(project, task)
  expect(task.mergeRequest.state).toBe('ready')
})

it('blocks a card over the person line limit', async () => {
  const { work, task, project, github } = fixture()
  task.mergeRequest.state = 'retry'
  const normal = github.getMockImplementation()!
  github.mockImplementation(async args => {
    const value = JSON.parse(await normal(args))
    if (args[1]?.endsWith('/pulls/81')) Object.assign(value, { additions: 600, deletions: 1 })
    return JSON.stringify(value)
  })
  await work.prepareMerge(project, task)
  expect(task.mergeRequest).toMatchObject({ state: 'blocked', reason: 'Needs a manual merge on GitHub: 601 changed lines, over the 600-line limit' })
})

it('does not start another automatic merge after the setting is turned off', async () => {
  const { work, task, project } = fixture()
  const snapshot = { ...project, mergeAfterApproval: true }
  work.ctx.projects.list = () => [snapshot]
  work.ctx.projects.board = () => [task]
  work.ctx.projects.owns = () => false
  work.prepareMerge = vi.fn(async () => {})
  work.acceptMerge = vi.fn()
  // The loop's project snapshot still says on; the shared setting now says off.
  await work.lookAtMerges()
  expect(work.acceptMerge).not.toHaveBeenCalled()
})

it('still prepares the merge of a task another computer owns, on the computer that merges', async () => {
  const { work, task, project } = fixture()
  work.ctx.projects.list = () => [project]
  work.ctx.projects.board = () => [task]
  work.ctx.projects.owns = () => false
  work.prepareMerge = vi.fn(async () => {})
  work.acceptMerge = vi.fn()
  await work.lookAtMerges()
  expect(work.prepareMerge).toHaveBeenCalledWith(project, task)
})

it('reviewer approval cannot use automatic acceptance intended for the person', async () => {
  const { work, task, project, recordMerge } = fixture()
  Object.assign(project, { mergeAfterApproval: true })
  Object.assign(task, { approvalBy: 'reviewer' })
  await work.acceptMerge(task.id, task.mergeRequest.id, true, true)
  expect(recordMerge).not.toHaveBeenCalled()
})

it('tells the journal who decided a merge: the person who pressed, or the app when it merges on its own', async () => {
  const { work, task, project, recordMerge } = fixture()
  // The third argument of each record is who set that step going.
  const who = (state: string): unknown => (recordMerge.mock.calls as unknown[][]).find(each => (each[1] as { state: string }).state === state)?.[2]
  await work.mergeDecision('task', 'request', false, { kind: 'person' })
  expect(who('dismissed')).toEqual({ kind: 'person' })
  // Asked again from a linked computer's window: the card is prepared again by the app itself.
  await work.mergeDecision('task', 'request', false, { kind: 'computer', nodeId: 'laptop' })
  expect(who('retry')).toEqual({ kind: 'computer', nodeId: 'laptop' })
  expect(who('ready')).toEqual({ kind: 'sparky' })
  // Merging after the person's approval, with nobody pressing Merge.
  Object.assign(project, { mergeAfterApproval: true })
  Object.assign(task, { approvalBy: 'person' })
  await work.acceptMerge(task.id, task.mergeRequest.id, true, true)
  expect(who('merging')).toEqual({ kind: 'sparky' })
})

it('accepts a sensitive path only with its current card action from a person', async () => {
  const { work, task, recordMerge } = fixture()
  task.mergeRequest = { ...task.mergeRequest, state: 'blocked', reason: 'Needs a manual merge on GitHub: changes package.json (a sensitive path)' }
  const prepare = vi.spyOn(work, 'prepareMerge').mockResolvedValue(undefined)
  const action = 'sensitive:request:package.json'
  await work.mergeDecision('task', 'request', true, { kind: 'person' })
  await work.mergeDecision('task', action, true, { kind: 'sparky' })
  await work.mergeDecision('task', 'sensitive:request:perkos.json', true, { kind: 'person' })
  expect(recordMerge).not.toHaveBeenCalled()
  await work.mergeDecision('task', action, true, { kind: 'person' })
  expect(recordMerge).toHaveBeenCalledExactlyOnceWith(task, expect.objectContaining({
    id: 'request', head: 'sha-on-card', sensitiveApprovals: ['package.json'], state: 'retry',
  }), { kind: 'person' })
  expect(prepare).toHaveBeenCalledOnce()
})

it('requires fresh scoped workflow approval when the reviewed head changes', async () => {
  const { work, task, project, github, recordMerge } = fixture()
  const path = '.github/workflows/check.yml'
  const normal = github.getMockImplementation()!
  let head = task.approvedHead
  github.mockImplementation(async args => {
    if (args[1]?.includes('/files?')) return JSON.stringify([{ filename: path, patch: '+on: pull_request\n+permissions: read-all' }])
    const value = JSON.parse(await normal(args))
    if (args[1]?.endsWith('/pulls/81')) value.head.sha = head
    return JSON.stringify(value)
  })
  task.mergeRequest.state = 'retry'
  await work.prepareMerge(project, task)
  const reason = 'Needs a manual merge on GitHub: changes ' + path + ' (a sensitive path)'
  expect(task.mergeRequest).toMatchObject({ state: 'blocked', reason })
  const action = 'sensitive:' + task.mergeRequest.id + ':' + path
  await work.mergeDecision('task', action, true, { kind: 'person' })
  expect(recordMerge.mock.calls.some(([, value]) => value.state === 'ready' && value.head === head
    && value.sensitiveApprovals?.includes(path))).toBe(true)

  head = 'newly-reviewed-head'
  task.approvedHead = head
  await work.prepareMerge(project, task)
  expect(task.mergeRequest).toMatchObject({ head, state: 'blocked', reason, sensitiveApprovals: [] })
  await work.mergeDecision('task', action, true, { kind: 'person' })
  expect(task.mergeRequest).toMatchObject({ head, state: 'blocked', reason, sensitiveApprovals: [] })
})
