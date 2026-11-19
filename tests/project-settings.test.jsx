// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectSettings, reviewMergeSummary } from '../src/renderer/src/work/ProjectSettings'
import { OnDevice } from '../src/renderer/src/remote/device'
import { CloseCycleConfirm } from '../src/renderer/src/work/CloseCycleConfirm'

let root, container, api, close
const project = { id: 'p', key: 'TASK', folder: '/work', review: 'person', mergeSensitivePaths: ['a/**', 'b/**', 'c/**', 'd/**', 'e/**'], mergeMaxLines: 600 }
const crews = [{ nodeId: 'mac', short: 'Mac Studio · fba0101', agents: [{ id: 'codex', name: 'Codex', role: 'developer' }] }]
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  root = createRoot(container)
  close = vi.fn()
  api = Object.fromEntries(['setRebalanceWaiting', 'setAccess', 'setSelfRepair', 'setReview', 'setMerger', 'setRouter', 'setMergeAfterApproval', 'setMergePolicy', 'setAllowed', 'update', 'clearFolder', 'pickFolder', 'setFolderPath', 'setReviewLimit'].map(name => [name, vi.fn().mockResolvedValue(project)]))
  window.perkos = { projects: api, folders: { info: vi.fn().mockResolvedValue({ picker: true }) } }
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
})
afterEach(() => { act(() => root.unmount()); vi.useRealTimers() })
async function render(props = {}) { await act(async () => root.render(<ProjectSettings project={project} crews={crews} readOnly={false} onCloseCycle={close} {...props} />)) }
function field(label) { const element = [...container.querySelectorAll('label')].find(item => item.textContent === label); return container.querySelector(`[id="${element.htmlFor}"]`) }
async function change(element, value, blur = false) {
  await act(async () => {
    const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value)
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
    if (blur) element.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  })
}
async function click(text) { await act(async () => [...container.querySelectorAll('button')].find(button => button.textContent === text).click()) }

it('exports the project audit and reports a saved file', async () => {
  let finishSave
  const saved = new Promise(resolve => { finishSave = resolve })
  api.exportAudit = vi.fn().mockReturnValue(saved)
  await render()
  await click('Export audit trail')
  expect(container.textContent).not.toContain('Audit trail saved.')
  await act(async () => { finishSave(true); await saved })
  expect(api.exportAudit).toHaveBeenCalledWith('p')
  expect(container.textContent).toContain('Audit trail saved.')
})

