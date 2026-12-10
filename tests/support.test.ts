import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import { Coordinator } from '../src/coordinator/client'
import { callTool } from '../src/coordinator/tools'
import { createApi } from '../src/main/api'
import { connectBridge } from '../src/main/bridge'
import type { Account } from '../src/main/core/account'
import { Bots } from '../src/main/core/bots'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { RemoteAccess } from '../src/main/remote'
import { PERKOS_API } from '../src/shared/perkos-addresses'
import { SUPPORT_TRIAGE_ACCEPTANCE, supportGuide, type SupportDraft } from '../src/shared/support'
import { readDesk } from '../src/shared/desks'
import supportTriage from '../docs/desks/support-triage.json'
import { freePort } from './free-port'
import { sharedData } from './shared-data'

type DesktopHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>

const desktopIpc = vi.hoisted(() => ({
  handlers: new Map<string, DesktopHandler>(),
  writeText: vi.fn<(text: string) => Promise<void>>(async () => {}),
}))
vi.mock('electron', () => ({
  app: { getAppPath: () => '/runtime' }, clipboard: { writeText: desktopIpc.writeText }, dialog: {}, shell: {},
  ipcMain: {
    handle: (channel: string, handler: DesktopHandler) => desktopIpc.handlers.set(channel, handler),
    removeHandler: (channel: string) => desktopIpc.handlers.delete(channel),
  },
}))

const reporter = 'ps_' + 'a'.repeat(32) + '_' + 'a'.repeat(43)
const worker = 'ps_' + 'b'.repeat(32) + '_' + 'b'.repeat(43)
const handoffId = 'aef38c9f-068e-425d-8730-6f406b36a813'
const draft: SupportDraft = {
  requestId: 'report-123', kind: 'bug', title: 'Private report title', description: 'Private details from the reporter.',
}
const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
let directory: string
let ctx: Context
let remote: RemoteAccess
let endpoint: string
let projectId: string
let central: Mock<(path: string, key: string, input: RequestInit) => Promise<Response>>
let linkFailed: boolean
let linked: boolean
const networkFetch = globalThis.fetch

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'runtime-support-'))
  ctx = new Context()
  await ctx.plugin(Orgs, { dataDir: directory })
  await ctx.plugin(Bots, { dataDir: directory })
  await sharedData(ctx, directory)
  await ctx.plugin(Projects, { dataDir: directory })
  projectId = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Support' }).id
  linkFailed = false
  linked = false
  central = vi.fn(async (path: string, key: string, input: RequestInit) => {
    const record = { id: 'report-id', title: draft.title, kind: draft.kind, status: 'Received', createdAt: 10 }
    const handoff = { projectId, title: 'Investigate blank panel', summary: 'Check the panel initialization.' }
    if (path === '/support/session') return Response.json({ role: key === worker ? 'worker' : 'reporter' })
    if ((key === reporter || key === 'runtime-session') && path === '/support/tickets') return Response.json(input.method === 'POST' ? record : [record])
    if (key === worker && path === '/support/handoffs') return Response.json([{ id: handoffId, ...handoff }])
    if (key === worker && path === '/support/handoffs/' + handoffId) {
      return Response.json({ ...handoff, ...(linked ? { taskId: handoffId } : {}) })
    }
    if (key === worker && path === '/support/handoffs/' + handoffId + '/link') {
      expect(JSON.parse(input.body as string)).toEqual({ projectId, taskId: handoffId })
      if (!linkFailed) {
        linkFailed = true
        return Response.json({}, { status: 503 })
      }
      linked = true
      return Response.json({ projectId, taskId: handoffId })
    }
    return Response.json({ error: { message: 'This key cannot perform this action.' } }, { status: 403 })
  })
  vi.stubGlobal('fetch', (url: string, options: RequestInit) => url.startsWith(PERKOS_API + '/')
    ? central(new URL(url).pathname, new Headers(options.headers).get('authorization')?.slice(7) ?? '', options)
    : networkFetch(url, options))
  const port = await freePort()
  endpoint = 'http://127.0.0.1:' + port
  remote = new RemoteAccess(ctx, { dataDir: directory, webRoot: directory, port })
  await remote.setReach('local')
  await remote.enable()
})

