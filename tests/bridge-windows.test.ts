import { DISMISS_BUILD_STOP, EXACT_BUILD_STOP_RECEIPT, PENDING_BUILD_STOP, RECOVER_BUILD_STOP, REQUEST_BUILD_STOP, STOP_EXACT_BUILD } from '../src/shared/build-stop'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import type { BrowserWindow } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { createApi, NOT_FROM_A_DEVICE, REGISTERED_WINDOW_START } from '../src/main/api'
import { Db } from '../src/main/core/db'
import { Runtimes } from '../src/main/core/runtimes'
import { LOCAL_INFERENCE_RESERVATION_CHANGED, type CoreEvent, type LocalInferenceReceiptExport } from '../src/shared/contract'
import { AppWindows, trackWindowVisibility } from '../src/main/app-windows'
import { PortableDesks } from '../src/main/plugins/desks/portable'
import { LendingGrants } from '../src/main/core/lending-grant'
import { NodeKey } from '../src/main/core/node-key'
import { countersignLendingReceipt, lendingContentHash, signLendingReceipt } from '../src/main/plugins/lending/journal'
import { connectBridge, EVENT_CHANNEL } from '../src/main/bridge'
import type { KernelExecution } from '../src/main/core/kernel-execution'
import { Secrets } from '../src/main/core/secrets'
import { writeJson } from '../src/main/core/store'
import { forwardEvents } from '../src/main/events'
import type { RemoteAccess } from '../src/main/remote'
import type { LocalInference } from '../src/main/local-inference'
import { BOARD_VERSION, type BoardDelta } from '../src/shared/board-events'
import { FOLDER_DELIVERY_FILE } from '../src/shared/folder-delivery'
import { DISCARD_REVIEW_AGAIN, PENDING_REVIEW_AGAIN, RECOVER_REVIEW_AGAIN, REQUEST_REVIEW_AGAIN, REVIEW_AGAIN_EXACT, REVIEW_AGAIN_RECEIPT } from '../src/shared/review'

import { buildApi } from '../src/shared/client'
import { LENDING_ACTIONS } from '../src/shared/contract'
import { readDesk } from '../src/shared/desks'

type Sender = { sender: unknown; senderFrame?: unknown }
const { handlers, save, open, message } = vi.hoisted(() => ({
  handlers: new Map<string, (event: Sender, ...args: unknown[]) => Promise<unknown>>(),
  save: vi.fn(async (): Promise<{ canceled: boolean; filePath?: string }> => ({ canceled: true })),
  open: vi.fn(async (): Promise<{ canceled: boolean; filePaths?: string[] }> => ({ canceled: true, filePaths: [] })),
  message: vi.fn(async () => ({ response: 0 })),
}))
vi.mock('electron', () => ({
  dialog: { showSaveDialog: save, showOpenDialog: open, showMessageBox: message },
  ipcMain: {
    handle: (name: string, handler: (event: Sender, ...args: unknown[]) => Promise<unknown>) => handlers.set(name, handler),
    removeHandler: (name: string) => handlers.delete(name),
  },
}))

function makeWindow() {
  const state = { visible: true, minimized: false }
  const sender = Object.assign(new EventEmitter(), { send: vi.fn(), mainFrame: {}, isDestroyed: () => false })
  const window = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false,
    isFocused: () => false, isVisible: () => state.visible, isMinimized: () => state.minimized })
  return { window: window as unknown as BrowserWindow, event: { sender, senderFrame: sender.mainFrame }, state }
}