it.each([
  ['person', false, 'Agents work, you review, Codex on Mac Studio asks you to merge.'],
  ['person', true, 'Agents work, you review, Codex on Mac Studio merges on its own.'],
  ['reviewer', false, 'Agents work, the Reviewer agent reviews, Codex on Mac Studio asks you to merge.'],
  ['reviewer', true, 'Agents work, the Reviewer agent reviews, Codex on Mac Studio merges on its own.'],
])('summarizes %s review and automatic merging %s', (review, automatic, expected) => {
  expect(reviewMergeSummary(review, automatic, 'Codex on Mac Studio')).toBe(expected)
  expect(reviewMergeSummary(review, automatic)).toContain('you merge on GitHub.')
})
it('groups controls, shows every sensitive glob and removes versions from the merger', async () => {
  await render()
  expect([...container.querySelectorAll('h2')].map(item => item.textContent)).toEqual(['Audit', 'Workspace', 'Review and merge', 'Board', 'How this cycle is going'])
  expect(field('Sensitive paths').rows).toBe(5)
  expect(field('Who merges').textContent).toContain('Codex on Mac Studio')
  expect(field('Who merges').textContent).not.toContain('fba0101')
  expect(container.querySelector('details').open).toBe(false)
})
it('saves settings through their existing APIs and confirms before closing a cycle', async () => {
  await render()
  await change(field('Access'), 'full')
  expect(api.setAccess).toHaveBeenCalledWith('p', 'full')
  expect(field('Stuck work').value).toBe('sparky')
  await change(field('Stuck work'), 'ask')
  expect(api.setSelfRepair).toHaveBeenCalledWith('p', false)
  await change(field('Stuck work'), 'sparky')
  expect(api.setSelfRepair).toHaveBeenLastCalledWith('p', true)
  await change(field('Review'), 'reviewer')
  expect(api.setReview).toHaveBeenCalledWith('p', 'reviewer')
  await change(field('Who merges'), 'mac:codex')
  expect(api.setMerger).toHaveBeenCalledWith('p', { nodeId: 'mac', agentId: 'codex', name: 'Codex on Mac Studio' })
  await change(field('After you approve'), 'auto')
  expect(api.setMergeAfterApproval).toHaveBeenCalledWith('p', true)
  await change(field('Sensitive paths'), 'private/**\n.env', true)
  expect(api.setMergePolicy).toHaveBeenCalledWith('p', ['private/**', '.env'], 600)
  const maxLines = field('Maximum changed lines')
  expect(maxLines.max).toBe('5000')
  expect(maxLines.parentElement.textContent).toContain('Lines added plus removed. A larger change is reviewed, then waits for you. Raise it and waiting changes merge by themselves.')
  await change(maxLines, '900', true)
  expect(api.setMergePolicy).toHaveBeenLastCalledWith('p', project.mergeSensitivePaths, 900)
  const maxDiff = field('Maximum diff size')
  expect(maxDiff.value).toBe('60000')
  expect(maxDiff.parentElement.textContent).toContain('In characters. A larger change is reviewed, then waits for you. Raise it and waiting changes merge by themselves.')
  await change(maxDiff, '80000', true)
  expect(api.setMergePolicy).toHaveBeenLastCalledWith('p', project.mergeSensitivePaths, 600, 80_000)
  const checkMinutes = field('Longest time for one check')
  expect([checkMinutes.value, checkMinutes.min, checkMinutes.max]).toEqual(['10', '5', '60'])
  await change(checkMinutes, '25', true)
  expect(api.setMergePolicy).toHaveBeenLastCalledWith('p', project.mergeSensitivePaths, 600, undefined, 25)
  expect(field('Review limit').value).toBe('5')
  await change(field('Review limit'), '3', true)
  expect(api.setReviewLimit).toHaveBeenCalledWith('p', 3)
  await change(field('Task code prefix'), 'WORK', true)
  expect(api.update).toHaveBeenCalledWith('p', { key: 'WORK' })
  await click('+ Allow a command')
  await change(container.querySelector('input[aria-label="Command to allow"]'), 'npm run e2e')
  await act(async () => container.querySelector('.allowed-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(api.setAllowed).toHaveBeenCalledWith('p', ['npm run e2e'])
  await click('Change')
  expect(api.pickFolder).toHaveBeenCalledWith('p')
  await act(async () => container.querySelector('[aria-label="Stop working in this folder"]').click())
  expect(api.clearFolder).toHaveBeenCalledWith('p')
  await click('Close cycle')
  expect(close).toHaveBeenCalledOnce()
  const confirm = vi.fn()
  await act(async () => root.render(<CloseCycleConfirm number={1} onConfirm={confirm} onCancel={() => {}} />))
  expect(confirm).not.toHaveBeenCalled()
  expect(container.querySelector('dialog').open).toBe(true)
  await click('Close cycle')
  expect(confirm).toHaveBeenCalledOnce()
})
it('shows brief Saved feedback and errors under the affected control', async () => {
  vi.useFakeTimers()
  await render()
  await change(field('Review'), 'reviewer')
  expect(field('Review').parentElement.textContent).toContain('Saved')
  await act(async () => vi.advanceTimersByTime(2300))
  expect(container.textContent).not.toContain('Saved')
  api.setAccess.mockRejectedValueOnce(new Error('Access could not be saved'))
  await change(field('Access'), 'full')
  expect(field('Access').parentElement.querySelector('[role="alert"]').textContent).toBe('Access could not be saved')
})

it('preserves disabled self repair from existing projects', async () => {
  await render({ project: { ...project, selfRepair: false } })
  expect(field('Stuck work').value).toBe('ask')
})

it('enables moving waiting tasks by default and saves the switch', async () => {
  await render()
  expect(field('Move waiting tasks to free agents').checked).toBe(true)
  await act(async () => field('Move waiting tasks to free agents').click())
  expect(api.setRebalanceWaiting).toHaveBeenCalledWith('p', false)
  await render({ project: { ...project, rebalanceWaiting: false } })
  expect(field('Move waiting tasks to free agents').checked).toBe(false)
})

it('saves this computer or nobody as the project router', async () => {
  await render({ localId: 'mac' })
  expect(field('Who routes').selectedOptions[0].text).toBe('Nobody')
  await change(field('Who routes'), 'here')
  expect(api.setRouter).toHaveBeenCalledWith('p', true)

  await render({ localId: 'mac', project: { ...project, router: { nodeId: 'mac', name: 'Mac Studio' } } })
  expect(field('Who routes').selectedOptions[0].text).toBe('This computer')
  await change(field('Who routes'), 'nobody')
  expect(api.setRouter).toHaveBeenLastCalledWith('p', null)
})

it('shows Move tasks only with a router and saves both switch positions', async () => {
  await render({ localId: 'mac' })
  expect(container.querySelector('[role="switch"]')).toBeNull()
  const router = { nodeId: 'studio', name: 'Studio' }
  await render({ localId: 'mac', project: { ...project, router } })
  expect(field('Move tasks').checked).toBe(false)
  await act(async () => field('Move tasks').click())
  expect(api.setRouter).toHaveBeenLastCalledWith('p', { moves: true })
  await render({ localId: 'mac', project: { ...project, router: { ...router, moves: true } } })
  expect(field('Move tasks').checked).toBe(true)
  await act(async () => field('Move tasks').click())
  expect(api.setRouter).toHaveBeenLastCalledWith('p', { moves: false })
})

it('shows the selected remote router on a paired device with the control disabled', async () => {
  const shared = { ...project, router: { nodeId: 'kitchen', name: 'Kitchen Mac' } }
  await act(async () => root.render(<OnDevice.Provider value>
    <ProjectSettings project={shared} crews={crews} localId="mac" readOnly={false} onCloseCycle={close} />
  </OnDevice.Provider>))
  expect(field('Who routes').selectedOptions[0].text).toBe('Kitchen Mac')
  expect(field('Who routes').disabled).toBe(true)
  for (const label of ['Sensitive paths', 'Maximum changed lines', 'Maximum diff size', 'Longest time for one check']) {
    expect(field(label).disabled).toBe(true)
  }
})

it('warns once per unlinked task owner when this computer routes', async () => {
  const projectTasks = [
    { projectId: 'p', ownerNode: 'studio', ownerName: 'Studio Mac' },
    { projectId: 'p', ownerNode: 'kitchen', ownerName: 'Kitchen Mac' },
    { projectId: 'p', ownerNode: 'kitchen', ownerName: 'Kitchen Mac' },
    { projectId: 'p', ownerNode: 'mac', ownerName: 'Mac Studio' },
  ]
  const props = { localId: 'mac', linkedNodes: [{ id: 'studio', state: 'offline' }], projectTasks }
  const warning = 'Kitchen Mac is not linked to this computer, so its tasks are not routed.'
  await render(props)
  expect(container.textContent).not.toContain(warning)

  await render({ ...props, project: { ...project, router: { nodeId: 'mac', name: 'Mac Studio' } } })
  expect([...container.querySelectorAll('p')].filter(line => line.textContent.includes('its tasks are not routed.')).map(line => line.textContent)).toEqual([warning])
})

it('shows and saves the three routing choices only when a router is set', async () => {
  const linkedCrew = { nodeId: 'studio', short: 'Studio', agents: [
    { id: 'codex', name: 'Codex', role: 'developer' },
    { id: 'review', name: 'Reviewer', role: 'reviewer' },
  ] }
  const props = { crews: [...crews, linkedCrew] }
  const labels = ['Computers that take moved tasks', 'Builders the router may use', 'The merging computer builds']
  await render(props)
  for (const label of labels) expect(container.textContent).not.toContain(label)

  const router = { nodeId: 'mac', name: 'Mac Studio', moves: true }
  await render({ ...props, project: { ...project, router } })
  const computers = field(labels[0]).querySelectorAll('input')
  const builders = field(labels[1]).querySelectorAll('input')
  const merger = field(labels[2])
  expect([...computers, ...builders].map(input => input.checked)).toEqual([true, true, true, true])
  expect([...field(labels[1]).querySelectorAll('[role="group"]')].map(group => group.getAttribute('aria-label')))
    .toEqual([crews[0].short, 'Studio'])
  expect(merger.value).toBe('last')
  expect([...merger.options].map(option => option.text)).toEqual(['Only when no other computer can', 'Never', 'Like any other'])
  await act(async () => computers[1].click())
  expect(api.setRouter).toHaveBeenLastCalledWith('p', { settings: { excluded: ['studio'] } })
  await act(async () => builders[0].click())
  expect(api.setRouter).toHaveBeenLastCalledWith('p', { settings: { builders: ['studio:codex'] } })
  await change(merger, 'never')
  expect(api.setRouter).toHaveBeenLastCalledWith('p', { settings: { mergerBuilds: 'never' } })
  await render({ ...props, project: { ...project, router: { ...router, settings: {
    excluded: ['studio'], builders: ['studio:codex'], mergerBuilds: 'never',
  } } } })
  expect([...computers, ...builders].map(input => input.checked)).toEqual([true, false, false, true])
  expect(merger.value).toBe('never')
  await change(merger, 'any')
  expect(api.setRouter).toHaveBeenLastCalledWith('p', { settings: { mergerBuilds: 'any' } })
})
