import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { CloseCycleConfirm } from '../src/renderer/src/work/CloseCycleConfirm'
import { TaskChip } from '../src/renderer/src/work/TaskChip'

function confirmation() {
  const onConfirm = vi.fn()
  const onCancel = vi.fn()
  const dialog = CloseCycleConfirm({ number: 3, onConfirm, onCancel })
  const children = dialog.props.children
  const actions = children[2].props.children
  return { dialog, cancel: actions[0], confirm: actions[1], onConfirm, onCancel }
}

it('Cancel closes the confirmation without closing the cycle, and receives initial focus', () => {
  const view = confirmation()
  expect(view.cancel.props.autoFocus).toBe(true)
  view.cancel.props.onClick()
  view.confirm.props.onClick()
  expect(view.onCancel).toHaveBeenCalledOnce()
  expect(view.onConfirm).not.toHaveBeenCalled()
})

it('Escape cancels through the modal cancel event without closing the cycle', () => {
  const view = confirmation()
  const preventDefault = vi.fn()
  view.dialog.props.onCancel({ preventDefault })
  expect(preventDefault).toHaveBeenCalledOnce()
  expect(view.onCancel).toHaveBeenCalledOnce()
  expect(view.onConfirm).not.toHaveBeenCalled()
})

it('Close cycle invokes the action only once even with repeated clicks', () => {
  const view = confirmation()
  view.confirm.props.onClick()
  view.confirm.props.onClick()
  expect(view.onConfirm).toHaveBeenCalledOnce()
  expect(view.onCancel).not.toHaveBeenCalled()
})

it('long task names use the single-line shrinking link with a full title', () => {
  const task = { code: 'PK-42', name: 'A long task name '.repeat(30), status: 'In progress' }
  const html = renderToStaticMarkup(createElement(TaskChip, { task, onOpen: vi.fn(), onRemove: vi.fn() }))
  expect(html).toContain(`title="${task.code} ${task.name}"`)
  expect(html).toContain('class="parent-chip-link"')
  expect(html).toContain('class="parent-chip-remove"')
  const css = readFileSync(new URL('../src/renderer/src/styles.css', import.meta.url), 'utf8')
  const link = css.match(/\.parent-chip-link \{([^}]+)\}/)[1]
  for (const rule of ['flex: 1', 'min-width: 0', 'white-space: nowrap', 'overflow: hidden', 'text-overflow: ellipsis']) expect(link).toContain(rule)
  expect(css).not.toMatch(/\.parent-chip button\s*\{/)
  const readOnly = renderToStaticMarkup(createElement(TaskChip, { task, onOpen: vi.fn() }))
  expect(readOnly).toContain('· In progress')
  expect(readOnly).not.toContain('parent-chip-remove')
})
