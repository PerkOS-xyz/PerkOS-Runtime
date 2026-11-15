import { expect, it } from 'vitest'
import { projectsElsewhere, railProjects } from '../src/renderer/src/work/rail-projects'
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

it('lists no project in the sidebar when none is open: they are all on the Projects page', () => {
  expect(railProjects(projects, undefined)).toEqual([])
})

it('finds the projects that live only on linked computers, which have no board here', () => {
  const joined = joinProjectOverviews({
    localName: 'This computer',
    local: [{ projectId: 'here', orgId: 'b', name: 'Here', working: 0, waiting: 0, threads: [], updatedAt: 3 }],
    remote: [{ nodeId: 'studio', nodeName: 'Studio', offline: false, overviews: [
      { projectId: 'here', orgId: 'b', name: 'Here', working: 0, waiting: 0, threads: [], updatedAt: 1 },
      { projectId: 'there', orgId: 'b', name: 'There', working: 1, waiting: 0, threads: [], updatedAt: 2 },
    ] }],
  })
  // One that lives here too is not elsewhere, even when another computer also has it.
  expect(projectsElsewhere(joined).map(project => project.projectId)).toEqual(['there'])
  expect(projectsElsewhere(projects)).toEqual([])
})

it('lists no unrelated projects when the open project has no overview yet', () => {
  expect(railProjects(projects, 'missing')).toEqual([])
})
