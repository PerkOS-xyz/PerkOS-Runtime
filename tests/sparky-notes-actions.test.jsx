// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ProjectNotifications } from '../src/renderer/src/work/ProjectNotifications'

let root, container
afterEach(() => {
  act(() => root?.unmount())
  document.body.replaceChildren()
  delete window.runtimeLifecycle
  vi.unstubAllGlobals()
})
const task = (id, extra = {}) => ({ id, name: `Task ${id}`, status: 'Review', result: 'Ready', ...extra })
async function mount(tasks, desktop = true, message = () => ({}), handled = []) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  if (desktop) window.runtimeLifecycle = {}
  window.perkos = {
    tasks: { approve: vi.fn().mockResolvedValue({}), sendBack: vi.fn().mockResolvedValue(), update: vi.fn().mockResolvedValue({}) },
    coordination: { act: vi.fn().mockResolvedValue(), done: vi.fn().mockResolvedValue() },
  }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const onOpen = vi.fn()
  const onToggle = vi.fn()
  await act(async () => root.render(<ProjectNotifications count={tasks.length} open onToggle={onToggle} projectId="p"
    questions={tasks.map(t => ({ id: `notice-${t.id}`, taskId: t.id, text: 'Needs review', ...message(t) }))}
    handled={handled} tasks={tasks} onOpen={onOpen} onError={vi.fn()} />))
  return { onOpen, onToggle }
}
const button = label => [...container.querySelectorAll('button')].find(element => element.textContent === label)
const click = async element => { await act(async () => element.click()) }

it('tags the send-back notice with the primary reason at the time of the notice', async () => {
  await mount([task('one', { reviews: [
    { state: 'sent back', finishedAt: 1, reasons: ['evidence', 'defect'] },
    { state: 'sent back', finishedAt: 3, reasons: ['other'] },
  ] })], true, () => ({ text: 'Stopped after 3 reviewer rounds', ts: 2 }))
  expect(container.querySelector('.sparky-note-headline .option-tag').textContent).toBe('evidence')
})

