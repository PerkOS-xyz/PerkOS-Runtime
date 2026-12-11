import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { generateKeyPairSync } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import type { BrowserWindow } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { createApi, NOT_FROM_A_DEVICE } from '../src/main/api'
import { AppWindows } from '../src/main/app-windows'
import { LendingGrants } from '../src/main/core/lending-grant'
import { NodeKey } from '../src/main/core/node-key'
import type { RemoteAccess } from '../src/main/remote'
import { countersignLendingReceipt, lendingContentHash, signLendingReceipt } from '../src/main/plugins/lending/journal'
import { connectBridge, EVENT_CHANNEL } from '../src/main/bridge'
import { forwardEvents } from '../src/main/events'
import { BOARD_VERSION, type BoardDelta } from '../src/shared/board-events'

import { buildApi } from '../src/shared/client'
import { LENDING_ACTIONS } from '../src/shared/contract'
import { readDesk } from '../src/shared/desks'

type Sender = { sender: unknown; senderFrame?: unknown }
const { handlers, save, open } = vi.hoisted(() => ({
  handlers: new Map<string, (event: Sender, ...args: unknown[]) => Promise<unknown>>(),
  save: vi.fn(async (): Promise<{ canceled: boolean; filePath?: string }> => ({ canceled: true })),
  open: vi.fn(async (): Promise<{ canceled: boolean; filePaths: string[] }> => ({ canceled: true, filePaths: [] })),
}))
vi.mock('electron', () => ({
  dialog: { showSaveDialog: save, showOpenDialog: open },
  ipcMain: {
    handle: (name: string, handler: (event: Sender, ...args: unknown[]) => Promise<unknown>) => handlers.set(name, handler),
    removeHandler: (name: string) => handlers.delete(name),
  },
}))

function makeWindow() {
  const sender = { send: vi.fn(), mainFrame: {} }
  const window = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false })
  return { window: window as unknown as BrowserWindow, event: { sender, senderFrame: sender.mainFrame } }
}

let cleanup: () => Promise<void>
function setup(registered: boolean, remote?: RemoteAccess) {
  const ctx = new Context()
  const first = makeWindow()
  const second = makeWindow()
  const windows = registered ? new AppWindows() : undefined
  windows?.add(first.window)
  windows?.add(second.window)
  const disconnect = connectBridge(ctx, first.window, remote, windows)
  cleanup = async () => {
    disconnect()
    await ctx.fiber.dispose()
  }
  return { ctx, first, second }
}

afterEach(async () => {
  await cleanup()
  vi.clearAllMocks()
})

it.each([true, false])('delivers core events with a window registry present: %s', registered => {
  const { ctx, first, second } = setup(registered)
  ctx.emit('nodes/renamed', 'Test computer')
  const event = { type: 'computer-name', name: 'Test computer' }
  expect(first.event.sender.send).toHaveBeenCalledExactlyOnceWith(EVENT_CHANNEL, event)
  if (registered) {
    expect(second.event.sender.send).toHaveBeenCalledExactlyOnceWith(EVENT_CHANNEL, event)
  } else {
    expect(second.event.sender.send).not.toHaveBeenCalled()
  }
})

