// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { TaskDialog } from '../src/renderer/src/work/Dialogs'

let root
afterEach(() => { act(() => root?.unmount()); vi.unstubAllGlobals() })

it.each(['In progress', 'Done'])('saves a new task with a %s wait and starts only when Done', async status => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const create = vi.fn(async fields => ({ ...fields, id: 'child' }))
  const start = vi.fn(async () => {})
  window.perkos = { tasks: { create, start } }
  const parent = { id: 'parent', code: 'TASK-37', name: 'First', status }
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
    wait.value = 'parent'
    wait.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const select = [...node.querySelectorAll('select')].find(each => [...each.options].some(option => option.value === 'here|'))
  await act(async () => {
    select.value = 'here|'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const label = status === 'Done' ? 'Have Sparky pick and start' : 'Add, start when TASK-37 is Done'
  const button = [...node.querySelectorAll('button')].find(each => each.textContent === label)
  expect(button).toBeDefined()
  await act(async () => button.click())
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: 'After', status: 'Backlog', parents: ['parent'] }))
  expect(start).toHaveBeenCalledTimes(status === 'Done' ? 1 : 0)
})
