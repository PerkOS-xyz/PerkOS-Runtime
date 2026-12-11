// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { TaskDialog } from '../src/renderer/src/work/Dialogs'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'
import { reviewDeliveryRevision } from '../src/shared/review'

let root
afterEach(() => { act(() => root?.unmount()); vi.unstubAllGlobals() })

it.each(['In progress', 'Done'])('saves a new task with a %s wait and starts only when Done', async status => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const create = vi.fn(async fields => ({ ...fields, id: 'child' }))
  const start = vi.fn(async () => {})
  window.perkos = { tasks: { create, start } }
  const parent = { id: 'parent', code: 'TASK-37', name: 'First', projectId: 'project', status }
  const crews = [{ nodeId: 'here', name: 'Here', short: 'Here', local: true, offline: false, agents: [] }]
  const node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(<TaskDialog tasks={[parent]} projectId="project" crews={crews} onClose={() => {}} />))
  const input = node.querySelector('input')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'After')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const wait = node.querySelector('#task-parents')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(wait, 'TASK-37')
    wait.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => wait.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
  const select = [...node.querySelectorAll('select')].find(each => [...each.options].some(option => option.value === 'here|'))
  await act(async () => {
    select.value = 'here|'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const label = status === 'Done' ? 'Have Sparky pick and start' : 'Add, start when TASK-37 is Done'
  const button = [...node.querySelectorAll('button')].find(each => each.textContent === label)
  expect(button).toBeDefined()
  await act(async () => button.click())
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: 'After', status: 'Backlog', parents: ['parent'] }), expect.any(String))
  expect(start).toHaveBeenCalledTimes(status === 'Done' ? 1 : 0)
})


const board = [4, 40, 41, 42, 45].map(n => ({ id: String(n), code: 'TASK-' + n, name: 'Title ' + n, projectId: 'project', status: 'Backlog' }))
async function mount(task, tasks = board, crews = []) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const create = vi.fn(async fields => ({ ...fields, id: 'new' }))
  const update = vi.fn(async (id, fields) => ({ id, ...fields }))
  const onClose = vi.fn()
  window.perkos = { tasks: { create, update } }
  const node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(<TaskDialog task={task} tasks={tasks} projectId="project" crews={crews} onClose={onClose} />))
  return { node, create, update, onClose }
}

it('reuses the request ID when a task creation response is lost', async () => {
  const { node, create, onClose } = await mount()
  create.mockRejectedValueOnce(new Error('Connection lost'))
  await type(node, '#task-name', 'Retryable task')
  await submit(node)
  expect(node.textContent).toContain('Connection lost')
  expect(onClose).not.toHaveBeenCalled()
  await submit(node)
  expect(create).toHaveBeenCalledTimes(2)
  expect(create.mock.calls[0]).toEqual(create.mock.calls[1])
  expect(create.mock.calls[1][1]).toMatch(/^[a-f0-9]{32}$/)
  expect(onClose).toHaveBeenCalledOnce()
})

it('keeps the delivery selected when the send-back note opened', async () => {
  const first = { ...board[0], status: 'Review', result: 'First delivery', ownerNode: 'studio',
    reviewTree: 'first', attempt: { runId: 'one', runNumber: 1 } }
  const { node, onClose } = await mount(first, [first])
  window.perkos.tasks.sendBackReview = vi.fn(async () => { throw new Error('This delivery changed.') })
  const button = text => [...node.querySelectorAll('button')].find(each => each.textContent === text)
  await act(async () => button('Send back').click())
  const note = node.querySelector('#review-note')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(note, 'Fix the labels')
    note.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const second = { ...first, result: 'Second delivery', reviewTree: 'second', attempt: { runId: 'two', runNumber: 2 } }
  await act(async () => root.render(<TaskDialog task={second} tasks={[second]} projectId="project" crews={[]} onClose={onClose} />))
  expect(node.querySelector('.review-note .hint').textContent).toBe('Attempt 1')
  await act(async () => button('Send back to the agent').click())
  expect(window.perkos.tasks.sendBackReview).toHaveBeenCalledExactlyOnceWith(first.id, 'Fix the labels', reviewDeliveryRevision(first))
  expect(node.textContent).toContain('This delivery changed.')
  expect(onClose).not.toHaveBeenCalled()
})

