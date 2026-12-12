// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { App } from '../src/renderer/src/App'
import { HomeDecisions } from '../src/renderer/src/home/HomeDecisions'
import { projectChatId, sparkyChatId } from '../src/shared/chats'
import { FOLDER_DELIVERY_FILE } from '../src/shared/folder-delivery'
import { REVIEW_CRITERION_CAPTURE } from '../src/shared/review-criterion-evidence'

vi.mock('../src/renderer/src/welcome/Welcome', () => ({ Welcome: () => null }))
vi.mock('../src/renderer/src/welcome/Embers', () => ({ Embers: () => null }))
vi.mock('../src/renderer/src/home/HomeView', () => ({
  HomeView: ({ summary, approvalItems, approvalCount, approvalStatus, onOpenInbox }) => <main>
    <span data-home>{summary?.review.map(item => item.name).join(', ')}</span>
    <HomeDecisions items={approvalItems} count={approvalCount} status={approvalStatus} onOpen={onOpenInbox} />
  </main>,
}))
vi.mock('../src/renderer/src/work/BoardMotion', () => ({
  BoardMotion: ({ children }) => children,
  BoardCardMotion: ({ children }) => <li>{children}</li>,
}))
vi.mock('../src/renderer/src/work/Dialogs', () => ({
  STATUSES: ['Backlog', 'In progress', 'Review', 'Done'],
  TaskDialog: ({ task }) => <div role="dialog" data-task={task?.id} />,
}))
vi.mock('../src/renderer/src/nodes/NodeChat', () => ({
  NodeChat: ({ node, bot }) => <div data-conversation={node.id + ':' + bot.id} />,
}))
vi.mock('../src/renderer/src/work/RemoteProjectChat', () => ({
  RemoteProjectChat: ({ node, projectId, bot }) => <div data-conversation={node.id + ':' + projectChatId(projectId, bot?.id)} />,
}))

const orgs = [{ id: 'north', name: 'North' }, { id: 'south', name: 'South' }]
const local = { id: 'local-project', orgId: 'south', name: 'South delivery' }
const remote = { id: 'remote-project', orgId: 'elsewhere', name: 'Remote delivery' }
const peer = { id: 'peer', name: 'Studio', state: 'online', linkedAt: 1 }
const other = { ...peer, id: 'other', name: 'Laptop' }
const bot = { id: 'builder', name: 'Builder' }
const task = (projectId, name) => ({
  id: 'review', projectId, name, code: 'T-1', status: 'Review', priority: 'Medium',
  prompt: name + ' instructions', result: name + ' result', createdAt: 1, updatedAt: 2,
})
const localTask = {
  ...task(local.id, 'Local review'), ownerName: 'Workstation', priority: 'High',
  statusAt: 1, updatedAt: 11, agentName: 'Local editor',
}
const remoteTask = {
  ...task(remote.id, 'Remote review'), statusAt: 2, updatedAt: 12, ownerNode: peer.id, agentId: bot.id,
}
const snapshot = (projectId, tasks) => ({ type: 'tasks', projectId, version: 1, revision: 1, tasks })
const approval = (chatId, reason) => ({
  chatId, turnId: 'turn', botId: bot.id, tools: [],
  approvals: [{ id: 'approval', tool: reason, reason, state: 'asking', askedAt: 3 }],
})

