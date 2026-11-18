// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { SparkyNotes } from '../src/renderer/src/work/SparkyNotes'

let root, container
afterEach(() => {
  act(() => root?.unmount())
  document.body.replaceChildren()
  delete window.runtimeLifecycle
  vi.unstubAllGlobals()
})
const task = (id, extra = {}) => ({ id, name: `Task ${id}`, status: 'Review', result: 'Ready', ...extra })
async function mount(tasks, desktop = true, message = () => ({})) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  if (desktop) window.runtimeLifecycle = {}
  window.perkos = {
    tasks: { approve: vi.fn().mockResolvedValue({}), sendBack: vi.fn().mockResolvedValue(), update: vi.fn().mockResolvedValue({}) },
    coordination: { done: vi.fn().mockResolvedValue() },
  }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(<SparkyNotes projectId="p" questions={tasks.map(t => ({ id: `notice-${t.id}`, taskId: t.id, text: 'Needs review', ...message(t) }))} handled={[]} tasks={tasks} onOpen={vi.fn()} onError={vi.fn()} />))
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