async function type(value) {
  const input = container.querySelector('input:not([type="checkbox"])')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('approves a notice and removes it after success', async () => {
  await mount([task('one', { worktree: '/work' })])
  await click(button('Approve and open a pull request'))
  expect(window.perkos.tasks.approve).toHaveBeenCalledWith('one')
  expect(window.perkos.coordination.done).toHaveBeenCalledWith('p', 'notice-one')
  expect(container.querySelector('.sparky-note')).toBeNull()
})

it('requires a note and sends it with Enter through the inline form', async () => {
  await mount([task('one')])
  await click(button('Send back'))
  expect(button('Send back').disabled).toBe(true)
  await act(async () => container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(window.perkos.tasks.sendBack).not.toHaveBeenCalled()
  await type('  Please fix the labels  ')
  await act(async () => container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(window.perkos.tasks.sendBack).toHaveBeenCalledWith('one', 'Please fix the labels')
  expect(container.querySelector('.sparky-note')).toBeNull()
})

it('offers Mark done for merged work instead of approval', async () => {
  await mount([task('one', { mergeRequest: { mergedAt: 1 } })])
  expect(button('Approve')).toBeUndefined()
  expect(button('Send back')).toBeUndefined()
  await click(button('Mark done'))
  expect(window.perkos.tasks.update).toHaveBeenCalledWith('one', { status: 'Done' })
})

it('approves selected tasks sequentially and reports a failure by name', async () => {
  await mount([task('one'), task('two'), task('three')])
  let finish
  window.perkos.tasks.approve.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockRejectedValueOnce(new Error('Could not push'))
  await click(container.querySelector('[aria-label="Select all"]'))
  await click(button('Approve 3'))
  expect(window.perkos.tasks.approve.mock.calls).toEqual([['one']])
  await act(async () => finish({}))
  expect(window.perkos.tasks.approve.mock.calls).toEqual([['one'], ['two'], ['three']])
  expect(container.querySelector('[role="status"]').textContent).toContain('2 succeeded; Failed: Task two: Could not push')
  expect(container.querySelectorAll('.sparky-note')).toHaveLength(1)
  expect(container.querySelector('[role="alert"]').textContent).toBe('Could not push')
})

it('offers only applicable bulk actions and sends one note to all selected tasks', async () => {
  await mount([task('one'), task('two'), task('merged', { reviewNotice: 'Merged by Sparky' }), task('backlog', { status: 'Backlog' })])
  await click(container.querySelector('[aria-label="Select all"]'))
  expect(button('Approve 2')).toBeDefined()
  expect(button('Mark 1 done')).toBeDefined()
  await click(button('Send back 2'))
  await type('Fix both')
  await click(button('Send back 2'))
  expect(window.perkos.tasks.sendBack.mock.calls).toEqual([['one', 'Fix both'], ['two', 'Fix both']])
  expect(container.querySelector('[role="status"]').textContent).toBe('2 succeeded')
})

it('keeps notices visible on a paired device without decision or selection controls', async () => {
  await mount([task('one'), task('merged', { mergeRequest: { mergedAt: 1 } })], false)
  expect(container.querySelectorAll('.sparky-note')).toHaveLength(2)
  for (const label of ['Approve', 'Send back', 'Mark done']) expect(button(label)).toBeUndefined()
  expect(container.querySelector('input')).toBeNull()
})

it('keeps a failed individual decision and its reason in the notice', async () => {
  await mount([task('one')])
  window.perkos.tasks.approve.mockRejectedValueOnce(new Error('Offline'))
  await click(button('Approve'))
  expect(container.querySelector('[role="alert"]').textContent).toBe('Offline')
  expect(button('Approve').disabled).toBe(false)
})

it('puts decisions ahead of suggestions and keeps the original notice controls', async () => {
  const suggestion = task('suggestion', { status: 'Backlog' })
  const stopped = task('stopped', { code: 'TASK-42' })
  const approval = task('approval', { worktree: '/work' })
  const { onOpen, onToggle } = await mount([suggestion, stopped, approval], true, item => {
    if (item === suggestion) return { action: { kind: 'accept-rule', label: 'Accept', rule: 'Keep the test output' } }
    if (item === stopped) return { text: 'Stopped after 3 reviewer rounds', detail: 'Check the labels.' }
    return { text: 'Waiting for approval' }
  }, [{ id: 'handled', answer: 'Sparky retried the checks' }])
  expect([...container.querySelectorAll('h3')].map(node => node.textContent)).toEqual(['Needs your decision', 'Suggestions to accept'])
  expect([...container.querySelectorAll('.sparky-note-task')].map(node => node.textContent)).toEqual(['Task stopped', 'Task approval', 'Task suggestion'])
  expect(container.querySelector('.sparky-note-headline').textContent).toContain('Stopped after 3 reviewer rounds')
  expect(button('Approve and open a pull request')).toBeTruthy()
  expect(container.querySelector('summary').textContent).toBe('Sparky handled 1 lately')
  await click(button('Show reviewer note'))
  expect(container.querySelector('.sparky-note-detail').textContent).toBe('Check the labels.')
  await click(container.querySelector('[aria-label="Select Task stopped"]'))
  expect(button('Approve 1')).toBeTruthy()
  await click(button('Accept'))
  expect(window.perkos.coordination.act).toHaveBeenCalledExactlyOnceWith('p', 'notice-suggestion')
  await click(container.querySelector('[aria-label="Done"]'))
  expect(window.perkos.coordination.done).toHaveBeenCalledExactlyOnceWith('p', 'notice-stopped')
  await click(button('Open'))
  expect(onOpen).toHaveBeenCalledWith(stopped)
  await click(button('TASK-42'))
  expect(onOpen).toHaveBeenCalledTimes(2)
  expect(onToggle.mock.calls).toEqual([[false], [false]])
})
