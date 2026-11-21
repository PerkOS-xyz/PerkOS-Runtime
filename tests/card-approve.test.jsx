// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'
import { REVIEW_UPDATE_DRAINING } from '../src/shared/review-exits'

vi.mock('../src/renderer/src/work/BoardMotion', () => ({ BoardMotion: ({ children }) => children, BoardCardMotion: ({ children }) => <li>{children}</li> }))
vi.mock('../src/renderer/src/work/CardActivity', () => ({ CardActivity: () => <span>Working</span> }))
vi.mock('../src/renderer/src/work/Dialogs', () => ({ STATUSES: ['Backlog', 'In progress', 'Review', 'Done'], TaskDialog: () => <div role="dialog" /> }))
const project = { id: 'p', name: 'Board', goal: '', review: 'person' }
const task = { id: 't', projectId: 'p', name: 'Review this', prompt: '', status: 'Review', priority: 'High', createdAt: 0, updatedAt: 0, worktree: '/task' }
let root, host
afterEach(async () => {
  if (root) await act(async () => root.unmount())
  host?.remove()
  root = undefined
  vi.unstubAllGlobals()
})
async function render(patch = {}, approve = vi.fn().mockResolvedValue(undefined), work = [], agents = [], computer = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { tasks: { approve }, coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} }
  if (!root) {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  }
  const crews = [{ nodeId: 'local', name: 'This computer', short: 'This computer', local: true, offline: false, agents, ...computer }]
  await act(async () => root.render(<ProjectBoard project={project} tasks={[{ ...task, ...patch }]} agents={agents} crews={crews} work={work} onEdit={() => {}} />))
  return host.querySelector('.board-card-approve')
}
it.each([
  ['queued', 'configured-model', undefined, 'Builder · configured-model'],
  ['queued', 'configured-model', { model: 'previous-run' }, 'Builder · configured-model'],
  ['queued', '', undefined, 'Builder'],
  ['working', 'configured-model', undefined, 'Builder · configured-model'],
  ['working', 'configured-model', { model: '' }, 'Builder · configured-model'],
  ['working', 'configured-model', { model: 'reported-model' }, 'Builder · reported-model'],
])('shows the model for a %s task with configuration %j and report %j', async (dispatchState, model, observedRuntime, label) => {
  const agent = { id: 'builder', name: 'Builder', role: 'builder', runtime: 'codex', model }
  await render({ status: 'In progress', agentId: agent.id, dispatchState, observedRuntime }, undefined, [], [agent])
  expect(host.querySelector('.board-card-agent').textContent).toBe(label)
})
it('shows the tooltip and accessible name, including tasks without a folder', async () => {
  const button = await render()
  expect(button.title).toBe('Approve and open a pull request')
  expect(button.getAttribute('aria-label')).toBe(button.title)
  expect((await render({ worktree: undefined })).getAttribute('aria-label')).toBe('Approve')
})
it('hides the computer update line while the task waits for the person', async () => {
  await render({ ownerNode: 'local', result: 'Ready' }, undefined, [], [], { updatingTo: 'abcdef0' })
  const card = host.querySelector('.board-card')
  expect(card.textContent).toContain('Ready for your review')
  expect(card.textContent).not.toContain('abcdef0')
})
it('shows the computer update line when an update interrupted the review', async () => {
  await render({ ownerNode: 'local', reviewNotice: REVIEW_UPDATE_DRAINING }, undefined, [], [], { updatingTo: 'abcdef0' })
  expect(host.querySelector('.board-card-waits').textContent).toBe('Waits for This computer to update to abcdef0')
})
it.each([{ status: 'Backlog' }, { status: 'In progress' }, { status: 'Done' }, { dispatchState: 'awaiting_merge' }, { dispatchState: 'working' }, { dispatchState: 'queued' }, { reviewNotice: 'Merged by Sparky' }])('hides approval for %j', async patch => {
  expect(await render(patch)).toBeNull()
})
it('hides approval while local work is running', async () => {
  expect(await render({}, undefined, [{ taskId: 't', state: 'working', text: '' }])).toBeNull()
})
it('approves once, stays busy while pending, and leaves the dialog closed', async () => {
  let finish
  const approve = vi.fn(() => new Promise(resolve => { finish = resolve }))
  const button = await render({}, approve)
  await act(async () => { button.click(); button.click() })
  expect(approve).toHaveBeenCalledExactlyOnceWith('t')
  expect(button.disabled).toBe(true)
  expect(button.getAttribute('aria-busy')).toBe('true')
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  await act(async () => finish())
  await render({ dispatchState: 'awaiting_merge', pr: 'https://github.com/a/b/pull/1' }, approve)
  expect(host.querySelector('.board-card-approve')).toBeNull()
  expect(host.querySelector('.board-card-pr').textContent).toContain('waiting for its merge')
})
it.each(['Enter', ' '])('supports native keyboard activation with %j', async key => {
  const approve = vi.fn().mockResolvedValue(undefined)
  const button = await render({}, approve)
  button.focus()
  expect(document.activeElement).toBe(button)
  // jsdom does not synthesize the browser default click for keyboard events.
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  await act(async () => {
    expect(button.dispatchEvent(event)).toBe(true)
    button.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }))
    button.click()
  })
  expect(button.tagName).toBe('BUTTON')
  expect(approve).toHaveBeenCalledExactlyOnceWith('t')
  expect(host.querySelector('[role="dialog"]')).toBeNull()
})
it('shows approval failures on the card', async () => {
  const message = 'This computer is updating. Try again after it restarts.'
  const button = await render({}, vi.fn().mockRejectedValue(new Error(message)))
  await act(async () => button.click())
  expect(host.querySelector('.board-card [role="alert"]').textContent).toBe(message)
  expect(button.disabled).toBe(false)
})
it('keeps controls separate and the card keyboard reachable', async () => {
  await render()
  const card = host.querySelector('.board-card')
  const interactive = 'button, a, input, select, textarea, [role="button"]'
  expect(card.matches(interactive)).toBe(false)
  for (const control of card.querySelectorAll(interactive)) expect(control.querySelector(interactive)).toBeNull()
  const open = card.querySelector('.board-card-open')
  open.focus()
  expect(document.activeElement).toBe(open)
  await act(async () => open.click())
  expect(host.querySelector('[role="dialog"]')).not.toBeNull()
})