it('gathers local and linked state notices once a second while forwarding board deltas immediately', () => {
  vi.useFakeTimers()
  const { ctx, first, second } = setup(true)
  const device = vi.fn()
  const stopDevice = forwardEvents(ctx, device)
  const send = first.event.sender.send
  try {
    const oldLead = { holder: 'first', holderName: 'First', until: 100 }
    const newLead = { holder: 'second', holderName: 'Second', until: 200 }
    const plan = { id: 'plan', projectId: 'p', state: 'plan_proposed' as const, tasks: [], byName: 'Sparky', createdAt: 1 }
    ctx.emit('oplog/changed', 'project:p')
    ctx.emit('coordination/changed', 'p', oldLead, [])
    ctx.emit('plans/changed', 'p', plan)
    ctx.emit('nodes/event', 'peer', { type: 'oplog', scope: 'project:p' })
    vi.advanceTimersByTime(500)
    ctx.emit('oplog/changed', 'project:p')
    ctx.emit('oplog/changed', 'project:q')
    ctx.emit('coordination/changed', 'p', newLead, [])
    ctx.emit('plans/changed', 'p', undefined)
    ctx.emit('nodes/event', 'peer', { type: 'oplog', scope: 'project:p' })
    ctx.emit('nodes/event', 'revoked', { type: 'plan', projectId: 'p', plan })
    ctx.emit('nodes/reset', 'revoked', true)
    const delta: BoardDelta = { type: 'tasks/delta', projectId: 'p', version: BOARD_VERSION, revision: 2, added: [], removed: [], changed: [] }
    ctx.emit('tasks/published', delta, { type: 'tasks', projectId: 'p', tasks: [] })
    vi.advanceTimersByTime(499)
    expect(send.mock.calls).toEqual([
      [EVENT_CHANNEL, { type: 'node/reset', nodeId: 'revoked', sharingChanged: true }],
      [EVENT_CHANNEL, delta],
    ])
    expect(device).toHaveBeenCalledTimes(12)
    vi.advanceTimersByTime(1)
    const notices = send.mock.calls.slice(2).map(([, event]) => event)
    expect(notices).toHaveLength(5)
    expect(notices).toEqual(expect.arrayContaining([
      { type: 'oplog', scope: 'project:p' },
      { type: 'oplog', scope: 'project:q' },
      { type: 'coordination', projectId: 'p', lead: newLead, messages: [] },
      { type: 'plan', projectId: 'p' },
      { type: 'node/event', nodeId: 'peer', event: { type: 'oplog', scope: 'project:p' } },
    ]))
    expect(second.event.sender.send.mock.calls).toEqual(send.mock.calls)
    ctx.emit('oplog/changed', 'project:p')
    vi.advanceTimersByTime(999)
    expect(send).toHaveBeenCalledTimes(7)
    vi.advanceTimersByTime(1)
    expect(send).toHaveBeenCalledTimes(8)
  } finally {
    stopDevice()
    vi.useRealTimers()
  }
})

