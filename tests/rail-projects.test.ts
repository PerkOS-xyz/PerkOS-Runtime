import { expect, it } from 'vitest'
import { railProjects } from '../src/renderer/src/work/rail-projects'
import { joinProjectOverviews } from '../src/shared/projects-across-nodes'

const projects = joinProjectOverviews({
  localName: 'This computer',
  local: [
    { projectId: 'one', orgId: 'business-one', name: 'One', working: 1, waiting: 0, threads: [], updatedAt: 2 },
    { projectId: 'two', orgId: 'business-two', name: 'Two', working: 0, waiting: 1, threads: [], updatedAt: 1 },
  ],
  remote: [{ nodeId: 'remote', nodeName: 'Other computer', offline: true, overviews: [
    { projectId: 'one', orgId: 'business-one', name: 'One', folder: '/work/one', working: 0, waiting: 0, threads: [], updatedAt: 1 },
  ] }],
})

it('lists only the open project, preserving its computers and contents', () => {
  const selected = projects.find(project => project.projectId === 'one')!
  expect(railProjects(projects, 'one')).toEqual([selected])
  expect(railProjects(projects, 'one')[0]).toBe(selected)
  expect(selected.nodes).toHaveLength(2)
})

it('lists every project across businesses in its existing order when none is open', () => {
  expect(railProjects(projects, undefined)).toEqual(projects)
  expect(railProjects(projects, undefined).map(project => project.projectId)).toEqual(['two', 'one'])
})

it('lists no unrelated projects when the open project has no overview yet', () => {
  expect(railProjects(projects, 'missing')).toEqual([])
})