let host, root, emit, setActive, readRemote, listLocal, readLocal, call
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  const listeners = new Set()
  const { promise: peerOverviewRead, resolve: markPeerOverviewRead } = Promise.withResolvers()
  emit = event => { for (const listener of listeners) listener(event) }
  setActive = vi.fn(async activeOrgId => emit({ type: 'orgs', orgs, activeOrgId }))
  readRemote = vi.fn(async nodeId => snapshot(remote.id, nodeId === peer.id ? [
    remoteTask, { ...task(remote.id, 'Unrelated task'), id: 'other-task' },
  ] : []))
  listLocal = vi.fn(async () => [localTask])
  readLocal = vi.fn(async id => snapshot(id, [localTask]))
  const empty = async () => []
  vi.stubGlobal('perkos', {
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    nodes: {
      self: async () => ({ id: 'here', name: 'Workstation' }),
      list: async () => [other, peer],
      call: call = vi.fn(async (nodeId, method, args) => {
        if (method === 'bots.list') return [{ ...bot, name: nodeId === peer.id ? 'Studio agent' : 'Laptop agent' }]
        if (method === 'projects.list') return [remote]
        if (method === 'projects.overview') {
          if (nodeId === peer.id) markPeerOverviewRead()
          return [{ projectId: remote.id, orgId: remote.orgId, name: remote.name, threads: [], waiting: 0 }]
        }
        if (method === 'tasks.snapshot') return readRemote(nodeId, args)
        if (method === 'coordination.get') return { messages: [] }
        if (method === 'plans.get') return undefined
        if (method === 'chats.live') return [
          approval(projectChatId(remote.id, bot.id), 'project agent tool'),
          approval(projectChatId(remote.id), 'team tool'),
          approval(bot.id, 'agent tool'),
        ]
        if (method === 'inbox.proposals' && nodeId === peer.id) return [{
          chatId: sparkyChatId(remote.id), projectId: remote.id, proposalId: 'proposal', at: 4, label: 'Remote proposal',
        }]
        return []
      }),
    },
    bots: { list: empty },
    runtimes: { list: empty },
    connections: { list: empty },
    folders: { info: async () => ({}) },
    profile: { get: async () => ({ name: 'You', introduced: true }) },
    orgs: { list: async () => ({ orgs, activeOrgId: 'north' }), setActive },
    projects: {
      list: async () => [local], chat: { history: empty }, sparky: { history: empty },
      overview: async () => [{ projectId: local.id, orgId: local.orgId, name: local.name, threads: [], waiting: 0 }],
    },
    tasks: { work: empty, list: listLocal, snapshot: readLocal },
    chats: { live: empty },
    checks: { list: empty },
    plans: { get: async () => undefined },
    inbox: { proposals: empty },
    brakes: { get: async () => ({ stopped: false }) },
    coordination: { get: async () => ({ messages: [] }) },
    home: { summary: async () => ({ projects: [], chats: [], agents: [], actions: [], review: [] }) },
  })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  // Skip the welcome delay without fast-forwarding App's background timers.
  const setTimeout = globalThis.setTimeout
  const startupTimer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) =>
    setTimeout(callback, delay === 10000 ? 0 : delay, ...args))
  await act(async () => root.render(<App />))
  startupTimer.mockRestore()
  await act(async () => { await peerOverviewRead })
  await click(host.querySelector('.rail-tab[aria-label^="Inbox,"]'))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const click = element => act(async () => element.click())
const button = (label, within = host) => [...within.querySelectorAll('button')].find(el => el.textContent === label)
const row = (...parts) => [...host.querySelectorAll('.inbox-list > li')].find(el => parts.every(part => el.textContent.includes(part)))

it('shows five preview decisions and opens the selected action without mixing alerts', async () => {
  await click(host.querySelector('.rail-tab[title^="Home ("]'))
  const rows = [...host.querySelectorAll('.home-decision-row')]
  expect(rows).toHaveLength(5)
  await click(rows.find(button => button.textContent.includes('Local review')))
  expect(host.querySelector('.inbox-view h1').textContent).toBe('Pending decisions')
  expect(document.activeElement).toBe(row('Local review'))
  expect(button('Approve', row('Local review'))).toBeTruthy()
  await click(button('Show all Inbox items'))
  expect(host.querySelector('.inbox-view h1').textContent).toBe('Inbox')
})

it('opens the repository delivery in Review from Home without a shortcut approval', async () => {
  await act(async () => emit({ type: 'tasks/delta', projectId: local.id, version: 1, revision: 2,
    added: [], removed: [], changed: [{ id: localTask.id, fields: { branch: 'delivery' }, unset: [] }],
  }))
  await click(host.querySelector('.rail-tab[title^="Home ("]'))
  const preview = [...host.querySelectorAll('.home-decision-row')].find(button => button.textContent.includes('Local review'))
  expect(preview.textContent).toContain('Open review')
  await click(preview)
  const decision = row('Local review')
  expect(button('Approve', decision)).toBeUndefined()
  expect(button('Approve and open a pull request', decision)).toBeUndefined()
  await click(button('Open review', decision))
  expect(host.querySelector('[role="dialog"]')?.dataset.task).toBe(localTask.id)
})

it('explains a decision on Home and opens its exact task across businesses', async () => {
  await click(host.querySelector('.rail-tab[title^="Home ("]'))
  const preview = [...host.querySelectorAll('.home-decisions li')].find(item => item.textContent.includes('Local review'))
  expect(preview.textContent).toContain('Ready for your review')
  expect(preview.textContent).toContain('Assigned to Local editor · Workstation · High priority')
  expect(preview.querySelector('time')?.dateTime).toBe(new Date(localTask.statusAt).toISOString())
  await click(button('Open task', preview))
  expect(setActive).toHaveBeenCalledExactlyOnceWith('south')
  expect(host.querySelector('[role="dialog"]')?.dataset.task).toBe(localTask.id)
})