let cleanup: () => Promise<void>
function setup(registered: boolean, remote?: RemoteAccess, ctx = new Context()) {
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
  return { ctx, first, second, disconnect }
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

it('reads and publishes visibility for the owning desktop window', async () => {
  const { first, second } = setup(true)
  trackWindowVisibility(first.window)
  trackWindowVisibility(second.window)
  const read = handlers.get('perkos:windows.visible')!
  await expect(read(first.event)).resolves.toBe(true)
  first.state.minimized = true
  first.window.emit('minimize')
  expect(first.event.sender.send).toHaveBeenLastCalledWith('perkos:window-visible', false)
  expect(second.event.sender.send).not.toHaveBeenCalled()
  await expect(read(first.event)).resolves.toBe(false)
  await expect(read(second.event)).resolves.toBe(true)
  await expect(read({ ...first.event, senderFrame: {} })).rejects.toThrow(NOT_FROM_A_DEVICE)
  first.state.minimized = false
  first.window.emit('restore')
  expect(first.event.sender.send).toHaveBeenLastCalledWith('perkos:window-visible', true)
  second.state.visible = false
  second.window.emit('hide')
  expect(second.event.sender.send).toHaveBeenLastCalledWith('perkos:window-visible', false)
})

it('shares one load stream across registered IPC callers and only sends to their visible windows', async () => {
  const ctx = new Context()
  const watch = vi.fn()
  const dispose = vi.fn()
  const refreshHistory = vi.fn()
  let publish!: (event: CoreEvent) => void
  const stream = vi.fn((_call, send: (event: CoreEvent) => void) => {
    publish = send
    return { watch, dispose, refreshHistory }
  })
  ctx.provide('nodeLoad', { stream })
  const { first, second } = setup(true, undefined, ctx)
  const requestLoad = handlers.get('perkos:nodes.watchLoad')!
  const event: CoreEvent = { type: 'nodes/load', local: { latest: null, series: [] }, linked: {} }

  await expect(requestLoad(makeWindow().event, true)).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(requestLoad({ ...first.event, senderFrame: {} }, true)).rejects.toThrow(NOT_FROM_A_DEVICE)
  expect(watch).not.toHaveBeenCalled()
  await requestLoad(first.event, true)
  expect(watch).toHaveBeenCalledExactlyOnceWith(true)
  publish(event)
  expect(first.event.sender.send).toHaveBeenCalledExactlyOnceWith(EVENT_CHANNEL, event)
  expect(second.event.sender.send).not.toHaveBeenCalled()

  await requestLoad(second.event, true)
  expect(stream).toHaveBeenCalledOnce()
  expect(watch).toHaveBeenCalledExactlyOnceWith(true)
  expect(refreshHistory).toHaveBeenCalledOnce()
  first.state.visible = false
  first.window.emit('hide')
  publish(event)
  expect(first.event.sender.send).toHaveBeenCalledExactlyOnceWith(EVENT_CHANNEL, event)
  expect(second.event.sender.send).toHaveBeenCalledExactlyOnceWith(EVENT_CHANNEL, event)
  expect(dispose).not.toHaveBeenCalled()

  second.window.emit('closed')
  expect(dispose).toHaveBeenCalledOnce()
  publish(event)
  expect(second.event.sender.send).toHaveBeenCalledExactlyOnceWith(EVENT_CHANNEL, event)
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

it.each([true, false])('checks Cloud cancellation senders with a window registry present: %s', async registered => {
  const { ctx, first, second } = setup(registered)
  const cancel = vi.fn(() => true)
  ctx.provide('kernelExecution')
  ctx.set('kernelExecution', { cancelCloudTransferApproval: cancel } as unknown as KernelExecution)
  const cancelApproval = handlers.get('perkos:kernelExecution.cancelCloudTransferApproval')!
  await expect(cancelApproval(first.event, 'project', 'revision')).resolves.toBe(true)
  if (registered) {
    await expect(cancelApproval(second.event, 'project', 'revision')).resolves.toBe(true)
  } else {
    await expect(cancelApproval(second.event, 'project', 'revision')).rejects.toThrow(NOT_FROM_A_DEVICE)
  }
  await expect(cancelApproval(makeWindow().event, 'project', 'revision')).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(cancelApproval({ ...first.event, senderFrame: {} }, 'project', 'revision')).rejects.toThrow(NOT_FROM_A_DEVICE)
  expect(cancel).toHaveBeenLastCalledWith('project', 'revision')
  expect(cancel).toHaveBeenCalledTimes(registered ? 2 : 1)
})

it('parents open dialogs to the calling window and falls back to the first window', async () => {
  const { first, second } = setup(true)
  const pickFolder = handlers.get('perkos:desks.pickFolder')!
  await expect(pickFolder(second.event)).resolves.toBeUndefined()
  expect(open).toHaveBeenLastCalledWith(second.window, expect.anything())
  await expect(pickFolder(makeWindow().event)).resolves.toBeUndefined()
  expect(open).toHaveBeenLastCalledWith(first.window, expect.anything())
})

it('seals only the matching Cloud key after confirmation from an owned desktop window', async () => {
  const { ctx, second } = setup(true)
  const dir = await mkdtemp(join(tmpdir(), 'perkos-cloud-key-window-'))
  const method = 'kernelExecution.provisionCloudReservationKey'
  const error = 'Could not save the Cloud reservation key. Check the local enrollment, matching PEM and system keychain.'
  const ref = 'kernel-cloud-reservation/window-fixture/issuer-key'
  try {
    const key = join(dir, 'temporary.pem')
    const cert = join(dir, 'client.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-days', '1', '-subj', '/CN=provision-fixture', '-out', cert, '-keyout', key], { stdio: 'ignore', timeout: 10_000 })
    const certificate = await readFile(cert, 'utf8')
    const pem = (await readFile(key, 'utf8')).trim()
    const scope = { organizationId: 'org', projectId: 'project' }
    const source = { scope, authority: { authorityId: 'source', authorityEpoch: 1 } }
    const destination = { scope, authority: { authorityId: 'destination', authorityEpoch: 2 } }
    const sourceOrigin = 'https://127.0.0.1:1414'
    const accountId = '0x' + '2'.repeat(40)
    const profile = { bindingId: 'window-fixture', accountId, principalId: 'principal',
      deviceId: 'fixture-device', deviceEpoch: 1, source, destination, sourceOrigin, destinationOrigin: 'https://cloud.fixture.invalid',
      destinationCertificate: certificate, issuer: { origin: 'https://grants.fixture.invalid', ca: certificate, certificate } }
    const file = join(dir, 'kernel-cloud-reservation.json')
    const localFile = join(dir, 'kernel-execution.json')
    const local = { ...source, runtimeProjectId: 'project', runtimeOrgId: 'org', principalId: profile.principalId,
      token: 'fixture-token', configurationRef: 'fixture', origin: sourceOrigin, certificate,
      cloudTransferPreview: { ...destination, account: { chain: 'evm', wallet: accountId } } }
    writeJson(localFile, local)
    writeJson(file, profile)
    const encrypt = vi.fn(async () => Buffer.from('sealed-by-fixture-keychain'))
    await ctx.plugin(Secrets, { dataDir: dir, box: { available: async () => true, encrypt, decrypt: async () => pem } })
    Object.assign(ctx, {
      db: { dataDir: dir },
      account: { cloudBrowserOrigin: () => 'https://auth.fixture.invalid' },
      projects: { project: (id: string) => ({ id, orgId: 'org' }) },
      kernelExecution: { view: () => ({ cloudTransferPreview: true }) },
    })
    const ipc = handlers.get('perkos:' + method)!
    const client = buildApi(async <T>(name: string, ...args: unknown[]) =>
      await handlers.get('perkos:' + name)!(second.event, ...args) as T, () => () => {})
    const install = () => client.kernelExecution.provisionCloudReservationKey('project')
    const picked = { canceled: false, filePaths: [key] }
    await expect(ipc(makeWindow().event, 'project')).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(ipc({ ...second.event, senderFrame: {} }, 'project')).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(client.kernelExecution.provisionCloudReservationKey('other-project')).rejects.toThrow(error)
    expect(open).not.toHaveBeenCalled()
    await expect(install()).resolves.toBe(false)
    expect(open).toHaveBeenLastCalledWith(second.window, expect.objectContaining({ properties: ['openFile'] }))
    const wrongKey = join(dir, 'wrong.pem')
    const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' })
    await writeFile(wrongKey, other)
    const tooBig = join(dir, 'too-large.pem')
    await writeFile(tooBig, Buffer.alloc(32 * 1024 + 1))
    const link = join(dir, 'symlink.pem')
    await symlink(key, link)
    for (const badFile of [cert, wrongKey, tooBig, link]) {
      open.mockResolvedValueOnce({ canceled: false, filePaths: [badFile] })
      await expect(install()).rejects.toThrow(error)
    }
    open.mockImplementationOnce(async () => {
      writeJson(file, { ...profile, bindingId: 'changed' })
      return picked
    })
    await expect(install()).rejects.toThrow(error)
    expect(message).not.toHaveBeenCalled()
    writeJson(file, profile)
    open.mockResolvedValueOnce(picked)
    await expect(install()).resolves.toBe(false)
    open.mockResolvedValueOnce(picked)
    message.mockImplementationOnce(async () => {
      writeJson(localFile, { ...local, configurationRef: 'changed' })
      return { response: 1 }
    })
    await expect(install()).rejects.toThrow(error)
    expect(encrypt).not.toHaveBeenCalled()
    expect(ctx.secrets.has(ref)).toBe(false)
    writeJson(localFile, local)
    await ctx.secrets.set('kernel-cloud-reservation/elsewhere/issuer-key', 'other-fixture')
    encrypt.mockClear()
    open.mockResolvedValueOnce(picked)
    message.mockResolvedValueOnce({ response: 1 })
    await expect(install()).resolves.toBe(true)
    expect(encrypt).toHaveBeenCalledExactlyOnceWith(pem)
    expect(message).toHaveBeenLastCalledWith(second.window, expect.objectContaining({ defaultId: 0,
      detail: 'Enrollment window-fixture\nIssuer https://grants.fixture.invalid\nRestart Runtime to load this key.' }))
    const saved = JSON.parse(await readFile(join(dir, 'secrets.json'), 'utf8'))
    expect(Object.keys(saved)).toEqual(['kernel-cloud-reservation/elsewhere/issuer-key', ref])
    expect(JSON.stringify(saved)).not.toContain('PRIVATE KEY')
    open.mockResolvedValueOnce(picked)
    await expect(install()).resolves.toBe(false)
    expect(message).toHaveBeenLastCalledWith(second.window, expect.objectContaining({ buttons: ['Cancel', 'Replace key'] }))
    expect(encrypt).toHaveBeenCalledTimes(1)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('keeps Cloud key provisioning out of linked, headless and MCP transports', () => {
  const { ctx } = setup(false)
  const provision = vi.fn(async () => true)
  const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
  for (const caller of [{ local: false, peer: 'peer' }, { local: false }, { local: true, mcp: true }]) {
    const api = createApi(ctx, { ...host, ...caller, provisionCloudReservationKey: provision })
    try {
      expect(() => api.handlers['kernelExecution.provisionCloudReservationKey']!('project')).toThrow()
    } finally { api.dispose() }
  }
  expect(provision).not.toHaveBeenCalled()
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
  let goal = 'A project to publish'
  const project = vi.fn(() => ({
    name: 'Demo Desk', goal, desk,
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

    const preview = await client.projects.previewDeskExport('p', {})
    expect(preview.name).toBe('demo-desk.desk.json')
    expect(preview.json).not.toContain('Current instructions')
    expect(save).toHaveBeenCalledTimes(2)
    expect(await readFile(filePath, 'utf8')).toBe(json)
    await expect(client.projects.saveDeskExport('p', {}, preview.sha256)).resolves.toBe(false)
    expect(await readFile(filePath, 'utf8')).toBe(json)
    await expect(handlers.get('perkos:projects.previewDeskExport')!(makeWindow().event, 'p', {})).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(handlers.get('perkos:projects.saveDeskExport')!(makeWindow().event, 'p', {}, preview.sha256)).rejects.toThrow(NOT_FROM_A_DEVICE)

    goal = 'Updated after preview'
    await expect(client.projects.saveDeskExport('p', {}, preview.sha256)).rejects.toThrow('The Desk changed after preview')
    expect(save).toHaveBeenCalledTimes(3)
    goal = 'A project to publish'
    const withInstructions = await client.projects.previewDeskExport('p', { includeInstructions: true })
    expect(withInstructions.json).toContain('Current instructions')
    await expect(client.projects.saveDeskExport('p', { includeInstructions: true }, preview.sha256)).rejects.toThrow('The Desk changed after preview')
    save.mockResolvedValueOnce({ canceled: false, filePath })
    await expect(client.projects.saveDeskExport('p', {}, preview.sha256)).resolves.toBe(true)
    expect(await readFile(filePath, 'utf8')).toBe(preview.json)
    const portable = new PortableDesks()
    expect(portable.get(await portable.import(filePath))).toEqual(readDesk(JSON.parse(preview.json)))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('refuses a paired device before reading project data or saving a desk', () => {
  const saveDesk = vi.fn()
  const { handlers } = createApi({} as Context, { local: false, pickFolder: async () => undefined, openExternal: async () => {}, saveDesk })
  for (const method of ['projects.exportDesk', 'projects.previewDeskExport', 'projects.saveDeskExport']) {
    expect(() => handlers[method]!('p', {}, 'hash')).toThrow(NOT_FROM_A_DEVICE)
  }
  expect(saveDesk).not.toHaveBeenCalled()
})

it('reads Knowledge evidence only from a registered desktop main frame', async () => {
  const { ctx, second } = setup(true)
  const dispatchSources = vi.fn(() => ({ attempt: 1, sources: [] }))
  ctx.provide('knowledge')
  ctx.set('knowledge', { dispatchSources })
  const read = handlers.get('perkos:tasks.knowledgeEvidence')!
  await expect(read(makeWindow().event, 'project', 'task')).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(read({ ...second.event, senderFrame: {} }, 'project', 'task')).rejects.toThrow(NOT_FROM_A_DEVICE)
  expect(dispatchSources).not.toHaveBeenCalled()
  await expect(read(second.event, 'project', 'task')).resolves.toEqual({ attempt: 1, sources: [] })
  expect(dispatchSources).toHaveBeenCalledOnce()
})

it('limits Desk profile commands to registered desktop main frames', async () => {
  const { ctx, second } = setup(true)
  const desks = {
    reusableProfiles: vi.fn(() => []),
    profilePreview: vi.fn(() => ({ revision: 'preview' })),
    assignProfile: vi.fn(() => ({ agentId: 'agent' })),
  }
  Object.assign(ctx, { desks })
  for (const [name, run] of Object.entries(desks)) {
    const call = handlers.get('perkos:desks.' + name)!
    const args = ['project', 'seat', 'agent', 'preview']
    await expect(call(makeWindow().event, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(call({ ...second.event, senderFrame: {} }, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
    expect(run).not.toHaveBeenCalled()
    await call(second.event, ...args)
    expect(run).toHaveBeenCalledTimes(1)
  }
})

it('reads chat sources only from a registered desktop main frame', async () => {
  const { ctx, second } = setup(true)
  const knowledgeEvidence = vi.fn(() => ({}))
  Object.assign(ctx, { chats: { knowledgeEvidence } })
  const read = handlers.get('perkos:chats.knowledgeEvidence')!
  const args = ['chat', ['reply']]
  await expect(read(makeWindow().event, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(read({ ...second.event, senderFrame: {} }, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
  expect(knowledgeEvidence).not.toHaveBeenCalled()
  await expect(read(second.event, ...args)).resolves.toEqual({})
  expect(knowledgeEvidence).toHaveBeenCalledExactlyOnceWith(...args)
})

it('limits Review comments through IPC to registered desktop main frames', async () => {
  const { second } = setup(true)
  const comment = handlers.get('perkos:tasks.commentOnReview')!
  const args = ['task', ' ', 'revision']
  await expect(comment(makeWindow().event, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(comment({ ...second.event, senderFrame: {} }, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(comment(second.event, ...args)).rejects.toThrow('Write a comment')
})

it('limits linking Review evidence through IPC to registered desktop main frames', async () => {
  const { second } = setup(true)
  const link = handlers.get('perkos:tasks.linkReviewCriterionEvidence')!
  const args = ['task', 'revision', {}, {}]
  await expect(link(makeWindow().event, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(link({ ...second.event, senderFrame: {} }, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(link(second.event, ...args)).rejects.toThrow('Choose an acceptance criterion')
})

it('opens saved Desk proposal files only from registered desktop main frames', async () => {
  const { second } = setup(true)
  const read = handlers.get('perkos:tasks.linkedDeskOfferFile')!
  const forward = handlers.get('perkos:nodes.call')!
  const args = ['project', 'task', 'unknown-offer']
  const forwarded = ['linked', FOLDER_DELIVERY_FILE, ['task', 'attempt', { deskHandoff: {} }]]
  for (const event of [makeWindow().event, { ...second.event, senderFrame: {} }]) {
    await expect(read(event, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(forward(event, ...forwarded)).rejects.toThrow(NOT_FROM_A_DEVICE)
  }
  await expect(read(second.event, ...args)).rejects.toThrow('saved file from this Desk proposal is unavailable')
})

it('keeps exact Build stops and Review requests in registered desktop main frames', async () => {
  const ctx = new Context()
  const task = vi.fn(() => undefined)
  const call = vi.fn(async () => ({ status: 'not-recorded' }))
  Object.assign(ctx, { db: { database: {} }, projects: { task }, nodes: { call } })
  const { second } = setup(true, undefined, ctx)
  const differentFrame = { ...second.event, senderFrame: {} }
  const unregistered = makeWindow().event
  const methods = [STOP_EXACT_BUILD, EXACT_BUILD_STOP_RECEIPT, REQUEST_BUILD_STOP, PENDING_BUILD_STOP, RECOVER_BUILD_STOP, DISMISS_BUILD_STOP, REQUEST_REVIEW_AGAIN, PENDING_REVIEW_AGAIN, RECOVER_REVIEW_AGAIN, DISCARD_REVIEW_AGAIN, REVIEW_AGAIN_EXACT, REVIEW_AGAIN_RECEIPT]
  const forward = handlers.get('perkos:nodes.call')!
  for (const method of methods) {
    const direct = handlers.get('perkos:' + method)!
    for (const event of [unregistered, differentFrame]) {
      await expect(direct(event, 'task', 'selector')).rejects.toThrow(NOT_FROM_A_DEVICE)
      await expect(forward(event, 'peer', method, ['task', 'selector'])).rejects.toThrow(NOT_FROM_A_DEVICE)
    }
  }
  expect(task).not.toHaveBeenCalled()
  expect(call).not.toHaveBeenCalled()
  await expect(handlers.get('perkos:' + PENDING_REVIEW_AGAIN)!(second.event, 'task')).rejects.toThrow('This review changed')
  expect(task).toHaveBeenCalledOnce()
  await expect(forward(second.event, 'peer', REVIEW_AGAIN_RECEIPT, ['task', 'project'])).resolves.toEqual({ status: 'not-recorded' })
  expect(call).toHaveBeenCalledOnce()
})

it('limits saved Review check receipts through IPC to registered desktop main frames', async () => {
  const { second } = setup(true)
  const calls = [
    { method: 'tasks.reviewCriterionCheck', args: ['task', 'project', {}] },
    { method: 'tasks.linkedDeskOfferCheck', args: ['project', 'task', 'proposal'] },
    { method: 'nodes.call', args: ['computer', 'tasks.reviewCriterionCheck', ['task', 'project', {}]] },
  ]
  for (const { method, args } of calls) {
    const read = handlers.get('perkos:' + method)!
    await expect(read(makeWindow().event, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(read({ ...second.event, senderFrame: {} }, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(read(second.event, ...args)).rejects.toThrow('This saved check receipt is unavailable.')
  }
})

it('reads a saved Review diff only from registered desktop main frames', async () => {
  const { second } = setup(true)
  const method = 'tasks.reviewCriterionDiff'
  const local = handlers.get('perkos:' + method)!
  const linked = handlers.get('perkos:nodes.call')!
  const ref = ['task', 'project', {}]
  for (const [call, args] of [[local, ref], [linked, ['saved-computer', method, ref]]] as const) {
    await expect(call(makeWindow().event, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(call({ ...second.event, senderFrame: {} }, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(call(second.event, ...args)).rejects.toThrow('saved diff is unavailable')
  }
})

it('limits Kernel execution commands to registered desktop main frames', async () => {
  const { second } = setup(true)
  const calls = {
    view: ['project'], start: ['project', 'task', 1], follow: ['project', 'run'],
    previewCloudTransfer: ['project'], confirmCloudTransferPreview: ['project', 'revision'],
    reserveCloudTransfer: ['project', 'revision'], selectCloudTransferTask: ['project', 'selection'],
    openCloudArchiveApproval: ['project', 'selection'], loadCloudTransferArchive: ['project', 'selection'],
    cloudStagingApproval: ['project', 'selection', 'open'],
  }
  for (const [method, args] of Object.entries(calls)) {
    const call = handlers.get('perkos:kernelExecution.' + method)!
    await expect(call(makeWindow().event, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(call({ ...second.event, senderFrame: {} }, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
  }
  await expect(handlers.get('perkos:kernelExecution.view')!(second.event, 'project')).resolves.toEqual({
    available: false, runs: [], admissions: [],
  })
})

it('sends only the Kernel project invalidation to registered desktop windows', () => {
  const { ctx, first, second } = setup(true)
  const shared = vi.fn()
  const stopShared = forwardEvents(ctx, shared)
  try {
    ctx.emit('kernel-execution/view-changed', 'project')
    const notice = { type: 'kernel-execution/view-changed', projectId: 'project' }
    expect(first.event.sender.send).toHaveBeenCalledExactlyOnceWith(EVENT_CHANNEL, notice)
    expect(second.event.sender.send).toHaveBeenCalledExactlyOnceWith(EVENT_CHANNEL, notice)
    first.event.sender.send.mockImplementationOnce(() => { throw new Error('Window was destroyed') })
    expect(() => ctx.emit('kernel-execution/view-changed', 'project')).not.toThrow()
    expect(second.event.sender.send).toHaveBeenCalledTimes(2)
    expect(shared).not.toHaveBeenCalled()
  } finally { stopShared() }
})

it('creates a Desk handoff follow-up only from a registered desktop main frame', async () => {
  const { ctx, second } = setup(true)
  const created = { id: 'follow-up' }
  const createFollowUp = vi.fn(() => created)
  ctx.provide('desks')
  ctx.set('desks', { handoffs: { createFollowUp } } as unknown as import('../src/main/plugins/desks').Desks)
  const create = handlers.get('perkos:tasks.createDeskHandoffFollowUp')!
  const args = ['project', 'task', 'request']
  await expect(create(makeWindow().event, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(create({ ...second.event, senderFrame: {} }, ...args)).rejects.toThrow(NOT_FROM_A_DEVICE)
  expect(createFollowUp).not.toHaveBeenCalled()
  await expect(create(second.event, ...args)).resolves.toEqual(created)
})

it('allows only a registered desktop main frame to read and export lending audit data', async () => {
  const trail = { receiptHashes: ['test-hash'] }
  const auditTrail = vi.fn(() => trail)
  const { second } = setup(true, { lending: { auditTrail }, configureLinkedInference: () => () => {} } as unknown as RemoteAccess)
  const read = handlers.get('perkos:remote.lendingAudit')!
  const exportAudit = handlers.get('perkos:remote.exportLendingAudit')!
  await expect(read(makeWindow().event, 'grant')).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(exportAudit({ ...second.event, senderFrame: {} }, 'grant')).rejects.toThrow(NOT_FROM_A_DEVICE)
  expect(auditTrail).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  await expect(read(second.event, 'grant')).resolves.toEqual(trail)
  await expect(exportAudit(second.event, 'grant')).resolves.toBe(false)
  expect(save).toHaveBeenCalledWith(second.window, expect.objectContaining({ title: 'Export audit trail' }))
})

it('asks for an exact linked inference reservation in a registered desktop', async () => {
  const configure = vi.fn<RemoteAccess['configureLinkedInference']>(() => () => {})
  const { first, second } = setup(true, { configureLinkedInference: configure } as unknown as RemoteAccess)
  const request = handlers.get('perkos:inference.requestLinkedDesk')!
  await expect(request(makeWindow().event, 'desk', 'builder', 'peer')).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(request({ ...second.event, senderFrame: {} }, 'desk', 'builder', 'peer')).rejects.toThrow(NOT_FROM_A_DEVICE)

  const confirm = configure.mock.calls[0]![1]
  const peer = { id: 'peer', name: 'Linked Mac', fingerprint: 'ABCD' }
  const binding = { projectId: 'desk', seatId: 'builder', agentId: 'agent', revision: 'a'.repeat(64) }
  const offer = { model: 'local-model', expiresAt: Date.now() + 60_000, requestsLeft: 8, maxBodyBytes: 32768, maxOutputTokens: 512 }
  const controller = new AbortController()
  message.mockResolvedValueOnce({ response: 1 })
  await expect(confirm(peer, binding, offer, controller.signal)).resolves.toBe(1)
  expect(message).toHaveBeenCalledExactlyOnceWith(first.window, expect.objectContaining({
    message: 'Reserve this model for a linked Desk?',
    detail: expect.stringContaining('Desk desk · Build seat builder · Agent agent'),
    buttons: ['Cancel', 'Reserve 1 request', 'Reserve 8 requests'],
    defaultId: 0, cancelId: 0, signal: controller.signal,
  }))
  expect(message).toHaveBeenCalledWith(first.window, expect.objectContaining({ detail: expect.stringContaining('Computer Linked Mac · ABCD') }))
  message.mockResolvedValueOnce({ response: 2 })
  await expect(confirm(peer, binding, offer, controller.signal)).resolves.toBe(8)
  message.mockResolvedValueOnce({ response: 0 })
  await expect(confirm(peer, binding, offer, controller.signal)).resolves.toBe(false)
  controller.abort()
  await expect(confirm(peer, binding, offer, controller.signal)).rejects.toThrow('aborted')
  expect(message).toHaveBeenCalledTimes(3)
})

it('passes the historical Review marker only from a registered desktop main frame', async () => {
  const ctx = new Context()
  ctx.provide('work')
  const assignAndStart = vi.fn(async () => undefined)
  ctx.set('work', { assignAndStart } as unknown as Context['work'])
  Object.assign(ctx, { projects: { task: () => ({ id: 'task' }), owns: () => true }, nodes: { list: () => [] } })
  const { second } = setup(true, undefined, ctx)
  const start = handlers.get('perkos:tasks.start')!

  await expect(start(second.event, 'task')).resolves.toBeUndefined()
  await expect(start(makeWindow().event, 'task', REGISTERED_WINDOW_START)).resolves.toBeUndefined()
  await expect(start({ ...second.event, senderFrame: {} }, 'task', { linkedDeskReview: true })).resolves.toBeUndefined()

  expect(assignAndStart.mock.calls).toEqual([
    ['task', { kind: 'person', linkedDeskReview: true }],
    ['task', { kind: 'person' }],
    ['task', { kind: 'person' }],
  ])
})

it('starts a selected linked inference task only from a registered desktop main frame', async () => {
  const ctx = new Context()
  ctx.provide('work')
  const detach = vi.fn()
  const bindLinkedInference = vi.fn(() => detach)
  const startWithLinkedInference = vi.fn(async () => undefined)
  ctx.set('work', { bindLinkedInference, startWithLinkedInference } as unknown as Context['work'])
  Object.assign(ctx, { projects: { project: () => undefined }, nodes: { list: () => [] } })
  const { second, disconnect } = setup(true, undefined, ctx)
  const start = handlers.get('perkos:inference.startLinkedDeskTask')!
  expect(bindLinkedInference).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ view: expect.any(Function) }))
  const selection = 'a'.repeat(64)
  await expect(start(makeWindow().event, 'desk', 'task', selection)).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(start({ ...second.event, senderFrame: {} }, 'desk', 'task', selection)).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(start(second.event, '', 'task', selection)).rejects.toThrow('Choose a Desk.')
  await expect(start(second.event, 'desk', { id: 'task' }, selection)).rejects.toThrow('Choose a task.')
  for (const invalid of [undefined, 'a'.repeat(63), 'g'.repeat(64)]) {
    await expect(start(second.event, 'desk', 'task', invalid)).rejects.toThrow('Select the task again for this reservation.')
  }
  expect(startWithLinkedInference).not.toHaveBeenCalled()
  await expect(start(second.event, 'desk', 'task', selection)).resolves.toMatchObject({ enabled: false, seats: [], providers: [] })
  expect(startWithLinkedInference).toHaveBeenCalledExactlyOnceWith('task', 'desk', selection)

  for (const scope of ['view', 'coordinate'] as const) {
    const api = createApi(ctx, { local: false, scope, pickFolder: async () => undefined, openExternal: async () => undefined })
    expect(api.handlers['inference.startLinkedDeskTask']).toBeUndefined()
    api.dispose()
  }
  disconnect()
  cleanup = async () => { await ctx.fiber.dispose() }
  expect(detach).toHaveBeenCalledOnce()
})

it('reports that linked task execution is unavailable when Work is absent', async () => {
  const { second } = setup(true)
  const start = handlers.get('perkos:inference.startLinkedDeskTask')!
  await expect(start(second.event, 'desk', 'task', 'a'.repeat(64))).rejects.toThrow('Task execution is unavailable.')
})

it('previews and applies Desk updates only from a registered desktop main frame', async () => {
  const { ctx, second } = setup(true)
  const project = { id: 'project' }
  const updateFromFile = vi.fn(() => ({ from: 1, to: 2 }))
  Object.assign(ctx, { projects: { project: () => project }, desks: { updateFromFile } })
  const send = handlers.get('perkos:desks.updateFromFile')!
  await expect(send(makeWindow().event, project.id, 'preview')).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(send({ ...second.event, senderFrame: {} }, project.id, 'preview', 1)).rejects.toThrow(NOT_FROM_A_DEVICE)
  expect(updateFromFile).not.toHaveBeenCalled()
  await expect(send(second.event, project.id, 'preview', 1)).resolves.toEqual({ from: 1, to: 2 })
})

it('reads local Desk activation only from a registered desktop main frame', async () => {
  const { ctx, second } = setup(true)
  const activationSummary = vi.fn(() => [])
  Object.assign(ctx, { desks: { activationSummary } })
  const read = handlers.get('perkos:desks.activationSummary')!
  await expect(read(makeWindow().event)).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(read({ ...second.event, senderFrame: {} })).rejects.toThrow(NOT_FROM_A_DEVICE)
  expect(activationSummary).not.toHaveBeenCalled()
  await expect(read(second.event)).resolves.toEqual([])
  expect(activationSummary).toHaveBeenCalledOnce()
})

it('opens the Desk file picker only in its registered desktop window and ignores caller paths', async () => {
  const { ctx, second } = setup(true)
  const importFile = vi.fn(async () => 'local-preview')
  Object.assign(ctx, { desks: { importFile } })
  const pick = handlers.get('perkos:desks.importFile')!
  await expect(pick(makeWindow().event)).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(pick(second.event)).resolves.toBeUndefined()
  expect(importFile).not.toHaveBeenCalled()
  open.mockResolvedValueOnce({ canceled: false, filePaths: ['/chosen.desk.json'] })
  await expect(pick(second.event, '/caller-supplied.json')).resolves.toBe('local-preview')
  expect(open).toHaveBeenLastCalledWith(second.window, expect.objectContaining({ title: 'Import a Desk' }))
  expect(importFile).toHaveBeenCalledExactlyOnceWith('/chosen.desk.json')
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
    const { second } = setup(true, undefined, ctx)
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

it('notifies registered windows when a linked inference reservation starts and is revoked', async () => {
  let provider: LocalInference | undefined
  const remote = {
    configureLinkedInference: (inference: LocalInference) => { provider = inference; return () => {} },
  } as unknown as RemoteAccess
  const { ctx, first, second } = setup(true, remote)
  await ctx.plugin(Runtimes)
  const slot = new AbortController()
  const route = async () => ({ id: 'fixture', label: 'Fixture', model: 'fixture', routeClass: 'local' as const,
    baseURL: 'http://127.0.0.1:12345/v1', apiKey: 'engine-key', contextWindow: 8192, maxTokens: 8192,
    reserveSlot: () => ({ apiKey: 'slot-key', signal: slot.signal, release: () => slot.abort() }) })
  ctx.effect(() => ctx.runtimes.add({
    id: 'builtin', status: async () => ({ id: 'builtin', label: 'Fixture', where: 'This computer', local: true,
      state: 'ready', detail: '', models: ['fixture'], defaultModel: 'fixture', actions: [] }),
    chat: async function* () {}, route, reservationRoute: route,
  }))
  const notify = (sender: typeof first.event.sender) => sender.send.mock.calls.filter(([channel]) => channel === LOCAL_INFERENCE_RESERVATION_CHANGED)
  const status = handlers.get('perkos:inference.status')!
  const connection = await handlers.get('perkos:inference.start')!(first.event)
  expect(notify(second.event.sender)).toEqual([])
  const fetchSlots = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 200 }))
  try {
    const selection = await provider!.linkedModel()
    const grant = await provider!.reserveForLink({ ...selection, expiresAt: Date.now() + 60_000,
      signal: new AbortController().signal, check() {}, ended() {} })
    expect(grant).not.toHaveProperty('key')
    expect(notify(first.event.sender)).toEqual([[LOCAL_INFERENCE_RESERVATION_CHANGED]])
    expect(notify(second.event.sender)).toEqual([[LOCAL_INFERENCE_RESERVATION_CHANGED]])
    const revoke = handlers.get('perkos:inference.revokeReservation')!
    await expect(revoke(makeWindow().event, grant.id)).rejects.toThrow(NOT_FROM_A_DEVICE)
    expect(slot.signal.aborted).toBe(false)
    expect(await revoke(second.event, grant.id)).toBe(true)
    expect(notify(second.event.sender)).toEqual([[LOCAL_INFERENCE_RESERVATION_CHANGED], [LOCAL_INFERENCE_RESERVATION_CHANGED]])
    expect(slot.signal.aborted).toBe(true)
    expect(await handlers.get('perkos:inference.reservation')!(second.event)).toBeNull()
    expect(await status(second.event)).toEqual(connection)
  } finally { fetchSlots.mockRestore() }
})
