import { expect, it, vi } from 'vitest'
import type { Project, Task } from '../src/shared/contract'
import { acceptSelectedMerges, readyMerges, type MergeOutcome } from '../src/renderer/src/work/bulk-merges'

const project = { id: 'p', review: 'person', merger: { nodeId: 'studio', agentId: 'a', name: 'Studio' } } as Project
function task(id = 't', patch: Partial<Task> = {}): Task {
  const pr = `https://github.com/a/b/pull/${id}`
  return { id, projectId: 'p', name: id, code: `TASK-${id}`, status: 'Review', dispatchState: 'awaiting_merge',
    pr, approvedHead: 'abc', approvalBy: 'person', mergeApproval: { at: 1 },
    mergeRequest: { id: `r-${id}`, head: 'abc', pr, summary: 'Reviewed change', state: 'ready', reason: '' }, ...patch } as Task
}
function setup(tasks: Task[]) {
  const api = {
    projects: { list: vi.fn(async () => [project]) },
    tasks: { list: vi.fn(async () => tasks), mergeDecision: vi.fn(async (id: string) => {
      const current = tasks.find(task => task.id === id)!
      current.mergeRequest = { ...current.mergeRequest!, state: 'merged' }
      current.status = 'Done'
    }) },
  }
  const outcomes: MergeOutcome[] = []
  const run = (targets = readyMerges(project, tasks), active = () => true) =>
    acceptSelectedMerges(api as unknown as Parameters<typeof acceptSelectedMerges>[0], 'p', targets, active, outcome => outcomes.push(outcome))
  return { api, outcomes, run }
}

it('offers only current reviewed ready heads, excluding manual, active, foreign and invalid requests', () => {
  const base = task()
  const ineligible = [
    task('backlog', { status: 'Backlog' }), task('other', { projectId: 'other' }),
    task('reviewing', { reviewAttempt: 'review' }), task('manual', { reviewNotice: 'Needs a manual merge on GitHub: changes package-lock.json (a sensitive path)' }),
    task('changed', { approvedHead: 'old' }), task('pr', { pr: 'https://github.com/a/b/pull/other' }),
    task('archived', { cycleId: 'p:cycle:0' }),
    ...['blocked', 'merging', 'merged', 'retry'].map(state => task(state, { mergeRequest: { ...base.mergeRequest!, state } })),
  ]
  expect(readyMerges(project, [base, ...ineligible]).map(target => target.taskId)).toEqual(['t'])
})

it('submits only explicitly selected requests once, using the existing desktop merge handler', async () => {
  const tasks = [task('1'), task('2'), task('3')]
  const targets = readyMerges(project, tasks)
  const { api, outcomes, run } = setup(tasks)
  await run([targets[0]!, targets[2]!, targets[0]!])
  expect(api.tasks.mergeDecision.mock.calls).toEqual([['1', 'r-1', true], ['3', 'r-3', true]])
  expect(tasks[1]!.status).toBe('Review')
  expect(outcomes.map(outcome => outcome.state)).toEqual(['merged', 'merged'])
})

it('rejects stale heads, requests and merger settings before issuing any decision', async () => {
  for (const change of ['head', 'request', 'merger', 'cycle']) {
    const tasks = [task()]
    const targets = readyMerges(project, tasks)
    const { api, outcomes, run } = setup(tasks)
    if (change === 'head') { tasks[0]!.approvedHead = 'new'; tasks[0]!.mergeRequest!.head = 'new' }
    if (change === 'request') tasks[0]!.mergeRequest!.id = 'new'
    if (change === 'merger') api.projects.list.mockResolvedValue([{ ...project, merger: { ...project.merger!, nodeId: 'mini' } }])
    if (change === 'cycle') api.projects.list.mockResolvedValue([{ ...project, currentCycleId: 'p:cycle:2' }])
    await run(targets)
    expect(api.tasks.mergeDecision).not.toHaveBeenCalled()
    expect(outcomes[0]).toMatchObject({ state: 'failed', message: expect.stringContaining('changed') })
  }
})