it('opens the exact linked task directly from Home', async () => {
  await click(host.querySelector('.rail-tab[title^="Home ("]'))
  const preview = [...host.querySelectorAll('.home-decisions li')].find(item => item.textContent.includes('Remote review'))
  expect(preview.textContent).toContain('Assigned to Studio agent · Studio')
  expect(preview.querySelector('time')?.dateTime).toBe(new Date(remoteTask.statusAt).toISOString())
  const unassigned = [...host.querySelectorAll('.home-decisions li')].find(item => item.textContent.includes('Unrelated task'))
  expect(unassigned?.textContent).toContain('Studio')
  expect(unassigned?.textContent).not.toContain('Assigned to')
  await click(button('Open task', preview))
  expect(host.querySelector('h1')?.textContent).toBe('Task details')
  expect(host.textContent).toContain(remoteTask.prompt)
  expect(host.textContent).not.toContain('Unrelated task instructions')
  expect(setActive).not.toHaveBeenCalled()
})

it('shows the requester of a tool permission from its source computer', async () => {
  await click(host.querySelector('.rail-tab[title^="Home ("]'))
  const preview = [...host.querySelectorAll('.home-decisions li')].find(item =>
    item.textContent.includes('Review permission') && item.textContent.includes('Laptop'))
  expect(preview?.textContent).toContain('Requested by Laptop agent · Laptop')
  expect(preview.querySelector('time')?.dateTime).toBe(new Date(3).toISOString())
})

it('opens the selected task once across businesses and keeps the board request consumed on return', async () => {
  await click(button('Open task', row('Local review')))
  expect(setActive).toHaveBeenCalledExactlyOnceWith('south')
  expect(host.querySelector('[role="dialog"]')?.dataset.task).toBe(localTask.id)

  await click(host.querySelector('.rail-tab[aria-label^="Inbox,"]'))
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  await click(host.querySelector('.rail-tab[title^="Projects ("]'))
  await click(host.querySelector('.project-card:not([data-elsewhere])'))
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  expect(host.textContent).toContain(localTask.name)
})

it.each([
  ['project agent tool', projectChatId(remote.id, bot.id)],
  ['team tool', projectChatId(remote.id)],
  ['agent tool', bot.id],
])('opens the linked %s conversation on its source computer', async (tool, chatId) => {
  await click(button('Open conversation', row('Allow ' + tool + '?', peer.name)))
  expect(host.querySelector('[data-conversation]')?.dataset.conversation).toBe(peer.id + ':' + chatId)
  expect(setActive).not.toHaveBeenCalled()
})

it('shows where to confirm a linked proposal', () => {
  const proposal = row('Remote proposal')
  expect(proposal.textContent).toContain('Confirm this proposal in PerkOS Runtime on Studio.')
  expect(button('Open conversation', proposal)).toBeUndefined()
})

it('opens the selected remote task from the store and applies changes to its details', async () => {
  expect(readRemote).toHaveBeenCalledTimes(2)
  expect(readRemote).toHaveBeenCalledWith(other.id, [remote.id])
  expect(readRemote).toHaveBeenCalledWith(peer.id, [remote.id])
  readRemote.mockClear()
  await click(button('Open task', row('Remote review')))
  expect(readRemote).not.toHaveBeenCalled()
  expect(listLocal).not.toHaveBeenCalled()
  expect(call.mock.calls.some(([, method]) => method === 'tasks.list')).toBe(false)
  expect(host.textContent).toContain(remoteTask.prompt)
  expect(host.textContent).toContain(remoteTask.result)
  expect(host.textContent).not.toContain('Unrelated task instructions')
  expect(host.textContent).toContain('Open PerkOS Runtime on Studio for the full project board.')
  expect(setActive).not.toHaveBeenCalled()

  await act(async () => emit({ type: 'node/event', nodeId: peer.id, event: {
    type: 'tasks/delta', version: 1, projectId: remote.id, revision: 2,
    added: [], removed: [], changed: [{ id: remoteTask.id, fields: { prompt: 'Updated instructions' }, unset: [] }],
  } }))
  expect(host.textContent).toContain('Updated instructions')
  expect(readRemote).not.toHaveBeenCalled()
  await act(async () => emit({ type: 'node/reset', nodeId: peer.id, sharingChanged: true }))
  expect(host.textContent).toContain('This task is unavailable.')
  expect(host.textContent).not.toContain('Updated instructions')

  await click(button('Back to Inbox'))
  expect(host.querySelector('.inbox-view h1')?.textContent).toBe('Inbox')
})

