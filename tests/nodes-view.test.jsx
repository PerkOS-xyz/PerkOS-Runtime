// @vitest-environment node
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { openDatabase, transactor } from '../src/main/core/db'
import { NodeKey } from '../src/main/core/node-key'
import { OpLog } from '../src/main/core/oplog'
import { forwardEvents } from '../src/main/events'
import { sharedData } from './shared-data'
import { SettingsView } from '../src/renderer/src/settings/SettingsView'
import { NodesView } from '../src/renderer/src/nodes/NodesView'
import { RestartUpdateNotice } from '../src/renderer/src/nodes/LocalUpdate'
import { ProjectNotifications } from '../src/renderer/src/work/ProjectNotifications'
import { BotDialog } from '../src/renderer/src/BotDialog'
import { OnDevice } from '../src/renderer/src/remote/device'

const agentOrb = vi.hoisted(() => vi.fn(() => null))
vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: agentOrb, avatarImage: () => undefined }))

// Use Node transforms for the main-process API and install a DOM before React loads.
const browser = await vi.hoisted(async () => {
  const { builtinEnvironments } = await import('vitest/runtime')
  return builtinEnvironments.jsdom.setup(globalThis, {})
})
afterAll(() => browser.teardown(globalThis))

const nodes = [
  { id: 'studio', name: 'Studio Mac', fingerprint: '56E9-D81A-390B-05D2', state: 'online', url: 'http://studio:3170', queued: [] },
  { id: 'laptop', name: 'Laptop', state: 'offline', url: 'http://laptop:3170', queued: [] },
]
const runtime = { id: 'remote-model', label: 'Studio model', where: 'Studio Mac', state: 'ready', models: ['studio-large'], defaultModel: 'studio-large' }
const existing = { id: 'builder', name: 'Builder', role: 'builder', runtime: runtime.id, model: 'studio-large', instructions: 'Build it.', createdAt: 1 }
const teams = {
  studio: { bots: [existing], runtimes: [runtime] },
  laptop: { bots: [{ ...existing, name: 'Laptop builder' }], runtimes: [] },
}
let root, container, call
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // In Node mode, native localStorage can shadow jsdom's storage.
  vi.stubGlobal('localStorage', globalThis.jsdom.window.localStorage)
  // These tests cover the list; the map has its own file.
  localStorage.setItem('perkos.nodes.mode', 'list')
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  call = vi.fn(async (_id, method, args) => {
    if (method === 'nodes.builderStatus') return { limit: 2, setting: 2 }
    if (method === 'runtimes.refresh') return
    if (method === 'runtimes.list') return [runtime]
    if (method === 'bots.create') return { id: 'new-agent', ...args[0], createdAt: 1 }
    if (method === 'bots.update') return { ...existing, ...args[1] }
    throw new Error(`Unexpected method ${method}`)
  })
  window.perkos = {
    runtimes: { refresh: vi.fn(async () => {}) },
    nodes: { self: vi.fn().mockResolvedValue({ name: 'Here' }), call },
    bots: { create: vi.fn().mockResolvedValue({ id: 'local' }), update: vi.fn() },
    onEvent: () => () => {},
  }
})
afterEach(() => {
  if (root) act(() => root.unmount())
  container?.remove()
  root = undefined
  container = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
  delete window.perkos
})

const render = (computers = nodes) => act(async () => root.render(<NodesView nodes={computers} teams={{ studio: { bots: [], runtimes: [] } }} onChat={() => {}} />))
const openUnlink = () => act(async () => container.querySelector('button[title="End the link with Studio Mac"]').click())
const unlinkDialog = () => container.querySelector('[role="alertdialog"]')
const unlinkButton = label => [...unlinkDialog().querySelectorAll('button')].find(item => item.textContent.trim() === label)
const chooseUnlink = label => act(async () => unlinkButton(label).click())
const cleanupOffer = {
  notes: [{ id: 'schedule', scopeId: 'global', scope: 'Global', title: 'Studio schedule' }],
  syncHistory: true, revision: 'cleanup-revision',
}

it.each([false, true])('lets the person choose whether unlinking removes synced notes (%s)', async removeNotes => {
  vi.useFakeTimers()
  const unlink = vi.fn().mockResolvedValue(cleanupOffer)
  const cleanUnlinkedKnowledge = vi.fn().mockResolvedValue(undefined)
  window.perkos.nodes.unlink = unlink
  window.perkos.nodes.cleanUnlinkedKnowledge = cleanUnlinkedKnowledge
  await render()
  await openUnlink()
  expect(unlinkDialog().textContent).toContain('Unlink Studio Mac?')
  await chooseUnlink('Cancel')
  expect(unlinkDialog()).toBeNull()
  expect(unlink).not.toHaveBeenCalled()
  await openUnlink()
  const actions = unlinkButton('Unlink').parentElement
  await chooseUnlink('Unlink')
  expect(unlink).toHaveBeenCalledExactlyOnceWith('studio')
  expect(unlinkDialog().querySelector('h2').textContent).toBe('Studio Mac was unlinked')
  expect([...unlinkDialog().querySelectorAll('li')].map(item => item.textContent)).toEqual([
    'Studio schedule · Global', 'Saved sync history for Studio Mac, including sync copies used only by that computer',
  ])
  expect(actions.lastElementChild).toBe(unlinkButton('Keep everything'))
  expect(actions.contains(unlinkButton('Remove from this computer'))).toBe(false)
  expect(unlinkButton('Remove from this computer').disabled).toBe(true)
  await chooseUnlink('Remove from this computer')
  await act(async () => vi.advanceTimersByTimeAsync(499))
  await chooseUnlink('Remove from this computer')
  expect(cleanUnlinkedKnowledge).not.toHaveBeenCalled()
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(unlinkButton('Remove from this computer').disabled).toBe(false)
  await chooseUnlink(removeNotes ? 'Remove from this computer' : 'Keep everything')
  if (removeNotes) expect(cleanUnlinkedKnowledge).toHaveBeenCalledExactlyOnceWith('studio', 'cleanup-revision')
  else expect(cleanUnlinkedKnowledge).not.toHaveBeenCalled()
  expect(unlinkDialog()).toBeNull()
})

it('shows the successful unlink when the cleanup list is unavailable', async () => {
  window.perkos.nodes.unlink = vi.fn().mockResolvedValue({ notes: [], syncHistory: false, revision: '', unavailable: true })
  await render()
  await openUnlink()
  await chooseUnlink('Unlink')
  expect(unlinkDialog().querySelector('h2').textContent).toBe('Studio Mac was unlinked')
  expect(unlinkDialog().textContent).toContain('The list of notes and sync history to remove is unavailable.')
  expect(unlinkButton('Remove from this computer')).toBeUndefined()
  expect(unlinkButton('Try again').disabled).toBe(false)
  await chooseUnlink('Keep everything')
  expect(unlinkDialog()).toBeNull()
})

it('retries an unavailable cleanup offer and asks for confirmation before removal', async () => {
  vi.useFakeTimers()
  const unlink = vi.fn().mockResolvedValue({ notes: [], syncHistory: false, revision: '', unavailable: true })
  const cleanUnlinkedKnowledge = vi.fn().mockRejectedValueOnce(new Error('Cannot read the cleanup list'))
    .mockResolvedValueOnce(cleanupOffer).mockResolvedValueOnce(undefined)
  window.perkos.nodes.unlink = unlink
  window.perkos.nodes.cleanUnlinkedKnowledge = cleanUnlinkedKnowledge
  await render()
  await openUnlink()
  await chooseUnlink('Unlink')
  await chooseUnlink('Try again')
  expect(cleanUnlinkedKnowledge).toHaveBeenCalledExactlyOnceWith('studio', '')
  expect(unlinkDialog().querySelector('[role="alert"]').textContent).toBe('Cannot read the cleanup list')

  await chooseUnlink('Try again')
  expect(unlink).toHaveBeenCalledExactlyOnceWith('studio')
  expect(cleanUnlinkedKnowledge.mock.calls).toEqual([['studio', ''], ['studio', '']])
  expect(unlinkDialog().querySelector('[role="alert"]')).toBeNull()
  expect(unlinkButton('Try again')).toBeUndefined()
  expect(unlinkDialog().textContent).toContain('Studio schedule')
  expect(unlinkButton('Remove from this computer').disabled).toBe(true)

  await act(async () => vi.advanceTimersByTimeAsync(500))
  await chooseUnlink('Remove from this computer')
  expect(cleanUnlinkedKnowledge).toHaveBeenLastCalledWith('studio', cleanupOffer.revision)
  expect(unlinkDialog()).toBeNull()
})

