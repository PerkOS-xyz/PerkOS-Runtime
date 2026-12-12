// @vitest-environment jsdom
import { act, createElement } from 'react'
import { webcrypto } from 'node:crypto'
import { createRoot } from 'react-dom/client'
import { APPROVE_EXACT_REVIEW, reviewApprovalRevision, reviewDeliveryRevision, SEND_BACK_REVIEW } from '../src/shared/review'
import { BoardStore } from '../src/renderer/src/work/activity-store'
// @ts-expect-error The Node test tsconfig has no JSX setting. Vitest loads the renderer component.
import { TaskDialog } from '../src/renderer/src/work/Dialogs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, CoordinationMessage, ProjectPlan, Task } from '../src/shared/contract'
import {
  createInboxActionHandler, InboxFollowUpError, messageDecisionRevision, planDecisionRevision,
  taskDecisionRevision, type InboxDecision,
} from '../src/renderer/src/inbox/inboxActions'

const task = { id: 't', projectId: 'p', name: 'Task', status: 'Review', result: 'Ready', updatedAt: 1 } as Task
const plan: ProjectPlan = { id: 'p1', projectId: 'p', state: 'plan_proposed', tasks: [], createdAt: 1, byName: 'Studio' }
const message: CoordinationMessage = {
  id: 'm', kind: 'question', to: 'person', from: 'peer', fromName: 'Peer', ts: 2, text: 'Question',
  action: { kind: 'review-again', label: 'Review again' },
}
const card = {
  id: 'proposal', role: 'assistant', at: 1, content: 'Proposal',
  card: { kind: 'proposal', intro: '', rows: [], available: true },
} satisfies ChatMessage
const turn = { chatId: 'chat', turnId: 'turn', approvals: [{ id: 'approval', state: 'asking' }] }

function setup(atWindow = true) {
  const api = {
    nodes: { self: vi.fn(async () => ({ id: 'local' })), call: vi.fn() },
    tasks: {
      list: vi.fn(async () => [task]), approve: vi.fn(), approveExactReview: vi.fn(), sendBackReview: vi.fn(), update: vi.fn(), mergeDecision: vi.fn(),
    },
    projects: {
      list: vi.fn(async () => [{ id: 'p', merger: { nodeId: 'peer' } }]),
      sparky: { history: vi.fn(async () => [card]), decideProposal: vi.fn() },
    },
    plans: { get: vi.fn(async () => plan), approve: vi.fn() },
    coordination: { get: vi.fn(async () => ({ messages: [message] })), act: vi.fn(), done: vi.fn() },
    chats: { history: vi.fn(async (): Promise<ChatMessage[]> => [card]), live: vi.fn(async () => [turn]), answer: vi.fn() },
    home: { decideProposal: vi.fn() },
    bots: { list: vi.fn(async () => [{ id: 'admin', name: 'Sparky' }]) },
  }
  const initial = new Map<string | undefined, Task[]>()
  const boards = new BoardStore(async (id, nodeId) => ({ type: 'tasks', projectId: id, tasks: initial.get(nodeId) ?? [task] }))
  const setTasks = (tasks: Task[], nodeId?: string) => {
    initial.set(nodeId, tasks)
    const event = { type: 'tasks' as const, projectId: 'p', tasks }
    boards.handle(nodeId === undefined ? event : { type: 'node/event', nodeId, event })
  }
  const refresh = vi.fn()
  const handle = createInboxActionHandler({ boards, api: api as unknown as Parameters<typeof createInboxActionHandler>[0]['api'], refresh, atWindow: () => atWindow })
  const submit = (decision: InboxDecision, input: { feedback?: string; autoRun?: boolean } = {}) => handle(
    { id: 'row', title: 'Decision', since: 1, computer: 'Computer' },
    { id: 'action', label: 'Decide', decision },
    input,
  )
  return { api, refresh, submit, setTasks }
}

