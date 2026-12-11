import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import type { BrowserWindow } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { createApi, NOT_FROM_A_DEVICE } from '../src/main/api'
import { AppWindows } from '../src/main/app-windows'
import { connectBridge, EVENT_CHANNEL } from '../src/main/bridge'
import { Secrets } from '../src/main/core/secrets'
import { writeJson } from '../src/main/core/store'
import { forwardEvents } from '../src/main/events'
import { BOARD_VERSION, type BoardDelta } from '../src/shared/board-events'

import { buildApi } from '../src/shared/client'
import { readDesk } from '../src/shared/desks'

type Sender = { sender: unknown; senderFrame?: unknown }
const { handlers, save, open, message } = vi.hoisted(() => ({
  handlers: new Map<string, (event: Sender, ...args: unknown[]) => Promise<unknown>>(),
  save: vi.fn(async (): Promise<{ canceled: boolean; filePath?: string }> => ({ canceled: true })),
  open: vi.fn(async (): Promise<{ canceled: boolean; filePaths: string[] }> => ({ canceled: true, filePaths: [] })),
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
  const sender = { send: vi.fn(), mainFrame: {} }
  const window = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false })
  return { window: window as unknown as BrowserWindow, event: { sender, senderFrame: sender.mainFrame } }
}

let cleanup: () => Promise<void>
function setup(registered: boolean) {
  const ctx = new Context()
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