it('updates the card and needs-you count as approval opens the pull request', async () => {
  await render({ result: 'Done', reviewNotice: 'Stopped after 3 reviewer rounds.' })
  expect(host.querySelector('.needs-you')?.textContent).toContain('1 need you')
  await render({ result: 'Done', reviewNotice: 'Approved by the person.' })
  expect(host.querySelector('.board-card-review')?.textContent).toBe('You approved it. Opening the pull request.')
  expect(host.querySelector('.needs-you')).toBeNull()
  await render({ result: 'Done', reviewNotice: 'Approved by the person.', dispatchState: 'awaiting_merge' })
  expect(host.querySelector('.board-card-review')?.textContent).toBe('You approved it. Waiting for its merge turn.')
  expect(host.textContent).not.toContain('The person stopped it')
  expect(host.querySelector('.needs-you')).toBeNull()
})

it.each([
  'Waiting for the project merge turn for 12s (held by TASK-343 for 30s).',
  'Merge checks on Omarchy exceeded the project merge turn limit after 3m 10s. The merge will try again.',
])('shows the merge turn notice after approval: %s', async reviewNotice => {
  await render({ result: 'Done', approvalBy: 'person', dispatchState: 'awaiting_merge', reviewNotice })
  expect(host.querySelector('.board-card-live')?.textContent).toBe(reviewNotice)
  expect(host.querySelector('.board-card-review')).toBeNull()
  expect(host.querySelector('.needs-you')).toBeNull()
})

it('shows a stopped reviewer-approved merge and asks for the person', async () => {
  const reviewNotice = 'Merge checks take longer than the project allows on Mac Studio. The last try ran for 10m 0s.'
  await render({ result: 'Done', approvalBy: 'reviewer', dispatchState: 'awaiting_merge', reviewNotice })
  expect(host.querySelector('.board-card-live')?.textContent).toBe(reviewNotice)
  expect(host.querySelector('.needs-you')?.textContent).toContain('1 need you')
})
