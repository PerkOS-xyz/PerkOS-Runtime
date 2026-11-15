// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { autoRunProblems } from '../src/shared/auto-run-check'
import { planStoppers } from '../src/shared/plan-auto-run'
import { PlanDialog } from '../src/renderer/src/work/PlanDialog'

const builder = { id: 'build', name: 'Builder', role: 'builder' }
const reviewer = { id: 'rev', name: 'Reviewer', role: 'reviewer' }
const computer = (agents) => ({ nodeId: 'laptop', short: 'This computer', name: 'This computer', local: true, offline: false, agents })
const step = (id, more = {}) => ({ id, name: `Step ${id}`, prompt: 'Change the menu.', acceptance: 'The menu shows prices.', priority: 'Medium', deps: [], ownerNode: 'laptop', agentId: 'build', ...more })
const onBoard = (id, more = {}) => ({ id, projectId: 'p1', name: `Task ${id}`, prompt: 'Change the menu.', status: 'Backlog', priority: 'Medium', agentId: 'build', ownerNode: 'laptop', createdAt: 1, ...more })
const project = (more = {}) => ({ id: 'p1', orgId: 'o1', name: 'Cafe', goal: '', review: 'reviewer', ...more })

it('checks the plan as the board would hold it, with what is already there', () => {
  // Ready: someone other than the builder reviews.
  expect(planStoppers(project(), [], [step('a'), step('b')], [computer([builder, reviewer])])).toEqual([])
  // Nobody to review: the same words as the board's own switch.
  const alone = planStoppers(project(), [], [step('a')], [computer([builder])])
  expect(alone.map(problem => problem.text)).toEqual(['No reviewer agent is on any computer that is on.'])
  expect(alone).toEqual(autoRunProblems(project(), [onBoard('a')], [computer([builder])]))
  // A plan task nobody was given, and one that asks for what an agent cannot do.
  const asks = planStoppers(project({ review: 'person' }), [], [step('a', { agentId: undefined, ownerNode: undefined }), step('b', { acceptance: 'Attach a screenshot.' })], [computer([builder])])
  expect(asks.map(problem => problem.text)).toEqual(['A task has no agent.', 'A task seems to ask an agent for a look at the running app, which it cannot do.'])
  // What is already on the board counts too: turning it on starts those tasks as well.
  const old = planStoppers(project({ review: 'person' }), [onBoard('z', { agentId: undefined, ownerNode: undefined, code: 'TASK-9' })], [step('a')], [computer([builder])])
  expect(old).toHaveLength(1)
  expect(old[0].tasks).toEqual(['TASK-9'])
  // A plan another computer already put on the board is not counted twice.
  expect(planStoppers(project({ review: 'person' }), [onBoard('a', { agentId: undefined, ownerNode: undefined })], [step('a', { agentId: undefined, ownerNode: undefined })], [computer([builder])])[0].text).toBe('A task has no agent.')
  // A board that already runs on its own is not turned on by the plan: nothing to check.
  expect(planStoppers(project({ autoRun: true }), [], [step('a')], [computer([builder])])).toEqual([])
})

let root
let container
let approve
const plan = { id: 'plan-1', projectId: 'p1', state: 'plan_proposed', byName: 'This computer', createdAt: 1, tasks: [step('a'), step('b')] }
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  // jsdom has the element and not its modal state.
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', '') }
  approve = vi.fn(async () => ({ ...plan, state: 'materialized' }))
  window.perkos = { plans: { get: async () => plan, approve, update: async () => plan, discard: async () => undefined }, onEvent: () => () => {} }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.perkos })

async function open(agents, more = {}) {
  await act(async () => { root.render(<PlanDialog project={project(more)} agents={[]} crews={[computer(agents)]} board={[]} onClose={() => {}} />) })
  await act(async () => {})
}
const button = (label) => [...container.querySelectorAll('button')].find(each => each.textContent === label)
const click = async (label) => { await act(async () => { button(label).click() }) }
const box = () => container.querySelector('.plan-autorun input')

it('adds the plan and turns the board on when nothing would stop it', async () => {
  await open([builder, reviewer])
  expect(box().checked).toBe(true)
  await click('Add 2 tasks to the board')
  expect(container.querySelector('.auto-run-check')).toBeNull()
  expect(approve).toHaveBeenCalledExactlyOnceWith('p1', 'plan-1', true)
})

it('shows what would stop the board before the plan turns it on, and adds nothing until the person answers', async () => {
  await open([builder])
  await click('Add 2 tasks to the board')
  expect(container.querySelector('.auto-run-check').textContent).toContain('No reviewer agent is on any computer that is on.')
  expect(approve).not.toHaveBeenCalled()
  // Not yet: the plan stays open with the box unticked, so adding it now leaves the board off.
  await click('Not yet')
  expect(container.querySelector('.auto-run-check')).toBeNull()
  expect(container.querySelector('.plan-dialog')).not.toBeNull()
  expect(box().checked).toBe(false)
  expect(approve).not.toHaveBeenCalled()
  await click('Add 2 tasks to the board')
  expect(container.querySelector('.auto-run-check')).toBeNull()
  expect(approve).toHaveBeenCalledExactlyOnceWith('p1', 'plan-1', false)
})

it('turns the board on all the same when the person says so', async () => {
  await open([builder])
  await click('Add 2 tasks to the board')
  await click('Turn it on anyway')
  expect(container.querySelector('.auto-run-check')).toBeNull()
  expect(approve).toHaveBeenCalledExactlyOnceWith('p1', 'plan-1', true)
})

it('asks nothing when the box is unticked or the board already runs on its own', async () => {
  await open([builder])
  await act(async () => { box().click() })
  expect(box().checked).toBe(false)
  await click('Add 2 tasks to the board')
  expect(container.querySelector('.auto-run-check')).toBeNull()
  expect(approve).toHaveBeenCalledExactlyOnceWith('p1', 'plan-1', false)
  act(() => root.unmount()); root = createRoot(container); approve.mockClear()
  await open([builder], { autoRun: true })
  await click('Add 2 tasks to the board')
  expect(container.querySelector('.auto-run-check')).toBeNull()
  expect(approve).toHaveBeenCalledExactlyOnceWith('p1', 'plan-1', true)
})