it('offers and records a decision for a Desk handoff on this task attempt', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const task = { ...board[0], status: 'Review', ownerNode: 'here', attempt: { runId: 'build-run', runNumber: 2 } }
  const from = { id: 'builder', name: 'Builder', agentId: 'source', agentName: 'Source agent', role: 'builder' }
  const to = { id: 'second-builder', name: 'Second builder', agentId: 'target', agentName: 'Target agent', role: 'builder' }
  const handoffs = []
  const deskHandoffs = vi.fn(async () => ({ attempt: task.attempt, senders: [from], recipients: [to], handoffs: [...handoffs] }))
  const offerDeskHandoff = vi.fn(async (projectId, taskId, draft) => handoffs.push({
    ...draft, projectId, taskId, runNumber: 2, from, to, state: 'pending', expiresAt: Date.now() + 3600_000,
  }))
  const decideDeskHandoff = vi.fn(async (_projectId, _taskId, _requestId, decision) => {
    handoffs[0].state = decision
    handoffs[0].followUp = { state: 'ready' }
  })
  const createDeskHandoffFollowUp = vi.fn(async () => {
    handoffs[0].followUp = { state: 'created', taskId: 'follow-up', taskCode: 'TASK-77', recipientStatus: 'waiting' }
    throw new Error('Lost response')
  })
  const update = vi.fn()
  window.perkos = { tasks: { deskHandoffs, offerDeskHandoff, decideDeskHandoff, createDeskHandoffFollowUp, update } }
  const node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(<TaskDialog task={task} tasks={[task]} projectId={task.projectId} crews={[]} onClose={() => {}} />))
  const handoff = node.querySelector('[aria-label="Desk handoffs"]')
  const button = text => [...handoff.querySelectorAll('button')].find(each => each.textContent === text)
  expect(handoff.textContent).toContain('Offer a handoff for attempt 2')
  expect(button('Offer handoff').disabled).toBe(true)
  const recipient = handoff.querySelectorAll('select')[1]
  const [brief, acceptance] = handoff.querySelectorAll('textarea')
  await act(async () => {
    recipient.value = to.id
    recipient.dispatchEvent(new Event('change', { bubbles: true }))
    const type = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    for (const [input, value] of [[brief, 'Check the booking findings'], [acceptance, 'Explain duplicate bookings']]) {
      type.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })
  await act(async () => button('Offer handoff').click())
  expect(offerDeskHandoff).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, expect.objectContaining({
    fromSeat: from.id, toSeat: to.id, runId: task.attempt.runId, brief: 'Check the booking findings', acceptance: 'Explain duplicate bookings',
  }))
  const requestId = offerDeskHandoff.mock.calls[0][2].requestId
  expect(handoff.textContent).toContain('Attempt 2 · Pending')
  await act(async () => button('Accept').click())
  expect(decideDeskHandoff).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, requestId, 'accepted')
  expect(handoff.textContent).toContain('Attempt 2 · Accepted')
  await act(async () => button('Create follow-up in Backlog').click())
  expect(createDeskHandoffFollowUp).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, requestId)
  expect(handoff.textContent).toContain('Follow-up task TASK-77')
  expect(handoff.textContent).not.toContain('Lost response')
  expect(button('Create follow-up in Backlog')).toBeUndefined()
  expect(handoff.textContent).toContain('Waiting for Target agent to respond.')
  handoffs[0].followUp.recipientStatus = undefined
  handoffs[0].recipientReceipt = { decision: 'acknowledged', at: Date.now() }
  await act(async () => button('Refresh handoffs').click())
  expect(handoff.textContent).toContain('Target agent acknowledged this handoff')
  expect(update).not.toHaveBeenCalled()

  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(brief, 'Draft for this attempt')
    brief.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const next = { ...task, attempt: { runId: 'new-run', runNumber: 3 } }
  deskHandoffs.mockResolvedValue({ attempt: next.attempt, senders: [from], recipients: [to], handoffs })
  await act(async () => root.render(<TaskDialog task={next} tasks={[next]} projectId={next.projectId} crews={[]} onClose={() => {}} />))
  const nextHandoff = node.querySelector('[aria-label="Desk handoffs"]')
  expect(nextHandoff.textContent).toContain('Offer a handoff for attempt 3')
  expect(nextHandoff.querySelector('textarea').value).toBe('')
})

it('asks the internal Desk recipient in chat from its held follow-up', async () => {
  const task = { ...board[0], status: 'Review', ownerNode: 'here', attempt: { runId: 'build-run', runNumber: 2 } }
  const handoff = { requestId: 'request', runNumber: 2, state: 'accepted', expiresAt: Date.now() + 120_000,
    from: { name: 'Builder' }, to: { name: 'Second builder', agentName: 'Target agent' },
    followUp: { state: 'created', taskId: 'follow-up', taskCode: 'TASK-77', recipientStatus: 'waiting', canAskRecipient: true } }
  const deskHandoffs = vi.fn(async () => ({ handoffs: [handoff], senders: [], recipients: [] }))
  const askDeskHandoffRecipient = vi.fn(async () => {
    handoff.recipientReceipt = { decision: 'declined', at: Date.now() }
    handoff.followUp.recipientStatus = undefined
  })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { tasks: { deskHandoffs, askDeskHandoffRecipient } }
  const node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(<TaskDialog task={task} tasks={[task]} projectId={task.projectId} crews={[]} onClose={() => {}} />))
  const button = [...node.querySelectorAll('button')].find(each => each.textContent === 'Ask recipient in chat')
  await act(async () => button.click())
  expect(askDeskHandoffRecipient).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, 'request')
  expect(node.textContent).toContain('Target agent declined this handoff')
})