const taskAction = (current = task, nodeId = 'local'): Extract<InboxDecision, { kind: 'task' }> => ({
  kind: 'task', choice: 'approve', nodeId, projectId: 'p', taskId: 't', revision: taskDecisionRevision(current),
})
const approval: InboxDecision = {
  kind: 'approval', nodeId: 'local', chatId: 'chat', turnId: 'turn', approvalId: 'approval', allow: true,
}
const planAction: InboxDecision = {
  kind: 'plan', nodeId: 'local', projectId: 'p', planId: 'p1', revision: planDecisionRevision(plan),
}
const proposal: InboxDecision = { kind: 'proposal', nodeId: 'local', chatId: 'admin', proposalId: 'proposal', accept: true }

it.each(['closed', 'deleted'])('lets the person remove a wait for a %s task by hand', async state => {
  const parent: Task = { ...task, name: 'First', id: 'first', code: 'TASK-1', status: 'Review', completion: { kind: 'closed-without-merge' } }
  const waiter: Task = { ...task, name: 'Second', status: 'Backlog', parents: [parent.id],
    ...(state === 'deleted' ? { deletedParents: [{ id: parent.id, name: parent.name, code: parent.code }] } : {}) }
  const update = vi.fn(async () => waiter)
  const onClose = vi.fn()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkos', { tasks: { update } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const press = (label: string) => act(async () => {
    const button = [...host.querySelectorAll('button')].find(each => (each.getAttribute('aria-label') ?? each.textContent) === label)
    expect(button).toBeDefined()
    button!.click()
  })
  try {
    await act(async () => root.render(createElement(TaskDialog, {
      task: waiter, tasks: state === 'closed' ? [parent, waiter] : [waiter], projectId: 'p', crews: [], onClose,
    })))
    await press(state === 'closed' ? 'Stop waiting for First' : 'Remove wait')
    expect(update).not.toHaveBeenCalled()
    await press('Save')
    expect(update).toHaveBeenCalledExactlyOnceWith(waiter.id, expect.objectContaining({ parents: [] }))
    expect(onClose).toHaveBeenCalledOnce()
  } finally {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it.each([false, true])('asks what to do with waiting tasks before deleting (%s)', async free => {
  const remove = vi.fn(async () => {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkos', { tasks: { remove } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const press = (label: string) => act(async () => {
    const button = [...host.querySelectorAll('button')].find(each => each.textContent === label)
    expect(button).toBeDefined()
    button!.click()
  })
  try {
    await act(async () => root.render(createElement(TaskDialog, { task, tasks: [task], projectId: 'p', crews: [], onClose: vi.fn() })))
    await press('Delete task')
    expect(host.textContent).toContain('what should happen to their waits?')
    expect(remove).not.toHaveBeenCalled()
    await press(free ? 'Free waits and delete' : 'Keep existing waits')
    expect(remove).toHaveBeenCalledExactlyOnceWith(task.id, free)
  } finally {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

describe('Inbox decisions', () => {
  beforeEach(() => vi.stubGlobal('crypto', webcrypto))
  afterEach(() => vi.unstubAllGlobals())
  it('dispatches approve, send back with trimmed feedback, and mark done', async () => {
    const { api, refresh, submit, setTasks } = setup()
    await submit(taskAction())
    expect(api.tasks.approveExactReview).toHaveBeenCalledWith('t', await reviewApprovalRevision(task), undefined)
    expect(api.tasks.approve).not.toHaveBeenCalled()
    const back = { ...taskAction(), choice: 'send-back' } as const
    await expect(submit(back, { feedback: '   ' })).rejects.toThrow('Enter feedback')
    expect(api.tasks.sendBackReview).not.toHaveBeenCalled()
    await submit(back, { feedback: '  Fix the layout.  ' })
    expect(api.tasks.sendBackReview).toHaveBeenCalledWith('t', 'Fix the layout.', reviewDeliveryRevision(task))
    const merged = { ...task, reviewNotice: 'Merged by Sparky' }
    setTasks([merged])
    await submit({ ...taskAction(merged), choice: 'done' })
    expect(api.tasks.update).toHaveBeenCalledWith('t', { status: 'Done' })
    expect(refresh).toHaveBeenCalledTimes(3)
  })

  it('uses the owner-aware handler for shared tasks and scoped peer calls for remote-only tasks', async () => {
    const { api, submit, setTasks } = setup()
    const owned = { ...task, ownerNode: 'peer' }
    setTasks([owned])
    setTasks([owned], 'peer')
    await submit(taskAction(owned, 'peer'))
    expect(api.tasks.approveExactReview).toHaveBeenCalledExactlyOnceWith('t', await reviewApprovalRevision(owned), undefined)
    expect(api.tasks.approve).not.toHaveBeenCalled()
    expect(api.nodes.call).not.toHaveBeenCalled()
    expect(api.tasks.list).not.toHaveBeenCalled()
    api.projects.list.mockResolvedValue([])
    api.nodes.call.mockImplementation(async (_node, method) => {
      if (method === 'projects.list') return [{ id: 'p' }]
    })
    await submit({ ...taskAction(owned, 'peer'), choice: 'send-back' }, { feedback: 'Revise' })
    expect(api.nodes.call).toHaveBeenLastCalledWith('peer', SEND_BACK_REVIEW, ['t', 'Revise', reviewDeliveryRevision(owned)])
    expect(api.tasks.sendBackReview).not.toHaveBeenCalled()
  })

  it('asks to update an older owner without falling back to the task-only approval', async () => {
    const { api, submit, setTasks } = setup()
    const owned = { ...task, ownerNode: 'peer' }
    setTasks([owned], 'peer')
    api.projects.list.mockResolvedValue([])
    api.nodes.call.mockImplementation(async (_node, method) => {
      if (method === 'projects.list') return [{ id: 'p' }]
      throw new Error(`Unknown call ${method}.`)
    })
    await expect(submit(taskAction(owned, 'peer'))).rejects.toThrow('Update Runtime on the computer that owns this review')
    expect(api.nodes.call.mock.calls).toEqual([
      ['peer', 'projects.list', []], ['peer', APPROVE_EXACT_REVIEW, ['t', await reviewApprovalRevision(owned)]],
    ])
    expect(api.tasks.approve).not.toHaveBeenCalled()
  })

  it('refreshes when a linked read is denied and does not try the decision through another route', async () => {
    const { api, refresh, submit } = setup()
    api.nodes.call.mockRejectedValueOnce(new Error('Sharing was revoked'))
    await expect(submit({ ...approval, nodeId: 'peer' })).rejects.toThrow('Sharing was revoked')
    expect(api.nodes.call).toHaveBeenCalledExactlyOnceWith('peer', 'chats.live', [])
    expect(api.chats.answer).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('validates the merger and request and enters through the desktop merge handler', async () => {
    const { api, submit, setTasks } = setup()
    const merging = { ...task, dispatchState: 'awaiting_merge', mergeRequest: {
      id: 'merge', state: 'ready', head: 'abc', pr: 'https://github.com/a/b/pull/1', reason: '',
    } } as Task
    setTasks([merging])
    setTasks([merging], 'peer')
    const target: InboxDecision = { ...taskAction(merging, 'peer'), kind: 'merge', requestId: 'merge', accept: true }
    await submit(target)
    await submit({ ...target, accept: false })
    await expect(submit({ ...target, requestId: 'old' })).rejects.toThrow('decision changed')
    await expect(submit({ ...target, nodeId: 'local' })).rejects.toThrow('decision changed')
    expect(api.tasks.mergeDecision.mock.calls).toEqual([['t', 'merge', true], ['t', 'merge', false]])
    expect(api.nodes.call).not.toHaveBeenCalled()
    const browser = setup(false)
    await expect(browser.submit(target)).rejects.toThrow('PerkOS Runtime')
    expect(browser.api.tasks.mergeDecision).not.toHaveBeenCalled()
  })

  it('requires opening Review for a saved delivery instead of approving from an Inbox shortcut', async () => {
    const { api, setTasks, submit } = setup()
    const saved = {
      ...task, attempt: { runId: 'run', attemptId: 'attempt', runNumber: 1 },
      folderDeliveries: [{ runId: 'run', attempt: 1, copiedOn: 'local', omitted: 0,
        files: [{ path: 'result.txt', size: 2, sha256: 'a'.repeat(64), stored: true as const }] }],
    } as Task
    setTasks([saved])
    await expect(submit(taskAction(saved))).rejects.toThrow('Open Review')
    expect(api.tasks.approveExactReview).not.toHaveBeenCalled()
    expect(api.tasks.approve).not.toHaveBeenCalled()
    expect(api.nodes.call).not.toHaveBeenCalled()
  })

  it('takes repository deliveries through Review without approving them from Inbox', async () => {
    const { api, setTasks, submit } = setup()
    const repository = { ...task, branch: 'delivery' }
    setTasks([repository])
    await expect(submit(taskAction(repository))).rejects.toThrow('Open Review')
    expect(api.tasks.approveExactReview).not.toHaveBeenCalled()
    expect(api.tasks.approve).not.toHaveBeenCalled()
  })

  it('approves a sensitive merge only for the current approved head and exact path', async () => {
    const { api, submit, setTasks } = setup()
    const pr = 'https://github.com/a/b/pull/1'
    const merging: Task = { ...task, pr, approvedHead: 'abc', approvalBy: 'person', dispatchState: 'awaiting_merge',
      mergeRequest: { id: 'merge', state: 'blocked', head: 'abc', pr, summary: '',
        reason: 'Needs a manual merge on GitHub: changes src/main/remote.ts (a sensitive path)' } }
    const place = (current: Task) => {
      setTasks([current])
      setTasks([current], 'peer')
    }
    place(merging)
    const target: InboxDecision = { ...taskAction(merging, 'peer'), kind: 'merge', requestId: 'sensitive:merge:src/main/remote.ts', accept: true }
    await submit(target)
    await expect(submit({ ...target, requestId: 'sensitive:merge:src/main/bridge.ts' })).rejects.toThrow('decision changed')
    const moved = { ...merging, approvedHead: 'new-head' }
    place(moved)
    await expect(submit({ ...target, revision: taskDecisionRevision(moved) })).rejects.toThrow('decision changed')
    expect(api.tasks.mergeDecision).toHaveBeenCalledExactlyOnceWith('t', target.requestId, true)
  })

  it('approves only the current plan, defaults auto-run off, and uses the scoped peer for a remote plan', async () => {
    const { api, submit } = setup()
    await submit(planAction)
    expect(api.plans.approve).toHaveBeenCalledExactlyOnceWith('p', 'p1', false)
    api.nodes.call.mockResolvedValueOnce(plan)
    await submit({ ...planAction, nodeId: 'peer' }, { autoRun: true })
    expect(api.nodes.call.mock.calls).toEqual([
      ['peer', 'plans.get', ['p']], ['peer', 'plans.approve', ['p', 'p1', true]],
    ])
    api.plans.get.mockResolvedValue({ ...plan, createdAt: 8 })
    await expect(submit(planAction)).rejects.toThrow('decision changed')
    expect(api.plans.approve).toHaveBeenCalledOnce()
  })

  it('sends the offered coordinator action or acknowledges the message on its source', async () => {
    const { api, submit } = setup()
    const decision: InboxDecision = { kind: 'coordination', nodeId: 'local', projectId: 'p', messageId: 'm',
      choice: 'act', revision: messageDecisionRevision(message) }
    await submit(decision)
    expect(api.coordination.act).toHaveBeenCalledExactlyOnceWith('p', 'm')
    api.nodes.call.mockResolvedValueOnce({ messages: [message] })
    await submit({ ...decision, nodeId: 'peer', choice: 'done' })
    expect(api.nodes.call.mock.calls).toEqual([
      ['peer', 'coordination.get', ['p']], ['peer', 'coordination.done', ['p', 'm']],
    ])
    api.coordination.get.mockResolvedValue({ messages: [{ ...message, ok: true }] })
    await expect(submit(decision)).rejects.toThrow('decision changed')
  })

  it('allows or refuses the approval only in its current turn and conversation on the source node', async () => {
    const { api, submit } = setup()
    await submit(approval)
    expect(api.chats.answer).toHaveBeenCalledExactlyOnceWith('approval', true)
    api.nodes.call.mockResolvedValueOnce([turn])
    await submit({ ...approval, nodeId: 'peer', allow: false })
    expect(api.nodes.call.mock.calls).toEqual([
      ['peer', 'chats.live', []], ['peer', 'chats.answer', ['approval', false]],
    ])
    for (const changed of [{ chatId: 'old' }, { turnId: 'old' }, { approvalId: 'old' }]) {
      await expect(submit({ ...approval, ...changed })).rejects.toThrow('decision changed')
    }
    api.chats.live.mockResolvedValue([{ ...turn, approvals: [{ id: 'approval', state: 'withdrawn' }] }])
    await expect(submit(approval)).rejects.toThrow('decision changed')
    expect(api.chats.answer).toHaveBeenCalledOnce()
  })

  it('dispatches current Home and project proposals only from their desktop', async () => {
    const { api, submit } = setup()
    await submit(proposal)
    expect(api.home.decideProposal).toHaveBeenCalledExactlyOnceWith('proposal', true, 'button')
    await submit({ ...proposal, projectId: 'p', chatId: 'sparky-p', accept: false })
    expect(api.projects.sparky.decideProposal).toHaveBeenCalledExactlyOnceWith('p', 'proposal', false, 'button')
    await expect(submit({ ...proposal, nodeId: 'peer' })).rejects.toThrow('source computer')
    expect(api.nodes.call).not.toHaveBeenCalled()
    await expect(setup(false).submit(proposal)).rejects.toThrow('PerkOS Runtime')
    api.chats.history.mockResolvedValue([{ ...card, card: { ...card.card, available: false } }])
    await expect(submit(proposal)).rejects.toThrow('decision changed')
    expect(api.home.decideProposal).toHaveBeenCalledOnce()
  })

  it('cancels the displayed proposal after a newer proposal has been cancelled', async () => {
    const { api, submit } = setup()
    const newer = { ...card, id: 'newer', at: 2 }
    const unavailable = { ...card, id: 'unavailable', at: 3, card: { ...card.card, available: false } }
    api.chats.history.mockResolvedValue([
      card, newer, unavailable, { id: 'result-newer', role: 'assistant', at: 4, content: 'Cancelled' },
    ])

    const cancel = { ...proposal, accept: false }
    await submit(cancel)
    await expect(submit({ ...cancel, proposalId: newer.id })).rejects.toThrow('decision changed')
    await expect(submit({ ...cancel, proposalId: unavailable.id })).rejects.toThrow('decision changed')
    expect(api.home.decideProposal).toHaveBeenCalledExactlyOnceWith(card.id, false, 'button')
  })

  it('refreshes after a lost task response and rejects retrying the old review', async () => {
    const { api, refresh, submit, setTasks } = setup()
    api.tasks.approveExactReview.mockImplementationOnce(async () => {
      setTasks([{ ...task, status: 'Done' }])
      throw new Error('Connection closed')
    })
    await expect(submit(taskAction())).rejects.toThrow('Connection closed')
    expect(refresh).toHaveBeenCalledOnce()
    await expect(submit(taskAction())).rejects.toThrow('decision changed')
    expect(api.tasks.approveExactReview).toHaveBeenCalledOnce()
  })

  it('refreshes and retries only open matching reminders after an ambiguous settlement response', async () => {
    const { api, refresh, submit } = setup()
    const reminder = { ...message, taskId: 't' }
    const other = { ...message, id: 'other', taskId: 't' }
    const last = { ...reminder, id: 'last' }
    api.coordination.get.mockResolvedValue({ messages: [reminder, other, last] })
    api.coordination.done.mockImplementationOnce(async () => {
      api.coordination.get.mockResolvedValue({ messages: [{ ...reminder, ok: true }, other, last] })
      throw new Error('Response lost')
    })
    const error: unknown = await submit({ ...taskAction(), reminders: [reminder, last] }).catch(error => error)
    expect.assert(error instanceof InboxFollowUpError)
    expect(refresh).toHaveBeenCalledOnce()
    await error.retry()
    expect(api.tasks.approveExactReview).toHaveBeenCalledOnce()
    expect(api.coordination.done.mock.calls).toEqual([['p', 'm'], ['p', 'last']])
    expect(refresh).toHaveBeenCalledTimes(2)
  })
})