afterEach(async () => {
  await remote?.dispose()
  await ctx?.fiber.dispose()
  if (directory) rmSync(directory, { recursive: true, force: true })
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

async function rpc(key: string, method: string, params?: unknown) {
  const response = await networkFetch(endpoint + '/support/mcp', {
    method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return await response.json()
}

it('keeps existing browser and MCP invitations working', async () => {
  const desktop = createApi(ctx, { ...host, local: true, remote })
  const coord = new Coordinator()
  try {
    await expect(desktop.handlers['support.mine']!('bad-key')).rejects.toThrow()
    const app = await desktop.handlers['support.submit']!(draft, reporter)
    const browser = await networkFetch(endpoint + '/support/api', {
      method: 'POST', headers: { authorization: 'Bearer ' + reporter, 'content-type': 'application/json', origin: endpoint },
      body: JSON.stringify(draft),
    })
    expect(await browser.json()).toEqual(app)
    const list = await rpc(reporter, 'tools/list')
    expect(list.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['support_help', 'support_report', 'support_my_reports'])
    const mcp = await rpc(reporter, 'tools/call', { name: 'support_report', arguments: draft })
    expect(JSON.parse(mcp.result.content[0].text)).toEqual(app)
    expect(await callTool(coord, 'support_help', {})).toEqual(supportGuide)
    vi.stubEnv('PERKOS_SUPPORT_KEY', reporter)
    expect(await callTool(coord, 'support_my_reports', {})).toEqual([app])
    expect(central.mock.calls.filter(([path,, input]) => path === '/support/tickets' && input.method === 'POST')).toHaveLength(3)
    expect(desktop.handlers['support.inbox']).toBeUndefined()
    expect(desktop.handlers['support.invite']).toBeUndefined()
  } finally {
    coord.close()
    desktop.dispose()
  }
})

it('pairs from an invitation copied by the desktop and shares account reports without a Support key', async () => {
  let account: string | undefined = 'first-account'
  const headers = vi.fn(async method => ({ authorization: 'Bearer runtime-session', dpop: method + '-proof' }))
  ctx.provide('account')
  ctx.set('account', { supportAccount: () => account, supportHeaders: headers } as unknown as Account)
  const desktop = createApi(ctx, { ...host, local: true, remote })
  const window = { isDestroyed: () => false, webContents: { mainFrame: {}, send: vi.fn() } }
  const stopBridge = connectBridge(ctx, window as unknown as BrowserWindow, remote)
  const port = Number(new URL(endpoint).port)
  const coord = new Coordinator(port, join(directory, 'account-coordinator.json'))
  const view = new Coordinator(port, join(directory, 'view-coordinator.json'))
  vi.stubEnv('PERKOS_SUPPORT_KEY', '')
  try {
    desktopIpc.writeText.mockClear()
    const copy = desktopIpc.handlers.get('perkos:mcp.copyInvitation')!
    const desktopEvent = { sender: window.webContents, senderFrame: window.webContents.mainFrame } as unknown as IpcMainInvokeEvent
    await expect(copy({ ...desktopEvent, senderFrame: {} } as IpcMainInvokeEvent, 'codex', 'coordinate')).rejects.toThrow()
    await expect(copy(desktopEvent, 'invalid', 'coordinate')).rejects.toThrow('Choose an MCP client.')
    await expect(copy(desktopEvent, 'codex', 'work')).rejects.toThrow('Choose the project the agent may work on.')
    expect(desktopIpc.writeText).not.toHaveBeenCalled()
    desktopIpc.writeText.mockRejectedValueOnce(new Error('Could not write to the system clipboard.'))
    await expect(copy(desktopEvent, 'codex', 'coordinate')).rejects.toThrow('Could not write to the system clipboard.')
    desktopIpc.writeText.mockClear()
    await expect(copy(desktopEvent, 'codex', 'coordinate')).resolves.toBeUndefined()
    expect(desktopIpc.writeText).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('codex mcp add'))
    const prompt = desktopIpc.writeText.mock.lastCall![0]
    const code = /"code":"(agent-[A-Za-z0-9_-]{43})"/.exec(prompt)?.[1]
    expect(code).toBeDefined()
    await coord.pair(code!, 'Signed-in coordinator')
    await view.pair(remote.pairAgent('view').code, 'Viewer')
    const app = await desktop.handlers['support.submitWithSession']!(draft)
    expect(headers).toHaveBeenLastCalledWith('POST', 'first-account')
    expect(await callTool(coord, 'support_report', { ...draft })).toEqual(app)
    expect(await callTool(coord, 'support_my_reports', {})).toEqual([app])
    expect(headers).toHaveBeenLastCalledWith('GET', 'first-account')
    expect(new Headers(central.mock.lastCall?.[2].headers).get('dpop')).toBe('GET-proof')

    const previous = central.mock.calls.length
    await expect(callTool(view, 'support_my_reports', {})).rejects.toThrow()
    account = 'different-account'
    await expect(callTool(coord, 'support_my_reports', {})).rejects.toThrow('Pair this local coordinator again')
    account = undefined
    await expect(desktop.handlers['support.mineWithSession']!()).rejects.toThrow('Sign in to PerkOS')
    expect(central.mock.calls).toHaveLength(previous)
  } finally {
    coord.close()
    view.close()
    stopBridge()
    desktop.dispose()
  }
})

it('shows workers only approved summaries and links an idempotent task on the assigned board', async () => {
  const list = await rpc(worker, 'tools/list')
  expect(list.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['support_pending_tasks'])
  const pending = await rpc(worker, 'tools/call', { name: 'support_pending_tasks', arguments: {} })
  expect(JSON.parse(pending.result.content[0].text)).toEqual([{
    id: handoffId, projectId, title: 'Investigate blank panel', summary: 'Check the panel initialization.',
  }])
  const denied = await rpc(reporter, 'tools/call', { name: 'support_pending_tasks', arguments: {} })
  expect(denied.error.code).toBe(-32602)

  const look = createApi(ctx, { ...host, local: false, scope: 'view', deviceId: 'viewer' })
  const foreign = createApi(ctx, { ...host, local: false, scope: 'coordinate', deviceId: 'foreign', workProjectId: 'another-project' })
  const coordinator = createApi(ctx, { ...host, local: false, scope: 'coordinate', deviceId: 'worker', workProjectId: projectId })
  try {
    expect(() => look.handlers['support.createTask']!(handoffId, worker)).toThrow()
    await expect(foreign.handlers['support.createTask']!(handoffId, worker)).rejects.toThrow('another project')
    await expect(coordinator.handlers['support.createTask']!(handoffId, reporter)).rejects.toThrow()
    expect(ctx.projects.board(projectId)).toEqual([])
    await expect(coordinator.handlers['support.createTask']!(handoffId, worker)).rejects.toThrow()
    await expect(coordinator.handlers['support.createTask']!(handoffId, worker)).resolves.toMatchObject({ id: handoffId, projectId })
    await expect(coordinator.handlers['support.createTask']!(handoffId, worker)).resolves.toEqual({ id: handoffId, projectId })
    expect(ctx.projects.board(projectId)).toMatchObject([{
      id: handoffId, name: 'Investigate blank panel', prompt: 'Check the panel initialization.', status: 'Backlog',
    }])
    expect(JSON.stringify(ctx.projects.board(projectId))).not.toContain(draft.description)
  } finally {
    look.dispose()
    foreign.dispose()
    coordinator.dispose()
  }
})

it('gives the support desk triage criteria while keeping the handoff summary intact', async () => {
  const descriptor = readDesk(supportTriage)
  ctx.projects.setDesk(projectId, { id: descriptor.id, version: descriptor.version, name: descriptor.name, descriptor }, [])
  const coordinator = createApi(ctx, { ...host, local: false, scope: 'coordinate', deviceId: 'worker', workProjectId: projectId })
  try {
    await expect(coordinator.handlers['support.createTask']!(handoffId, worker)).rejects.toThrow()
    await expect(coordinator.handlers['support.createTask']!(handoffId, worker)).resolves.toMatchObject({ id: handoffId, projectId })
    expect(ctx.projects.board(projectId)).toMatchObject([{
      name: 'Investigate blank panel', prompt: 'Check the panel initialization.', acceptance: SUPPORT_TRIAGE_ACCEPTANCE, status: 'Backlog',
    }])
    expect(JSON.stringify(ctx.projects.board(projectId))).not.toContain(draft.description)
  } finally { coordinator.dispose() }
})
