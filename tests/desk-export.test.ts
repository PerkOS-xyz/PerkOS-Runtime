import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import type { Project } from '../src/shared/contract'
import { deskFromProject } from '../src/shared/desk-export'
import { DESK_COLUMNS_FORMAT, DESK_FORMAT, readDesk, serializeDeskForPublish } from '../src/shared/desks'

const snapshot = JSON.parse(readFileSync(new URL('../src/main/plugins/desks/public-snapshot.json', import.meta.url), 'utf8'))
const origin = readDesk(snapshot.desks.find((desk: { id: string }) => desk.id === 'development'))
const team = origin.seats.map(seat => ({
  seat: seat.id, role: seat.role, agentName: 'Local ' + seat.name, agentId: 'local-' + seat.id, nodeId: 'private-node-id',
}))
const agents = team.map(seat => ({
  id: seat.agentId, name: seat.agentName, role: seat.role, instructions: 'Current instructions for ' + seat.role,
}))
const project: Project = { id: 'private-project-id', orgId: 'private-org-id', name: 'Demo Desk', goal: 'Build a demo', createdAt: 0, updatedAt: 0 }

it('exports the Development desk with the project team and current instructions', () => {
  const theme = { name: 'Cafe', scheme: 'dark', version: 1, tokens: { '--bg-rgb': '#23160e' } } as const
  const desk = deskFromProject({ project: { ...project, team, theme }, origin, agents })
  expect(readDesk(JSON.parse(JSON.stringify(desk)))).toEqual(desk)
  expect(desk).toEqual({
    id: 'demo-desk', format: DESK_FORMAT, version: 1, tier: 'public', name: project.name, description: project.goal,
    seats: origin.seats.map((seat, index) => ({ ...seat, instructions: agents[index]!.instructions })),
    steps: origin.steps, sparky: origin.sparky, home: origin.home, theme,
  })
})

it('builds two default steps for a project with no origin or team', () => {
  const desk = deskFromProject({ project: { ...project, name: '123 !!!', goal: '', theme: 'dark' }, agents: [] })
  expect(readDesk(desk)).toEqual(desk)
  expect(desk).toMatchObject({
    id: 'desk', description: 'A desk made from 123 !!!.',
    seats: [{ id: 'builder', role: 'builder', name: 'Builder' }],
    steps: [
      { title: 'The project', questions: [
        { kind: 'text', fills: 'project.name' }, { kind: 'long-text', fills: 'project.goal' },
        { kind: 'folder', fills: 'project.folder', label: 'Working folder' },
      ] },
      { title: 'The team', questions: [{ kind: 'seat', seat: 'builder' }] },
    ],
  })
  expect(desk.theme).toBeUndefined()
  expect(deskFromProject({ project, origin, agents: [] }).seats).toEqual(origin.seats)
})

it('removes departed seats and asks about added seats in the original team step', () => {
  const added = { seat: 'designer', role: 'designer', agentName: 'Old name', agentId: 'local-designer', nodeId: 'remote-node' }
  const designer = { id: added.agentId, name: 'Designer', role: added.role, instructions: 'a'.repeat(9000) }
  const desk = deskFromProject({
    project: { ...project, name: '12 ' + 'a'.repeat(99), goal: 'b'.repeat(400), team: [team[0]!, added] },
    origin, agents: [...agents, designer],
  })
  expect(desk.id).toBe('a'.repeat(40))
  expect(desk.name).toHaveLength(60)
  expect(desk.description).toHaveLength(300)
  expect(desk.seats[1]).toEqual({ id: 'designer', role: 'designer', name: 'Designer', instructions: 'a'.repeat(8000) })
  expect(desk.steps.find(step => step.title === 'The team')?.questions.map(question => question.kind === 'seat' && question.seat))
    .toEqual(['builder', 'designer'])
})

it('keeps project and computer data out of the exported JSON', () => {
  const agent = { ...agents[0]!, key: 'private-agent-key', computerName: 'private-computer-name' }
  const source = {
    ...project, folder: '/private/project-folder', key: 'private-project-key',
    knowledge: ['private-knowledge'], chats: ['private-chat'], tasks: ['private-task'],
    team: [{ ...team[0]!, seat: agent.id }],
  }
  const desk = deskFromProject({ project: source, origin, agents: [agent] })
  const json = JSON.stringify(desk)
  expect(desk.seats[0]).toMatchObject({ role: 'builder', instructions: agent.instructions })
  for (const value of [source.id, source.orgId, source.folder, source.key, ...source.knowledge, ...source.chats, ...source.tasks,
    agent.id, agent.key, agent.computerName, team[0]!.nodeId, '"agentId":', '"nodeId":', '"folder":', '"key":']) {
    expect(json).not.toContain(value)
  }
})

it('round-trips custom columns and questions with portable seat IDs', () => {
  const privateSeat = team[0]!.agentId
  const descriptor = readDesk({
    ...origin, format: DESK_COLUMNS_FORMAT,
    seats: origin.seats.map(seat => seat.id === 'builder' ? { ...seat, id: privateSeat }
      : seat.id === 'reviewer' ? { ...seat, optional: false } : seat),
    steps: origin.steps.map(step => ({ ...step, questions: step.questions.map(question =>
      question.kind === 'seat' && question.seat === 'builder' ? { ...question, seat: privateSeat } : question) })),
    columns: [
      { id: 'make', label: 'Make', kind: 'build', seat: privateSeat },
      { id: 'inspect', label: 'Inspect', kind: 'review', seat: 'reviewer' },
      { id: 'accept', label: 'Accept', kind: 'approve' },
      { id: 'complete', label: 'Complete', kind: 'done' },
    ],
  })
  const filled = [{ ...team[0]!, seat: privateSeat }, ...team.slice(1)]
  const desk = deskFromProject({ project: { ...project, team: filled }, origin: descriptor, agents })
  const json = serializeDeskForPublish(desk)
  expect(json).not.toContain(privateSeat)
  expect(json).not.toContain(team[0]!.nodeId)
  const reloaded = readDesk(JSON.parse(json))
  expect(reloaded.columns).toEqual(descriptor.columns?.map(column => column.kind === 'build'
    ? { ...column, seat: 'builder' } : column))
  expect(reloaded.steps).toEqual(origin.steps)
  expect(() => deskFromProject({ project: { ...project, team: filled.slice(1) }, origin: descriptor, agents }))
    .toThrow(/Cannot export Make/)
})

it('exports a standalone copy without instructions or a private fallback seat identifier', () => {
  const privateSeat = agents[0]!.id
  const source = readDesk({
    ...origin,
    seats: origin.seats.map(seat => seat.id === 'builder' ? { ...seat, id: privateSeat, instructions: 'Private fallback instructions' } : seat),
    steps: origin.steps.map(step => ({ ...step, questions: step.questions.map(question =>
      question.kind === 'seat' && question.seat === 'builder' ? { ...question, seat: privateSeat } : question) })),
  })
  const desk = deskFromProject({ project, origin: source, agents, options: {} })
  expect(desk.seats.every(seat => seat.instructions === undefined)).toBe(true)
  expect(JSON.stringify(desk)).not.toContain(privateSeat)
  expect(desk.steps).toEqual(origin.steps)
})
