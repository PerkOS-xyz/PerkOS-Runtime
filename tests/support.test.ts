import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Coordinator } from '../src/coordinator/client'
import { callTool } from '../src/coordinator/tools'
import { supportGuide } from '../src/shared/support'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { RemoteAccess } from '../src/main/remote'
import type { SupportDraft, SupportReceipt, SupportReport } from '../src/shared/support'
import { freePort } from './free-port'
import { sharedData } from './shared-data'

let directory: string
let ctx: Context
let remote: RemoteAccess
let endpoint: string
let desktop: ReturnType<typeof createApi>

const localHost = { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }
const draft: SupportDraft = {
  requestId: 'retry-id-123', kind: 'bug', title: 'Blank dialog', description: 'Opening the task shows a blank dialog.',
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'runtime-support-'))
  ctx = new Context()
  await ctx.plugin(Orgs, { dataDir: directory })
  await ctx.plugin(Bots, { dataDir: directory })
  await sharedData(ctx, directory)
  await ctx.plugin(Projects, { dataDir: directory })
  const port = await freePort()
  endpoint = `http://127.0.0.1:${port}`
  remote = new RemoteAccess(ctx, { dataDir: directory, webRoot: directory, port })
  await remote.setReach('local')
  await remote.enable()
  desktop = createApi(ctx, { ...localHost, remote })
})

afterEach(async () => {
  desktop?.dispose()
  await remote?.dispose()
  await ctx?.fiber.dispose()
  if (directory) rmSync(directory, { recursive: true, force: true })
})

function invite(name: string): { token: string; id: string } {
  return desktop.handlers['support.invite']!(name) as { token: string; id: string }
}

function request(path: string, token: string, body?: unknown, extra?: Record<string, string>) {
  return fetch(endpoint + path, {
    ...body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) },
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...extra },
  })
}

function rpc(token: string, method: string, params?: unknown) {
  return request('/support/mcp', token, { jsonrpc: '2.0', id: 1, method, params }, {
    accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25',
  })
}

it('puts app, browser and MCP submissions in the same inbox and creates one linked backlog task', async () => {
  const { token } = invite('Independent tester')
  const app = desktop.handlers['support.submit']!(draft) as SupportReceipt
  const browserResponse = await request('/support/api', token, draft, { origin: endpoint })
  expect(browserResponse.status).toBe(200)
  const web = await browserResponse.json() as SupportReceipt
  const handshake = await (await rpc(token, 'initialize', { protocolVersion: '2025-11-25' })).json()
  expect(handshake).toMatchObject({ result: { protocolVersion: '2025-11-25', serverInfo: { name: 'perkos-support' } } })
  const catalog = await (await rpc(token, 'tools/list')).json()
  expect(catalog.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['support_help', 'support_report', 'support_my_reports'])
  const guide = (await (await rpc(token, 'tools/call', { name: 'support_help', arguments: {} })).json()).result
  expect(JSON.parse(guide.content[0].text)).toEqual(supportGuide)
  const repeat = (await (await rpc(token, 'tools/call', { name: 'support_report', arguments: draft })).json()).result
  expect(JSON.parse(repeat.content[0].text)).toEqual(web)
  const agent = (await (await rpc(token, 'tools/call', { name: 'support_report', arguments: {
    ...draft, requestId: 'from-agent-1', kind: 'improvement', title: 'Show more context',
  } })).json()).result
  const mcp = JSON.parse(agent.content[0].text) as SupportReceipt
  expect(new Set([app.id, web.id, mcp.id]).size).toBe(3)
  const reports = desktop.handlers['support.inbox']!() as SupportReport[]
  expect(reports.map(report => report.channel).sort()).toEqual(['app', 'mcp', 'web'])
  expect(reports.find(report => report.id === web.id)).toMatchObject({ reporter: 'Independent tester', description: draft.description })

  const project = ctx.projects.create({ orgId: ctx.orgs.list()[0]!.id, name: 'Runtime changes' })
  expect(ctx.projects.board(project.id)).toHaveLength(0)
  const convert = desktop.handlers['support.convert']!
  const converted = convert(web.id, project.id, 'Check the dialog', 'Check why the dialog opens blank.') as SupportReport
  expect(converted).toMatchObject({ task: { id: web.id }, projectId: project.id, status: 'Accepted' })
  expect(convert(web.id, project.id, 'Check the dialog', 'Retry after response was lost.')).toEqual(converted)
  expect(ctx.projects.board(project.id)).toMatchObject([{ id: web.id, status: 'Backlog', prompt: expect.stringContaining('Check why the dialog opens blank.') }])
  ctx.projects.updateTask(web.id, { status: 'Done' })

  const own = await (await request('/support/api', token)).json()
  expect(own).toEqual(expect.arrayContaining([expect.objectContaining({ id: web.id, status: 'Resolved' }), mcp]))
  expect(own).toHaveLength(2)
  expect(own.find((row: SupportReceipt) => row.id === web.id)).not.toHaveProperty('task')
})

