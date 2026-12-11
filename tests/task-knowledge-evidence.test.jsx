// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { TaskDialog } from '../src/renderer/src/work/Dialogs'

let root
afterEach(() => {
  act(() => root?.unmount())
  vi.unstubAllGlobals()
})

it('rechecks Knowledge evidence when a source restriction changes while it is visible', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const task = { id: 'task', code: 'TASK-4', projectId: 'project', name: 'Synthetic task', status: 'Review', ownerNode: 'local', attempt: { runId: 'source-run', runNumber: 2 } }
  let notify
  const stop = vi.fn()
  const knowledgeEvidence = vi.fn(async () => ({ attempt: 2, sources: [
    { title: 'Procedure', state: 'available', kind: 'match' },
  ], previous: [
    { runId: 'old-run', attempt: 1, sources: [{ title: 'Old procedure', state: 'changed', kind: 'excerpt' }] },
    { runId: 'legacy-run', sources: [{ title: 'Legacy procedure', state: 'available', kind: 'rule' }] },
  ], reviewer: [{ reviewId: 'review-1', deliveryId: 'source-run', attempt: 2, round: 1, part: { index: 2, total: 3 },
    sources: [{ title: 'Reviewer checklist', state: 'available', kind: 'rule' }],
  }] }))
  window.perkos = { tasks: { knowledgeEvidence }, onEvent: listener => { notify = listener; return stop } }
  const node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(<TaskDialog task={task} tasks={[task]} projectId={task.projectId} crews={[]} onClose={() => {}} />))
  expect(knowledgeEvidence).not.toHaveBeenCalled()
  const details = [...node.querySelectorAll('details')].find(each => each.firstChild?.textContent === 'Knowledge sources')
  await act(async () => {
    details.open = true
    details.dispatchEvent(new Event('toggle', { bubbles: true }))
  })
  expect(knowledgeEvidence).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id)
  expect(details.textContent).toContain('Procedure')
  expect(details.textContent).toContain('Attempt 1 · earlier run')
  expect(details.textContent).toContain('Old procedure')
  expect(details.textContent).toContain('Earlier recorded run')
  expect(details.textContent).toContain('Legacy procedure')
  expect(details.textContent).toContain('Builder sources')
  expect(details.textContent).toContain('Reviewer sources')
  expect(details.textContent).toContain('Delivery 2 · Round 1 · Part 2 of 3')
  expect(details.textContent).toContain('Reviewer checklist')
  knowledgeEvidence.mockResolvedValue({ attempt: 2, sources: [{ state: 'restricted', kind: 'match' }], previous: [
    { runId: 'old-run', attempt: 1, sources: [{ state: 'restricted', kind: 'excerpt' }] },
    { runId: 'legacy-run', sources: [{ state: 'unavailable', kind: 'rule' }] },
  ], reviewer: [{ reviewId: 'review-1', deliveryId: 'source-run', attempt: 2, round: 1, part: { index: 2, total: 3 },
    sources: [{ state: 'restricted', kind: 'rule' }],
  }] })
  await act(async () => notify({ type: 'knowledge/privacy' }))
  expect(details.textContent).toContain('Restricted source')
  expect(details.textContent).not.toContain('Procedure')
  expect(details.textContent).not.toContain('Old procedure')
  expect(details.textContent).not.toContain('Legacy procedure')
  expect(details.textContent).not.toContain('Reviewer checklist')
  knowledgeEvidence.mockResolvedValue({ attempt: 2, sources: [], reviewer: [
    { reviewId: 'review-2', deliveryId: 'source-run', attempt: 2, round: 2, sources: [{ title: 'New review rule', state: 'available', kind: 'rule' }] },
  ] })
  const updated = { ...task, reviews: [{ id: 'review-2', round: 2, agentName: 'Reviewer', nodeName: 'Laptop',
    state: 'approved', finishedAt: Date.now(), note: 'Checked the work.',
  }] }
  await act(async () => root.render(<TaskDialog task={updated} tasks={[updated]} projectId={task.projectId} crews={[]} onClose={() => {}} />))
  expect(details.textContent).toContain('New review rule')
  const transferred = { ...updated, ownerNode: 'remote' }
  await act(async () => root.render(<TaskDialog task={transferred} tasks={[transferred]} projectId={task.projectId} crews={[]} onClose={() => {}} />))
  const transferredDetails = [...node.querySelectorAll('details')].find(each => each.firstChild?.textContent === 'Knowledge sources')
  expect(transferredDetails.open).toBe(false)
  await act(async () => root.unmount())
  expect(stop).toHaveBeenCalledTimes(2)
  root = undefined
})

it('groups the local task chat by reply and hides sources on reassignment', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const task = { id: 't1', code: 'TASK-15', projectId: 'project', name: 'Synthetic task', status: 'Backlog', ownerNode: 'local' }
  const crews = [{ nodeId: 'local', name: 'Laptop', short: 'Laptop', local: true, offline: false, agents: [] }]
  let notify
  const knowledgeEvidence = vi.fn(async () => ({
    first: [{ title: 'Earlier note', state: 'available', kind: 'match' }],
    second: [{ title: 'Later note', state: 'available', kind: 'excerpt' }],
  }))
  window.perkos = { chats: { knowledgeEvidence, history: vi.fn(async () => [
    { id: 'first', at: Date.now(), role: 'assistant' }, { id: 'second', at: Date.now(), role: 'assistant' },
  ]) }, onEvent: listener => { notify = listener; return () => {} } }
  const node = document.createElement('div')
  root = createRoot(node)
  const render = value => root.render(<TaskDialog task={value} tasks={[value]} projectId={task.projectId} crews={crews} onClose={() => {}} />)
  await act(async () => render(task))
  expect(knowledgeEvidence).toHaveBeenCalledExactlyOnceWith('task-t1', ['first', 'second'])
  const details = [...node.querySelectorAll('details')].find(each => each.firstChild?.textContent === 'Task chat sources')
  details.open = true
  expect(details.textContent).toContain('Later note')
  expect(details.textContent).toContain('Earlier note')
  knowledgeEvidence.mockResolvedValue({
    first: [{ state: 'restricted', kind: 'match' }], second: [{ title: 'Later note', state: 'available', kind: 'excerpt' }],
  })
  await act(async () => notify({ type: 'knowledge/privacy' }))
  expect(details.open).toBe(true)
  expect(details.textContent).not.toContain('Earlier note')
  expect(details.textContent).toContain('Restricted source')
  await act(async () => render({ ...task, ownerNode: 'remote' }))
  expect(node.textContent).not.toContain('Task chat sources')
})