it('drops undelivered state notices when the bridge disconnects', async () => {
  vi.useFakeTimers()
  const { ctx, first } = setup(false)
  try {
    ctx.emit('oplog/changed', 'global')
    await cleanup()
    cleanup = async () => {}
    vi.advanceTimersByTime(1_000)
    expect(first.event.sender.send).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it('keeps batches a second apart under a continuous stream of local and linked writes', () => {
  vi.useFakeTimers()
  const { ctx, first } = setup(false)
  const send = first.event.sender.send
  try {
    for (let second = 0; second < 3; second++) {
      for (let tick = 0; tick < 10; tick++) {
        ctx.emit('oplog/changed', 'project:p')
        ctx.emit('plans/changed', 'p', undefined)
        ctx.emit('coordination/changed', 'p', undefined, [])
        ctx.emit('nodes/event', 'peer', { type: 'oplog', scope: 'project:p' })
        ctx.emit('nodes/event', 'peer', { type: 'plan', projectId: 'p' })
        ctx.emit('nodes/event', 'peer', { type: 'coordination', projectId: 'p', messages: [] })
        expect(send).toHaveBeenCalledTimes(second * 6)
        vi.advanceTimersByTime(100)
      }
      expect(send).toHaveBeenCalledTimes((second + 1) * 6)
    }
  } finally {
    vi.useRealTimers()
  }
})

it.each([true, false])('checks log export senders and parents save dialogs with a window registry present: %s', async registered => {
  const { first, second } = setup(registered)
  const exportLogs = handlers.get('perkos:logs.export')!
  await expect(exportLogs(first.event)).resolves.toBe(false)
  expect(save).toHaveBeenLastCalledWith(first.window, expect.anything())
  if (registered) {
    await expect(exportLogs(second.event)).resolves.toBe(false)
    expect(save).toHaveBeenLastCalledWith(second.window, expect.anything())
  } else {
    await expect(exportLogs(second.event)).rejects.toThrow(NOT_FROM_A_DEVICE)
  }
  await expect(exportLogs(makeWindow().event)).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(exportLogs({ ...first.event, senderFrame: {} })).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(exportLogs({ ...first.event, senderFrame: null })).rejects.toThrow(NOT_FROM_A_DEVICE)
  expect(save).toHaveBeenCalledTimes(registered ? 2 : 1)
})

it('parents open dialogs to the calling window and falls back to the first window', async () => {
  const { first, second } = setup(true)
  const pickFolder = handlers.get('perkos:desks.pickFolder')!
  await expect(pickFolder(second.event)).resolves.toBeUndefined()
  expect(open).toHaveBeenLastCalledWith(second.window, expect.anything())
  await expect(pickFolder(makeWindow().event)).resolves.toBeUndefined()
  expect(open).toHaveBeenLastCalledWith(first.window, expect.anything())
})

it('exports checked desk JSON privately from the calling window and returns false on cancel', async () => {
  const { ctx, second } = setup(true)
  const origin = readDesk({
    format: 1, version: 1, id: 'original', tier: 'public', name: 'Original', description: 'Original desk',
    seats: [{ id: 'builder', role: 'builder', name: 'Builder' }],
    steps: [
      { id: 'project', title: 'Project', questions: [{ id: 'name', kind: 'text', fills: 'project.name', label: 'Name' }] },
      { id: 'team', title: 'Team', questions: [{ id: 'builder-seat', kind: 'seat', seat: 'builder' }] },
    ],
  })
  const desk = { id: origin.id, version: origin.version }
  const project = vi.fn(() => ({
    name: 'Demo Desk', goal: 'A project to publish', desk,
    team: [{ seat: 'builder', role: 'builder', agentName: 'Local Builder', agentId: 'local-agent', nodeId: 'local-node' }],
  }))
  const forProject = vi.fn(() => origin)
  Object.assign(ctx, {
    projects: { project },
    desks: { forProject },
    bots: { list: () => [{ id: 'local-agent', instructions: 'Current instructions' }] },
  })
  const client = buildApi(async <T>(name: string, ...args: unknown[]) =>
    await handlers.get('perkos:' + name)!(second.event, ...args) as T, () => () => {})
  const dir = await mkdtemp(join(tmpdir(), 'perkos-export-desk-'))
  try {
    const filePath = join(dir, 'demo-desk.desk.json')
    await writeFile(filePath, 'Previous file contents', { mode: 0o644 })
    save.mockResolvedValueOnce({ canceled: false, filePath })
    await expect(client.projects.exportDesk('p')).resolves.toBe(true)
    expect(project).toHaveBeenCalledWith('p')
    expect(forProject).toHaveBeenCalledWith(desk)
    expect(save).toHaveBeenLastCalledWith(second.window, expect.objectContaining({
      title: 'Export as desk', defaultPath: 'demo-desk.desk.json',
    }))
    const json = await readFile(filePath, 'utf8')
    const exported = readDesk(JSON.parse(json))
    expect(json).toEqual(JSON.stringify(exported, null, 2))
    expect(exported).toMatchObject({
      id: 'demo-desk', description: 'A project to publish', steps: origin.steps,
      seats: [{ id: 'builder', name: 'Builder', instructions: 'Current instructions' }],
    })
    expect((await stat(filePath)).mode & 0o777).toBe(0o600)
    await expect(client.projects.exportDesk('p')).resolves.toBe(false)
    await expect(handlers.get('perkos:projects.exportDesk')!(makeWindow().event, 'p')).rejects.toThrow(NOT_FROM_A_DEVICE)
    expect(save).toHaveBeenCalledTimes(2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('refuses a paired device before reading project data or saving a desk', () => {
  const saveDesk = vi.fn()
  const { handlers } = createApi({} as Context, { local: false, pickFolder: async () => undefined, openExternal: async () => {}, saveDesk })
  expect(() => handlers['projects.exportDesk']!('p')).toThrow(NOT_FROM_A_DEVICE)
  expect(saveDesk).not.toHaveBeenCalled()
})

it('compares one bounded audit file from the owning desktop against its locally verified grant', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perkos-lending-compare-'))
  const nodeKey = () => new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  const issuer = nodeKey()
  const holder = nodeKey()
  const lent = new LendingGrants(join(dir, 'lent.json'), () => {}, () => issuer)
  const borrowed = new LendingGrants(join(dir, 'borrowed.json'), () => {}, () => holder)
  const { second } = setup(true, { lending: borrowed } as unknown as RemoteAccess)
  try {
    const grant = lent.issue(issuer, holder.jwk, 'Fixture borrower', {
      seat: { id: 'fixture', modelRoute: 'builtin/local' }, may: [...LENDING_ACTIONS],
      limits: { until: Date.now() + 120_000, taskLimit: 1, tokenBudget: 50, minuteBudget: 10, concurrent: 1,
        maxBundleBytes: 100, maxPatchBytes: 100, maxTaskMinutes: 2 },
      network: { egress: [] }, terms: { outputOwner: 'borrower', deletionPromise: 'Delete the fixture sandbox.' },
    })
    borrowed.receive('Fixture lender', issuer.jwk, holder, lent.updates(issuer, holder.thumbprint, grant.id)[0]!)
    const receipt = signLendingReceipt(issuer, grant, { grantId: grant.id, taskId: 'private-fixture-task', counter: 1,
      modelRoute: grant.seat.modelRoute, bundleHash: lendingContentHash('private bundle'), patchHash: lendingContentHash('private patch'),
      tokens: 7, minutes: 1.5, startedAt: grant.issuedAt, endedAt: grant.issuedAt + 90_000 })
    const settled = countersignLendingReceipt(holder, grant, receipt, 'accepted')
    lent.recordReceipt(issuer, receipt)
    lent.recordReceipt(issuer, settled)
    borrowed.recordReceipt(holder, receipt)
    borrowed.recordReceipt(holder, settled)
    const otherFile = join(dir, 'other-audit.json')
    await writeFile(otherFile, JSON.stringify(lent.auditTrail(grant.id)))

    const compare = handlers.get('perkos:remote.reconcileLendingAudit')!
    await expect(compare(makeWindow().event, grant.id)).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(compare({ ...second.event, senderFrame: {} }, grant.id)).rejects.toThrow(NOT_FROM_A_DEVICE)
    expect(open).not.toHaveBeenCalled()
    await expect(compare(second.event, grant.id)).resolves.toBeNull()
    open.mockResolvedValueOnce({ canceled: false, filePaths: [otherFile] })
    await expect(compare(second.event, grant.id)).resolves.toEqual({
      state: 'matched', matchedReceipts: 1, pendingClaims: 0, divergentClaims: 0,
      observedUsage: { tasks: 1, tokens: 7, minutes: 1.5 },
    })
    expect(open).toHaveBeenLastCalledWith(second.window, expect.objectContaining({ properties: ['openFile'] }))
    expect(save).not.toHaveBeenCalled()

    await writeFile(otherFile, Buffer.alloc(1024 * 1024 + 1))
    open.mockResolvedValueOnce({ canceled: false, filePaths: [otherFile] })
    await expect(compare(second.event, grant.id)).rejects.toThrow('up to 1 MiB')
    await writeFile(otherFile, 'invalid JSON')
    open.mockResolvedValueOnce({ canceled: false, filePaths: [otherFile] })
    await expect(compare(second.event, grant.id)).rejects.toThrow('valid lending audit JSON file')

    const pick = vi.fn()
    const paired = createApi({} as Context, { local: false, openLendingAudit: pick, pickFolder: async () => undefined, openExternal: async () => {} })
    expect(() => paired.handlers['remote.reconcileLendingAudit']!(grant.id)).toThrow(NOT_FROM_A_DEVICE)
    expect(pick).not.toHaveBeenCalled()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