it('keeps credentials scoped and separates reporters, even for matching request IDs', async () => {
  const first = invite('First reporter')
  const second = invite('Second reporter')
  expect((await request('/support/api', '', draft)).status).toBe(401)
  expect((await request('/support/api', first.token, draft, { origin: 'https://elsewhere.example' })).status).toBe(403)
  expect((await request('/support/api', first.token, { ...draft, title: 'token=abc' })).status).toBe(400)
  expect((await request('/support/api', first.token, { ...draft, description: 'x'.repeat(35_000) })).status).toBe(413)
  const a = await (await request('/support/api', first.token, draft)).json()
  const b = await (await request('/support/api', second.token, draft)).json()
  expect(a.id).not.toBe(b.id)
  expect(await (await request('/support/api', second.token)).json()).toEqual([b])
  expect((await request('/support/api', second.token, { ...draft, title: 'Different' })).status).toBe(400)
  const denied = await (await rpc(first.token, 'tools/call', { name: 'task_create', arguments: {} })).json()
  expect(denied).toMatchObject({ error: { code: -32602 } })
  expect((await request('/ticket', first.token, {})).status).toBe(401)
  const paired = createApi(ctx, { ...localHost, local: false, scope: 'act' })
  try {
    expect(() => paired.handlers['support.inbox']!()).toThrow()
    expect(() => paired.handlers['support.invite']!('Unsanctioned')).toThrow()
  } finally { paired.dispose() }
  expect(ctx.db.database.prepare('SELECT token_hash FROM support_reporters WHERE id = ?').get(first.id))
    .toMatchObject({ token_hash: expect.stringMatching(/^[a-f0-9]{64}$/) })
  desktop.handlers['support.revoke']!(first.id)
  expect((await rpc(first.token, 'tools/list')).status).toBe(401)
  expect((await request('/support/api', second.token)).status).toBe(200)
})


it('supports existing paired coordinators and browser reporters without exposing the team inbox', async () => {
  const port = Number(new URL(endpoint).port)
  const coordinator = new Coordinator(port, join(directory, 'reporting-coordinator.json'))
  const legacyCode = remote.pair().pairing!.code
  const legacy = await (await request('/pair', '', { code: legacyCode, name: 'Existing coordinator' })).json()
  remote.setScope(legacy.deviceId, 'coordinate')
  writeFileSync(join(directory, 'reporting-coordinator.json'), JSON.stringify({ token: legacy.token }))
  const browser = new Coordinator(port, join(directory, 'paired-browser.json'))
  const browserCode = remote.pair().pairing!.code
  const pairedBrowser = await (await request('/pair', '', { code: browserCode, name: 'Existing browser' })).json()
  writeFileSync(join(directory, 'paired-browser.json'), JSON.stringify({ token: pairedBrowser.token }))
  try {
    expect(await callTool(coordinator, 'support_help', {})).toEqual(supportGuide)
    const agentReport = await callTool(coordinator, 'support_report', { ...draft }) as SupportReceipt
    const browserReport = await browser.call<SupportReceipt>('support.submit', [draft])
    expect(agentReport.id).not.toBe(browserReport.id)
    expect(await callTool(coordinator, 'support_my_reports', {})).toEqual([agentReport])
    expect(await browser.call('support.mine')).toEqual([browserReport])
    expect(desktop.handlers['support.inbox']!()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: agentReport.id, channel: 'mcp', reporter: 'Existing coordinator' }),
      expect.objectContaining({ id: browserReport.id, channel: 'web', reporter: 'Existing browser' }),
    ]))
    for (const client of [coordinator, browser]) {
      await expect(client.call('support.inbox')).rejects.toThrow()
      await expect(client.call('support.invite', ['Unauthorized'])).rejects.toThrow()
      await expect(client.call('support.convert', [agentReport.id, 'project', 'Title', 'Brief'])).rejects.toThrow()
    }
  } finally {
    coordinator.close()
    browser.close()
  }
})