it('shows an unavailable state when the clicked task is missing from the snapshot', async () => {
  await click(button('Open task', row('Remote review')))
  await act(async () => emit({ type: 'node/event', nodeId: peer.id, event: {
    type: 'tasks/delta', version: 1, projectId: remote.id, revision: 2, added: [], removed: [remoteTask.id], changed: [],
  } }))
  expect(host.textContent).toContain('This task is unavailable.')
  expect(host.textContent).not.toContain(remoteTask.prompt)
})

it('applies 200 changes to Inbox and Home without rereading task lists or snapshots', async () => {
  expect(row('Local review')).toBeDefined()
  await click(host.querySelector('.rail-tab[title^="Home ("]'))
  await vi.waitFor(() => expect(host.querySelector('[data-home]')?.textContent).toContain('Local review'))
  readRemote.mockClear()
  readLocal.mockClear()
  call.mockClear()
  for (let revision = 2; revision <= 201; revision++) {
    await act(async () => emit({ type: 'tasks/delta', version: 1, projectId: local.id, revision,
      added: [], removed: [], changed: [{ id: localTask.id, fields: { name: 'Local review ' + revision }, unset: [] }],
    }))
    expect(host.querySelector('[data-home]').textContent).toContain('Local review ' + revision)
  }
  await click(host.querySelector('.rail-tab[aria-label^="Inbox,"]'))
  expect(row('Local review 201')).toBeDefined()
  expect(listLocal).not.toHaveBeenCalled()
  expect(readLocal).not.toHaveBeenCalled()
  expect(readRemote).not.toHaveBeenCalled()
  expect(call.mock.calls.some(([, method]) => method === 'tasks.list' || method === 'projects.list')).toBe(false)
})

