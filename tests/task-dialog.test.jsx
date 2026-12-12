// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { buildStopRevision } from '../src/shared/build-stop'
import { reviewCommentRevision } from '../src/shared/review-comments'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { TaskDialog } from '../src/renderer/src/work/Dialogs'
import { ReviewCriterionEvidence } from '../src/renderer/src/work/ReviewCriterionEvidence'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'
import { OnDevice } from '../src/renderer/src/remote/device'
import { reviewAgainRevision, reviewDeliveryRevision } from '../src/shared/review'
import { criterionEvidenceRevision } from '../src/shared/review-feedback'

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


it('declares the output files on a new plain-folder task', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const create = vi.fn(async fields => ({ ...fields, id: 'recorded' }))
  window.perkos = { tasks: { create } }
  const node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(<TaskDialog plainFolder tasks={[]} projectId="project" crews={[]} onClose={() => {}} />))
  await act(async () => {
    const task = node.querySelector('#task-name')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(task, 'Document the incident')
    task.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const files = node.querySelector('#task-delivery-files')
  const setFiles = value => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(files, value)
    files.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const button = [...node.querySelectorAll('button')].find(each => each.textContent === 'Add task')
  await setFiles('../outside.md')
  expect(button.disabled).toBe(true)
  expect(node.textContent).toContain('Enter paths relative to the project folder.')
  await setFiles('cases/incident.md\ncases/escalation.md\ncases/incident.md')
  expect(button.disabled).toBe(false)
  await act(async () => button.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(create).toHaveBeenCalledOnce()
  expect(create.mock.calls[0]?.[0]).toMatchObject({
    projectId: 'project', name: 'Document the incident', files: ['cases/incident.md', 'cases/escalation.md'],
  })
})

const board = [4, 40, 41, 42, 45].map(n => ({ id: String(n), code: 'TASK-' + n, name: 'Title ' + n, projectId: 'project', status: 'Backlog' }))

it('opens the exact Cloud plan in the task dialog and drops stale bytes when its access changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const task = { id: 'cloud', code: 'TASK-52', name: 'Cloud card', projectId: 'project', status: 'Backlog', cloudRunIntent: 'intent' }
  const listeners = new Set()
  const first = '<img src="evil.invalid" onerror="alert(1)">'
  const late = Promise.withResolvers()
  const read = vi.fn().mockResolvedValueOnce({ generation: 5, revision: 7, previousRevision: 1, text: first })
    .mockResolvedValueOnce({ generation: 5, revision: 1, text: 'Earlier plan' }).mockReturnValueOnce(late.promise)
  window.perkos = {
    tasks: {}, onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    kernelExecution: { cloudBoard: async () => ({ state: 'committed', run: { runId: 'run', attemptId: 'attempt', state: 'waiting' } }),
      openCloudReviewPlan: read },
  }
  const node = document.createElement('div')
  root = createRoot(node)
  const show = card => act(async () => root.render(<TaskDialog task={card} tasks={[card]} projectId="project" crews={[]} onClose={() => {}} />))
  const button = title => [...node.querySelectorAll('button')].find(each => each.textContent === title)
  const click = title => act(async () => button(title).click())
  const emit = event => act(async () => { for (const listener of listeners) listener(event) })
  await show(task)

  expect(button('Open revision 1')).toBeUndefined()
  await click('Open latest plan')
  expect(read).toHaveBeenCalledWith('project', 'cloud', undefined)
  expect(node.querySelector('[aria-label="Cloud Review plan"] pre').textContent).toBe(first)
  expect(node.querySelector('[aria-label="Cloud Review plan"] img')).toBeNull()
  await click('Open revision 1')
  expect(read).toHaveBeenLastCalledWith('project', 'cloud', { generation: 5, revision: 1 })
  expect(node.textContent).toContain('Earlier plan')
  await emit({ type: 'kernel-execution/view-changed', projectId: 'project', cloudReview: true })
  expect(node.textContent).not.toContain('Earlier plan')
  expect(button('Open revision 1')).toBeUndefined()

  await click('Open latest plan')
  await emit({ type: 'account' })
  await act(async () => late.resolve({ generation: 5, revision: 7, text: 'Late private plan' }))
  expect(node.textContent).not.toContain('Late private plan')
  read.mockResolvedValueOnce({ generation: 8, revision: 7, text: 'Current private plan' })
  await click('Open latest plan')
  expect(node.textContent).toContain('Current private plan')
  await show({ ...task, id: 'another-task' })
  expect(node.textContent).not.toContain('Current private plan')
})

async function mount(task, tasks = board, crews = [], taskApi = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const create = vi.fn(async fields => ({ ...fields, id: 'new' }))
  const update = vi.fn(async (id, fields) => ({ id, ...fields }))
  const onClose = vi.fn()
  window.perkos = { tasks: { create, update, ...taskApi } }
  const node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(<TaskDialog task={task} tasks={tasks} projectId="project" crews={crews} onClose={onClose} />))
  return { node, create, update, onClose }
}

it('restores the exact linked builder note on reopen and waits for explicit retry or discard', async () => {
  const task = { id: 'remote-task', code: 'TASK-60', name: 'Build on Studio', projectId: 'project', status: 'In progress',
    dispatchState: 'working', ownerNode: 'studio', agentId: 'builder',
    attempt: { runId: 'run', attemptId: 'attempt', runNumber: 1, agentId: 'builder' } }
  let saved
  const pendingNoteExact = vi.fn(async () => saved)
  const sendNoteExactDraft = vi.fn(async (_id, note, revision, requestId) => {
    saved = { note, revision, requestId }
    if (sendNoteExactDraft.mock.calls.length === 1) throw new Error('Link lost its reply.')
    saved = undefined
    return { status: 'recorded' }
  })
  const discardNoteExact = vi.fn(async () => { saved = undefined })
  const note = vi.fn()
  const api = { note, sendNoteExactDraft, pendingNoteExact, discardNoteExact }
  const field = node => node.querySelector('#task-agent-note')
  const setNote = (node, value) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field(node), value)
    field(node).dispatchEvent(new Event('input', { bubbles: true }))
  })
  const click = (node, label) => act(async () => [...node.querySelectorAll('button')].find(each => each.textContent === label).click())
  const { node } = await mount(task, [task], [], api)
  await setNote(node, 'Use the blue version.')
  await click(node, 'Send note')
  expect(node.textContent).toContain('Link lost its reply.')
  expect(field(node).value).toBe('Use the blue version.')
  act(() => root.unmount())

  const finished = { ...task, status: 'Done', dispatchState: undefined }
  const { node: reopened } = await mount(finished, [finished], [], api)
  expect(field(reopened).value).toBe('Use the blue version.')
  expect(field(reopened).readOnly).toBe(true)
  expect(sendNoteExactDraft).toHaveBeenCalledTimes(1)
  await click(reopened, 'Retry note')
  expect(sendNoteExactDraft.mock.calls[1]).toEqual(sendNoteExactDraft.mock.calls[0])
  expect(field(reopened)).toBeNull()
  act(() => root.unmount())

  saved = { note: 'Dismiss this draft.', revision: 'saved-revision', requestId: 'saved-id' }
  const { node: needsDiscard } = await mount(task, [task], [], api)
  expect(field(needsDiscard).value).toBe('Dismiss this draft.')
  await click(needsDiscard, 'Discard saved note')
  expect(discardNoteExact).toHaveBeenCalledWith(task.id, 'saved-id')
  expect(sendNoteExactDraft).toHaveBeenCalledTimes(2)
  expect(field(needsDiscard).value).toBe('')
  await setNote(needsDiscard, 'Use the blue version.')
  await click(needsDiscard, 'Send note')
  expect(sendNoteExactDraft.mock.calls[2]?.[3]).not.toBe(sendNoteExactDraft.mock.calls[0]?.[3])
  expect(note).not.toHaveBeenCalled()
})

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