it('verifies only the explicitly selected linked Desk seat in the current attempt', async () => {
  const task = { ...board[0], status: 'Review', ownerNode: 'here', attempt: { runId: 'build-run', runNumber: 2 } }
  const destination = { id: 'builder', name: 'Builder', role: 'builder', nodeId: 'there', nodeName: 'Linked computer',
    agentId: 'agent', agentName: 'Writer' }
  const deskHandoffs = vi.fn(async () => ({ attempt: task.attempt, handoffs: [], senders: [], recipients: [], linkedRecipients: [destination] }))
  const previewLinkedDeskHandoff = vi.fn(async () => ({ runId: task.attempt.runId, destination, key: 'preview', offerId: 'held' }))
  const sendLinkedDeskOffer = vi.fn(async () => ({ id: 'held', receivedAt: 0, expiresAt: 1000 }))
  const getLinkedDeskOfferResult = vi.fn().mockResolvedValueOnce({ id: 'held', status: 'pending' })
    .mockResolvedValueOnce({ id: 'held', status: 'decided', receipt: { decision: 'declined' } })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { tasks: { deskHandoffs, previewLinkedDeskHandoff, sendLinkedDeskOffer, getLinkedDeskOfferResult } }
  const node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(<TaskDialog task={task} tasks={[task]} projectId={task.projectId} crews={[]} onClose={() => {}} />))
  const handoff = node.querySelector('[aria-label="Desk handoffs"]')
  const check = [...handoff.querySelectorAll('button')].find(each => each.textContent === 'Check linked seat')
  expect(check.disabled).toBe(true)
  const choice = handoff.querySelector('select')
  await act(async () => {
    choice.value = choice.options[1].value
    choice.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await act(async () => check.click())
  expect(previewLinkedDeskHandoff).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, task.attempt.runId,
    destination.nodeId, destination.id, destination.agentId)
  expect(handoff.textContent).toContain('Seat and permissions verified on Linked computer for this attempt.')
  expect(sendLinkedDeskOffer).not.toHaveBeenCalled()
  const send = [...handoff.querySelectorAll('button')].find(each => each.textContent === 'Send held proposal')
  expect(send.disabled).toBe(true)
  const [brief, criteria] = handoff.querySelectorAll('textarea')
  await act(async () => {
    const write = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    for (const [element, value] of [[brief, 'Check the reservation.'], [criteria, 'Name the duplicate.']]) {
      write.call(element, value)
      element.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })
  expect(send.disabled).toBe(false)
  await act(async () => send.click())
  expect(sendLinkedDeskOffer).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, task.attempt.runId,
    destination.nodeId, destination.id, destination.agentId, 'preview', { brief: 'Check the reservation.', acceptance: 'Name the duplicate.' })
  expect(handoff.textContent).toContain('Held proposal received.')
  expect(getLinkedDeskOfferResult).not.toHaveBeenCalled()
  const result = [...handoff.querySelectorAll('button')].find(button => button.textContent === 'Check linked decision')
  await act(async () => result.click())
  expect(getLinkedDeskOfferResult).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, task.attempt.runId,
    destination.nodeId, destination.id, destination.agentId, 'preview', 'held')
  expect(handoff.textContent).toContain('Waiting for the recipient’s decision.')
  await act(async () => result.click())
  expect(handoff.textContent).toContain('Recipient declined the proposal.')
  const reattempted = { ...task, attempt: { runId: 'later', runNumber: 3 } }
  deskHandoffs.mockResolvedValue({ attempt: reattempted.attempt, handoffs: [], senders: [], recipients: [], linkedRecipients: [destination] })
  await act(async () => root.render(<TaskDialog task={reattempted} tasks={[reattempted]} projectId={task.projectId} crews={[]} onClose={() => {}} />))
  expect(node.textContent).not.toContain('Seat and permissions verified')
})

it('shows the last verified decision on a reopened sent proposal without querying the recipient', async () => {
  const task = { ...board[0], status: 'Review', ownerNode: 'here', attempt: { runId: 'build-run', runNumber: 2 } }
  const receipt = { id: 'held', runId: task.attempt.runId, seatId: 'escalate', decision: 'accepted', decidedAt: 1_700_000_000_000 }
  const deskHandoffs = vi.fn(async () => ({ handoffs: [], senders: [], recipients: [], sentLinkedDecisions: [receipt], attempt: task.attempt }))
  const getLinkedDeskOfferResult = vi.fn()
  let onNodeEvent
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { tasks: { deskHandoffs, getLinkedDeskOfferResult }, onEvent: listener => {
    onNodeEvent = listener
    return () => {}
  } }
  const node = document.createElement('div')
  root = createRoot(node)
  const render = item => act(async () => root.render(<TaskDialog task={item} tasks={[item]} projectId={item.projectId} crews={[]} onClose={() => {}} />))
  await render(task)
  expect(node.textContent).toContain('Recipient accepted the linked proposal for escalate. Last verified decision')
  expect(getLinkedDeskOfferResult).not.toHaveBeenCalled()
  let resolveRefresh
  deskHandoffs.mockImplementationOnce(() => new Promise(resolve => { resolveRefresh = resolve }))
  await act(async () => onNodeEvent({ type: 'nodes', nodes: [] }))
  expect(node.textContent).not.toContain('Recipient accepted the linked proposal')
  expect(deskHandoffs).toHaveBeenCalledTimes(2)
  expect(getLinkedDeskOfferResult).not.toHaveBeenCalled()
  await act(async () => resolveRefresh({ handoffs: [], senders: [], recipients: [], attempt: task.attempt }))
  expect(node.textContent).not.toContain('Recipient accepted the linked proposal')
  const replaced = { ...task, attempt: { runId: 'new-run', runNumber: 3 } }
  deskHandoffs.mockResolvedValue({ handoffs: [], senders: [], recipients: [], attempt: replaced.attempt })
  await render(replaced)
  expect(node.textContent).not.toContain('Recipient accepted the linked proposal')
})