it('keeps the cleanup dialog open and reports that a relink prevented removal', async () => {
  vi.useFakeTimers()
  const message = 'This computer is linked again; nothing was removed.'
  window.perkos.nodes.unlink = vi.fn().mockResolvedValue(cleanupOffer)
  window.perkos.nodes.cleanUnlinkedKnowledge = vi.fn().mockRejectedValue(new Error(message))
  await render()
  await openUnlink()
  await chooseUnlink('Unlink')
  await act(async () => vi.advanceTimersByTimeAsync(500))
  await chooseUnlink('Remove from this computer')
  expect(unlinkDialog().querySelector('[role="alert"]').textContent).toBe(message)
  expect(unlinkDialog().textContent).toContain('Studio schedule')
})

it.each(['list', 'map'])('lists computers still sending unsigned changes in %s mode', async mode => {
  localStorage.setItem('perkos.nodes.mode', mode)
  const ctx = new Context()
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-nodes-view-'))
  const windowApi = createApi(ctx, { local: true })
  const [studio, laptop] = nodes
  const key = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  const peerApi = createApi(ctx, { local: false, peer: laptop.id })
  const studioApi = createApi(ctx, { local: false, peer: studio.id })
  const database = openDatabase(':memory:')
  const transaction = transactor(database)
  try {
    await sharedData(ctx, dataDir)
    writeFileSync(join(dataDir, 'nodes.json'), JSON.stringify([studio, { ...laptop, key: key.jwk }]))
    window.perkos.nodes.self.mockImplementation(async () => windowApi.handlers['nodes.self']())
    window.perkos.onEvent = listen => forwardEvents(ctx, listen)
    await render()
    const report = () => container.querySelector('[aria-label="Unsigned changes"]')
    expect(report()).toBeNull()

    const legacy = new OpLog(database, laptop.id, transaction)
    const ops = legacy.write('global', 'note', 'legacy', { text: 'Unsigned' })
    await act(async () => { peerApi.handlers['oplog.apply']('global', ops) })
    expect(report().textContent).toContain('Computers whose last change was unsigned')
    expect([...report().querySelectorAll('li')].map(item => item.textContent)).toEqual(['Laptop'])

    const studioLog = new OpLog(database, studio.id, transaction)
    const studioOps = studioLog.write('global', 'note', 'studio', { text: 'Unsigned' })
    await act(async () => { studioApi.handlers['oplog.apply']('global', studioOps) })
    expect([...report().querySelectorAll('li')].map(item => item.textContent)).toEqual(['Studio Mac', 'Laptop'])

    const upgraded = new OpLog(database, laptop.id, transaction, { localKey: () => key, links: () => new Map() })
    const signed = upgraded.write('global', 'note', 'legacy', { text: 'Signed' })
    await act(async () => { peerApi.handlers['oplog.apply']('global', signed) })
    expect([...report().querySelectorAll('li')].map(item => item.textContent)).toEqual(['Studio Mac'])
  } finally {
    database.close()
    studioApi.dispose()
    peerApi.dispose()
    windowApi.dispose()
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it.each(['list', 'map'])('shows missing pairs in %s mode and clears them when every pair is linked', async mode => {
  localStorage.setItem('perkos.nodes.mode', mode)
  let notify
  window.perkos.onEvent = listen => {
    const previous = notify
    notify = event => { previous?.(event); listen(event) }
    return () => {}
  }
  const pairs = [{ computers: [nodes[0], nodes[1]] }]
  window.perkos.nodes.self.mockResolvedValue({ name: 'Here', missingOwnedLinks: pairs })
  await render()
  const report = () => container.querySelector('[aria-label="Own computer links"]')
  expect(report().textContent).toContain('Studio Mac and Laptop · Missing direct link')
  await act(async () => notify({ type: 'computer', computer: { missingOwnedLinks: [] } }))
  expect(report()).toBeNull()
})

it.each(['list', 'map'])('shows link encryption and an identity mismatch in %s mode', async mode => {
  localStorage.setItem('perkos.nodes.mode', mode)
  await act(async () => root.render(<NodesView nodes={[
    { ...nodes[0], encrypted: true },
    { ...nodes[1], encrypted: false },
    { ...nodes[1], id: 'wrong', name: 'Desk', problem: 'This is not the computer you linked' },
  ]} teams={teams} onChat={() => {}} />))
  expect(container.textContent).toContain('Encrypted connection')
  expect(container.textContent).toContain('Not encrypted yet: update Laptop')
  expect(container.textContent).toContain('This is not the computer you linked')
})

it.each(['list', 'map'])('shows when a linked computer\'s encryption key changed in %s mode', async mode => {
  localStorage.setItem('perkos.nodes.mode', mode)
  const at = Date.UTC(2026, 10, 30, 12)
  await act(async () => root.render(<NodesView nodes={[
    { ...nodes[0], encrypted: true, encryptionKeyChanged: { at, from: 'AAAA-BBBB-CCCC-DDDD', to: '1111-2222-3333-4444' } },
    { ...nodes[1], encrypted: true },
  ]} teams={teams} onChat={() => {}} />))
  if (mode === 'map') await act(async () => container.querySelector(`input[value="${nodes[0].id}"]`)?.click())
  const line = `Encryption key changed on ${new Date(at).toLocaleString()}: AAAA-BBBB-CCCC-DDDD to 1111-2222-3333-4444`
  expect(container.textContent).toContain(line)
  expect(container.textContent.split('Encryption key changed').length).toBe(2)
})

it.each(['list', 'map'])('shows the confirmed linked builder limit in %s mode', async mode => {
  localStorage.setItem('perkos.nodes.mode', mode)
  window.perkos.checks = { slots: vi.fn().mockResolvedValue(undefined) }
  let confirm
  const previousCall = call.getMockImplementation()
  call.mockImplementation((id, method, args) => method === 'nodes.setBuilderLimit'
    ? new Promise(resolve => { confirm = resolve })
    : previousCall(id, method, args))
  await act(async () => root.render(<NodesView nodes={[{ ...nodes[0], builderLimitEditable: true }]} teams={teams} onChat={() => {}} />))
  if (mode === 'map') await act(async () => container.querySelector('input[value="studio"]').click())
  const section = container.querySelector('section[aria-label="Builder limit"]')
  const trigger = section.querySelector('button')
  expect(trigger.textContent).toBe('2')
  await act(async () => trigger.click())
  const option = [...section.querySelectorAll('[role="option"]')].find(item => item.textContent === '4')
  await act(async () => option.click())
  expect(call).toHaveBeenCalledWith('studio', 'nodes.setBuilderLimit', [4])
  expect(trigger.disabled).toBe(true)
  expect(trigger.textContent).toBe('2')
  await act(async () => confirm(4))
  expect(trigger.disabled).toBe(false)
  expect(trigger.textContent).toBe('4')
})

it.each([
  [false, 'This link does not allow changing the builder limit.'],
  [undefined, 'This version does not support changing the limit from Nodes.'],
])('shows a read-only limit when edit support is %s', async (builderLimitEditable, note) => {
  await act(async () => root.render(<NodesView nodes={[{ ...nodes[0], builderLimitEditable }]} teams={teams} onChat={() => {}} />))
  const section = container.querySelector('section[aria-label="Builder limit"]')
  expect(section.querySelector('.setting-control').textContent).toBe('2')
  expect(section.textContent).toContain(note)
  expect(section.querySelector('button')).toBeNull()
  expect(call.mock.calls.map(([, method]) => method)).not.toContain('nodes.setBuilderLimit')
})

it.each(['list', 'map'])('shows each computer’s update answer in %s mode', async mode => {
  localStorage.setItem('perkos.nodes.mode', mode)
  window.perkos.nodes.updateAll = vi.fn().mockResolvedValue([
    { id: 'here', name: 'Here', answer: 'updating' },
    { id: 'studio', name: 'Studio Mac', answer: 'after-runs' },
    { id: 'laptop', name: 'Laptop', answer: 'no-answer' },
    { id: 'old', name: 'Older Mac', answer: 'unsupported' },
  ])
  await render()
  const button = [...container.querySelectorAll('button')].find(item => item.textContent.trim() === 'Update all computers')
  await act(async () => button.click())
  expect(window.perkos.nodes.updateAll).toHaveBeenCalledOnce()
  const report = container.querySelector('[aria-label="Computer update requests"]')
  expect([...report.querySelectorAll('li')].map(item => item.textContent)).toEqual([
    'Here · Updating now', 'Studio Mac · Updating after its runs', 'Laptop · No answer', 'Older Mac · Unsupported on this version',
  ])
})

it.each(['list', 'map'])('shows the pinned fingerprints and copies the local fingerprint in %s mode', async mode => {
  localStorage.setItem('perkos.nodes.mode', mode)
  const fingerprint = '07C5-A6F2-D320-1B4F'
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  window.perkos.nodes.self.mockResolvedValue({ name: 'Here', fingerprint })
  window.perkos.checks = { slots: vi.fn().mockResolvedValue(undefined) }
  await render()
  const localCard = container.querySelector(mode === 'list' ? '[aria-label="This computer"]' : '.netmap-card:has(input[value="here"])')
  expect(localCard.textContent).toContain(`This computer's fingerprint ${fingerprint}`)
  expect(container.textContent).toContain('Linked fingerprint 56E9-D81A-390B-05D2')
  await act(async () => localCard.querySelector('button[aria-label="Copy fingerprint"]').click())
  expect(writeText).toHaveBeenCalledExactlyOnceWith(fingerprint)
})

it.each(['list', 'map'])('shows waiting time, reason and Restart to update on the local %s card', async mode => {
  vi.useFakeTimers()
  localStorage.setItem('perkos.nodes.mode', mode)
  const computer = {
    name: 'Here', keepLatest: true, updatingTo: 'abcdef0',
    updatePendingSince: Date.now() - 45 * 60_000, updateWaitReason: 'merge gap',
    mergeUpdateWaitSince: Date.now() - 3 * 60_000,
  }
  window.perkos.nodes.self.mockResolvedValue(computer)
  window.perkos.nodes.updateNow = vi.fn().mockResolvedValue(undefined)
  window.perkos.checks = { slots: vi.fn().mockResolvedValue(undefined) }
  await render(nodes.map(node => node.id === 'studio'
    ? { ...node, updatingTo: '1234567', updateWaitReason: 'ready' } : node))
  const card = container.querySelector(mode === 'list' ? '[aria-label="This computer"]' : '.netmap-panel')
  const linked = container.querySelector(mode === 'list' ? '#node-studio' : '.netmap-card:has(input[value="studio"])')
  expect(linked.textContent).toContain('Update waiting · Ready to restart')
  expect(card.textContent).toContain('Update waiting 45 min · Updating after this merge check')
  expect(card.textContent).toContain('Merges waiting for an update · 3 min')
  expect(card.textContent).not.toContain('Starts after this computer updates')
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(card.textContent).toContain('Update waiting 46 min')
  expect(card.textContent).toContain('Merges waiting for an update · 4 min')
  const button = [...card.querySelectorAll('button')].find(item => item.textContent === 'Restart to update')
  await act(async () => button.click())
  expect(window.perkos.nodes.updateNow).toHaveBeenCalledOnce()
})

it('counts a waiting update in the project bell and restarts from its notice', async () => {
  const computer = { keepLatest: true, updatingTo: '1234567', updateNotice: 'An update is ready to install.' }
  const updateNow = window.perkos.nodes.updateNow = vi.fn().mockResolvedValue(undefined)
  const noop = () => {}
  await act(async () => root.render(<ProjectNotifications projectId="p" count={0} open onToggle={noop}
    tasks={[]} questions={[]} handled={[]} onOpen={noop} onError={noop} update={<RestartUpdateNotice computer={computer} />} />))
  expect(container.querySelector('button[aria-label="1 item needs you"]')).not.toBeNull()
  const bell = container.querySelector('[aria-label="Project notifications"]')
  expect(bell.textContent).toContain(computer.updateNotice)
  await act(async () => [...bell.querySelectorAll('button')].find(button => button.textContent === 'Restart to update').click())
  expect(updateNow).toHaveBeenCalledOnce()
})

it.each([true, false])('shows the local build in General with an update waiting: %s', async waiting => {
  vi.useFakeTimers()
  window.perkos.nodes.self.mockResolvedValue({
    name: 'Here', version: waiting ? '1.4.182' : '1.4.241', latestBuild: 241,
    updatesSupported: true, keepLatest: true,
    ...(waiting ? {
      updatingTo: 'abcdef0', updatePendingSince: Date.now() - 48 * 60_000, updateWaitReason: 'merge check',
    } : {}),
  })
  const updateNow = window.perkos.nodes.updateNow = vi.fn().mockResolvedValue(undefined)
  const noop = () => {}
  await act(async () => root.render(<SettingsView tab="general" onTab={noop} runtimes={[]}
    connections={[]} profile={{ name: 'Alex', introduced: true }} onProfile={noop} onRunSetup={noop} />))
  const updates = container.querySelector('[aria-labelledby="updates-title"]')
  const updateButton = parent => [...parent.querySelectorAll('button')].find(button => button.textContent === 'Restart to update')
  expect(updates.textContent).toContain(waiting ? 'Installed version v1.4.182' : 'Installed version v1.4.241')
  expect(updates.querySelector('select, input[type="checkbox"]')).toBeNull()
  if (!waiting) {
    expect(updates.textContent).toContain('Up to date')
    expect(updateButton(updates)).toBeUndefined()
    return
  }
  expect(updates.textContent).toContain('59 builds behind main')
  expect(updates.textContent).toContain('Update waiting 48 min · Waiting for a running merge check')
  await act(async () => updateButton(updates).click())
  expect(updateNow.mock.calls).toEqual([[]])

  await render()
  const localCard = container.querySelector('[aria-label="This computer"]')
  await act(async () => updateButton(localCard).click())
  expect(updateNow.mock.calls).toEqual([[], []])
})

it('shows the forced builder hold and its remaining time', async () => {
  vi.useFakeTimers()
  window.perkos.nodes.self.mockResolvedValue({
    name: 'Here', keepLatest: true, updatingTo: 'abcdef0', updateWaitReason: 'current work',
    updatePendingSince: Date.now() - 40 * 60_000, updateForcedUntil: Date.now() + 7 * 60_000,
  })
  window.perkos.checks = { slots: vi.fn().mockResolvedValue(undefined) }
  await render()
  expect(container.textContent).toContain('Starts after this computer updates (forced, about 7 min)')
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(container.textContent).toContain('Starts after this computer updates (forced, about 6 min)')
})

it.each([true, false])('shows the planned update or active builder hold on the computer card (draining: %s)', async draining => {
  const planned = Date.now() + 12 * 60_000
  window.perkos.nodes.self.mockResolvedValue({
    name: 'Here', keepLatest: true, updatingTo: 'abcdef0', updatePendingSince: Date.now(),
    ...(draining ? { updateDraining: true, updateWaitReason: 'current work' } : { updatePlannedAt: planned }),
  })
  await render()
  const card = container.querySelector('[aria-label="This computer"]')
  expect(card.textContent).toContain(draining ? 'Builders held for update · Waiting for current work to finish'
    : 'Next update planned for ' + new Date(planned).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))
})

function routerOverview() {
  const statuses = Object.fromEntries([['here', 'Here'], ...nodes.map(node => [node.id, node.name])].map(([id, name]) => [
    id, { name, limit: 3, builderSetting: 3, working: 2, builders: [{ free: true }, { free: true }, { free: true }, { free: true }, { free: false }] },
  ]))
  return {
    computer: { id: 'here', name: 'Here' },
    statuses,
    projects: [{
      id: 'runtime', name: 'Runtime', moves: false,
      whyNot: { here: null, studio: null, laptop: null },
      reviewHold: { held: [], open: ['here', 'studio'] },
    }],
    lastLook: { at: Date.now() - 12_000, durationMs: 40, ready: 6, unanswered: [] },
    decisionsLastHour: 8,
  }
}

it.each([
  ['list', '#node-studio'],
  ['map', '.netmap-panel'],
])('shows the reported builder hold in the %s', async (mode, selector) => {
  localStorage.setItem('perkos.nodes.mode', mode)
  window.perkos.checks = { slots: vi.fn().mockResolvedValue(undefined) }
  const overview = routerOverview()
  const status = overview.statuses[mode === 'list' ? 'studio' : 'here']
  status.builderLoad = { load: 7.3, cores: 14 }
  window.perkos.router = { overview: vi.fn().mockResolvedValue(overview) }
  vi.useFakeTimers()
  await render()
  for (const [limit, hold, line] of [
    [0, { kind: 'load', load: 38, cores: 14 }, 'Waiting for room: load 38 on 14 cores (last minute)'],
    [0, { kind: 'memory', freePercent: 10 }, 'Waiting for room: 10% memory free'],
    [0, { kind: 'merge' }, 'Waiting for room: merge checks have priority'],
    [0, { kind: 'pressure', memoryFreePercent: 6, swapUsedPercent: 89 }, 'Memory pressure · 6% memory free, 89% swap used'],
    [0, { kind: 'pressure', reason: 'temperature' }, 'Temperature pressure · Computer is too hot'],
    [0, { kind: 'limit', limit: 0 }, 'Builder limit set to 0'],
    [3, { kind: 'installing' }, 'Installing an update'],
    [3, undefined, undefined],
  ]) {
    Object.assign(status, { limit, hold })
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    const lines = [...container.querySelector(`${selector} .computer-routing`).children].map(item => item.textContent)
    expect(lines).toEqual([
      `2 of ${limit} builders working, 4 agents free`,
      ...(line === undefined ? [] : [line]),
      ...(hold?.kind === 'load' ? [] : ['Builder load · 52% per core (smoothed 1-minute load)']),
      'Takes moved tasks',
    ])
  }
})

it('shows builders and routing on every computer and summarizes the last look', async () => {
  window.perkos.router = { overview: vi.fn().mockResolvedValue(routerOverview()) }
  await render()
  const computers = [...container.querySelectorAll('.computer')]
  expect(computers).toHaveLength(3)
  for (const computer of computers) {
    expect(computer.textContent).toContain('2 of 3 builders working, 4 agents free')
    expect(computer.textContent).toContain('3 allowed (set here)')
    expect(computer.textContent).toContain('Takes moved tasks')
  }
  const summary = container.querySelector('[aria-label="Router"]')
  expect(summary.textContent).toContain('Router: this computer, for Runtime')
  expect(summary.textContent).toContain('Here')
  expect(summary.textContent).toContain('only writes what it would move')
  expect(summary.textContent).toContain('12 s ago, took 40 ms · 6 tasks ready · 8 decisions in the last hour')
  expect(summary.querySelector('.router-hold')).toBeNull()
})

it('shows the idle reason under the builder count only on online computers', async () => {
  const idleReason = '5 builders free: no task is ready to build'
  window.perkos.home = { workload: async () => ({ computers: ['studio', 'laptop'].map(id => ({
    id, builderSlots: { used: 3, allowed: 8 }, idleReason,
  })) }) }
  await render()
  const rows = [...container.querySelectorAll('#node-studio .computer-routing > div')]
  expect(rows.map(row => row.textContent)).toEqual(['3 of 8 builders working', idleReason])
  expect(container.querySelector('#node-laptop').textContent).not.toContain(idleReason)
})

it.each([
  ['not answering', 'not answering'],
  ['old status', 'not answering'],
  ['other version', 'another version of the app'],
  ['stopped', 'everything is stopped'],
  ['updating', 'it is updating'],
  ['takes none', 'switched off on that computer'],
  ['excluded', 'excluded from Runtime'],
  ['merger never builds', 'it merges Runtime and never builds'],
  ['no folder', 'Runtime has no folder there'],
  ['held there', 'Runtime holds new tasks there'],
  ['no builder', 'no builder for Runtime there'],
  ['on trial', 'on trial, one moved task at a time until one is Done'],
  ['no free slot', null],
  ['no free builder', null],
])('explains the %s routing code', async (code, reason) => {
  const overview = routerOverview()
  overview.projects[0].whyNot.studio = code
  window.perkos.router = { overview: vi.fn().mockResolvedValue(overview) }
  await render()
  expect(container.querySelector('[aria-label="Studio Mac"] .computer-routing').textContent)
    .toContain(reason === null ? 'Takes moved tasks, none free now' : `Takes no moved task: ${reason}`)
})

it('warns about a Review hold only while two computers disagree', async () => {
  vi.useFakeTimers()
  const overview = routerOverview()
  overview.projects[0].moves = true
  overview.projects[0].reviewHold = { held: ['here'], open: ['studio'] }
  const read = vi.fn().mockResolvedValueOnce(overview).mockResolvedValue({
    ...overview, projects: [{ ...overview.projects[0], reviewHold: { held: ['here', 'studio'], open: [] } }],
  })
  window.perkos.router = { overview: read }
  await render()
  expect(container.querySelector('.router-summary').textContent).toContain('moves tasks')
  expect(container.querySelector('.router-hold').textContent)
    .toBe('Here holds new tasks for Review and Studio Mac does not. Their boards differ until the next sync.')
  await act(async () => vi.advanceTimersByTimeAsync(15_000))
  expect(container.querySelector('.router-hold')).toBeNull()
})

it('reads the overview on open and every 15 seconds until Nodes closes', async () => {
  vi.useFakeTimers()
  const overview = vi.fn().mockResolvedValue(routerOverview())
  window.perkos.router = { overview }
  const tick = ms => act(async () => vi.advanceTimersByTimeAsync(ms))
  await tick(30_000)
  expect(overview).not.toHaveBeenCalled()
  await render()
  expect(overview).toHaveBeenCalledTimes(1)
  await tick(14_999)
  expect(overview).toHaveBeenCalledTimes(1)
  await tick(15_001)
  expect(overview).toHaveBeenCalledTimes(3)
  await act(async () => root.render(null))
  await tick(30_000)
  expect(overview).toHaveBeenCalledTimes(3)
  await render()
  expect(overview).toHaveBeenCalledTimes(4)
})

it('keeps Nodes unchanged when the router plugin is off', async () => {
  await render()
  const markup = () => container.innerHTML.replace(/(?:id|aria-describedby)="_r_\w+_"/g, '')
  const original = markup()
  await act(async () => root.render(null))
  window.perkos.router = { overview: vi.fn().mockResolvedValue({ projects: [], statuses: {}, decisionsLastHour: 0 }) }
  await render()
  expect(markup()).toBe(original)
  expect(container.querySelector('[role="alert"]')).toBeNull()
})

it('shows routing details in the selected map panel', async () => {
  localStorage.setItem('perkos.nodes.mode', 'map')
  window.perkos.checks = { slots: vi.fn().mockResolvedValue(undefined) }
  window.perkos.router = { overview: vi.fn().mockResolvedValue(routerOverview()) }
  await render()
  expect(container.querySelector('.netmap-panel .computer-routing').textContent).toContain('2 of 3 builders working, 4 agents free')
  expect(container.querySelector('.router-summary').textContent).toContain('Router: this computer, for Runtime')
})

function loadSample({ cpu = 32, memoryFreePercent = 78, perCore = 0.25, limits, at = Date.now(), agents = 1 } = {}) {
  const latest = {
    at, cpuBusy: cpu, cores: 8, loadAverage: [perCore * 8, 1, 1], memoryUsedBytes: 0, memoryFreePercent,
    work: { agents, checks: 1, reviews: 3, merges: 1, queued: 4 }, limits,
  }
  return { latest, series: [latest] }
}

function diskSample(free, count) {
  const load = loadSample()
  Object.assign(load.latest, {
    diskFreeBytes: free * 1e9, diskTotalBytes: 200e9,
    diskUsage: { worktrees: count, worktreesBytes: 8e9, databaseBytes: 40e6, backupsBytes: 2e9, temporaryBytes: 500e6 },
  })
  return load
}

it('shows free disk, the PerkOS breakdown and read-only cleanup status on linked cards', async () => {
  vi.useFakeTimers()
  window.perkos.nodes.cleanupStatus = async () => null
  const cleanupStatus = vi.fn().mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('The linked call timed out.'))
    .mockResolvedValue({ status: 'done', freedBytes: 300e6 })
  const invoke = call.getMockImplementation()
  call.mockImplementation((id, method, args) => method === 'nodes.cleanupStatus'
    ? cleanupStatus() : invoke(id, method, args))
  const loads = { local: diskSample(60, 5), linked: { studio: diskSample(22, 18) } }
  await act(async () => root.render(<NodesView nodes={nodes} teams={{}} loads={loads} onChat={() => {}} />))
  const disk = name => container.querySelector(`[aria-label="${name}"] [aria-label="Disk use"]`)
  expect(disk('This computer').textContent).toContain('60.0 GB free (30.0%)')
  expect(disk('This computer').textContent).toContain('PerkOS uses 10.5 GB')
  expect(disk('This computer').textContent).toContain('Task folders5 · 8 GB')
  const studio = disk('Studio Mac')
  expect(studio.textContent).toContain('22.0 GB free (11.0%)')
  expect([...studio.querySelectorAll('dl > div')].map(row => [row.querySelector('dt').textContent, row.querySelector('dd').textContent]))
    .toEqual([['Task folders', '18 · 8 GB'], ['Database', '40 MB'], ['Database copies', '2 GB'], ['Temporary copies', '500 MB']])
  expect(studio.querySelector('button')).toBeNull()
  expect(studio.textContent).toContain('Run Clean up now in PerkOS Runtime on that computer')
  expect(studio.querySelector('[role="status"]')).toBeNull()
  await act(async () => vi.advanceTimersByTimeAsync(10_000))
  expect(cleanupStatus).toHaveBeenCalledTimes(2)
  expect(studio.querySelector('[role="status"]')).toBeNull()
  await act(async () => vi.advanceTimersByTimeAsync(10_000))
  expect(studio.querySelector('[role="status"]').textContent).toBe('300 MB freed.')
  expect(call).toHaveBeenCalledWith('studio', 'nodes.cleanupStatus', [])
  expect(disk('Laptop').textContent).toContain('Free disk space unavailable')
  expect(call.mock.calls.some(([, method]) => method === 'nodes.cleanUp')).toBe(false)
})

it.each(['Unknown call nodes.cleanupStatus.', 'This computer is not allowed to see state here.'])(
  'stops polling linked cleanup status after %s', async message => {
    vi.useFakeTimers()
    window.perkos.nodes.cleanupStatus = async () => null
    const cleanupStatus = vi.fn().mockRejectedValue(new Error(message))
    const invoke = call.getMockImplementation()
    call.mockImplementation((id, method, args) => method === 'nodes.cleanupStatus' ? cleanupStatus() : invoke(id, method, args))
    await render()
    await act(async () => vi.advanceTimersByTimeAsync(30_000))
    expect(cleanupStatus).toHaveBeenCalledOnce()
  },
)

it('starts cleanup from the local window and displays the reported space freed', async () => {
  vi.useFakeTimers()
  let running = false
  let done = false
  const cleanUp = vi.fn(async () => {
    running = true
    return { status: 'running' }
  })
  window.perkos.nodes.cleanUp = cleanUp
  const cleanupStatus = vi.fn(async () => done ? { status: 'done', freedBytes: 200e6 } : running ? { status: 'running' } : null)
  window.perkos.nodes.cleanupStatus = cleanupStatus
  await act(async () => root.render(<NodesView nodes={nodes} teams={{}} loads={{ linked: {} }} onChat={() => {}} />))
  const disk = container.querySelector('[aria-label="This computer"] [aria-label="Disk use"]')
  const button = disk.querySelector('button')
  await act(async () => button.click())
  expect(cleanUp).toHaveBeenCalledOnce()
  expect(disk.querySelector('[role="status"]').textContent).toBe('Cleaning up…')
  expect(button.disabled).toBe(true)
  done = true
  cleanupStatus.mockRejectedValueOnce(new Error('Cleanup status timed out.'))
  await act(async () => vi.advanceTimersByTimeAsync(10_000))
  expect(disk.querySelector('[role="alert"]').textContent).toBe('Cleanup status timed out.')
  await act(async () => vi.advanceTimersByTimeAsync(10_000))
  expect(disk.querySelector('[role="status"]').textContent).toBe('200 MB freed.')
  expect(disk.querySelector('[role="alert"]')).toBeNull()
  expect(button.disabled).toBe(false)
})

it.each([
  [59, 41, 0.59, 'room'],
  [60, 40, 0.60, 'busy'],
  [85, 15, 0.85, 'busy'],
  [85.1, 14.9, 0.851, 'full'],
  [100, 0, 1.50, 'full'],
])('colors each gauge at the utilization thresholds (%s%% CPU)', async (cpu, memoryFreePercent, perCore, state) => {
  const loads = { local: loadSample({ cpu, memoryFreePercent, perCore }), linked: {} }
  await act(async () => root.render(<NodesView nodes={nodes} teams={{}} loads={loads} onChat={() => {}} />))
  const gauges = [...container.querySelectorAll('[role="meter"]')]
  expect(gauges.map(gauge => gauge.getAttribute('aria-label'))).toEqual(['CPU', 'Memory', 'Load per core'])
  expect(gauges.map(gauge => gauge.dataset.state)).toEqual([state, state, state])
  expect(gauges[2].getAttribute('aria-valuetext')).toBe(perCore.toFixed(2))
  expect(container.querySelectorAll('.node-load-history polyline')).toHaveLength(2)
})

it('maps gauge states to their colors and disables gauge transitions in reduced motion', () => {
  const css = readFileSync('src/renderer/src/styles.css', 'utf8')
  expect(css).toMatch(/--brand-gradient: linear-gradient\(90deg, #EB1B69, #EF5B57\)/)
  expect(css).toMatch(/data-state='room'\] \{ --gauge-state: var\(--ok\);/)
  expect(css).toMatch(/data-state='busy'\] \{ --gauge-state: var\(--gauge-peach\);/)
  expect(css).toMatch(/data-state='full'\] \{ --gauge-state: var\(--gauge-coral\);/)
  expect(css).toMatch(/\.node-load-fill \{ stroke: var\(--gauge-state\); transition: stroke-dasharray/)
  expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.node-load-fill \{ transition: none; \}/)
})

it('shows counts with scheduler limits when present, including a zero limit', async () => {
  const loads = { local: loadSample({ limits: { builders: 0, checks: 7 } }), linked: { studio: loadSample() } }
  await act(async () => root.render(<NodesView nodes={nodes} teams={{}} loads={loads} onChat={() => {}} />))
  const counters = area => [...container.querySelectorAll(`[aria-label="${area}"] .node-load-work > div`)]
    .map(row => [row.querySelector('dt').textContent, row.querySelector('dd').textContent])
  expect(counters('This computer')).toEqual([
    ['Builders', '1 / 0'], ['Checks', '1 / 7'], ['Reviews', '3'], ['Merges', '1'], ['Queued', '4'],
  ])
  expect(counters('Studio Mac').slice(0, 2)).toEqual([['Builders', '1'], ['Checks', '1']])
})

it('shows plain No data for missing samples and offline computers with cached samples', async () => {
  const loads = { linked: { laptop: loadSample() } }
  await act(async () => root.render(<NodesView nodes={nodes} teams={{}} loads={loads} onChat={() => {}} />))
  const panels = container.querySelectorAll('.node-load')
  expect(panels).toHaveLength(3)
  for (const panel of panels) {
    expect(panel.textContent).toBe('No data')
    expect(panel.querySelector('[role="meter"], dl, figure')).toBeNull()
  }
})

it('shows the selected computer’s gauges on the map', async () => {
  localStorage.setItem('perkos.nodes.mode', 'map')
  window.perkos.checks = { slots: vi.fn().mockResolvedValue(undefined) }
  const loads = { local: diskSample(60, 5), linked: { studio: diskSample(22, 18) } }
  loads.linked.studio.latest.cpuBusy = 95
  await act(async () => root.render(<NodesView nodes={nodes} teams={{}} loads={loads} onChat={() => {}} />))
  const cpu = () => container.querySelector('.netmap-panel [aria-label="CPU"]')
  const disk = () => container.querySelector('.netmap-panel [aria-label="Disk use"]').textContent
  expect(cpu().getAttribute('aria-valuetext')).toBe('32%')
  expect(disk()).toContain('60.0 GB free')
  await act(async () => container.querySelector('.netmap-card input[value="studio"]').click())
  expect(cpu().getAttribute('aria-valuetext')).toBe('95%')
  expect(disk()).toContain('22.0 GB free')
})

it('subscribes only while Nodes is mounted and updates load panels in place', async () => {
  const listeners = new Set()
  window.perkos.onEvent = listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const watchLoad = window.perkos.nodes.watchLoad = vi.fn().mockResolvedValue(undefined)
  expect(watchLoad).not.toHaveBeenCalled()
  await renderAgents()
  expect(watchLoad).toHaveBeenLastCalledWith(true)
  const panel = container.querySelector('[aria-label="Studio Mac"] .node-load')
  expect(panel.textContent).toBe('No data')
  const receive = studio => act(async () => {
    for (const listener of listeners) listener({
      type: 'nodes/load', local: { latest: null, series: [] }, linked: { studio },
    })
  })
  await receive(loadSample({ at: 100, limits: { builders: 3, checks: 2 } }))
  const gauge = panel.querySelector('[aria-label="CPU"]')
  expect(gauge.textContent).toContain('32%')
  const orbRenders = agentOrb.mock.calls.length
  expect(orbRenders).toBeGreaterThan(0)
  await receive(loadSample({ cpu: 90, at: 2100, agents: 2, limits: { builders: 2, checks: 1 } }))
  expect(panel.querySelector('[aria-label="CPU"]')).toBe(gauge)
  expect(gauge.textContent).toContain('90%')
  expect(gauge.dataset.state).toBe('full')
  expect(panel.querySelector('dd').textContent).toBe('2 / 2')
  expect(panel.querySelector('polyline').getAttribute('points').split(' ')).toHaveLength(2)
  expect(agentOrb).toHaveBeenCalledTimes(orbRenders)
  await receive({ latest: null, series: [] })
  expect(panel.textContent).toBe('No data')
  await act(async () => root.render(null))
  expect(watchLoad).toHaveBeenLastCalledWith(false)
  expect(listeners.size).toBe(0)
})

it('requests computer load on native show and ignores samples while hidden', async () => {
  const visibilityListeners = new Set()
  let visible = false
  const listeners = new Set()
  window.runtimeLifecycle = {
    windowVisible: async () => visible,
    onWindowVisible: listener => {
      visibilityListeners.add(listener)
      return () => visibilityListeners.delete(listener)
    },
  }
  window.perkos.onEvent = listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const watchLoad = window.perkos.nodes.watchLoad = vi.fn().mockResolvedValue(undefined)
  const setVisibility = value => act(async () => {
    visible = value
    for (const listener of visibilityListeners) listener(value)
  })
  const panel = () => container.querySelector('[aria-label="Studio Mac"] .node-load')
  const receive = studio => act(async () => {
    for (const listener of listeners) listener({
      type: 'nodes/load', local: { latest: null, series: [] }, linked: { studio },
    })
  })

  try {
    expect(document.visibilityState).toBe('visible')
    await renderAgents()
    expect(watchLoad).not.toHaveBeenCalled()

    await setVisibility(true)
    expect(watchLoad.mock.calls).toEqual([[true]])
    await receive(loadSample({ cpu: 32, at: 100 }))
    expect(panel().textContent).toContain('32%')

    await setVisibility(false)
    expect(watchLoad.mock.calls).toEqual([[true], [false]])
    await receive(loadSample({ cpu: 95, at: 2100 }))
    expect(panel()?.textContent ?? '').not.toContain('95%')

    await setVisibility(true)
    expect(watchLoad.mock.calls).toEqual([[true], [false], [true]])
    expect(panel()?.textContent ?? '').not.toContain('95%')
    await receive(loadSample({ cpu: 57, at: 4100 }))
    expect(panel().textContent).toContain('57%')

    await act(async () => root.render(null))
    expect(watchLoad.mock.calls).toEqual([[true], [false], [true], [false]])
    expect(visibilityListeners.size).toBe(0)
    expect(listeners.size).toBe(0)
  } finally {
    delete window.runtimeLifecycle
  }
})

it('renders Nodes without a load panel or error when the load monitor is unavailable', async () => {
  window.perkos.nodes.watchLoad = vi.fn().mockResolvedValue(false)
  await renderAgents()
  expect(window.perkos.nodes.watchLoad).toHaveBeenCalledWith(true)
  expect(container.querySelector('h1').textContent).toBe('Nodes')
  expect(container.textContent).toContain('Builder')
  expect(container.querySelector('.node-load, [role="alert"]')).toBeNull()
})

const renderAgents = (computers = nodes, current = teams, onDevice = false) => act(async () => root.render(
  <OnDevice.Provider value={onDevice}><NodesView nodes={computers} teams={current} onChat={() => {}} /></OnDevice.Provider>,
))
const button = text => [...container.querySelectorAll('button')].find(item => item.textContent.trim() === text)
const click = text => act(async () => button(text).click())
const addAgent = computer => act(async () => {
  const section = container.querySelector(`[aria-label="${computer}"]`)
  const add = [...section.querySelectorAll('button')].find(item => item.textContent === 'Add an agent')
  add.click()
})
const change = async (selector, value) => {
  const field = container.querySelector(selector)
  const prototype = field.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : field.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value)
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
}

it('opens the shared creation dialog for this computer and saves locally', async () => {
  await act(async () => root.render(<NodesView nodes={[]} teams={{}}
    local={{ id: 'here', name: 'Here', bots: [], runtimes: [runtime] }} onChat={() => {}} />))
  await addAgent('This computer')
  expect(container.querySelector('[role="dialog"] h2').textContent).toBe('New agent')
  await change('#bot-name', 'Local builder')
  await click('Create agent')
  expect(window.perkos.bots.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Local builder', runtime: runtime.id }))
  expect(call).not.toHaveBeenCalled()
  expect(container.querySelector('[role="dialog"]')).toBeNull()
})

it('counts the activity shown on each computer’s cards and omits offline totals', async () => {
  const work = [
    { agentId: existing.id, state: 'working', phase: 'review', taskLabel: 'TASK-7', activity: 'Thinking' },
    { agentId: existing.id, state: 'queued', taskLabel: 'TASK-8' },
    { agentId: existing.id, state: 'queued', taskLabel: 'TASK-9' },
    { agentId: 'checker', state: 'working', phase: 'checks', taskLabel: 'TASK-10' },
  ]
  const snapshot = { work, loads: [], live: new Set() }
  const studio = { ...teams.studio, bots: [existing, { ...existing, id: 'checker' }, { ...existing, id: 'idle' }] }
  await act(async () => root.render(<NodesView nodes={nodes} teams={{ ...teams, studio }}
    local={{ id: 'here', name: 'Here', bots: [existing], runtimes: [runtime],
      activity: { ...snapshot, work: [{ agentId: existing.id, state: 'working', taskLabel: 'TASK-6' }] } }}
    activity={{ studio: snapshot, laptop: snapshot }} onChat={() => {}} />))
  const online = container.querySelector('[aria-label="Studio Mac"]')
  const here = container.querySelector('[aria-label="This computer"]')
  const offline = container.querySelector('[aria-label="Laptop"]')
  expect([...online.querySelectorAll('.agent-card-doing')].map(card => card.textContent)).toEqual([
    'Reviewing TASK-7 · +2 queued', 'Checks for TASK-10', 'Free',
  ])
  expect(online.querySelector('header').textContent).toContain('1 working · 1 reviewing · 1 free')
  expect(here.querySelector('.agent-card-doing').textContent).toBe('Working on TASK-6')
  expect(here.querySelector('header').textContent).toContain('1 working · 0 reviewing · 0 free')
  expect(offline.querySelector('header').textContent).not.toContain('reviewing')
})

it('offers creation on each linked computer, disabling it offline with an explanation', async () => {
  await render()
  const online = container.querySelector('[aria-label="Studio Mac"]')
  const offline = container.querySelector('[aria-label="Laptop"]')
  expect([...online.querySelectorAll('button')].find(item => item.textContent === 'Add an agent').disabled).toBe(false)
  const disabled = [...offline.querySelectorAll('button')].find(item => item.textContent === 'Add an agent')
  expect(disabled.disabled).toBe(true)
  expect(container.querySelector(`[id="${disabled.getAttribute('aria-describedby')}"]`).textContent).toBe('Connect Laptop to add an agent.')
})

it('offers editing on online linked agent cards and explains when editing is offline', async () => {
  await renderAgents()
  const [online, offline] = container.querySelectorAll('.agent-card')
  const edit = card => [...card.querySelectorAll('button')].find(item => item.textContent === 'Edit')
  expect(edit(online).disabled).toBe(false)
  expect(edit(offline).disabled).toBe(true)
  expect(document.getElementById(edit(offline).getAttribute('aria-describedby')).textContent).toBe('Connect Laptop to edit its agents.')
  expect(container.querySelector('.computer .agent-card')).toBe(online)
  expect(container.querySelector('.computer').querySelector('.agent-card')).toBeNull()
  await renderAgents(nodes, teams, true)
  expect(button('Edit')).toBeUndefined()
})

it('edits with the target runtime and catalog, sends only changed fields and replaces the card', async () => {
  await renderAgents()
  call.mockResolvedValueOnce(undefined).mockResolvedValueOnce([{ ...runtime, models: ['studio-large', 'studio-newest'] }])
  await click('Edit')
  expect(container.querySelector('[role="dialog"] h2').textContent).toBe('Edit Builder on Studio Mac')
  expect(call).toHaveBeenCalledWith('studio', 'runtimes.list')
  expect(call).toHaveBeenCalledWith('studio', 'runtimes.refresh')
  expect([...container.querySelector('#bot-runtime').options].map(item => item.value)).toEqual([runtime.id])
  expect([...container.querySelector('#bot-model').options].map(item => item.value)).toEqual(['', 'studio-large', 'studio-newest'])
  expect(container.querySelector('#bot-model').value).toBe('studio-large')
  await change('#bot-name', 'Updated builder')
  await change('#bot-model', 'studio-newest')
  await click('Save')
  expect(call).toHaveBeenCalledWith('studio', 'bots.update', [existing.id, { name: 'Updated builder', model: 'studio-newest' }])
  expect(window.perkos.bots.update).not.toHaveBeenCalled()
  expect(container.querySelector('[role="dialog"]')).toBeNull()
  const names = () => [...container.querySelectorAll('.agent-card-name')].map(card => card.textContent)
  expect(names()).toEqual(['Updated builder', 'Laptop builder'])
  await renderAgents(nodes, { ...teams, studio: { ...teams.studio, bots: [{ ...existing, name: 'Latest from Studio' }] } })
  expect(names()).toEqual(['Latest from Studio', 'Laptop builder'])
})

it.each(['Studio Mac went offline.', 'Studio Mac refused the update.'])('keeps remote edits when saving fails: %s', async message => {
  await renderAgents()
  await click('Edit')
  await change('#bot-instructions', 'Keep this edit.')
  call.mockRejectedValueOnce(new Error(message))
  if (message.includes('offline')) await renderAgents(nodes.map(node => ({ ...node, state: 'offline' })))
  await click('Save')
  expect(container.querySelector('[role="dialog"] [role="alert"]').textContent).toBe(message)
  expect(container.querySelector('#bot-instructions').value).toBe('Keep this edit.')
  expect(button('Save').disabled).toBe(false)
})

it('offers the target computer runtimes, sends the typed fields there, and shows its agent immediately', async () => {
  await render()
  await addAgent('Studio Mac')
  expect(container.querySelector('[role="dialog"] h2').textContent).toBe('New agent on Studio Mac')
  expect(call).toHaveBeenCalledWith('studio', 'runtimes.list')
  expect([...container.querySelector('#bot-runtime').options].map(item => item.value)).toEqual(['remote-model'])
  expect(container.querySelector('#bot-model').textContent).toContain('studio-large')
  await change('#bot-name', 'Extra researcher')
  await change('[aria-label="Or describe the role"]', 'Analyst')
  await change('#bot-model', 'studio-large')
  await change('#bot-limit', '200000')
  await change('#bot-instructions', 'Check the sources.')
  await click('Create agent')
  expect(call).toHaveBeenCalledWith('studio', 'bots.create', [expect.objectContaining({ name: 'Extra researcher', role: 'Analyst', runtime: 'remote-model', model: 'studio-large', dailyTokens: 200000, instructions: 'Check the sources.', avatar: expect.anything() })])
  expect(window.perkos.bots.create).not.toHaveBeenCalled()
  expect(container.querySelector('[role="dialog"]')).toBeNull()
  expect(container.querySelector('[aria-label="Studio Mac"] .agent-card-name').textContent).toBe('Extra researcher')
  // The event stream can catch up without duplicating the newly returned agent.
  const bot = { id: 'new-agent', name: 'Extra researcher', role: 'Analyst', runtime: 'remote-model' }
  await act(async () => root.render(<NodesView nodes={nodes} teams={{ studio: { bots: [bot], runtimes: [runtime] } }} onChat={() => {}} />))
  expect(container.querySelectorAll('.agent-card-name')).toHaveLength(1)
  await render()
  expect(container.querySelectorAll('.agent-card-name')).toHaveLength(0)
})

it('shows the remote refusal and keeps the draft for retry', async () => {
  await render()
  await addAgent('Studio Mac')
  await change('#bot-name', 'Keep this name')
  await change('#bot-instructions', 'Keep these instructions')
  call.mockRejectedValueOnce(new Error('Studio Mac refuses: agent limit reached.'))
  await click('Create agent')
  expect(container.querySelector('[role="alert"]').textContent).toBe('Studio Mac refuses: agent limit reached.')
  expect(container.querySelector('#bot-name').value).toBe('Keep this name')
  expect(container.querySelector('#bot-instructions').value).toBe('Keep these instructions')
  expect(button('Create agent').disabled).toBe(false)
  await click('Create agent')
  expect(container.querySelector('[role="dialog"]')).toBeNull()
})

it('edits with the linked computer’s Codex catalog and its default', async () => {
  const local = { ...runtime, id: 'codex', models: ['local-only'], defaultModel: 'local-only' }
  const remote = { ...local, models: ['gpt-6.2-sol'], defaultModel: 'gpt-6.2-sol' }
  let receive
  window.perkos.onEvent = listener => { receive = listener; return () => {} }
  call.mockResolvedValueOnce(undefined).mockResolvedValueOnce([{
    ...local,
    models: ['gpt-6.1-sol', 'gpt-6.2-sol'],
    defaultModel: 'gpt-6.1-sol',
    modelCatalog: [
      { slug: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol on Studio', contextWindow: 500_000 },
      { slug: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol on Studio', contextWindow: 500_000 },
    ],
  }])
  await act(async () => root.render(<BotDialog bot={{ ...existing, runtime: 'codex', model: 'gpt-6.2-sol' }} computer={nodes[0]} runtimes={[local, { ...local, id: 'local-runtime' }]} onClose={() => {}} onSaved={() => {}} />))
  expect(call).toHaveBeenCalledWith('studio', 'runtimes.list')
  expect([...container.querySelector('#bot-runtime').options].map(option => option.value)).toEqual(['codex'])
  expect([...container.querySelector('#bot-model').options].map(option => [option.value, option.textContent])).toEqual([
    ['', 'Default (gpt-6.1-sol)'],
    ['gpt-6.1-sol', 'GPT-6.1-Sol on Studio'],
    ['gpt-6.2-sol', 'GPT-6.2-Sol on Studio'],
  ])
  await change('#bot-model', 'gpt-6.1-sol')
  await act(async () => receive({ type: 'node/event', nodeId: 'studio', event: { type: 'runtimes', runtimes: [remote] } }))
  const select = container.querySelector('#bot-model')
  expect(select.options[0].textContent).toBe('Default (gpt-6.2-sol)')
  expect(select.selectedOptions[0].textContent).toBe("gpt-6.1-sol (not in this CLI's list)")
})

it('shows local model readiness from the selected node and omits stale free memory', async () => {
  const studioModel = {
    id: 'studio-model', label: 'Studio local model', quantization: 'Q4_K_M', needMemoryGb: 14.2, fitsMemory: true, onDisk: true,
    loaded: { context: 32768 },
  }
  const builtin = { ...runtime, id: 'builtin', models: [studioModel.id], defaultModel: studioModel.id,
    builtin: {
      computer: { budgetGb: 38.4, freeMemory: { gb: 21.6, at: Date.now() } },
      execution: { context: 65536, slots: 2, pending: true },
      models: [studioModel],
    },
  }
  const laptop = { ...builtin, builtin: { ...builtin.builtin,
    computer: { budgetGb: 19.2, freeMemory: { gb: 17.5, at: Date.now() - 60_000 } },
    models: [{ ...studioModel, label: 'Laptop local model', loaded: undefined }],
  } }
  const bot = { ...existing, runtime: 'builtin', model: '' }
  call.mockImplementation(async (id, method) => method === 'runtimes.list' ? [id === 'studio' ? builtin : laptop] : undefined)
  const show = async computer => act(async () => root.render(<BotDialog bot={bot} computer={computer} runtimes={[]} onClose={() => {}} onSaved={() => {}} />))
  const hint = () => container.querySelector('#bot-model + [role="status"]').textContent
  await show(nodes[0])
  expect(hint()).toContain('Studio local model · Q4_K_M on Studio Mac')
  expect(hint()).toContain('65,536 tokens per request, up to 2 concurrent requests after the next model start')
  expect(hint()).toContain('Currently loaded with 32,768 tokens per request')
  expect(hint()).toContain('Estimated memory 14.2 GB of 38.4 GB budget')
  expect(hint()).toContain('21.6 GB free at')

  await show(nodes[1])
  expect(hint()).toContain('Laptop local model · Q4_K_M on Laptop')
  expect(hint()).toContain('Current free memory unknown')
  expect(hint()).not.toContain('Studio local model')
  expect(hint()).not.toContain('17.5 GB')
})

it('explains why an agent cannot use the built-in model on its computer', async () => {
  const builtin = { ...runtime, id: 'builtin', models: [], defaultModel: '', state: 'unavailable',
    builtin: { computer: { blocked: 'This computer has too little memory.' }, models: [] },
  }
  call.mockImplementation(async (_id, method) => method === 'runtimes.list' ? [builtin] : undefined)
  await act(async () => root.render(<BotDialog bot={{ ...existing, runtime: 'builtin' }} computer={nodes[0]} runtimes={[]} onClose={() => {}} onSaved={() => {}} />))
  expect(container.querySelector('#bot-model + [role="status"]').textContent)
    .toContain('This computer has too little memory. Check Settings → Models on Studio Mac, or select another runtime.')
})

it('retains a saved Codex model that the CLI no longer lists', async () => {
  const codex = { ...runtime, id: 'codex', models: ['gpt-6.2-sol'], defaultModel: 'gpt-6.2-sol' }
  const bot = { id: 'existing', name: 'Builder', role: 'builder', runtime: 'codex', model: 'older-model', instructions: '', createdAt: 1 }
  window.perkos.bots.update = vi.fn().mockResolvedValue(bot)
  await act(async () => root.render(<BotDialog bot={bot} runtimes={[codex]} onClose={() => {}} onSaved={() => {}} />))
  const selected = container.querySelector('#bot-model').selectedOptions[0]
  expect(selected.value).toBe('older-model')
  expect(selected.textContent).toBe("older-model (not in this CLI's list)")
  await click('Save')
  expect(window.perkos.bots.update).toHaveBeenCalledWith('existing', expect.objectContaining({ model: 'older-model' }))
})

it('shows a runtime-list failure in the dialog and prevents saving without target runtimes', async () => {
  const invoke = call.getMockImplementation()
  call.mockImplementation((id, method, args) => method === 'runtimes.list'
    ? Promise.reject(new Error('Studio Mac is no longer connected.'))
    : invoke(id, method, args))
  await render()
  await addAgent('Studio Mac')
  await change('#bot-name', 'Waiting agent')
  expect(container.querySelector('[role="alert"]').textContent).toBe('Studio Mac is no longer connected.')
  expect(button('Create agent').disabled).toBe(true)
})

it('continues to create locally with the supplied runtimes when no computer is specified', async () => {
  const saved = vi.fn()
  await act(async () => root.render(<BotDialog runtimes={[runtime]} onClose={() => {}} onSaved={saved} />))
  await change('#bot-name', 'Local researcher')
  await click('Create agent')
  expect(window.perkos.bots.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Local researcher', runtime: runtime.id }))
  expect(call).not.toHaveBeenCalled()
  expect(window.perkos.runtimes.refresh).toHaveBeenCalledOnce()
  expect(saved).toHaveBeenCalledWith({ id: 'local' })
})

it('offers advertised effort levels from the linked computer and saves its own setting', async () => {
  const remote = { ...runtime, id: 'codex', defaultModel: 'thinking', models: ['thinking', 'plain'],
    modelCatalog: [{ slug: 'thinking', displayName: 'Thinking', contextWindow: 1000, effortLevels: ['low', 'high'] },
      { slug: 'plain', displayName: 'Plain', contextWindow: 1000 }] }
  call.mockImplementation(async (_id, method, args) => {
    if (method === 'runtimes.refresh') return
    if (method === 'runtimes.list') return [remote]
    return { id: 'new', ...args[0] }
  })
  await act(async () => root.render(<BotDialog computer={nodes[0]} runtimes={[]} onClose={() => {}} onSaved={() => {}} />))
  expect(call).toHaveBeenCalledWith('studio', 'runtimes.refresh')
  await change('#bot-name', 'Thinker')
  expect([...container.querySelector('#bot-effort').options].map(each => each.value)).toEqual(['', 'low', 'high'])
  await change('#bot-effort', 'high')
  await click('Create agent')
  expect(call).toHaveBeenCalledWith('studio', 'bots.create', [expect.objectContaining({ effort: 'high' })])
  await change('#bot-model', 'plain')
  expect(container.querySelector('#bot-effort')).toBeNull()
})

it('offers automatic Codex effort for a builder and can switch the linked builder to fixed high', async () => {
  const codex = { ...runtime, id: 'codex', effortLevels: ['medium', 'high'] }
  const bot = { ...existing, runtime: 'codex', role: 'builder', model: '', effort: 'high' }
  call.mockImplementation(async (_id, method) => method === 'runtimes.list' ? [codex] : bot)
  await act(async () => root.render(<BotDialog bot={bot} computer={nodes[0]} runtimes={[]} onClose={() => {}} onSaved={() => {}} />))
  expect(container.querySelector('#bot-effort').value).toBe('automatic')
  await change('#bot-effort', 'high')
  await click('Save')
  expect(call).toHaveBeenCalledWith('studio', 'bots.update', [bot.id, { codexAutoEffort: false }])
})


it('shows a command denial on the agent row and clears it after a command runs', async () => {
  const view = commandDeniedUntil => <NodesView nodes={nodes} teams={{ studio: { bots: [{ ...existing, commandDeniedUntil }], runtimes: [runtime] } }} onChat={() => {}} />
  localStorage.setItem('perkos.nodes.mode', 'list')
  await act(async () => root.render(view({ p: Date.now() + 60_000 })))
  const card = [...container.querySelectorAll('.computer-agent')].find(card => card.textContent.includes('Builder'))
  expect(card?.textContent).toContain('Cannot run commands')
  await act(async () => root.render(view(undefined)))
  expect(card?.textContent).not.toContain('Cannot run commands')
})
