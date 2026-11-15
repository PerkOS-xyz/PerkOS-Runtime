import { expect, it } from 'vitest'
import { bareComputerName, computerToOpen, projectsElsewhere, railProjects } from '../src/renderer/src/work/rail-projects'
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

it('opens a project of other computers on one that is online, and names a computer without its version', () => {
  const chip = (nodeId: string | undefined, offline: boolean) => ({ nodeId, name: 'x', short: 'x', state: 'idle' as const, offline, orgId: 'b' })
  const on = (nodes: ReturnType<typeof chip>[]) => computerToOpen({ projectId: 'p', orgId: 'b', name: 'P', working: false, waiting: false, nodes, threads: [], updatedAt: 1 })
  // The first by name is off: the one that is on is where a chat shows something.
  expect(on([chip('attic', true), chip('studio', false)])).toBe('studio')
  expect(on([chip(undefined, false), chip('attic', true)])).toBe('attic')
  expect(on([chip(undefined, false)])).toBeUndefined()
  expect(bareComputerName("zkNexus's Mac Studio \u00b7 4f60a52 \u00b7 Updating to 66d3146")).toBe("zkNexus's Mac Studio")
  expect(bareComputerName('Studio')).toBe('Studio')
})