it.each(['accepted', 'declined', 'prepared'])('records %s on a linked proposal without leaving its text visible', async action => {
  const prepare = action === 'prepared'
  const decision = prepare ? 'accepted' : action
  const task = { ...board[0], status: 'Review', ownerNode: 'linked', attempt: { runId: 'reservation-run', runNumber: 1 } }
  const held = { id: 'held-id', seatId: 'bookings', expiresAt: Date.now() + 60_000, brief: 'Synthetic booking', acceptance: 'Find the duplicate.' }
  const receipt = { id: held.id, runId: task.attempt.runId, seatId: held.seatId, decision, decidedAt: Date.now(),
    ...(prepare && { followUp: { taskId: 'local-follow-up', taskCode: 'TASK-2' } }) }
  const deskHandoffs = vi.fn(async () => ({ handoffs: [], senders: [], recipients: [], linkedOffers: [held] }))
  const settle = vi.fn(async () => {
    deskHandoffs.mockResolvedValue({ handoffs: [], senders: [], recipients: [], linkedDecisions: [receipt] })
    return receipt
  })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { tasks: { deskHandoffs, [prepare ? 'prepareLinkedDeskFollowUp' : 'decideLinkedDeskOffer']: settle } }
  const node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(<TaskDialog task={task} tasks={[task]} projectId={task.projectId} crews={[]} onClose={() => {}} />))
  const label = prepare ? 'Accept and prepare' : decision === 'accepted' ? 'Accept proposal' : 'Decline proposal'
  expect(node.textContent).toContain(held.brief)
  await act(async () => [...node.querySelectorAll('button')].find(button => button.textContent === label).click())
  expect(settle).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, held.id, ...(prepare ? [] : [decision]))
  expect(node.textContent).not.toContain(held.brief)
  if (prepare) expect(node.textContent).toContain('Follow-up TASK-2 prepared in Backlog')
  expect(node.textContent).toContain((decision === 'accepted' ? 'Accepted' : 'Declined') + ' linked proposal')
})

const mergePr = 'https://github.com/a/b/pull/1005'
const approved = { ...board[0], status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'person', pr: mergePr }

async function openMergeDialog(task, others = [], mergeSettings = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const openExternal = vi.fn()
  const project = { id: task.projectId, name: 'Board', goal: '', review: 'person', mergeAfterApproval: true,
    merger: { nodeId: 'here', name: 'Merger', agentId: 'merger' }, ...mergeSettings }
  window.perkos = { openExternal, projects: { list: async () => [project] },
    coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  const node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(<ProjectBoard project={project} tasks={[task, ...others]} crews={[]} agents={[]} work={[]}
    open={{ version: 1, taskIds: [task.id] }} onEdit={() => {}} />))
  const dialog = node.querySelector('.task-dialog')
  const actions = dialog.querySelector('.task-dialog-actions')
  return { actions, openExternal, buttons: [...dialog.querySelectorAll('button')] }
}

