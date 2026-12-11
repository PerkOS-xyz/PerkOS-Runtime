// @vitest-environment jsdom
import React, { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import snapshot from '../src/main/plugins/desks/public-snapshot.json'
import { deskCard, readDesk } from '../src/shared/desks'
import { DeskWizard } from '../src/renderer/src/desks/DeskWizard'
import { HomeView } from '../src/renderer/src/home/HomeView'

vi.mock('../src/renderer/src/chat/Conversation', () => ({ Conversation: ({ above, foot, history, card }) => <>
  {history.map((message, index) => <React.Fragment key={index}>{card?.(message)}</React.Fragment>)}{above}{foot}
</> }))
vi.mock('../src/renderer/src/home/KnowledgeGraph', () => ({ KnowledgeGraph: () => null }))

const desk = readDesk(snapshot.desks.find(item => item.id === 'development'))
const org = { id: 'o1', name: 'Cafe' }
const sparky = { id: 'sparky', name: 'Sparky', role: '', avatar: 'sparky', runtime: 'fake', model: '', instructions: '', createdAt: 1 }
const folder = '/Users/me/Cafe  site'
const missing = '/Users/me/missing'
const message = `There is no folder at ${missing} on this computer. Check the spelling, or create the folder first.`
const found = {
  folder, name: 'Cafe site', repo: true, github: 'example/cafe-site', branch: 'main', changed: 0,
  checks: [{ label: 'Tests', command: 'npm test', runsInAskFirst: true }],
}
const inspect = async path => {
  if (path === missing) throw new Error(message)
  return found
}

let container
let root
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  window.localStorage.clear()
  window.perkos = {
    desks: { list: async () => [deskCard(desk)], get: async () => desk, pickFolder: vi.fn(() => inspect(folder)), look: vi.fn(inspect), create: vi.fn() },
    folders: { info: async () => ({ picker: true, example: '/Users/me/Projects' }) },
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

const wizard = (deskId, seed) => <DeskWizard deskId={deskId} seed={seed} org={org} bots={[sparky]} runtimes={[]} onClose={() => {}} onCreated={() => {}} />
const button = label => [...container.querySelectorAll('button')].find(item => item.textContent === label)
const click = async label => { await act(async () => button(label).click()) }
const input = () => container.querySelector('#desk-folder-path')
const type = async path => {
  await act(async () => {
    const field = input()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, path)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it.each(['typed', 'picked'])('detects the repository and checks for a %s folder', async method => {
  await act(async () => root.render(wizard(desk.id)))
  if (method === 'typed') {
    await type(folder)
    expect(button('Next').disabled).toBe(true)
    await click('Use it')
    expect(window.perkos.desks.look).toHaveBeenCalledExactlyOnceWith(folder)
  } else {
    await click('Choose folder')
    expect(window.perkos.desks.pickFolder).toHaveBeenCalledOnce()
  }
  expect(input().value).toBe(folder)
  expect(container.querySelector('.desk-found').textContent).toContain('A git repository on GitHub: example/cafe-site.')
  expect(container.querySelector('.desk-commands code').textContent).toBe('npm test')
  expect(button('Next').disabled).toBe(false)
  expect(window.perkos.desks.create).not.toHaveBeenCalled()
})

it('shows the same lookup error for typed and picked folders', async () => {
  window.perkos.desks.pickFolder.mockImplementation(() => inspect(missing))
  await act(async () => root.render(wizard(desk.id)))
  await click('Choose folder')
  const pickerError = container.querySelector('[role="alert"]').textContent
  await type(missing)
  await click('Use it')
  expect(window.perkos.desks.look).toHaveBeenCalledExactlyOnceWith(missing)
  expect(pickerError).toBe(message)
  expect(container.querySelector('[role="alert"]').textContent).toBe(pickerError)
  expect(button('Next').disabled).toBe(true)
})

it('opens Sparky’s proposed folder and looks it up before Next', async () => {
  const history = [
    { role: 'user', content: 'Start my cafe site in the folder I gave you.', at: 1 },
    { role: 'assistant', content: `I can open the desk.\nACTION: start Development | Booking site | Take bookings | \`${folder}\``, at: 2 },
  ]
  function HomeWithWizard() {
    const [starting, setStarting] = useState()
    return starting ? wizard(starting.deskId, starting.seed) : (
      <HomeView profile={{ name: 'Ana' }} sparky={sparky} history={history} bots={[sparky]} orgs={[org]} runtimes={[]}
        onStartDesk={(deskId, seed) => setStarting({ deskId, seed })} />
    )
  }
  await act(async () => root.render(<HomeWithWizard />))
  expect(container.querySelector('.sparky-card').textContent).toContain('Desk: Development')
  expect(window.perkos.desks.look).not.toHaveBeenCalled()
  await click('Open in wizard')
  expect(input().value).toBe(folder)
  expect(window.perkos.desks.look).toHaveBeenCalledExactlyOnceWith(folder)
  expect(container.querySelector('.desk-commands code').textContent).toBe('npm test')
  expect(button('Next').disabled).toBe(false)
  expect(window.perkos.desks.create).not.toHaveBeenCalled()
})