it('rechecks the selected local builder in this project without losing the task draft', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const blocked = 'Access check failed for editing files. The check file stayed unchanged and no edit was observed.'
  const create = vi.fn(async fields => ({ ...fields, id: 'new' })).mockRejectedValueOnce(new Error(blocked))
  const checkAccess = vi.fn(async () => {})
  const list = vi.fn()
  const start = vi.fn()
  const onClose = vi.fn()
  let receive
  window.perkos = { bots: { checkAccess }, projects: { list }, tasks: { create, start },
    onEvent: callback => { receive = callback; return () => {} },
  }
  const accessCheck = { at: 1, projectId: 'project', folderReady: true, editFailure: 'not-observed',
    passed: { read: true, edit: false, run: false, commit: false, github: false }, skipped: { run: true, commit: true },
  }
  const builder = { id: 'builder', name: 'Builder', role: 'builder', runtime: 'builtin', model: '', accessCheck }
  const crew = { nodeId: 'here', name: 'Here', short: 'Here', local: true, offline: false }
  const node = document.createElement('div')
  root = createRoot(node)
  const render = (agent, local = true, onDevice = false) => act(async () => root.render(
    <OnDevice.Provider value={onDevice}><TaskDialog tasks={[]} projectId="project" projectFolder="/tmp/synthetic" plainFolder
      crews={[{ ...crew, local, agents: [agent] }]} onClose={onClose} /></OnDevice.Provider>,
  ))
  const check = () => [...node.querySelectorAll('button')].find(each => each.textContent === 'Check access')
  await render(builder)
  await type(node, '#task-name', 'Write the second note')
  const select = node.querySelector('#task-agent')
  await act(async () => { select.value = 'here|builder'; select.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(node.querySelector('#task-agent-access').textContent).toBe(blocked)
  expect(check()).toBeDefined()
  await render(builder, false)
  expect(check()).toBeUndefined()
  await render(builder, true, true)
  expect(check()).toBeUndefined()
  await render({ ...builder, accessCheck: { ...accessCheck, projectId: 'another-project' } })
  expect(check()).toBeUndefined()
  await render({ ...builder, accessCheck: { ...accessCheck, editFailure: 'tool-failed' } })
  expect(check()).toBeUndefined()
  await render(builder)
  await submit(node)
  expect(node.querySelector('.error-line').textContent).toBe(blocked)
  await act(async () => check().click())
  expect(checkAccess).toHaveBeenCalledExactlyOnceWith('builder', 'project')
  expect(list).not.toHaveBeenCalled()
  expect(create).toHaveBeenCalledOnce()
  expect(start).not.toHaveBeenCalled()
  const passed = { ...builder, accessCheck: { ...accessCheck, at: 2, editFailure: undefined, passed: { ...accessCheck.passed, edit: true } } }
  await act(async () => receive({ type: 'bots', bots: [{ ...passed, accessCheck: { ...passed.accessCheck, projectId: 'another-project' } }] }))
  expect(node.textContent).toContain('Checking access…')
  expect(node.querySelector('.error-line').textContent).toBe(blocked)
  await act(async () => receive({ type: 'bots', bots: [passed] }))
  await render(passed)
  expect(node.querySelector('.error-line')).toBeNull()
  expect(node.querySelector('#task-agent-access')).toBeNull()
  expect(node.querySelector('#task-name').value).toBe('Write the second note')
  expect(node.querySelector('#task-agent').value).toBe('here|builder')
  await submit(node)
  expect(create.mock.calls[0]).toEqual(create.mock.calls[1])
  expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Write the second note', agentId: 'builder', ownerNode: 'here' }), expect.any(String))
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

it('offers a Desk handoff with an exact historical check and opens the saved receipt', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const reviewCheck = { runId: 'prior-run', revision: 'prior-revision', line: 1, criterionHash: 'a'.repeat(64), receipt: '352148a3-2bd0-4be9-8fbf-a02bb1a3a40b' }
  const task = { ...board[0], status: 'Review', ownerNode: 'here', attempt: { runId: 'build-run', runNumber: 2 },
    reviewCriterionEvidence: [{ runId: reviewCheck.runId, revision: reviewCheck.revision, attempt: 1, links: [{
      line: reviewCheck.line, criterionHash: reviewCheck.criterionHash, criterion: 'No duplicate bookings.', label: 'Booking check',
      artifact: { kind: 'check', receipt: reviewCheck.receipt },
    }] }] }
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
  const reviewCriterionCheck = vi.fn(async () => ({ status: 'failed', finishedAt: Date.now(), durationMs: 42 }))
  window.perkos = { tasks: { deskHandoffs, offerDeskHandoff, decideDeskHandoff, createDeskHandoffFollowUp, update, reviewCriterionCheck } }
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
    const check = [...handoff.querySelectorAll('label')].find(label => label.textContent.startsWith('Saved Review check')).querySelector('select')
    check.value = check.options[1].value
    check.dispatchEvent(new Event('change', { bubbles: true }))
    const type = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    for (const [input, value] of [[brief, 'Check the booking findings'], [acceptance, 'Explain duplicate bookings']]) {
      type.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })
  await act(async () => button('Offer handoff').click())
  expect(offerDeskHandoff).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, expect.objectContaining({
    fromSeat: from.id, toSeat: to.id, runId: task.attempt.runId, brief: 'Check the booking findings', acceptance: 'Explain duplicate bookings',
    reviewCheck,
  }))
  const requestId = offerDeskHandoff.mock.calls[0][2].requestId
  expect(handoff.textContent).toContain('Attempt 2 · Pending')
  await act(async () => button('Accept').click())
  expect(decideDeskHandoff).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, requestId, 'accepted')
  expect(handoff.textContent).toContain('Attempt 2 · Accepted')
  expect(handoff.textContent).toContain('Review evidence · Attempt 1')
  expect(reviewCriterionCheck).not.toHaveBeenCalled()
  await act(async () => button('Open check receipt').click())
  expect(reviewCriterionCheck).toHaveBeenCalledExactlyOnceWith(task.id, task.projectId, reviewCheck)
  expect(handoff.textContent).toMatch(/Failed.*42 ms/)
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

it.each([true, false])('verifies the selected linked Desk seat with attachment support %s', async supportsAttachments => {
  const reviewCheck = { runId: 'prior-run', revision: 'prior-revision', line: 1, criterionHash: 'a'.repeat(64), receipt: 'receipt' }
  const { runId, revision, line, criterionHash, receipt } = reviewCheck
  const reviewFile = { runId, line, criterionHash, path: 'research.md', size: 13, sha256: 'b'.repeat(64) }
  const task = { ...board[0], status: 'Review', ownerNode: 'here', attempt: { runId: 'build-run', runNumber: 2 },
    folderDeliveries: [{ runId, attempt: 1, copiedOn: 'here', files: [{ ...reviewFile, stored: true }] }],
    folderCriterionEvidence: [{ runId, links: [{ ...reviewFile, criterion: 'Check the report.' }] }],
    reviewCriterionEvidence: [{ runId, revision, attempt: 1, links: [{ line, criterionHash, criterion: 'Check the report.',
      label: 'report', artifact: { kind: 'check', receipt }, checkComputer: 'here' }] }] }
  const destination = { id: 'builder', name: 'Builder', role: 'builder', nodeId: 'there', nodeName: 'Linked computer',
    agentId: 'agent', agentName: 'Writer' }
  const deskHandoffs = vi.fn(async () => ({ attempt: task.attempt, handoffs: [], senders: [], recipients: [], linkedRecipients: [destination] }))
  const previewLinkedDeskHandoff = vi.fn(async () => ({ runId: task.attempt.runId, destination, key: 'preview', offerId: 'held',
    ...(supportsAttachments ? { supportsOutputFile: true, supportsReviewCheck: true, supportsReviewFile: true } : {}) }))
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
  const file = [...handoff.querySelectorAll('label')].find(label => label.textContent.startsWith('Expected file')).querySelector('input')
  const enterFile = value => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(file, value)
    file.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await enterFile('report.md')
  if (!supportsAttachments) {
    expect(send.disabled).toBe(true)
    expect(handoff.textContent).toContain('Update Runtime on the linked computer to include an expected file.')
    expect(sendLinkedDeskOffer).not.toHaveBeenCalled()
    await enterFile('')
  }
  const evidence = [...handoff.querySelectorAll('label')].find(label => label.textContent.startsWith('Saved Review check')).querySelector('select')
  const selectCheck = value => act(async () => {
    evidence.value = value
    evidence.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await selectCheck(evidence.options[1].value)
  if (!supportsAttachments) {
    expect(send.disabled).toBe(true)
    expect(handoff.textContent).toContain('Update Runtime on the linked computer to include a saved Review check.')
    await selectCheck('')
  }
  const delivery = [...handoff.querySelectorAll('label')].find(label => label.textContent.startsWith('Saved delivery file')).querySelector('select')
  const selectDelivery = value => act(async () => {
    delivery.value = value
    delivery.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await selectDelivery(delivery.options[1].value)
  if (!supportsAttachments) {
    expect(send.disabled).toBe(true)
    expect(handoff.textContent).toContain('Update Runtime on the linked computer to include a saved delivery file.')
    await selectDelivery('')
  }
  expect(send.disabled).toBe(false)
  await act(async () => send.click())
  expect(sendLinkedDeskOffer).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, task.attempt.runId,
    destination.nodeId, destination.id, destination.agentId, 'preview', {
      brief: 'Check the reservation.', acceptance: 'Name the duplicate.',
      ...(supportsAttachments ? { outputFile: 'report.md', reviewCheck, reviewFile } : {}),
    })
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

it('opens an exact linked proposal check and clears its result on permission reset', async () => {
  const task = { ...board[0], status: 'Review', ownerNode: 'linked', attempt: { runId: 'build-run', runNumber: 2 } }
  const held = { id: 'held-id', seatId: 'bookings', expiresAt: Date.now() + 60_000,
    brief: 'Synthetic booking', acceptance: 'Find the duplicate.', reviewCheckComputer: task.ownerNode }
  const deskHandoffs = vi.fn(async () => ({ handoffs: [], senders: [], recipients: [], linkedOffers: [held] }))
  const linkedDeskOfferCheck = vi.fn(async () => ({ status: 'failed', finishedAt: Date.now(), durationMs: 36 }))
  const listeners = new Set()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { tasks: { deskHandoffs, linkedDeskOfferCheck }, onEvent: listen => {
    listeners.add(listen)
    return () => listeners.delete(listen)
  } }
  const node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(<TaskDialog task={task} tasks={[task]} projectId={task.projectId} crews={[]} onClose={() => {}} />))
  const button = [...node.querySelectorAll('button')].find(each => each.textContent === 'Open check receipt')
  await act(async () => button.click())
  expect(linkedDeskOfferCheck).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, held.id)
  expect(node.textContent).toContain('36 ms')
  await act(async () => { for (const event of Array.from(listeners)) event({ type: 'node/reset', nodeId: task.ownerNode }) })
  expect(node.textContent).not.toContain('36 ms')
  expect(node.textContent).toContain('This saved check receipt is unavailable.')
})

it('keeps an accepted linked decision while its check is invalidated by access or context changes', async () => {
  const task = { ...board[0], status: 'Done', ownerNode: 'linked', attempt: undefined }
  const history = { id: 'accepted-id', seatId: 'bookings', runId: 'earlier-run', decision: 'accepted',
    decidedAt: Date.now(), followUp: { taskId: 'follow-up', taskCode: 'TASK-2' } }
  const attached = { ...history, reviewCheckComputer: task.ownerNode }
  const view = record => ({ handoffs: [], senders: [], recipients: [], linkedDecisions: [record] })
  const deskHandoffs = vi.fn().mockResolvedValue(view(attached))
  const summary = { status: 'passed', finishedAt: Date.now(), durationMs: 36 }
  const linkedDeskOfferCheck = vi.fn().mockResolvedValue(summary)
  const listeners = new Set()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { tasks: { deskHandoffs, linkedDeskOfferCheck }, onEvent: listen => {
    listeners.add(listen)
    return () => listeners.delete(listen)
  } }
  const node = document.createElement('div')
  root = createRoot(node)
  const render = (current = task) => act(async () =>
    root.render(<TaskDialog task={current} tasks={[current]} projectId={current.projectId} crews={[]} onClose={() => {}} />))
  const emit = event => act(async () => {
    for (const listener of Array.from(listeners)) listener(event)
  })
  const button = name => [...node.querySelectorAll('button')].find(each => each.textContent === name)
  await render()
  await act(async () => button('Open check receipt').click())
  expect(linkedDeskOfferCheck).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, history.id)
  expect(node.textContent).toContain('36 ms')
  await emit({ type: 'node/reset', nodeId: 'different-computer' })
  expect(node.textContent).toContain('36 ms')
  await emit({ type: 'node/reset', nodeId: task.ownerNode })
  expect(node.textContent).not.toContain('36 ms')
  expect(node.textContent).toContain('Accepted linked proposal · bookings')

  await act(async () => button('Close check receipt').click())
  let finishRead
  linkedDeskOfferCheck.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
  await act(async () => button('Open check receipt').click())
  let finishRefresh
  deskHandoffs.mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve }))
  await emit({ type: 'remote' })
  expect(button('Open check receipt')).toBeUndefined()
  expect(node.textContent).toContain('Follow-up TASK-2 prepared in Backlog')
  await act(async () => finishRead(summary))
  expect(node.textContent).not.toContain('36 ms')
  await act(async () => finishRefresh(view(history)))
  expect(node.textContent).toContain('Accepted linked proposal · bookings')
  expect(button('Open check receipt')).toBeUndefined()

  deskHandoffs.mockResolvedValue(view({ ...attached, seatId: 'reservations' }))
  await emit({ type: 'projects' })
  expect(node.textContent).toContain('Accepted linked proposal · reservations')
  await act(async () => button('Open check receipt').click())
  expect(node.textContent).toContain('36 ms')
  const next = { ...task, projectId: 'another-project' }
  deskHandoffs.mockResolvedValue(view({ ...history, seatId: 'elsewhere' }))
  await render(next)
  expect(node.textContent).toContain('Accepted linked proposal · elsewhere')
  expect(node.textContent).not.toContain('36 ms')
  expect(button('Open check receipt')).toBeUndefined()
})

