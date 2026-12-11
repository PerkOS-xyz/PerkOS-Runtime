import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import type { BrowserWindow } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { createApi, NOT_FROM_A_DEVICE } from '../src/main/api'
import { Db } from '../src/main/core/db'
import { Runtimes } from '../src/main/core/runtimes'
import type { LocalInferenceReceiptExport } from '../src/shared/contract'
import { AppWindows } from '../src/main/app-windows'
import { connectBridge, EVENT_CHANNEL } from '../src/main/bridge'
import { forwardEvents } from '../src/main/events'
import { BOARD_VERSION, type BoardDelta } from '../src/shared/board-events'

import { buildApi } from '../src/shared/client'
import { readDesk } from '../src/shared/desks'

type Sender = { sender: unknown; senderFrame?: unknown }
const { handlers, save, open } = vi.hoisted(() => ({
  handlers: new Map<string, (event: Sender, ...args: unknown[]) => Promise<unknown>>(),
  save: vi.fn(async (): Promise<{ canceled: boolean; filePath?: string }> => ({ canceled: true })),
  open: vi.fn(async () => ({ canceled: true })),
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
function setup(registered: boolean, ctx = new Context()) {
  const first = makeWindow()
  const second = makeWindow()
  const windows = registered ? new AppWindows() : undefined
  windows?.add(first.window)
  windows?.add(second.window)
  const disconnect = connectBridge(ctx, first.window, undefined, windows)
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

it('exports the exact local reservation receipt reproducibly and leaves the selected file alone on cancel', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perkos-inference-export-'))
  const ctx = new Context()
  try {
    await ctx.plugin(Db, { dataDir: dir, file: ':memory:' })
    const usage = {
      id: 'd7e3b4ea-be9f-426b-a9ea-4d21395a28b8', model: 'fixture-model', state: 'restarted',
      admitted: 2, completed: 1, failed: 0, cancelled: 0, upstreamRequests: 2, upstreamElapsedMs: 31,
      tokenUsage: { counted: 1, unreported: 0, input: 7, output: 4 },
      key: 'fixture-secret', prompt: 'fixture-prompt', response: 'fixture-response', account: 'fixture-account',
    }
    await writeFile(join(dir, 'inference-receipt.json'), JSON.stringify({ version: 1, usage }))
    const { second } = setup(true, ctx)
    const preview = handlers.get('perkos:inference.reservationUsage')!
    const saveReceipt = handlers.get('perkos:inference.exportReservationUsage')!
    const display = await preview(second.event) as LocalInferenceReceiptExport
    const selectedPath = join(dir, 'receipt.json')
    await writeFile(selectedPath, 'Original contents', { mode: 0o644 })

    save.mockResolvedValueOnce({ canceled: true, filePath: selectedPath })
    await expect(saveReceipt(second.event, display.sha256)).resolves.toBe(false)
    expect(await readFile(selectedPath, 'utf8')).toBe('Original contents')
    await expect(saveReceipt(makeWindow().event, display.sha256)).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(saveReceipt({ ...second.event, senderFrame: {} }, display.sha256)).rejects.toThrow(NOT_FROM_A_DEVICE)
    expect(save).toHaveBeenCalledTimes(1)

    save.mockResolvedValueOnce({ canceled: false, filePath: selectedPath })
    await expect(saveReceipt(second.event, display.sha256)).resolves.toBe(true)
    expect(save).toHaveBeenLastCalledWith(second.window, expect.objectContaining({
      title: 'Export reservation receipt', defaultPath: `perkos-inference-${usage.id}.json`,
    }))
    const json = await readFile(selectedPath, 'utf8')
    const exported = JSON.parse(json) as LocalInferenceReceiptExport
    expect(exported).toEqual(display)
    expect(exported.receipt).toMatchObject({ version: 1, pendingRequests: 1, usage: { id: usage.id, state: 'restarted' } })
    expect(exported.sha256).toBe(createHash('sha256').update(JSON.stringify(exported.receipt), 'utf8').digest('hex'))
    for (const value of [usage.key, usage.prompt, usage.response, usage.account]) expect(json).not.toContain(value)
    expect((await stat(selectedPath)).mode & 0o777).toBe(0o600)

    const secondPath = join(dir, 'copy.json')
    save.mockResolvedValueOnce({ canceled: false, filePath: secondPath })
    await expect(saveReceipt(second.event, display.sha256)).resolves.toBe(true)
    expect(await readFile(secondPath, 'utf8')).toBe(json)
    const directoryTarget = join(dir, 'existing-directory')
    await mkdir(directoryTarget)
    save.mockResolvedValueOnce({ canceled: false, filePath: directoryTarget })
    await expect(saveReceipt(second.event, display.sha256)).rejects.toThrow()
    expect(await readFile(selectedPath, 'utf8')).toBe(json)
    expect((await readdir(dir)).some(name => name.startsWith('.perkos-inference-'))).toBe(false)
    expect(createApi(ctx, { local: false, pickFolder: async () => undefined, openExternal: async () => {} }).handlers['inference.exportReservationUsage']).toBeUndefined()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('refuses a receipt that changed while the native save dialog was open', async () => {
  const { ctx, first, second } = setup(true)
  await ctx.plugin(Runtimes)
  ctx.effect(() => ctx.runtimes.add({
    id: 'builtin',
    status: async () => ({ id: 'builtin', label: 'Fixture', where: 'This computer', local: true, state: 'ready', detail: '', models: ['fixture'], defaultModel: 'fixture', actions: [] }),
    chat: async function* () {},
    route: async () => { throw new Error('Export must not dispatch to an inference engine') },
  }))
  await handlers.get('perkos:inference.start')!(first.event)
  const reserve = handlers.get('perkos:inference.reserve')!
  const revoke = handlers.get('perkos:inference.revokeReservation')!
  const firstReservation = await reserve(first.event) as { id: string }
  const preview = handlers.get('perkos:inference.reservationUsage')!
  const visible = await preview(second.event) as LocalInferenceReceiptExport
  const exportReceipt = handlers.get('perkos:inference.exportReservationUsage')!
  const dir = await mkdtemp(join(tmpdir(), 'perkos-inference-change-'))
  try {
    const filePath = join(dir, 'selected.json')
    await writeFile(filePath, 'Original contents')
    save.mockImplementationOnce(async () => {
      expect(await revoke(first.event, firstReservation.id)).toBe(true)
      await reserve(first.event)
      return { canceled: false, filePath }
    })
    await expect(exportReceipt(second.event, visible.sha256)).rejects.toThrow('Refresh reservation usage')
    expect(await readFile(filePath, 'utf8')).toBe('Original contents')
    const latest = await preview(second.event) as LocalInferenceReceiptExport
    expect(latest.receipt.usage.id).not.toBe(firstReservation.id)
    await expect(exportReceipt(second.event, visible.sha256)).rejects.toThrow('Refresh reservation usage')
    expect(save).toHaveBeenCalledTimes(1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