it('opens a linked criterion screenshot from its recorded computer', async () => {
  const captureRef = { runId: 'old-run', revision: 'old-review', line: 1, criterionHash: 'a'.repeat(64), sha256: 'b'.repeat(64) }
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB'
  const evidence = [{
    runId: captureRef.runId, revision: captureRef.revision, attempt: 1, links: [
      { line: captureRef.line, criterionHash: captureRef.criterionHash, criterion: 'Confirm prices', label: 'Browser after fix',
        captureComputer: other.id, artifact: { kind: 'capture', sha256: captureRef.sha256 } },
    ],
  }]
  await click(button('Open task', row('Remote review')))
  await act(async () => emit({ type: 'node/event', nodeId: peer.id, event: {
    type: 'tasks/delta', version: 1, projectId: remote.id, revision: 2,
    added: [], removed: [], changed: [{ id: remoteTask.id, fields: { reviewCriterionEvidence: evidence }, unset: [] }],
  } }))
  call.mockResolvedValueOnce(image)
  const screenshot = host.querySelector('[aria-label="Checks and artifact evidence"]')
  await click(button('Open screenshot', screenshot))
  expect(call).toHaveBeenCalledWith(other.id, REVIEW_CRITERION_CAPTURE, [remoteTask.id, remote.id, captureRef])
  expect(screenshot.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,' + image)

  await act(async () => emit({ type: 'node/reset', nodeId: peer.id, sharingChanged: true }))
  expect(host.querySelector('[aria-label="Checks and artifact evidence"]')).toBeNull()
})

it('opens a check receipt from the earlier delivery linked to a criterion', async () => {
  const ref = { runId: 'old-run', revision: 'old-review', line: 1, criterionHash: 'a'.repeat(64),
    receipt: 'cec8881f-1418-4920-8024-55bc122d0b29' }
  const evidence = [{
    runId: ref.runId, revision: ref.revision, attempt: 1, links: [
      { line: ref.line, criterionHash: ref.criterionHash, criterion: 'Confirm prices', label: 'Smoke check (passed)',
        checkComputer: other.id, artifact: { kind: 'check', receipt: ref.receipt } },
    ],
  }]
  await click(button('Open task', row('Remote review')))
  await act(async () => emit({ type: 'node/event', nodeId: peer.id, event: {
    type: 'tasks/delta', version: 1, projectId: remote.id, revision: 2,
    added: [], removed: [], changed: [{ id: remoteTask.id, fields: { reviewCriterionEvidence: evidence }, unset: [] }],
  } }))
  const panel = host.querySelector('[aria-label="Checks and artifact evidence"]')
  expect(panel?.textContent).toContain('Attempt 1')
  call.mockResolvedValueOnce({ status: 'passed', finishedAt: 1765476000000, durationMs: 241 })
  await click(button('Open check receipt', panel))
  expect(call).toHaveBeenCalledWith(other.id, 'tasks.reviewCriterionCheck', [remoteTask.id, remote.id, ref])
  expect(panel.textContent).toContain('Passed')
  expect(panel.textContent).toContain('241 ms')

  await click(button('Close check receipt', panel))
  let finish
  call.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await click(button('Open check receipt', panel))
  await act(async () => emit({ type: 'node/reset', nodeId: other.id, sharingChanged: true }))
  await act(async () => finish({ status: 'passed', finishedAt: 1765476000000, durationMs: 241 }))
  expect(panel.textContent).toContain('This saved check receipt is unavailable.')
  expect(panel.textContent).not.toContain('241 ms')

  await act(async () => emit({ type: 'node/reset', nodeId: peer.id, sharingChanged: true }))
  expect(host.querySelector('[aria-label="Checks and artifact evidence"]')).toBeNull()
})

it('opens the historical file linked to a criterion in linked Inbox Review', async () => {
  const path = 'report.txt'
  const older = { runId: 'earlier-run', attempt: 1, copiedOn: other.id, omitted: 0, files: [
    { path, size: 15, sha256: 'a'.repeat(64), stored: true },
  ] }
  const newer = { runId: 'current-run', attempt: 2, copiedOn: peer.id, omitted: 0, files: [
    { path, size: 15, sha256: 'b'.repeat(64), stored: true },
  ] }
  const evidence = [
    { runId: older.runId, links: [
      { line: 1, criterion: 'Original criterion', criterionHash: '1'.repeat(64), path, sha256: older.files[0].sha256 },
    ] },
    { runId: newer.runId, links: [
      { line: 1, criterion: 'Revised criterion', criterionHash: '2'.repeat(64), path, sha256: newer.files[0].sha256 },
    ] },
  ]
  await act(async () => emit({ type: 'node/event', nodeId: peer.id, event: {
    type: 'tasks/delta', version: 1, projectId: remote.id, revision: 2, added: [], removed: [], changed: [
      { id: remoteTask.id, fields: {
        acceptance: 'Revised criterion', attempt: { runId: newer.runId, attemptId: 'attempt-id', runNumber: newer.attempt, agentId: bot.id },
        folderDeliveries: [older, newer], folderCriterionEvidence: evidence,
      }, unset: [] },
    ],
  } }))
  await click(button('Open review', row('Remote review')))
  const [current, historical] = host.querySelectorAll('details')
  const label = '[aria-label="Acceptance evidence"]'
  const originalProof = historical.querySelector(label)
  expect(current.querySelector(label)).not.toBeNull()
  expect(originalProof).not.toBeNull()
  expect(current.querySelector(label).textContent).toContain('Revised criterion · report.txt')
  expect(originalProof.textContent).toContain('Original criterion · report.txt')
  expect(originalProof.textContent).not.toContain('Revised criterion')
  expect(historical.querySelector('select')).toBeNull()
  expect(button('Link evidence', historical)).toBeUndefined()
  expect(button('Approve', historical)).toBeUndefined()
  expect(button('Send back', historical)).toBeUndefined()

  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:older-proof')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const read = call.getMockImplementation()
  call.mockImplementation((node, method, args) =>
    method === FOLDER_DELIVERY_FILE ? Promise.resolve(btoa('Earlier delivery')) : read(node, method, args))
  await click(button('Open saved copy of report.txt', originalProof))
  expect(call).toHaveBeenCalledWith(other.id, FOLDER_DELIVERY_FILE, [remoteTask.id, older.runId, path])
  expect(originalProof.querySelector('pre')?.textContent).toBe('Earlier delivery')
  expect(current.querySelector('pre')).toBeNull()

  await act(async () => emit({ type: 'node/reset', nodeId: peer.id, sharingChanged: true }))
  expect(host.querySelector(label)).toBeNull()
  expect(host.textContent).not.toContain('Earlier delivery')
  expect(revoke).toHaveBeenCalledWith('blob:older-proof')
})