it('closes an accepted proposal file on link reset and discards bytes that arrive afterwards', async () => {
  const file = { runId: 'first', path: 'research.md', size: 13, sha256: '1'.repeat(64), line: 1, criterionHash: '2'.repeat(64) }
  const task = { ...board[0], status: 'Done', ownerNode: 'linked',
    folderDeliveries: [{ runId: file.runId, attempt: 1, copiedOn: 'linked', files: [{ ...file, stored: true }] }],
    folderCriterionEvidence: [{ runId: file.runId, links: [{ ...file, criterion: 'Find the duplicate booking.' }] }] }
  const decision = { id: 'accepted-file', seatId: 'bookings', decision: 'accepted', decidedAt: Date.now() }
  const view = reviewFile => ({ handoffs: [], senders: [], recipients: [], linkedDecisions: [{ ...decision, reviewFile }] })
  const deskHandoffs = vi.fn().mockResolvedValue(view(file))
  const openSavedFile = vi.fn().mockResolvedValue(btoa('Exact hand-in'))
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:desk-delivery')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const listeners = new Set()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { tasks: { deskHandoffs, linkedDeskOfferFile: openSavedFile }, onEvent: listen => {
    listeners.add(listen)
    return () => listeners.delete(listen)
  } }
  const node = document.createElement('div')
  root = createRoot(node)
  const handoff = () => node.querySelector('[aria-label="Desk handoffs"]')
  const button = name => [...handoff().querySelectorAll('button')].find(each => each.textContent === name)
  const reset = nodeId => act(async () => {
    for (const listener of Array.from(listeners)) listener({ type: 'node/reset', nodeId, sharingChanged: true })
  })
  try {
    await act(async () => root.render(<TaskDialog task={task} tasks={[task]} projectId={task.projectId} crews={[]} onClose={() => {}} />))
    await act(async () => button('Open saved copy of research.md').click())
    expect(openSavedFile).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, decision.id)
    expect(handoff().querySelector('pre')?.textContent).toBe('Exact hand-in')
    await reset('unrelated')
    expect(handoff().querySelector('pre')?.textContent).toBe('Exact hand-in')
    await act(async () => button('Close saved copy of research.md').click())
    expect(revokeUrl).toHaveBeenCalledWith('blob:desk-delivery')
    let finish
    openSavedFile.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await act(async () => button('Open saved copy of research.md').click())
    deskHandoffs.mockResolvedValue(view(undefined))
    await reset(task.ownerNode)
    expect(button('Open saved copy of research.md')).toBeUndefined()
    expect(handoff().textContent).toContain('Accepted linked proposal · bookings')
    await act(async () => finish(btoa('Exact hand-in')))
    expect(createUrl).toHaveBeenCalledTimes(1)
    expect(handoff().querySelector('pre')).toBeNull()
  } finally {
    createUrl.mockRestore()
    revokeUrl.mockRestore()
  }
})