it.each([
  ['Waiting for the project merge turn for 5s (held by TASK-39 for 10s).', 'Waiting for the project merge turn for 5s.'],
  ['Waiting for checks on TASK-40', 'Waiting for checks on TASK-40.'],
])('shows the current project holder while a task waits with %s', async (reason, detail) => {
  const now = Date.now()
  const holder = { ...board[1], status: 'Review', dispatchState: 'awaiting_merge',
    mergeTurn: { startedAt: now - 5_000, expiresAt: now + 60_000, computer: 'Mac Studio' } }
  const otherProject = { ...holder, id: 'other', code: 'TASK-900', projectId: 'elsewhere',
    mergeTurn: { ...holder.mergeTurn, startedAt: now } }
  const older = { ...holder, id: 'older', code: 'TASK-38',
    mergeTurn: { ...holder.mergeTurn, startedAt: now - 10_000 } }
  const expired = { ...holder, id: 'expired', code: 'TASK-39',
    mergeTurn: { ...holder.mergeTurn, startedAt: now - 4_000, expiresAt: now - 1_000 } }
  const done = { ...holder, id: 'done', code: 'TASK-41', status: 'Done',
    mergeTurn: { ...holder.mergeTurn, startedAt: now } }
  const reviewing = { ...holder, id: 'reviewing', code: 'TASK-42', dispatchState: undefined,
    mergeTurn: { ...holder.mergeTurn, startedAt: now } }
  const { actions, buttons } = await openMergeDialog({ ...approved,
    mergeRequest: { id: 'request', head: 'head', pr: mergePr, reason, state: 'merging', summary: '' },
  }, [holder, older, expired, done, reviewing, otherProject])
  expect(actions.querySelector('[role="status"]').textContent).toBe(
    `PerkOS will merge this pull request. ${detail} TASK-40 holds the merge turn.`,
  )
  expect(buttons.map(button => button.textContent)).not.toContain('Open on GitHub')
  expect(buttons.map(button => button.textContent)).not.toContain('Open pull request on GitHub')
})

it('shows the computer merging the task that holds the turn', async () => {
  const now = Date.now()
  const { actions, buttons } = await openMergeDialog({ ...approved, approvalBy: 'reviewer',
    ownerName: 'Mac Studio', ownerNode: 'studio',
    mergeTurn: { startedAt: now - 5_000, expiresAt: now + 60_000, computer: 'Mac Studio' },
  })
  expect(actions.querySelector('[role="status"]').textContent).toBe('PerkOS is merging on Mac Studio. This task holds the merge turn.')
  expect(buttons.map(button => button.textContent)).not.toContain('Open on GitHub')
})

it('matches the board when the owner merges a reviewer-approved task without a turn notice yet', async () => {
  const { actions, buttons } = await openMergeDialog({ ...approved, approvalBy: 'reviewer', ownerName: 'Mac Studio', ownerNode: 'studio' })
  expect(actions.querySelector('[role="status"]').textContent).toBe('Merging on Mac Studio')
  expect(buttons.map(button => button.textContent)).not.toContain('Open on GitHub')
})

it('shows that PerkOS will merge a ready pull request with automatic merging enabled', async () => {
  const { actions, buttons } = await openMergeDialog({ ...approved, approvedHead: 'head',
    mergeRequest: { id: 'request', head: 'head', pr: mergePr, reason: '', state: 'ready', summary: '' },
  })
  expect(actions.querySelector('[role="status"]').textContent).toBe('PerkOS will merge this pull request. Waiting for the project merge turn.')
  expect(buttons.map(button => button.textContent)).not.toContain('Open on GitHub')
})

it('shows the manual merge reason and opens the pull request when the person has to merge', async () => {
  const reason = 'Needs a manual merge on GitHub: 700 changed lines, over the 600-line limit'
  const { actions, openExternal, buttons } = await openMergeDialog({ ...approved,
    mergeRequest: { id: 'request', head: 'head', pr: mergePr, reason, state: 'blocked', summary: '' },
  })
  expect(actions.querySelector('[role="status"]').textContent).toContain(reason)
  const github = buttons.filter(button => /Open.*GitHub/.test(button.textContent))
  expect(github).toHaveLength(1)
  await act(async () => github[0].click())
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(mergePr)
})

it('offers the GitHub merge action when the project has no merger', async () => {
  const { actions, openExternal, buttons } = await openMergeDialog(approved, [], { merger: undefined, mergeAfterApproval: false })
  expect(actions.querySelector('[role="status"]').textContent).toBe('PR #1005 waits for your merge.')
  const github = buttons.find(button => button.textContent === 'Open on GitHub')
  expect(github).toBeDefined()
  await act(async () => github.click())
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(mergePr)
})

it('offers a merge retry in the open task when checks also fail on main', async () => {
  const pr = 'https://github.com/a/b/pull/1'
  const reason = 'Checks fail without this change: Typecheck: missing types'
  const { node } = await mount({
    ...board[0], status: 'Review', approvalBy: 'person', dispatchState: 'awaiting_merge', pr,
    mergeRequest: { id: 'request', head: 'head', pr, summary: '', state: 'blocked', reason },
  })
  const mergeDecision = vi.fn().mockResolvedValue(undefined)
  window.perkos.tasks.mergeDecision = mergeDecision
  expect(node.textContent).toContain(reason)
  const retry = [...node.querySelectorAll('button')].find(button => button.textContent === 'Try the merge again')
  expect(retry).toBeDefined()
  await act(async () => retry.click())
  expect(mergeDecision).toHaveBeenCalledExactlyOnceWith(board[0].id, 'request', true)
})

