import { describe, expect, it } from 'vitest'
import type { Bot, NodeView, Project, RuntimeStatus } from '../src/shared/contract'
import { networkModel, deviceKind } from '../src/renderer/src/nodes/networkModel'
import type { AgentActivity } from '../src/renderer/src/agents/agentActivity'

const bot = (id: string, extra: Partial<Bot> = {}): Bot => ({ id, name: id, role: 'builder', runtime: 'codex', model: '', instructions: '', createdAt: 0, ...extra })
const runtime = (system: string, extra: Partial<RuntimeStatus> = {}): RuntimeStatus => ({
  id: 'codex', label: 'Codex', where: '', local: true, state: 'ready', detail: '', models: [], defaultModel: '', actions: [],
  builtin: { computer: { chip: 'Apple M2 Ultra', system, arch: 'arm64', appleSilicon: true, memoryGb: 64, budgetGb: 32 }, busy: false, sections: [], models: [] },
  ...extra,
})
const node = (id: string, name: string, extra: Partial<NodeView> = {}): NodeView => ({ id, name, url: `http://${id}:3170`, state: 'online', linkedAt: 0, queued: [], ...extra })
const idle: AgentActivity = { loads: [], work: [], live: new Set() }
const local = { id: 'here', name: 'MacBook Pro', bots: [bot('l1')], runtimes: [runtime('macOS')], activity: idle }
const project = (nodeId?: string): Project => ({ id: `p-${Math.random()}`, orgId: 'o', name: 'p', goal: '', createdAt: 0, updatedAt: 0, ...(nodeId === undefined ? {} : { merger: { nodeId, agentId: 'a', name: 'a' } }) })
const build = (extra: Partial<Parameters<typeof networkModel>[0]> = {}) => networkModel({ local, nodes: [], teams: {}, activity: {}, projects: [], slots: {}, ...extra })

describe('networkModel', () => {
  it('lists this computer first, then the nodes as listed, with their facts', () => {
    const nodes = [node('studio', 'Mac Studio', { versionCommit: 'abc1234' }), node('mini', 'Mac mini', { state: 'offline' })]
    const model = build({
      nodes,
      teams: { studio: { bots: [bot('s1')], runtimes: [runtime('macOS')] } },
      slots: { here: { setting: 'auto', slots: 2, cores: 12, workers: 2 }, studio: { setting: 2, slots: 2, cores: 24, workers: 3 } },
    })
    expect(model.computers.map(item => [item.id, item.here, item.online])).toEqual([['here', true, true], ['studio', false, true], ['mini', false, false]])
    expect(model.computers[1]!.facts).toEqual({ chip: 'Apple M2 Ultra', memoryGb: 64, cores: 24, checkSlots: 2, versionCommit: 'abc1234' })
    // A computer whose slots could not be read has no cores or check slots.
    expect(model.computers[2]!.facts).toEqual({})
    expect(model.computers[0]!.facts.cores).toBe(12)
  })

  it('tells devices apart by system and name', () => {
    expect(deviceKind('Mac Studio', 'Linux')).toBe('linux')
    expect(deviceKind('Mac Studio', 'macOS')).toBe('desktop')
    expect(deviceKind('Mac mini', undefined)).toBe('small-desktop')
    expect(deviceKind('MacBook Pro', 'macOS')).toBe('laptop')
  })

  it('takes the problem or update line from nodeLine()', () => {
    const model = build({ nodes: [node('a', 'A', { problem: 'It no longer knows this computer.' }), node('b', 'B', { updatingTo: 'abc' }), node('c', 'C')] })
    expect(model.computers.map(item => item.notice)).toEqual([undefined, 'It no longer knows this computer.', 'Updating after the current runs', undefined])
  })

  it('gives each agent its role, runtime, doing and state', () => {
    const bots = [bot('sparky', { name: 'Sparky', role: 'assistant', avatar: 'sparky' }), bot('rev', { role: ' Reviewer ' }), bot('busy'), bot('waiting'), bot('free')]
    const activity: AgentActivity = {
      loads: [{ botId: 'busy', backlog: 0, working: 1, review: 0, done: 0, current: 'Map' }, { botId: 'waiting', backlog: 0, working: 0, review: 2, done: 0 }],
      work: [{ agentId: 'busy', projectId: 'p', taskId: 't', state: 'working', text: '' }],
      live: new Set(),
    }
    const model = build({ nodes: [node('studio', 'Mac Studio'), node('mini', 'Mac mini', { state: 'offline', lastSeenAt: 0 }), node('late', 'Late')],
      teams: { studio: { bots, runtimes: [runtime('macOS')] }, mini: { bots: [bot('m')], runtimes: [] }, late: { bots: [bot('x')], runtimes: [] } },
      activity: { studio: activity } })
    const studio = model.computers[1]!.agents
    expect(studio.map(agent => agent.role)).toEqual(['coordinator', 'reviewer', 'builder', 'builder', 'builder'])
    expect(studio.map(agent => agent.state)).toEqual(['free', 'free', 'working', 'free', 'free'])
    expect(studio[3]!.doing).toBe('Free')
    expect(studio[2]!.doing).toBe('Working on Map')
    expect(studio[2]!.runtime).toBe('Codex')
    expect(model.computers[2]!.agents[0]!.state).toBe('offline')
    // Before its first activity arrives, an agent has no state.
    expect(model.computers[3]!.agents[0]!.state).toBeUndefined()
    expect(model.computers[3]!.agents[0]!.doing).toBe('Waiting for activity…')
  })

  it('names the merger most projects name, among computers on the map', () => {
    const nodes = [node('studio', 'Mac Studio'), node('mini', 'Mac mini')]
    expect(build({ nodes, projects: [project('studio'), project('studio'), project('mini'), project('gone'), project('gone'), project('gone')] })).toMatchObject({ mergerId: 'studio', mergerNamed: true })
    // A tie goes to this computer when it is among the tied, else to the first tied in order.
    expect(build({ nodes, projects: [project('mini'), project('here')] })).toMatchObject({ mergerId: 'here', mergerNamed: true })
    expect(build({ nodes, projects: [project('mini'), project('studio')] })).toMatchObject({ mergerId: 'studio', mergerNamed: true })
    // None named: this computer takes the place, without the mark.
    expect(build({ nodes, projects: [project(), project('gone')] })).toMatchObject({ mergerId: 'here', mergerNamed: false })
  })
})