it('discards a proposal diff that arrives after access to the linked computer is reset', async () => {
  const diff = { runId: 'first', revision: 1, path: 'research.md', line: 1, size: 13,
    sha256: '1'.repeat(64), criterionHash: '2'.repeat(64), contentSha256: '3'.repeat(64) }
  const task = { ...board[0], status: 'Done', ownerNode: 'linked' }
  const decision = { id: 'accepted-diff', seatId: 'bookings', decision: 'accepted', decidedAt: Date.now() }
  const view = reviewDiff => ({ handoffs: [], senders: [], recipients: [], linkedDecisions: [{ ...decision, reviewDiff }] })
  const deskHandoffs = vi.fn().mockResolvedValue(view(diff))
  let finish
  const openSavedDiff = vi.fn(() => new Promise(resolve => { finish = resolve }))
  const listeners = new Set()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { tasks: { deskHandoffs, linkedDeskOfferDiff: openSavedDiff }, onEvent: listen => {
    listeners.add(listen)
    return () => listeners.delete(listen)
  } }
  const node = document.createElement('div')
  root = createRoot(node)
  const handoff = () => node.querySelector('[aria-label="Desk handoffs"]')
  const button = name => [...handoff().querySelectorAll('button')].find(each => each.textContent === name)
  await act(async () => root.render(<TaskDialog task={task} tasks={[task]} projectId={task.projectId} crews={[]} onClose={() => {}} />))
  await act(async () => button('Open saved diff').click())
  expect(openSavedDiff).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, decision.id)
  expect(handoff().textContent).toContain('Opening saved diff')
  deskHandoffs.mockResolvedValue(view(undefined))
  await act(async () => {
    for (const listener of Array.from(listeners)) listener({ type: 'node/reset', nodeId: task.ownerNode, sharingChanged: true })
  })
  await act(async () => finish('+Exact hand-in'))
  expect(button('Open saved diff')).toBeUndefined()
  expect(handoff().textContent).toContain('Accepted linked proposal · bookings')
  expect(handoff().querySelector('pre')).toBeNull()
})

it('removes a linked proposal screenshot and ignores a late read when access changes', async () => {
  const capture = { runId: 'first', revision: 'revision-1', line: 1, sha256: '1'.repeat(64), criterionHash: '2'.repeat(64) }
  const task = { ...board[0], status: 'Done', ownerNode: 'linked' }
  const decision = { id: 'accepted-screenshot', seatId: 'bookings', decision: 'accepted', decidedAt: Date.now() }
  const view = reviewCapture => ({ handoffs: [], senders: [], recipients: [], linkedDecisions: [{ ...decision, reviewCapture }] })
  const deskHandoffs = vi.fn().mockResolvedValue(view(capture))
  let finish
  const attached = vi.fn(() => new Promise(resolve => { finish = resolve }))
  const listeners = new Set()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { tasks: { deskHandoffs, linkedDeskOfferCapture: attached }, onEvent: listen => {
    listeners.add(listen)
    return () => listeners.delete(listen)
  } }
  const node = document.createElement('div')
  root = createRoot(node)
  const handoff = () => node.querySelector('[aria-label="Desk handoffs"]')
  const button = name => [...handoff().querySelectorAll('button')].find(each => each.textContent === name)
  await act(async () => root.render(<TaskDialog task={task} tasks={[task]} projectId={task.projectId} crews={[]} onClose={() => {}} />))
  await act(async () => button('Open screenshot').click())
  expect(attached).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, decision.id)
  deskHandoffs.mockResolvedValue(view(undefined))
  await act(async () => {
    for (const listener of Array.from(listeners)) listener({ type: 'node/reset', nodeId: task.ownerNode, sharingChanged: true })
  })
  await act(async () => finish('aHVtYW4tdmlldw=='))
  expect(button('Open screenshot')).toBeUndefined()
  expect(handoff().querySelector('img')).toBeNull()
  expect(handoff().textContent).toContain('Accepted linked proposal · bookings')
})

it.each(['accepted', 'declined', 'prepared'])('records %s on a linked proposal without leaving its text visible', async action => {
  const prepare = action === 'prepared'
  const decision = prepare ? 'accepted' : action
  const task = { ...board[0], status: 'Review', ownerNode: 'linked', attempt: { runId: 'reservation-run', runNumber: 1 } }
  const held = { id: 'held-id', seatId: 'bookings', expiresAt: Date.now() + 60_000,
    brief: 'Synthetic booking', acceptance: 'Find the duplicate.', outputFile: 'booking-report.md' }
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
  expect(node.textContent).toContain(held.outputFile)
  expect(node.textContent).not.toContain('Desk for follow-up')
  await act(async () => [...node.querySelectorAll('button')].find(button => button.textContent === label).click())
  expect(settle).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, held.id, ...(prepare ? [] : [decision]))
  expect(node.textContent).not.toContain(held.brief)
  expect(node.textContent).not.toContain(held.outputFile)
  if (prepare) expect(node.textContent).toContain('Follow-up TASK-2 prepared in Backlog')
  expect(node.textContent).toContain((decision === 'accepted' ? 'Accepted' : 'Declined') + ' linked proposal')
})

