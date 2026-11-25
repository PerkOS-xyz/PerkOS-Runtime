import { describe, expect, it } from 'vitest'
import type { ProjectOverview, ProjectThread } from '../src/shared/contract'
import { adoptableNodes, homeRelative, joinProjectOverviews, shortNodeName } from '../src/shared/projects-across-nodes'

/** Shape a ProjectOverview for the tests. */
const overview = (patch: Partial<ProjectOverview> & Pick<ProjectOverview, 'projectId' | 'orgId' | 'name'>): ProjectOverview => ({
  working: 0,
  waiting: 0,
  threads: [],
  updatedAt: 0,
  ...patch,
})

const thread = (patch: Partial<ProjectThread> & Pick<ProjectThread, 'chatId' | 'title' | 'at'>): ProjectThread => ({ ...patch })

describe('shortNodeName', () => {
  it('keeps the part after the apostrophe-s so a chip stays short', () => {
    expect(shortNodeName("zkNexus's Mac Studio")).toBe('Mac Studio')
    expect(shortNodeName('zkNexus’s MacBook Pro')).toBe('MacBook Pro')
  })

  it('returns the whole name when it has no apostrophe-s', () => {
    expect(shortNodeName('Mini')).toBe('Mini')
  })
})

describe('joinProjectOverviews', () => {
  it('joins by project id with one chip per node and local wins the name', () => {
    const local: ProjectOverview[] = [overview({ projectId: 'p1', orgId: 'b', name: 'Cafe site', working: 0, waiting: 0, updatedAt: 10 })]
    const remote = [{
      nodeId: 'node-studio',
      nodeName: "zkNexus's Mac Studio",
      offline: false,
      overviews: [overview({ projectId: 'p1', orgId: 'b', name: 'cafe-site', working: 1, waiting: 0, updatedAt: 20 })],
    }]
    const [joined] = joinProjectOverviews({ local, localName: "zkNexus's MacBook Pro", remote })
    expect(joined?.name).toBe('Cafe site')
    expect(joined?.nodes.map(chip => ({ nodeId: chip.nodeId, short: chip.short, state: chip.state }))).toEqual([
      { nodeId: undefined, short: 'MacBook Pro', state: 'idle' },
      { nodeId: 'node-studio', short: 'Mac Studio', state: 'working' },
    ])
    expect(joined?.working).toBe(true)
    expect(joined?.updatedAt).toBe(20)
  })

  it('orders projects: waiting first, then working, then by newest updatedAt', () => {
    const local: ProjectOverview[] = [
      overview({ projectId: 'idle-new', orgId: 'b', name: 'Idle new', updatedAt: 1000 }),
      overview({ projectId: 'idle-old', orgId: 'b', name: 'Idle old', updatedAt: 1 }),
      overview({ projectId: 'working', orgId: 'b', name: 'Working', working: 1, updatedAt: 500 }),
      overview({ projectId: 'waiting', orgId: 'b', name: 'Waiting', waiting: 1, updatedAt: 1 }),
    ]
    const joined = joinProjectOverviews({ local, localName: 'This', remote: [] })
    expect(joined.map(project => project.projectId)).toEqual(['waiting', 'working', 'idle-new', 'idle-old'])
  })

  it('marks a chip as waiting when that node has anything for the person', () => {
    const remote = [
      {
        nodeId: 'a',
        nodeName: 'Alpha',
        offline: false,
        overviews: [overview({ projectId: 'p', orgId: 'b', name: 'P', waiting: 2, waitingSince: 20, working: 1 })],
      },
      {
        nodeId: 'b',
        nodeName: 'Beta',
        offline: true,
        overviews: [overview({ projectId: 'p', orgId: 'b', name: 'P', working: 1 })],
      },
    ]
    const [joined] = joinProjectOverviews({ local: [], localName: 'Home', remote })
    const chips = Object.fromEntries((joined?.nodes ?? []).map(chip => [chip.nodeId, chip]))
    expect(chips.a?.state).toBe('waiting')
    expect(chips.b?.state).toBe('working')
    expect(chips.b?.offline).toBe(true)
    expect(joined?.waiting).toBe(2)
  })

  it('sums the owned counts and keeps the oldest wait across computers', () => {
    const project = { projectId: 'p', orgId: 'b', name: 'Project' }
    const [joined] = joinProjectOverviews({
      local: [overview({ ...project, waiting: 2, waitingSince: 40 })],
      localName: 'Local',
      remote: [{ nodeId: 'studio', nodeName: 'Studio', offline: false, overviews: [overview({ ...project, waiting: 3, waitingSince: 20 })] }],
    })
    expect(joined).toMatchObject({ waiting: 5, waitingSince: 20 })
  })

  it('groups threads from every node, waiting first, then working, then newest', () => {
    const local: ProjectOverview[] = [overview({
      projectId: 'p', orgId: 'b', name: 'P', updatedAt: 100,
      threads: [thread({ chatId: 'c-a', title: 'Alice', at: 50 })],
    })]
    const remote = [{
      nodeId: 'studio',
      nodeName: "zkNexus's Mac Studio",
      offline: false,
      overviews: [overview({
        projectId: 'p', orgId: 'b', name: 'P', updatedAt: 200, waiting: 1,
        threads: [
          thread({ chatId: 'c-b', title: 'Bob', at: 80, state: 'working' }),
          thread({ chatId: 'c-c', title: 'Carol', at: 90, state: 'waiting' }),
        ],
      })],
    }]
    const [joined] = joinProjectOverviews({ local, localName: 'Mini', remote })
    expect(joined?.threads.map(t => ({ chatId: t.chatId, nodeId: t.nodeId, short: t.short }))).toEqual([
      { chatId: 'c-c', nodeId: 'studio', short: 'Mac Studio' },
      { chatId: 'c-b', nodeId: 'studio', short: 'Mac Studio' },
      { chatId: 'c-a', nodeId: undefined, short: 'Mini' },
    ])
  })
})

