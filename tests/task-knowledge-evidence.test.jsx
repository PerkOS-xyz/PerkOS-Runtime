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
  const task = { id: 'task', code: 'TASK-4', projectId: 'project', name: 'Synthetic task', status: 'Review', attempt: { runId: 'source-run', runNumber: 1 } }
  let notify
  const stop = vi.fn()
  const knowledgeEvidence = vi.fn(async () => ({ attempt: 1, sources: [
    { title: 'Procedure', state: 'available', kind: 'match' },
  ] }))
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
  knowledgeEvidence.mockResolvedValue({ attempt: 1, sources: [{ state: 'restricted', kind: 'match' }] })
  await act(async () => notify({ type: 'knowledge/privacy' }))
  expect(details.textContent).toContain('Restricted source')
  expect(details.textContent).not.toContain('Procedure')
  await act(async () => root.unmount())
  expect(stop).toHaveBeenCalledOnce()
  root = undefined
})