it('requires choosing an authorized Desk and sends only the destination identity when preparing a follow-up', async () => {
  const task = { ...board[0], status: 'Review', ownerNode: 'linked', attempt: { runId: 'reservation-run', runNumber: 1 } }
  const support = { projectId: 'support-desk', name: 'Support Desk', seatId: 'triage', seatName: 'Support triage',
    key: 'a'.repeat(64), folder: '/example/private/support' }
  const operations = { projectId: 'operations-desk', name: 'Operations Desk', seatId: 'triage', seatName: 'Operations triage',
    key: 'b'.repeat(64), folder: '/example/private/operations' }
  const held = { id: 'held-id', seatId: 'bookings', expiresAt: Date.now() + 60_000,
    brief: 'Synthetic booking', acceptance: 'Find the duplicate.', followUpDestinations: [support, operations] }
  const receipt = { id: held.id, runId: task.attempt.runId, seatId: held.seatId, decision: 'accepted', decidedAt: Date.now(),
    followUp: { taskId: 'follow-up', taskCode: 'TASK-12', projectId: operations.projectId, projectName: operations.name } }
  const deskHandoffs = vi.fn(async () => ({ handoffs: [], senders: [], recipients: [], linkedOffers: [held] }))
  const prepareLinkedDeskFollowUp = vi.fn(async () => {
    deskHandoffs.mockResolvedValue({ handoffs: [], senders: [], recipients: [], linkedDecisions: [receipt] })
    return receipt
  })
  const { node } = await mount(task, [task], [], { deskHandoffs, prepareLinkedDeskFollowUp })
  const handoffs = node.querySelector('[aria-label="Desk handoffs"]')
  const button = name => [...handoffs.querySelectorAll('button')].find(each => each.textContent === name)
  const select = [...handoffs.querySelectorAll('label')].find(label => label.textContent.startsWith('Desk for follow-up'))?.querySelector('select')
  expect(select).toBeDefined()
  expect(select.value).toBe('')
  expect(button('Accept and prepare').disabled).toBe(true)
  expect(button('Accept proposal').disabled).toBe(false)
  await act(async () => button('Accept and prepare').click())
  expect(prepareLinkedDeskFollowUp).not.toHaveBeenCalled()

  const options = [...select.options]
  expect(options.map(option => option.textContent)).toContain('Support Desk · Support triage')
  const chosen = options.find(option => option.textContent === 'Operations Desk · Operations triage')
  expect(chosen).toBeDefined()
  await act(async () => {
    select.value = chosen.value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(button('Accept and prepare').disabled).toBe(false)
  await act(async () => button('Accept and prepare').click())
  expect(prepareLinkedDeskFollowUp).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, held.id, {
    projectId: operations.projectId, seatId: operations.seatId, key: operations.key,
  })
  expect(handoffs.textContent).toContain('Accepted linked proposal')
  expect(handoffs.textContent).toContain('TASK-12')
  expect(handoffs.textContent).toContain('Operations Desk')
  expect(handoffs.textContent).toContain('Backlog')
  expect(handoffs.textContent).not.toContain(held.brief)
})

it('accepts a linked proposal first, then prepares a follow-up with a still eligible Desk', async () => {
  const task = { ...board[0], status: 'Review', ownerNode: 'linked', attempt: { runId: 'reservation-run', runNumber: 1 } }
  const support = { projectId: 'support-desk', name: 'Support Desk', seatId: 'triage', seatName: 'Support triage', key: 'a'.repeat(64) }
  const operations = { projectId: 'operations-desk', name: 'Operations Desk', seatId: 'routing', seatName: 'Operations routing', key: 'b'.repeat(64) }
  const held = { id: 'held-id', seatId: 'bookings', expiresAt: Date.now() + 60_000, brief: 'Synthetic booking',
    acceptance: 'Find the duplicate.', outputFile: 'booking-report.md', followUpDestinations: [support, operations] }
  const receipt = { id: held.id, runId: task.attempt.runId, seatId: held.seatId, decision: 'accepted', decidedAt: Date.now() }
  const empty = { handoffs: [], senders: [], recipients: [] }
  const acceptedView = destinations => ({ ...empty, linkedDecisions: [{ ...receipt, preparation: { expiresAt: held.expiresAt, destinations } }] })
  const deskHandoffs = vi.fn().mockResolvedValue({ ...empty, linkedOffers: [held] })
  const decideLinkedDeskOffer = vi.fn(async () => {
    deskHandoffs.mockResolvedValue(acceptedView([support, operations]))
    return receipt
  })
  const prepareLinkedDeskFollowUp = vi.fn(async () => {
    const prepared = { ...receipt, followUp: { taskId: 'follow-up', taskCode: 'TASK-12', projectId: operations.projectId, projectName: operations.name } }
    deskHandoffs.mockResolvedValue({ ...empty, linkedDecisions: [prepared] })
    return prepared
  })
  const listeners = new Set()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { tasks: { deskHandoffs, decideLinkedDeskOffer, prepareLinkedDeskFollowUp }, onEvent: listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  } }
  const node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(<TaskDialog task={task} tasks={[task]} projectId={task.projectId} crews={[]} onClose={() => {}} />))
  const handoffs = node.querySelector('[aria-label="Desk handoffs"]')
  const button = name => [...handoffs.querySelectorAll('button')].find(each => each.textContent === name)
  const select = () => handoffs.querySelector('select')
  const projectsChanged = () => act(async () => { for (const listener of [...listeners]) listener({ type: 'projects' }) })
  const choose = key => act(async () => {
    const field = select()
    field.value = key
    field.dispatchEvent(new Event('change', { bubbles: true }))
  })

  await act(async () => button('Accept proposal').click())
  expect(decideLinkedDeskOffer).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, held.id, 'accepted')
  expect(prepareLinkedDeskFollowUp).not.toHaveBeenCalled()
  expect(handoffs.textContent).toContain('Accepted linked proposal · bookings')
  for (const privateText of [held.brief, held.acceptance, held.outputFile]) expect(handoffs.textContent).not.toContain(privateText)
  expect(button('Accept and prepare')).toBeUndefined()
  expect(button('Prepare follow-up')?.disabled).toBe(true)
  await choose(support.key)
  expect(button('Prepare follow-up').disabled).toBe(false)

  deskHandoffs.mockResolvedValue(acceptedView([]))
  await projectsChanged()
  expect(button('Prepare follow-up').disabled).toBe(true)
  expect(handoffs.textContent).not.toContain('Support Desk')
  deskHandoffs.mockResolvedValue(acceptedView([operations]))
  await projectsChanged()
  expect([...select().options].map(option => option.value)).toEqual(['', operations.key])
  expect(select().value).toBe('')
  expect(button('Prepare follow-up').disabled).toBe(true)
  await act(async () => button('Prepare follow-up').click())
  expect(prepareLinkedDeskFollowUp).not.toHaveBeenCalled()

  await choose(operations.key)
  await act(async () => button('Prepare follow-up').click())
  expect(prepareLinkedDeskFollowUp).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id, held.id, {
    projectId: operations.projectId, seatId: operations.seatId, key: operations.key,
  })
  expect(decideLinkedDeskOffer).toHaveBeenCalledOnce()
  expect(handoffs.textContent).toContain('Follow-up TASK-12 prepared in Backlog')
  expect(handoffs.textContent).toContain('Desk for follow-up · Operations Desk')
  expect(button('Prepare follow-up')).toBeUndefined()
})

