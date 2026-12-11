// @vitest-environment jsdom
import React, { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import snapshot from '../src/main/plugins/desks/public-snapshot.json'
import { deskCard, readDesk } from '../src/shared/desks'
import { DeskWizard } from '../src/renderer/src/desks/DeskWizard'
import { HomeView } from '../src/renderer/src/home/HomeView'

vi.mock('../src/renderer/src/chat/Conversation', () => ({
  Conversation: ({ history, card }) => <>{history.map(message => <React.Fragment key={message.at}>{card(message)}</React.Fragment>)}</>,
}))
vi.mock('../src/renderer/src/home/KnowledgeGraph', () => ({ KnowledgeGraph: () => null }))

const desk = readDesk(snapshot.desks.find(item => item.id === 'development'))
const org = { id: 'o1', name: 'Cafe' }
const agent = (id, name, role) => ({ id, name, role, orgId: org.id, runtime: 'builtin', model: '', instructions: '', createdAt: 1 })
const sparky = agent('sparky', 'Sparky', '')
const bots = [sparky, agent('scout', 'Scout', 'builder'), agent('river', 'River', 'builder'), agent('ash', 'Ash', 'reviewer')]
const folder = '/Users/me/Cafe  site'
const found = { folder, name: 'Cafe site', repo: true, github: 'example/cafe-site', branch: 'main', changed: 0, checks: [] }
const seats = { Builder: 'River', Reviewer: 'Ash', 'Second builder': 'Scout' }
const created = { id: 'p1', orgId: org.id }
const historyFor = ({ path = folder, team = seats, deskName = desk.name, name = 'Booking site', goal = 'Take bookings.' } = {}) => [
  { role: 'user', content: 'Start my booking project with the team I gave you.', at: 1 },
  { role: 'assistant', content: `Here is the project.\nACTION: start ${deskName} | ${name} | ${goal} | ${path} | seats: ${JSON.stringify(team)}`, at: 2 },
]

let container
let root
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  window.localStorage.clear()
  window.perkos = {
    desks: {
      list: async () => [deskCard(desk)],
      get: async () => desk,
      look: vi.fn(async path => {
        if (path !== folder) throw new Error(`No folder at ${path}.`)
        return found
      }),
      create: vi.fn(async () => ({ project: created, agents: [] })),
    },
    knowledge: { scopes: async () => [] },
    onEvent: () => () => {},
  }
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete window.perkos
})

const card = () => container.querySelector('[aria-label="Proposed project"]')
const buttons = () => [...card().querySelectorAll('button')].map(button => button.textContent)
const click = label => act(async () => [...container.querySelectorAll('button')].find(button => button.textContent === label).click())
const home = (history, props) => <HomeView profile={{ name: 'Ana' }} sparky={sparky} history={history}
  bots={bots} orgs={[{ id: 'other', name: 'Other business' }, org]} activeOrgId={org.id} runtimes={[]} {...props} />

it('shows the checked project and creates it once after an explicit click', async () => {
  const openProject = vi.fn()
  const startDesk = vi.fn()
  let finishCreate
  window.perkos.desks.create.mockImplementation(() => new Promise(resolve => { finishCreate = resolve }))
  await act(async () => root.render(home(historyFor(), { onOpenProject: openProject, onStartDesk: startDesk })))

  const [recommendation, ...details] = card().querySelectorAll('li')
  expect(recommendation.textContent).toContain('Desk: Development')
  expect(card().previousElementSibling?.textContent).toBe(desk.description)
  expect(details.map(row => row.textContent)).toEqual([
    'Business: Cafe', 'Project: Booking site', 'Goal: Take bookings.',
    `Folder: ${folder}`, 'Repository: example/cafe-site',
    'Builder · builder: River', 'Reviewer · reviewer: Ash', 'Second builder · builder: Scout',
    'Access: Ask first', 'Review: Reviewer agent', 'Board: Start automatically when a builder is eligible',
    'Optional first task: waits for you to start it.',
  ])
  expect(buttons()).toEqual(['Create', 'Open in wizard'])
  expect(window.perkos.desks.look).toHaveBeenCalledExactlyOnceWith(folder)
  expect(window.perkos.desks.create).not.toHaveBeenCalled()

  await act(async () => {
    const create = card().querySelector('button')
    create.click()
    create.click()
  })
  expect(window.perkos.desks.create).toHaveBeenCalledExactlyOnceWith({
    deskId: desk.id, version: desk.version, orgId: org.id,
    answers: {
      values: { name: 'Booking site', goal: 'Take bookings.', folder },
      seats: { builder: { agentId: 'river' }, reviewer: { agentId: 'ash' }, 'second-builder': { agentId: 'scout' } },
      power: { 'project.review': 'reviewer' },
    },
  })
  expect(openProject).not.toHaveBeenCalled()
  await act(async () => finishCreate({ project: created, agents: [] }))
  expect(openProject).toHaveBeenCalledExactlyOnceWith(created.id, org.id)
  expect(startDesk).not.toHaveBeenCalled()
  expect(buttons()).toEqual([])
})

it.each([
  [{ path: '' }, 'Enter an absolute folder path.'],
  [{ path: '/missing' }, 'No folder at /missing.'],
  [{ team: { Builder: 'River', Reviewer: 'Ash' } }, 'Choose an agent for Second builder.'],
  [{ team: { ...seats, Reviewer: 'Missing reviewer' } }, '“Missing reviewer” could not be matched to an available agent for Reviewer.'],
  [{ deskName: 'Missing desk' }, 'Could not find the desk “Missing desk”.'],
  [{ name: '' }, 'Enter the project name.'],
  [{ goal: '' }, 'Enter the project goal.'],
])('shows only the wizard for an unresolved answer (%j)', async (fields, reason) => {
  await act(async () => root.render(home(historyFor(fields))))
  expect(card().querySelector('[role="status"]').textContent).toContain(reason)
  expect(buttons()).toEqual(['Open in wizard'])
  expect(window.perkos.desks.create).not.toHaveBeenCalled()
})

it('opens the actual wizard with the proposed name, goal, and folder prefilled', async () => {
  function HomeWithWizard() {
    const [starting, setStarting] = useState()
    return starting
      ? <DeskWizard {...starting} bots={bots} org={org} runtimes={[]} onClose={() => {}} onCreated={() => {}} />
      : home(historyFor(), { onStartDesk: (deskId, seed) => setStarting({ deskId, seed }) })
  }
  await act(async () => root.render(<HomeWithWizard />))
  await click('Open in wizard')
  expect(container.querySelector('#desk-folder-path').value).toBe(folder)
  expect(container.querySelector('.desk-found').textContent).toContain(found.github)
  await click('Next')
  expect(container.querySelector('#desk-name').value).toBe('Booking site')
  expect(container.querySelector('#desk-goal').value).toBe('Take bookings.')
  expect(window.perkos.desks.create).not.toHaveBeenCalled()
})