it('offers the owner merge retry after five base moves', async () => {
  const { node } = await mount({
    ...board[0], status: 'Review', approvalBy: 'reviewer', dispatchState: 'awaiting_merge',
    pr: 'https://github.com/a/b/pull/1', reviewNotice: 'Waiting for you: Main moved during five merge attempts.',
  })
  const mergeDecision = vi.fn().mockResolvedValue(undefined)
  window.perkos.tasks.mergeDecision = mergeDecision
  const retry = [...node.querySelectorAll('button')].find(button => button.textContent === 'Try the merge again')
  expect(retry).toBeDefined()
  await act(async () => retry.click())
  expect(mergeDecision).toHaveBeenCalledExactlyOnceWith(board[0].id, board[0].id, true)
})

it.each([
  [undefined, 'Nobody yet', 'Sparky picks'],
  [{ nodeId: 'here', name: 'Here', moves: false }, 'Nobody yet', 'Sparky picks'],
  [{ nodeId: 'here', name: 'Here', moves: true }, 'Router decides', 'Picked on Here when it starts'],
])('defaults the new-task picker to %j with %s first', async (router, first, second) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const create = vi.fn(async fields => ({ ...fields, id: 'new' }))
  window.perkos = { tasks: { create } }
  const crews = [{ nodeId: 'here', name: 'Here', short: 'Here', local: true, offline: false, agents: [] }]
  const node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(<TaskDialog router={router} tasks={[]} projectId="project" crews={crews} onClose={() => {}} />))
  const select = node.querySelector('#task-agent')
  expect([...select.options].map(option => option.textContent)).toEqual([first, second])
  expect(select.selectedIndex).toBe(0)
  const input = node.querySelector('input')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'New task')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => node.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(create).toHaveBeenCalledOnce()
  const [draft] = create.mock.calls[0]
  expect(draft).not.toHaveProperty('ownerNode')
  if (router?.moves) {
    expect(draft).not.toHaveProperty('agentId')
    expect(node.textContent).toContain('The router gives it to a free agent when it is ready. Choose an agent to pin it to that agent.')
  } else {
    expect(draft.agentId).toBe('')
  }
})

it('lists the latest route moves under the agent, newest first', async () => {
  const { node } = await mount({ ...board[0], route: { last: [
    { at: 1, fromName: 'Office', toName: 'Studio', agentName: 'Builder A', text: 'Office was full.' },
    { at: 2, fromName: 'Studio', toName: 'Laptop', agentName: 'Builder B', text: 'Studio was updating.' },
  ] } })
  const agent = node.querySelector('#task-agent').closest('.field')
  expect([...agent.querySelectorAll('p')].map(line => line.textContent)).toEqual([
    'Moved from Studio to Laptop, Builder B: Studio was updating.',
    'Moved from Office to Studio, Builder A: Office was full.',
  ])
})