it.each(['permission reset', 'expiry'])('keeps the accepted linked receipt and withdraws preparation on %s', async reason => {
  vi.useFakeTimers()
  try {
    const task = { ...board[0], status: 'Done', ownerNode: 'linked' }
    const accepted = { id: 'accepted', runId: 'current-run', seatId: 'bookings', decision: 'accepted', decidedAt: Date.now() }
    const history = { ...accepted, id: 'historical', seatId: 'previous-bookings' }
    const declined = { ...accepted, id: 'declined', seatId: 'cancelled-bookings', decision: 'declined' }
    const destination = { projectId: 'support-desk', name: 'Support Desk', seatId: 'triage', seatName: 'Support triage', key: 'a'.repeat(64) }
    const view = receipt => ({ handoffs: [], senders: [], recipients: [], linkedDecisions: [receipt, history, declined] })
    const deskHandoffs = vi.fn().mockResolvedValue(view({ ...accepted, preparation: {
      expiresAt: Date.now() + 60_000, destinations: [destination],
    } }))
    const listeners = new Set()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.perkos = { tasks: { deskHandoffs }, onEvent: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    } }
    const node = document.createElement('div')
    root = createRoot(node)
    await act(async () => root.render(<TaskDialog task={task} tasks={[task]} projectId={task.projectId} crews={[]} onClose={() => {}} />))
    const handoffs = node.querySelector('[aria-label="Desk handoffs"]')
    const buttons = () => [...handoffs.querySelectorAll('button')].filter(each => each.textContent === 'Prepare follow-up')
    expect(buttons()).toHaveLength(1)
    expect(handoffs.textContent).toContain('Support Desk')

    const refresh = Promise.withResolvers()
    deskHandoffs.mockReturnValueOnce(refresh.promise)
    const reset = nodeId => act(async () => {
      for (const listener of [...listeners]) listener({ type: 'node/reset', nodeId, sharingChanged: true })
    })
    if (reason === 'permission reset') {
      await reset('unrelated')
      expect(buttons()).toHaveLength(1)
      expect(deskHandoffs).toHaveBeenCalledOnce()
      await reset(task.ownerNode)
    } else {
      await act(async () => vi.advanceTimersByTimeAsync(60_000))
    }
    expect(deskHandoffs).toHaveBeenCalledTimes(2)
    expect(buttons()).toHaveLength(0)
    expect(handoffs.textContent).not.toContain('Support Desk')
    expect(handoffs.textContent).toContain('Accepted linked proposal · bookings')
    expect(handoffs.textContent).toContain('Accepted linked proposal · previous-bookings')
    expect(handoffs.textContent).toContain('Declined linked proposal · cancelled-bookings')
    await act(async () => refresh.resolve(view(accepted)))
    expect(buttons()).toHaveLength(0)
  } finally {
    vi.useRealTimers()
  }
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

it('opens a saved file from the selected attempt while older hash-only records stay visible', async () => {
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:delivery')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const folderDeliveryFile = vi.fn(async () => btoa('Exact hand-in'))
  const { node } = await mount({ ...reviewTask, folderDeliveries: [
    { runId: 'old', attempt: 1, omitted: 0, files: [{ path: 'report.md', size: 14, sha256: '1'.repeat(64) }] },
    { runId: 'saved', attempt: 2, omitted: 0, copiedOn: 'studio', files: [{ path: 'report.md', size: 13, sha256: '2'.repeat(64), stored: true }] },
  ] })
  window.perkos.tasks.folderDeliveryFile = folderDeliveryFile
  try {
    const [latest, earlier] = node.querySelectorAll('details.delivery-files')
    expect(earlier.querySelector('button')).toBeNull()
    await act(async () => latest.querySelector('button').click())
    expect(folderDeliveryFile).toHaveBeenCalledExactlyOnceWith(reviewTask.id, 'saved', 'report.md')
    expect(latest.querySelector('pre').textContent).toBe('Exact hand-in')
    expect(latest.querySelector('a').download).toBe('report.md')
    await act(async () => latest.querySelector('button').click())
    expect(revokeUrl).toHaveBeenCalledWith('blob:delivery')
  } finally {
    createUrl.mockRestore()
    revokeUrl.mockRestore()
  }
})

it('binds a send-back to the selected criterion from the displayed delivery', async () => {
  const current = { ...reviewTask, acceptance: 'Show the menu\n\nInclude tax', attempt: { runId: 'saved', runNumber: 2 } }
  const { node } = await mount(current)
  window.perkos.tasks.sendBackReviewAnchor = vi.fn(async () => {})
  const button = text => [...node.querySelectorAll('button')].find(each => each.textContent === text)
  await act(async () => button('Send back').click())
  const choice = node.querySelector('.review-note select')
  const note = node.querySelector('#review-note')
  await act(async () => {
    choice.value = '3'
    choice.dispatchEvent(new Event('change', { bubbles: true }))
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(note, 'Please fix this.')
    note.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => button('Send back to the agent').click())
  expect(window.perkos.tasks.sendBackReviewAnchor).toHaveBeenCalledExactlyOnceWith(current.id, 'Please fix this.', reviewDeliveryRevision(current),
    { kind: 'criterion', line: 3, text: 'Include tax' })
})

it('saves an anchored review comment without sending the work back or closing the view', async () => {
  const task = { ...reviewTask, acceptance: 'Include tax', attempt: { runId: 'current', runNumber: 2 } }
  const { node, onClose } = await mount(task)
  window.perkos.tasks.commentOnReview = vi.fn(async () => ({ status: 'recorded', noteId: 'receipt', at: 100 }))
  window.perkos.tasks.sendBackReview = vi.fn()
  const button = text => [...node.querySelectorAll('button')].find(each => each.textContent === text)
  await act(async () => button('Add review comment').click())
  const note = node.querySelector('#review-note')
  const choice = node.querySelector('.review-note select')
  await act(async () => {
    choice.value = '1'
    choice.dispatchEvent(new Event('change', { bubbles: true }))
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(note, 'The total is legible.')
    note.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => button('Save comment').click())
  expect(window.perkos.tasks.commentOnReview).toHaveBeenCalledExactlyOnceWith(task.id, 'The total is legible.',
    reviewCommentRevision(task), { kind: 'criterion', line: 1, text: 'Include tax' })
  expect(node.querySelector('[aria-label="Review comments"]').textContent).toContain('Review comment saved.')
  expect(window.perkos.tasks.sendBackReview).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
})

it('targets a saved file only from its current attempt', async () => {
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:delivery')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const current = { ...reviewTask, attempt: { runId: 'current', runNumber: 2 }, folderDeliveries: [
    { runId: 'earlier', attempt: 1, copiedOn: 'studio', omitted: 0, files: [{ path: 'report.md', size: 3, sha256: '1'.repeat(64), stored: true }] },
    { runId: 'current', attempt: 2, copiedOn: 'studio', omitted: 0, files: [{ path: 'report.md', size: 3, sha256: '2'.repeat(64), stored: true }] },
  ] }
  const { node } = await mount(current)
  window.perkos.tasks.folderDeliveryFile = vi.fn(async () => btoa('123'))
  window.perkos.tasks.sendBackReviewAnchor = vi.fn(async () => {})
  const button = (scope, text) => [...scope.querySelectorAll('button')].find(each => each.textContent === text)
  try {
    const [latest, earlier] = node.querySelectorAll('details.delivery-files')
    await act(async () => button(earlier, 'Open saved copy of report.md').click())
    expect(button(earlier, 'Request changes to report.md')).toBeUndefined()
    await act(async () => button(latest, 'Open saved copy of report.md').click())
    await act(async () => button(latest, 'Request changes to report.md').click())
    expect(node.querySelector('.review-note').textContent).toContain('Attempt 2 · report.md')
    const note = node.querySelector('#review-note')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(note, 'Fix this file.')
      note.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => button(node, 'Send back to the agent').click())
    expect(window.perkos.tasks.sendBackReviewAnchor).toHaveBeenCalledExactlyOnceWith(current.id, 'Fix this file.', reviewDeliveryRevision(current),
      { kind: 'file', runId: 'current', attempt: 2, path: 'report.md', sha256: '2'.repeat(64) })
  } finally {
    createUrl.mockRestore()
    revokeUrl.mockRestore()
  }
})