describe('adoptableNodes', () => {
  it('returns the linked nodes that do not work on this project yet', () => {
    const [joined] = joinProjectOverviews({
      local: [overview({ projectId: 'p', orgId: 'b', name: 'P' })],
      localName: 'Mini',
      remote: [{
        nodeId: 'studio',
        nodeName: 'Studio',
        offline: false,
        overviews: [overview({ projectId: 'p', orgId: 'b', name: 'P' })],
      }],
    })
    const other = [
      { nodeId: 'studio', nodeName: 'Studio', offline: false },
      { nodeId: 'laptop', nodeName: 'Laptop', offline: true },
    ]
    expect(adoptableNodes(joined!, other)).toEqual([{ nodeId: 'laptop', nodeName: 'Laptop', offline: true }])
  })
})

describe('folders per node', () => {
  it('keeps each node\'s own folder on its chip', () => {
    const [joined] = joinProjectOverviews({
      local: [overview({ projectId: 'p1', orgId: 'b', name: 'Site', folder: '/Users/ana/Projects/site', folderReady: true })],
      localName: 'Ana\'s MacBook',
      remote: [
        { nodeId: 'studio', nodeName: 'Ana\'s Mac Studio', offline: false, overviews: [overview({ projectId: 'p1', orgId: 'x', name: 'Site', folder: '/Users/studio/Projects/site', folderReady: false })] },
        { nodeId: 'mini', nodeName: 'Ana\'s Mac mini', offline: false, overviews: [overview({ projectId: 'p1', orgId: 'y', name: 'Site' })] },
      ],
    })
    expect(joined?.nodes.map(chip => chip.folderReady)).toEqual([true, undefined, false])
    expect(joined?.nodes.map(chip => [chip.short, chip.folder])).toEqual([
      ['MacBook', '/Users/ana/Projects/site'],
      ['Mac mini', undefined],
      ['Mac Studio', '/Users/studio/Projects/site'],
    ])
  })
})

describe('homeRelative', () => {
  it('writes a folder inside the home folder from ~, so another computer finds it in its own home', () => {
    expect(homeRelative('/Users/osx/Projects/PerkOS/PerkOS-Runtime', '/Users/osx')).toBe('~/Projects/PerkOS/PerkOS-Runtime')
    expect(homeRelative('/home/ana/code/site/', '/home/ana/')).toBe('~/code/site')
    expect(homeRelative('/Users/osx', '/Users/osx')).toBe('~')
    expect(homeRelative('C:\\Users\\Ana\\Projects\\Site', 'c:\\users\\ana')).toBe('~/Projects/Site')
  })

  it('gives nothing for a folder outside the home folder, or a look-alike beside it', () => {
    expect(homeRelative('/Volumes/HD/Projects/site', '/Users/osx')).toBeUndefined()
    expect(homeRelative('/Users/osx2/Projects', '/Users/osx')).toBeUndefined()
    expect(homeRelative(undefined, '/Users/osx')).toBeUndefined()
    expect(homeRelative('/Users/osx/Projects', undefined)).toBeUndefined()
  })
})