it('shows the specific missing builder capability under the manual assignment picker', async () => {
  const passed = { read: true, edit: true, run: true, commit: false, github: false }
  const agents = ['edit', 'run', 'ready'].map(id => ({
    id, name: id, role: 'builder', accessCheck: { at: 1, folderReady: true, passed: id === 'ready' ? passed : { ...passed, [id]: false } },
  }))
  const crews = [{ nodeId: 'here', name: 'Here', short: 'Here', local: true, offline: false, agents }]
  const { node } = await mount(undefined, board, crews)
  const select = node.querySelector('#task-agent')
  const notice = () => select.closest('.field').querySelector('[role="status"]')?.textContent
  for (const [id, expected] of [
    ['edit', 'Access check failed for editing files.'],
    ['run', 'Access check failed for running the project check.'],
    ['ready', undefined],
  ]) {
    await act(async () => {
      select.value = 'here|' + id
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(notice()).toBe(expected)
  }
})

async function type(node, selector, text) {
  const input = node.querySelector(selector)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function submit(node) {
  await act(async () => node.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
}
it.each([
  ['TASK-41', ['41']], ['TASK-41, TASK-42', ['41', '42']],
  ['41 42 45', ['41', '42', '45']], ['41', ['41']], ['task-41', ['41']],
  ['42, 41 42', ['42', '41']], ['', []],
])('resolves %s on confirmation', async (text, ids) => {
  const { node, create } = await mount()
  await type(node, '#task-name', 'After')
  await type(node, '#task-parents', text)
  expect(node.querySelectorAll('.parent-chip')).toHaveLength(0)
  await submit(node)
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ parents: ids }), expect.any(String))
})
it('typing TASK-41 creates no partial chips; Enter resolves only the complete number', async () => {
  const { node, create } = await mount()
  for (const text of ['T', 'TASK-', 'TASK-4', 'TASK-41']) {
    await type(node, '#task-parents', text)
    expect(node.querySelectorAll('.parent-chip')).toHaveLength(0)
  }
  await act(async () => node.querySelector('#task-parents').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  expect([...node.querySelectorAll('.parent-chip-link')].map(n => n.textContent)).toEqual(['TASK-41 Title 41'])
  expect(create).not.toHaveBeenCalled()
})
it.each([
  ['99', 'TASK-99 does not exist in this project.'],
  ['50', 'TASK-50 cannot be blocked by itself.'],
  ['51', 'TASK-51 would create a cycle.'],
  ['52', 'TASK-52 would create a cycle.'],
])('refuses %s without saving', async (text, error) => {
  const task = { id: '50', code: 'TASK-50', name: 'Editing', projectId: 'project', status: 'Backlog' }
  const { node, update, onClose } = await mount(task, [...board, task,
    { ...task, id: '51', code: 'TASK-51', parents: ['50'] },
    { ...task, id: '52', code: 'TASK-52', parents: ['51'] },
  ])
  await type(node, '#task-parents', '41 ' + text)
  await submit(node)
  expect(node.querySelector('#task-parents-error').textContent).toBe(error)
  expect(update).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
})
it.each([false, true])('removes one chip and preserves the rest (editing: %s)', async editing => {
  const task = editing ? { ...board[0], id: 'child', name: 'Child', parents: ['41', '42'] } : undefined
  const { node, create, update } = await mount(task)
  if (!editing) {
    await type(node, '#task-name', 'Child')
    await type(node, '#task-parents', '41 42 45')
    await act(async () => node.querySelector('#task-parents').dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
  }
  await act(async () => node.querySelector('[aria-label="Stop waiting for Title 41"]').click())
  expect(node.querySelector('#task-parents').value).toBe(editing ? 'TASK-42' : 'TASK-42, TASK-45')
  if (editing) {
    const line = [...node.querySelectorAll('.field')].find(n => n.querySelector('strong')?.textContent === 'Predecessors')
    expect(line.textContent).toContain('TASK-42')
    expect(line.textContent).not.toContain('TASK-41')
  }
  await submit(node)
  expect((editing ? update.mock.calls[0][1] : create.mock.calls[0][0]).parents).toEqual(editing ? ['42'] : ['42', '45'])
})


it.each(['99', '60'])('rejects an unknown or other-project number on a new task: %s', async text => {
  const { node, create, onClose } = await mount(undefined, [...board, { ...board[0], id: '60', code: 'TASK-60', projectId: 'elsewhere' }])
  await type(node, '#task-name', 'New task')
  await type(node, '#task-parents', '41 ' + text)
  await submit(node)
  expect(node.querySelector('#task-parents-error').textContent).toBe('TASK-' + text + ' does not exist in this project.')
  expect(node.querySelectorAll('.parent-chip')).toHaveLength(0)
  expect(create).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
})

const reviewTask = { ...board[0], status: 'Review', result: 'Work done' }
const attempt = { id: 'r1', round: 1, agentName: 'Reviewer', nodeName: 'Here', state: 'failed', createdAt: 1, note: 'Review stopped.' }
const reviewAgainButton = node => [...node.querySelectorAll('button')].find(button => button.textContent === 'Review again')

it('shows support versions and accepts the displayed delivery', async () => {
  const { node } = await mount({ ...reviewTask, supportDeliveries: [
    { revision: 1, summary: 'Earlier diagnosis' }, { revision: 2, summary: 'Current diagnosis' },
  ] })
  const approve = vi.fn(async () => {})
  window.perkos.tasks.approve = approve
  const accept = [...node.querySelectorAll('button')].find(button => button.textContent === 'Accept delivery')
  expect(node.querySelector('.work-box > .work-text')?.textContent).toBe('Current diagnosis')
  expect(node.querySelector('.work-box summary')?.textContent).toBe('Delivery 1')
  expect(node.querySelector('[aria-label="Task changes"]')).toBeNull()
  await act(async () => accept.click())
  expect(approve).toHaveBeenCalledWith(reviewTask.id, 2)
})

it('shows the declared file metadata under its hand-in attempt', async () => {
  const previous = '1'.repeat(64)
  const current = '2'.repeat(64)
  const { node } = await mount({ ...reviewTask, folderDeliveries: [
    { runId: 'first', attempt: 1, omitted: 0, files: [{ path: 'report.md', size: 14, sha256: previous }] },
    { runId: 'second', attempt: 2, omitted: 1, files: [{ path: 'report.md', size: 18, sha256: current }] },
  ] })
  const [latest, earlier] = node.querySelectorAll('details.delivery-files')
  expect(latest.querySelector('summary').textContent).toContain('Attempt 2')
  expect(latest.textContent).toContain('report.md · 18 bytes')
  expect(latest.querySelector('code').textContent).toBe(current)
  expect(latest.textContent).toContain('1 file could not be recorded.')
  expect(earlier.querySelector('summary').textContent).toContain('Attempt 1')
  expect(earlier.querySelector('code').textContent).toBe(previous)
})

it('asks for another review when the attached attempt has ended', async () => {
  const { node } = await mount({ ...reviewTask, reviewAttempt: attempt.id, reviews: [attempt] })
  const reviewAgain = vi.fn(async () => {})
  window.perkos.tasks.reviewAgain = reviewAgain
  const button = reviewAgainButton(node)
  expect(button).toBeDefined()
  await act(async () => button.click())
  expect(reviewAgain).toHaveBeenCalledWith(reviewTask.id)
})

it('shows Edited and offers another review when files changed since the last review', async () => {
  const now = Date.now()
  const { node } = await mount({ ...reviewTask, statusAt: now - 100, reviewedAt: now - 50, editedAt: now })
  expect(node.querySelector('[title="Edited after the review"]')?.textContent).toBe('Edited')
  expect(reviewAgainButton(node)).toBeDefined()
})

it('hides Review again while a review is running', async () => {
  const { node } = await mount({ ...reviewTask, reviewAttempt: attempt.id, reviews: [{ ...attempt, state: 'reviewing' }] })
  expect(reviewAgainButton(node)).toBeUndefined()
})

it('shows Review again when five minutes pass with no queued review', async () => {
  vi.useFakeTimers()
  try {
    const { node } = await mount({ ...reviewTask, statusAt: Date.now() - 299_999 })
    expect(reviewAgainButton(node)).toBeUndefined()
    await act(async () => vi.advanceTimersByTime(1))
    expect(reviewAgainButton(node)).toBeDefined()
  } finally {
    vi.useRealTimers()
  }
})

it('hides Review again when the task is awaiting its merge', async () => {
  const { node } = await mount({ ...reviewTask, statusAt: Date.now() - 300_000, dispatchState: 'awaiting_merge', pr: 'https://github.com/acme/demo/pull/1' })
  expect(reviewAgainButton(node)).toBeUndefined()
})

it.each([undefined, '', 'Owner assertion'])('shows failed merge output with task output %s', async mergeCheckOutput => {
  const task = { ...board[0], status: 'Review', ownerNode: 'other-computer', dispatchState: 'awaiting_merge',
    mergeCheckOutput, mergeRequest: { state: 'blocked', reason: 'checks: Tests', mergeCheckOutput: 'Merger assertion' } }
  const { node } = await mount(task)
  const summary = [...node.querySelectorAll('summary')].find(item => item.textContent === 'Failed merge check output')
  expect(summary).toBeDefined()
  await act(async () => summary.click())
  expect(summary.parentElement.open).toBe(true)
  expect(summary.parentElement.querySelector('pre').textContent).toBe(mergeCheckOutput || 'Merger assertion')
})


it.each([undefined, 'builder'])('shows a pin and lets the person unpin it (%s)', async agentId => {
  const task = { ...board[0], ownerNode: 'computer', ownerName: 'Studio', agentId, agentName: 'Builder', pin: { nodeId: 'computer', ...(agentId ? { agentId } : {}) } }
  const { node, update } = await mount(task)
  expect(node.textContent).toContain(agentId ? 'Pinned: this task stays with Builder on Studio.' : 'Pinned: this task stays on Studio.')
  await act(async () => [...node.querySelectorAll('button')].find(button => button.textContent === 'Unpin').click())
  expect(update).toHaveBeenCalledWith(task.id, { pin: false })
})


it('lists resolved conflict files first in the task changes', async () => {
  const task = { ...board[0], status: 'Review', conflictFiles: ['src/resolved.ts'] }
  const { node } = await mount(task)
  window.perkos.tasks.diff = vi.fn(async () => ({
    computer: { name: 'Owner' }, readAt: 0,
    files: ['src/other.ts', 'src/resolved.ts'].map(path => ({ path, state: 'changed', diff: '' })),
  }))
  const changes = node.querySelector('[aria-label="Task changes"]')
  expect(changes.firstElementChild.getAttribute('aria-label')).toBe('Resolved after a conflict with main')
  expect(changes.firstElementChild.querySelector('li').textContent).toBe('src/resolved.ts')
  await act(async () => [...changes.querySelectorAll('button')].find(button => button.textContent === 'Show the changes').click())
  const files = changes.querySelector('[aria-label="Changed files"]')
  expect([...files.querySelectorAll('button span')].map(file => file.textContent)).toEqual(['src/resolved.ts', 'src/other.ts'])
  expect(files.firstElementChild.getAttribute('aria-pressed')).toBe('true')
})


it('shows the original check time on the card and requests a fresh run', async () => {
  const note = 'Reused the passing run from 15:02 (same code)'
  const { node } = await mount({ ...reviewTask, worktree: '/project/task', mergeCheckReuse: `Typecheck · ${note}`,
    proof: [{ label: 'Tests', command: 'npm test', status: 'passed', note, at: 100 }] })
  const runFreshChecks = vi.fn().mockResolvedValue(undefined)
  window.perkos.tasks.runFreshChecks = runFreshChecks
  expect(node.querySelector('[aria-label="Checks of the work"]').textContent).toContain(note)
  expect(node.querySelector('[aria-label="Reused merge checks"]').textContent).toContain(note)
  const fresh = [...node.querySelectorAll('button')].find(button => button.textContent === 'Run fresh checks')
  expect(fresh).toBeDefined()
  await act(async () => fresh.click())
  expect(runFreshChecks).toHaveBeenCalledExactlyOnceWith(reviewTask.id)
})
