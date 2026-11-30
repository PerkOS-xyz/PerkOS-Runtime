// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BoardStore } from '../src/renderer/src/work/activity-store'
import { BulkMergeApproval } from '../src/renderer/src/work/BulkMergeApproval'
import { OnDevice } from '../src/renderer/src/remote/device'

const project = { id: 'p', name: 'Runtime changes', review: 'person', merger: { nodeId: 'studio', agentId: 'a', name: 'Studio' } }
const task = id => ({ id, projectId: 'p', name: `Change ${id}`, code: `TASK-${id}`, status: 'Review',
  dispatchState: 'awaiting_merge', approvalBy: 'person', approvedHead: 'abc', pr: `https://github.com/a/b/pull/${id}`,
  mergeRequest: { id: `r${id}`, head: 'abc', pr: `https://github.com/a/b/pull/${id}`, state: 'ready', summary: 'A reviewed change', reason: '' } })
let root, host, tasks, onOpenTask, boards, read
const snapshot = () => ({ type: 'tasks', projectId: project.id, tasks: structuredClone(tasks) })
const publish = () => boards.handle(snapshot())
const button = label => [...host.querySelectorAll('button')].find(button => button.textContent === label)
const click = element => act(async () => element.click())
const render = (device = false) => act(async () => root.render(<OnDevice.Provider value={device}>
  <BulkMergeApproval boards={boards} project={project} tasks={tasks} onOpenTask={onOpenTask} />
</OnDevice.Provider>))
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  tasks = [task('1'), task('2')]
  read = vi.fn(async () => snapshot())
  boards = new BoardStore(read)
  await boards.ensure(project.id)
  onOpenTask = vi.fn()
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  HTMLDialogElement.prototype.showModal = vi.fn(function () { this.open = true })
  HTMLDialogElement.prototype.close = vi.fn(function () { this.open = false })
  window.perkos = { projects: { list: vi.fn(async () => [project]) }, tasks: {
    list: vi.fn(async () => tasks), mergeDecision: vi.fn(async id => { tasks.find(task => task.id === id).status = 'Done'; publish() }),
  } }
})
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals()
  delete HTMLDialogElement.prototype.showModal; delete HTMLDialogElement.prototype.close
})

it('opens a real dialog, selects nothing initially and shows the reviewed PRs before merging', async () => {
  await render(); await click(button('Review ready merges (2)'))
  const dialog = host.querySelector('dialog')
  expect(dialog.open).toBe(true)
  expect(HTMLDialogElement.prototype.showModal).toHaveBeenCalledOnce()
  expect(button('Merge selected (0)').disabled).toBe(true)
  expect(dialog.textContent).toContain('https://github.com/a/b/pull/1')
  expect(dialog.textContent).toContain('Head abc')
  await click(host.querySelector('.bulk-merge-list input'))
  await click(button('Merge selected (1)'))
  expect(window.perkos.tasks.mergeDecision.mock.calls).toEqual([['1', 'r1', true]])
  expect(host.querySelector('.bulk-merge-results').textContent).toContain('Merged')
  expect(window.perkos.tasks.list).not.toHaveBeenCalled()
  expect(read).toHaveBeenCalledOnce()
})

it('selects all ready merges and reports a failed request without clearing it', async () => {
  window.perkos.tasks.mergeDecision.mockImplementation(async id => {
    if (id === '1') throw new Error('Checks failed')
    tasks.find(task => task.id === id).status = 'Done'
    publish()
  })
  await render(); await click(button('Review ready merges (2)'))
  await click(host.querySelector('.bulk-merge-body > label input'))
  await click(button('Merge selected (2)'))
  expect(window.perkos.tasks.mergeDecision).toHaveBeenCalledTimes(2)
  expect(host.querySelector('[role="alert"]').textContent).toContain('Checks failed')
  expect(tasks[0].status).toBe('Review')
})

it('opens task evidence without accepting anything and hides the feature on paired devices', async () => {
  await render(); await click(button('Review ready merges (2)'))
  await click(button('Open task and evidence'))
  expect(onOpenTask).toHaveBeenCalledWith(tasks[0])
  expect(window.perkos.tasks.mergeDecision).not.toHaveBeenCalled()
  await render(true)
  expect(host.textContent).toBe('')
})

it('blocks duplicate clicks and stops remaining decisions when the person closes the dialog', async () => {
  let finish
  const waiting = new Promise(resolve => { finish = resolve })
  window.perkos.tasks.mergeDecision.mockImplementation(async id => { await waiting; tasks.find(task => task.id === id).status = 'Done' })
  await render(); await click(button('Review ready merges (2)'))
  await click(host.querySelector('.bulk-merge-body > label input'))
  await click(button('Merge selected (2)'))
  expect(button('Sending decisions…').disabled).toBe(true)
  expect(button('Sending decisions…').getAttribute('aria-busy')).toBe('true')
  expect(host.querySelector('[role="status"] .bulk-merge-spinner')?.getAttribute('aria-hidden')).toBe('true')
  expect(host.querySelector('[role="status"]').textContent).toContain('Sending decision 1 of 2: TASK-1')
  await click(button('Sending decisions…'))
  await click(button('Stop remaining and close'))
  await act(async () => finish())
  expect(window.perkos.tasks.mergeDecision).toHaveBeenCalledTimes(1)
  expect(tasks[1].status).toBe('Review')
})

it('finishes submission while remote checks continue and explains that the person can close the dialog', async () => {
  window.perkos.tasks.mergeDecision.mockImplementation(id => {
    tasks.find(task => task.id === id).mergeRequest.state = 'merging'
    publish()
    return new Promise(() => {})
  })
  await render(); await click(button('Review ready merges (2)'))
  await click(host.querySelector('.bulk-merge-body > label input'))
  await click(button('Merge selected (2)'))
  expect(window.perkos.tasks.mergeDecision).toHaveBeenCalledTimes(2)
  expect(button('Close').disabled).toBe(false)
  expect(host.querySelector('.bulk-merge-spinner')).toBeNull()
  expect(button('Merge selected (0)').getAttribute('aria-busy')).toBe('false')
  expect(host.querySelector('[role="status"]').textContent).toContain('2 accepted; 0 merged; 0 need attention')
  expect(host.querySelector('[role="status"]').textContent).toContain('Close this dialog to follow them')
  expect(host.querySelector('.bulk-merge-results').textContent).toContain('Integration and checks continue on the board')
})