it('reports partial failures individually and does not treat an unchanged request as accepted', async () => {
  const tasks = [task('1'), task('2'), task('3')]
  const { api, outcomes, run } = setup(tasks)
  const normal = api.tasks.mergeDecision.getMockImplementation()!
  api.tasks.mergeDecision.mockImplementation(async id => {
    if (id === '1') throw new Error('Sharing was revoked')
    if (id === '2') return
    await normal(id)
  })
  await run()
  expect(outcomes.map(outcome => outcome.state)).toEqual(['failed', 'failed', 'merged'])
  expect(outcomes[0]!.message).toBe('Sharing was revoked')
  expect(tasks[0]!.status).toBe('Review')
})

it('stops remaining decisions after cancellation and revalidates between requests', async () => {
  const tasks = [task('1'), task('2')]
  let active = true
  const { api, outcomes, run } = setup(tasks)
  const normal = api.tasks.mergeDecision.getMockImplementation()!
  api.tasks.mergeDecision.mockImplementation(async id => { await normal(id); active = false })
  await run(undefined, () => active)
  expect(api.tasks.mergeDecision).toHaveBeenCalledTimes(1)
  expect(outcomes).toHaveLength(1)
  expect(tasks[1]!.status).toBe('Review')
})

it('does not issue a decision when the dialog closes during its state read', async () => {
  const tasks = [task()]
  const { api, run } = setup(tasks)
  let active = true
  api.tasks.list.mockImplementation(async () => { active = false; return tasks })
  await run(undefined, () => active)
  expect(api.tasks.mergeDecision).not.toHaveBeenCalled()
})

it('acknowledges recorded requests without waiting for long-running remote merges or their late timeouts', async () => {
  const tasks = [task('1'), task('2')]
  const { api, outcomes, run } = setup(tasks)
  const rejectLater: Array<(error: Error) => void> = []
  api.tasks.mergeDecision.mockImplementation(id => {
    tasks.find(task => task.id === id)!.mergeRequest!.state = 'merging'
    return new Promise<void>((_resolve, reject) => rejectLater.push(reject))
  })
  await run()
  expect(api.tasks.mergeDecision).toHaveBeenCalledTimes(2)
  expect(outcomes.map(outcome => outcome.state)).toEqual(['accepted', 'accepted'])
  for (const reject of rejectLater) reject(new Error('TimeoutError: the request may still be applied'))
  await Promise.resolve()
  expect(outcomes.map(outcome => outcome.state)).toEqual(['accepted', 'accepted'])
})

it('reports a transport timeout with no recorded acknowledgment as unconfirmed and stops unsent decisions', async () => {
  const { api, outcomes, run } = setup([task('1'), task('2')])
  api.tasks.mergeDecision.mockRejectedValue(new Error('TimeoutError: the request may still be applied'))
  await run()
  expect(api.tasks.mergeDecision).toHaveBeenCalledTimes(1)
  expect(outcomes).toHaveLength(1)
  expect(outcomes[0]).toMatchObject({ state: 'unconfirmed', message: expect.stringContaining('remaining decisions were not sent') })
})

it('bounds acknowledgment polling and never retries an ambiguous request', async () => {
  vi.useFakeTimers()
  try {
    const { api, outcomes, run } = setup([task('1'), task('2')])
    api.tasks.mergeDecision.mockImplementation(() => new Promise(() => {}))
    const running = run()
    await vi.runAllTimersAsync()
    await running
    expect(api.tasks.mergeDecision).toHaveBeenCalledTimes(1)
    expect(outcomes[0]).toMatchObject({ state: 'unconfirmed', message: expect.stringContaining('Still waiting for acknowledgment') })
    expect(api.tasks.list.mock.calls.length).toBeLessThanOrEqual(22)
  } finally { vi.useRealTimers() }
})
