// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { projectComputers } from '../src/shared/project-computers'
import { ProjectComputers } from '../src/renderer/src/work/ProjectComputers'

const project = { id: 'p', orgId: 'business' }
const agent = (id, more = {}) => ({ id, name: id, orgId: 'business', ...more })
const crews = [
  { nodeId: 'away', short: 'Mac Studio', offline: true, local: false, agents: [agent('Remote'), agent('Other', { orgId: 'other' })] },
  { nodeId: 'here', short: 'Mac mini', offline: false, local: true, agents: [agent('Builder'), agent('Queued'), agent('Reviewer'), agent('Idle')] },
  { nodeId: 'empty', short: 'Laptop', offline: false, local: false, agents: [] },
]
const task = (id, more = {}) => ({ id, code: id, name: id, projectId: 'p', status: 'Backlog', agentId: 'Builder', ...more })
const tasks = [
  task('P-1', { status: 'In progress', dispatchState: 'queued' }),
  task('P-2', { agentId: 'Queued', dispatchState: 'queued' }),
  task('P-3', { status: 'Review', reviewAttempt: 'current', reviews: [
    { id: 'old', nodeId: 'here', agentId: 'Idle', state: 'reviewing' },
    { id: 'current', nodeId: 'here', agentId: 'Reviewer', state: 'reviewing' },
  ] }),
  task('P-4', { ownerNode: 'away', agentId: 'Remote', dispatchState: 'working' }),
  task('P-5', { projectId: 'other', agentId: 'Idle', dispatchState: 'working' }),
  task('P-6', { status: 'Done', agentId: 'Idle' }),
]
const work = [{ taskId: 'P-1', projectId: 'p', agentId: 'Builder', state: 'working' }]

it('counts project agents by computer, live work, queues and current reviews', () => {
  const rows = projectComputers(project, tasks, work, crews)
  expect(rows.map(row => row.nodeId)).toEqual(['here', 'away', 'empty'])
  expect(rows[0]).toMatchObject({ working: 1, waiting: 1, reviewing: 1, free: 1 })
  expect(rows[0].agents[0].activities).toEqual([{ state: 'working', task: 'P-1' }])
  expect(rows[1]).toMatchObject({ offline: true, working: 1, free: 0 })
  expect(rows[1].agents.map(agent => agent.name)).toEqual(['Remote'])
  expect(rows[2].agents).toEqual([])
})

it('counts an agent once per activity with multiple queued tasks behind its run', () => {
  const row = projectComputers(project, [...tasks, task('P-7'), task('P-8')], work, crews)[0]
  expect(row).toMatchObject({ working: 1, waiting: 2, free: 1 })
  expect(row.agents[0].activities.map(activity => activity.task)).toEqual(['P-1', 'P-7', 'P-8'])
})

it('uses the linked computer business identity when it differs from this one', () => {
  const rows = projectComputers(project, tasks, work, [{ ...crews[0], orgId: 'linked-business', agents: [agent('Remote', { orgId: 'linked-business' }), agent('Other', { orgId: 'other' })] }])
  expect(rows[0].agents.map(agent => agent.name)).toEqual(['Remote'])
  expect(rows[0].working).toBe(1)
})

it('shows three computers with matching counts, names, task codes and connectivity', () => {
  const element = document.createElement('div')
  element.innerHTML = renderToStaticMarkup(<ProjectComputers project={project} tasks={tasks} work={work} crews={crews} />)
  const rows = [...element.querySelectorAll('li')].map(row => row.textContent)
  expect(rows).toHaveLength(3)
  expect(rows[0]).toContain('Mac mini: 1 working, 1 waiting, 1 reviewing, 1 free')
  for (const text of ['This computer', 'Online', 'Builder: working P-1', 'Queued: waiting P-2', 'Reviewer: reviewing P-3', 'Idle: free']) expect(rows[0]).toContain(text)
  expect(rows[1]).toContain('Mac Studio: 1 working, 0 waiting, 0 reviewing, 0 free')
  expect(rows[1]).toContain('Offline')
  expect(rows[1]).toContain('Remote: working P-4')
  expect(rows[2]).toContain('Laptop: no agents here yet')
  expect(element.textContent).not.toContain('Other:')
})

it('folds the rows and remembers the choice for this project', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(async () => root.render(<ProjectComputers project={project} tasks={tasks} work={work} crews={crews} />))
    await act(async () => host.querySelector('button').click())
    expect(host.querySelector('button').getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('ul')).toBeNull()
    expect(localStorage.getItem('perkos.projectComputers.folded.p')).toBe('1')
    await act(async () => host.querySelector('button').click())
    expect(host.querySelectorAll('li')).toHaveLength(3)
  } finally {
    await act(async () => root.unmount())
    localStorage.clear()
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  }
})