it('links a criterion to the selected saved file and preserves links from earlier deliveries', async () => {
  const file = { path: 'report.md', size: 12, sha256: '1'.repeat(64), stored: true }
  const delivery = { runId: 'current', attempt: 2, copiedOn: 'studio', files: [file], omitted: 0 }
  const earlier = { ...delivery, runId: 'earlier', attempt: 1 }
  const task = { ...reviewTask, acceptance: 'Include tax', ownerNode: 'studio', attempt: { runId: 'current', runNumber: 2 },
    folderDeliveries: [earlier, delivery], folderCriterionEvidence: [{ runId: 'earlier', links: [
      { line: 1, criterion: 'Earlier criterion', criterionHash: '2'.repeat(64), path: file.path, sha256: file.sha256 },
    ] }] }
  const { node } = await mount(task)
  window.perkos.tasks.linkFolderCriterionEvidence = vi.fn(async () => task)
  const [newest, previous] = node.querySelectorAll('details.delivery-files')
  expect(previous.querySelector('[aria-label="Acceptance evidence"]').textContent).toContain('Earlier criterion · report.md')
  expect(previous.querySelector('select')).toBeNull()
  const [criterion, savedFile] = newest.querySelectorAll('select')
  await act(async () => {
    criterion.value = '1'
    criterion.dispatchEvent(new Event('change', { bubbles: true }))
    savedFile.value = file.path
    savedFile.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const link = [...newest.querySelectorAll('button')].find(button => button.textContent === 'Link evidence')
  await act(async () => link.click())
  expect(window.perkos.tasks.linkFolderCriterionEvidence).toHaveBeenCalledExactlyOnceWith(task.id, criterionEvidenceRevision(task),
    { kind: 'criterion', line: 1, text: 'Include tax' },
    { kind: 'file', runId: 'current', attempt: 2, path: file.path, sha256: file.sha256 })
  expect(newest.textContent).toContain('Evidence linked.')
})

it('asks for another review when the attached attempt has ended', async () => {
  vi.stubGlobal('crypto', webcrypto)
  const task = { ...reviewTask, reviewAttempt: attempt.id, reviews: [attempt] }
  const reviewAgainExact = vi.fn(async () => {})
  const { node } = await mount(task, [task], [], { reviewAgainExact })
  const button = reviewAgainButton(node)
  expect(button).toBeDefined()
  const revision = await reviewAgainRevision(task)
  await act(async () => {
    button.click()
    await vi.waitFor(() => expect(reviewAgainExact).toHaveBeenCalledWith(task.id, revision))
  })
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


it('requests changes from the selected row of the displayed Git review', async () => {
  const { node } = await mount(reviewTask)
  const revision = reviewDeliveryRevision(reviewTask)
  const patch = '1'.repeat(64)
  const file = { path: 'menu.txt', state: 'changed', diff: 'diff --git a/menu.txt b/menu.txt\n@@ -1 +1 @@\n-Tea\n+Coffee\n' }
  window.perkos.tasks.diff = vi.fn(async () => ({
    computer: { name: 'Owner' }, readAt: 0, files: [file],
    versions: [
      { name: 'Current review', reviewPatch: { id: patch, revision }, files: [file] },
      { name: 'Now in the folder', files: [file] },
    ],
  }))
  const send = vi.fn(async () => {})
  window.perkos.tasks.sendBackReviewAnchor = send
  const button = text => [...node.querySelectorAll('button')].find(each => each.textContent === text)
  await act(async () => button('Show the changes').click())
  const changeRow = (input, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const row = node.querySelector('.task-changes input[type="number"]')
  await act(async () => changeRow(row, '2'))
  expect(button('Request changes on this line').disabled).toBe(true)
  await act(async () => changeRow(row, '4'))
  await act(async () => button('Request changes on this line').click())
  expect(node.querySelector('.review-note').textContent).toContain('menu.txt · Diff line 4')
  const note = node.querySelector('#review-note')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(note, 'Use tea.')
    note.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => button('Send back to the agent').click())
  expect(send).toHaveBeenCalledExactlyOnceWith(reviewTask.id, 'Use tea.', revision, { kind: 'git-line', path: 'menu.txt', row: 4, patch })
  const version = node.querySelector('.task-changes select')
  await act(async () => {
    version.value = '1'
    version.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(button('Request changes on this line')).toBeUndefined()
})

it('links a run check to a criterion and keeps earlier evidence visible in Review', async () => {
  const receipt = '12345678-1234-1234-1234-123456789012'
  const task = { ...reviewTask, acceptance: 'Show totals', attempt: { runId: 'new', runNumber: 2 },
    proof: [{ label: 'Build', status: 'passed', command: 'npm run build', at: 100, executionReceipt: receipt }],
    reviewCriterionEvidence: [{ runId: 'old', attempt: 1, revision: 'old-revision',
      links: [{ line: 1, criterion: 'Show prices', criterionHash: '1'.repeat(64), label: 'Earlier check (passed)', artifact: { kind: 'check', receipt } }] }],
  }
  const { node } = await mount(task)
  window.perkos.tasks.linkReviewCriterionEvidence = vi.fn(async () => task)
  const section = node.querySelector('[aria-label="Checks and artifact evidence"]')
  expect(section.textContent).toContain('Attempt 1 · Show prices · Earlier check (passed)')
  const [criterion, evidence] = section.querySelectorAll('select')
  await act(async () => {
    criterion.value = '1'
    criterion.dispatchEvent(new Event('change', { bubbles: true }))
    evidence.value = JSON.stringify({ kind: 'check', receipt })
    evidence.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await act(async () => [...section.querySelectorAll('button')].find(button => button.textContent === 'Link check or artifact').click())
  expect(window.perkos.tasks.linkReviewCriterionEvidence).toHaveBeenCalledExactlyOnceWith(task.id, reviewDeliveryRevision(task),
    { kind: 'criterion', line: 1, text: 'Show totals' }, { kind: 'check', receipt })
  expect(section.querySelector('[role="status"]').textContent).toBe('Evidence linked.')
})

it('opens a screenshot for the exact earlier criterion and shows when its copy is unavailable', async () => {
  const ref = { runId: 'old-run', revision: 'old-revision', line: 1, criterionHash: '1'.repeat(64), sha256: '2'.repeat(64) }
  const task = { ...reviewTask, acceptance: 'Show totals', attempt: { runId: 'new-run', runNumber: 2 },
    reviewCriterionEvidence: [{ runId: ref.runId, revision: ref.revision, attempt: 1, links: [
      { line: ref.line, criterionHash: ref.criterionHash, criterion: 'Show prices', label: 'Browser after fix',
        artifact: { kind: 'capture', sha256: ref.sha256 } },
    ] }],
  }
  const { node } = await mount(task)
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB'
  const read = window.perkos.tasks.reviewCriterionCapture = vi.fn().mockResolvedValueOnce(data)
    .mockRejectedValueOnce(new Error('This saved screenshot is unavailable.'))
  const section = node.querySelector('[aria-label="Checks and artifact evidence"]')
  const preview = () => section.querySelector('button')
  expect(section.textContent).toContain('Attempt 1 · Show prices · Browser after fix')
  await act(async () => preview().click())
  expect(read).toHaveBeenCalledExactlyOnceWith(task.id, task.projectId, ref)
  const image = section.querySelector('img')
  expect(image.getAttribute('src')).toBe('data:image/png;base64,' + data)
  expect(image.alt).toBe('Browser after fix')
  await act(async () => preview().click())
  expect(section.querySelector('img')).toBeNull()
  await act(async () => preview().click())
  expect(section.querySelector('[role="alert"]').textContent).toBe('This saved screenshot is unavailable.')
})

it('discards an open screenshot when the active project changes before the read finishes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const pending = Promise.withResolvers()
  const read = vi.fn().mockReturnValueOnce(pending.promise)
  window.perkos = { tasks: { reviewCriterionCapture: read } }
  const task = { ...reviewTask, projectId: 'first-project', reviewCriterionEvidence: [{ runId: 'old-run', revision: 'old-review', attempt: 1,
    links: [{ line: 1, criterion: 'Show prices', criterionHash: 'a'.repeat(64), label: 'Screenshot', artifact: { kind: 'capture', sha256: 'b'.repeat(64) } }] }] }
  const node = document.createElement('div')
  root = createRoot(node)
  const render = projectId => act(async () => root.render(<ReviewCriterionEvidence task={{ ...task, projectId }} editable={false} />))
  await render('first-project')
  await act(async () => node.querySelector('button').click())
  expect(read).toHaveBeenCalledTimes(1)
  await render('second-project')
  await act(async () => pending.resolve('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB'))
  expect(node.querySelector('img')).toBeNull()
  expect(node.querySelector('button').textContent).toBe('Open screenshot')
  expect(read).toHaveBeenCalledTimes(1)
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


it('keeps historical, reused and current checks readable and offers only the verified result for linking', async () => {
  const verified = '12345678-1234-1234-1234-123456789012'
  const unverified = '22222222-1111-1111-1111-123456789012'
  const task = { ...reviewTask, acceptance: 'Show totals', attempt: { runId: 'run-2', runNumber: 2 }, editedAt: 100, proof: [
    { label: 'Earlier check', command: 'npm run old', status: 'failed', at: 99, note: 'Retained output.' },
    { label: 'Peer check', command: 'npm run peer', status: 'passed', at: 120 },
    { label: 'Reused check', command: 'npm run reuse', status: 'passed', at: 120, reusedFrom: 20 },
    { label: 'Current check', command: 'npm run current', status: 'passed', at: 120 },
    { label: 'Owner check', command: 'npm run owner', status: 'passed', at: 120, executionReceipt: verified },
    { label: 'Unknown receipt', command: 'npm run unknown', status: 'passed', at: 120, executionReceipt: unverified },
  ] }
  const { node } = await mount(task, [task], [], {
    reviewChecks: vi.fn(async () => ['historical', 'peer', 'reused', 'recorded', 'verified', 'unverified']),
  })
  const checks = node.querySelector('[aria-label="Checks of the work"]')
  expect(checks.textContent).toContain('Earlier check · no verified receipt for this delivery')
  expect(checks.textContent).toContain('Retained output.')
  expect(checks.textContent).toContain('Check from a linked computer · no owner execution receipt')
  expect(checks.textContent).toContain('Reused result · no execution receipt for this attempt')
  expect(checks.textContent).toContain('Recorded result · no execution receipt')
  expect(checks.textContent).toContain('Verified for this attempt')
  const [, evidence] = node.querySelectorAll('[aria-label="Checks and artifact evidence"] select')
  expect([...evidence.options].map(option => option.textContent)).toEqual(['Choose evidence', 'Owner check (passed)'])
})


it('sends the displayed review revision with Review again and does not fall back on a stale reply', async () => {
  vi.stubGlobal('crypto', webcrypto)
  const task = { id: 'task', name: 'Build on Studio', projectId: 'project', status: 'Review', statusAt: 1, updatedAt: 2,
    ownerNode: 'studio', ownerCounter: 2, reviewTree: 'second-delivery', reviewRounds: 3, reviewNotice: 'Needs another review.' }
  const reviewAgain = vi.fn()
  const reviewAgainExact = vi.fn().mockRejectedValue(new Error('This review changed. Refresh the task.'))
  const { node } = await mount(task, [task], [], { reviewAgain, reviewAgainExact })
  const revision = await reviewAgainRevision(task)
  await act(async () => {
    reviewAgainButton(node).click()
    await vi.waitFor(() => expect(reviewAgainExact).toHaveBeenCalledWith(task.id, revision))
  })
  expect(node.textContent).toContain('This review changed.')
  expect(reviewAgain).not.toHaveBeenCalled()
})

it('checks the saved review of A after reopening with B and asks for B only after a new click', async () => {
  vi.stubGlobal('crypto', webcrypto)
  const first = { ...reviewTask, ownerNode: 'studio', ownerCounter: 2, reviewAttempt: attempt.id, reviews: [attempt] }
  const current = { ...first, reviewTree: 'replacement', updatedAt: 8 }
  const firstRevision = await reviewAgainRevision(first)
  const currentRevision = await reviewAgainRevision(current)
  const receipt = { status: 'requested', at: 1_800_000_000_000 }
  let saved
  const pendingReviewAgain = vi.fn(async () => saved)
  const requestReviewAgain = vi.fn(async (_id, revision) => {
    saved = { requestId: revision === firstRevision ? 'request-a' : 'request-b', delivery: 'Attempt 1', openedAt: 10 }
    if (saved.requestId === 'request-a') throw new Error('Link lost its reply.')
    return receipt
  })
  const recoverReviewAgain = vi.fn().mockRejectedValueOnce(new Error('This computer is not allowed to approve and merge here.'))
    .mockResolvedValueOnce({ status: 'not-recorded' }).mockResolvedValueOnce(receipt)
  const discardReviewAgain = vi.fn(async () => { saved = undefined })
  const reviewAgainExact = vi.fn()
  const api = { pendingReviewAgain, requestReviewAgain, recoverReviewAgain, discardReviewAgain, reviewAgainExact }
  const click = (node, label) => act(async () => [...node.querySelectorAll('button')].find(button => button.textContent === label).click())

  const { node } = await mount(first, [first], [], api)
  await click(node, 'Review again')
  await act(async () => vi.waitFor(() => expect(requestReviewAgain).toHaveBeenCalledWith(first.id, firstRevision)))
  expect(node.textContent).toContain('Link lost its reply.')
  expect(node.textContent).toContain('Earlier review request · Attempt 1')
  await act(async () => root.unmount())

  const { node: reopened } = await mount(current, [current], [], api)
  expect(recoverReviewAgain).not.toHaveBeenCalled()
  expect(reviewAgainButton(reopened)).toBeUndefined()
  await click(reopened, 'Check earlier review request')
  expect(reopened.querySelector('[role=alert]').textContent).toContain('not allowed to approve and merge')
  await click(reopened, 'Check earlier review request')
  expect(reopened.textContent).toContain('has no receipt for this request yet.')
  await click(reopened, 'Check earlier review request')
  expect(reopened.textContent).toContain('Review requested')
  expect(recoverReviewAgain.mock.calls).toEqual(Array(3).fill([first.id, 'request-a']))
  expect(requestReviewAgain.mock.calls).toEqual([[first.id, firstRevision]])
  await click(reopened, 'Dismiss review request')
  expect(discardReviewAgain).toHaveBeenCalledWith(first.id, 'request-a')
  await click(reopened, 'Review again')
  await act(async () => vi.waitFor(() => expect(requestReviewAgain).toHaveBeenLastCalledWith(current.id, currentRevision)))
  expect(requestReviewAgain).toHaveBeenCalledTimes(2)
  expect(reviewAgainExact).not.toHaveBeenCalled()
})

it('binds Stop to the linked build shown in the task dialog', async () => {
  const task = { id: 'task', name: 'Build on Studio', projectId: 'project', status: 'In progress',
    dispatchState: 'working', ownerNode: 'studio', ownerCounter: 2, agentId: 'builder',
    attempt: { runId: 'active-run', attemptId: 'visible-attempt', runNumber: 3, agentId: 'builder' } }
  const stop = vi.fn()
  const stopExactBuild = vi.fn().mockRejectedValue(new Error('Update Runtime on the computer running this build.'))
  const { node } = await mount(task, [task], [], { stop, stopExactBuild })
  const button = [...node.querySelectorAll('button')].find(each => each.textContent === 'Stop')
  await act(async () => button.click())
  expect(stopExactBuild).toHaveBeenCalledWith(task.id, buildStopRevision(task))
  expect(node.textContent).toContain('Update Runtime on the computer running this build.')
  expect(stop).not.toHaveBeenCalled()
})


it('checks and dismisses the saved stop separately from stopping the displayed Build', async () => {
  const task = { id: 'task', name: 'Replacement Build', projectId: 'project', status: 'In progress',
    dispatchState: 'working', ownerNode: 'studio', ownerCounter: 2, agentId: 'builder',
    attempt: { runId: 'current', attemptId: 'current-attempt', runNumber: 2, agentId: 'builder' } }
  let saved = { requestId: 'old-request', attempt: 1 }
  const pendingBuildStop = vi.fn(async () => saved)
  const requestBuildStop = vi.fn()
  const stop = vi.fn()
  const recoverBuildStop = vi.fn(async () => ({ status: 'requested', runId: 'original' }))
  const dismissBuildStop = vi.fn(async () => { saved = undefined })
  const { node } = await mount(task, [task], [], { pendingBuildStop, requestBuildStop, recoverBuildStop, dismissBuildStop, stop })
  const button = label => [...node.querySelectorAll('button')].find(each => each.textContent === label)
  expect(node.textContent).toContain('Earlier stop request · Attempt 1')
  expect(button('Stop')).toBeUndefined()
  expect(recoverBuildStop).not.toHaveBeenCalled()
  await act(async () => button('Check earlier stop request').click())
  expect(recoverBuildStop).toHaveBeenCalledExactlyOnceWith(task.id, 'old-request')
  expect(node.textContent).toContain('Stop requested for attempt 1.')
  await act(async () => button('Dismiss stop request').click())
  expect(dismissBuildStop).toHaveBeenCalledExactlyOnceWith(task.id, 'old-request')
  expect(button('Stop')).toBeDefined()
  expect(requestBuildStop).not.toHaveBeenCalled()
  expect(stop).not.toHaveBeenCalled()
})
