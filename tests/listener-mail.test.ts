import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import type { ListenerMailMessage, ListenerMailProvider } from '../src/main/core/listener-mail'
import { Listeners } from '../src/main/core/listeners'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { buildApi } from '../src/shared/client'
import type { ListenerDraft, ListenerMailInbox } from '../src/shared/contract'
import { LISTENER_MAIL_UNAVAILABLE } from '../src/shared/listeners'
import { sharedData } from './shared-data'

const receivedAt = Date.parse('2026-11-24T12:00:00Z')
const inbox = (inboxId: string): ListenerMailInbox => ({ providerId: 'fixture', accountId: 'account-' + inboxId, inboxId })
const mail = (id: string) => ({ id, sender: 'orders@example.com', subject: 'Order ready', receivedAt })

let dataDir: string
let ctx: Context
let projectId: string
let agentId: string
let boxes: Map<string, ListenerMailMessage[]>
let revoked: Set<string>
let redirect: string | undefined
let beforeReadReturns: () => void

const read = vi.fn(async (inboxId: string, cursor: string, limit: number) => {
  const messages = boxes.get(inboxId)!
  const offset = Number(cursor.slice(inboxId.length + 1))
  if (cursor !== inboxId + ':' + offset || !Number.isInteger(offset)) throw new Error('Cross-inbox cursor')
  const page = messages.slice(offset, offset + limit)
  beforeReadReturns()
  return { messages: page, cursor: inboxId + ':' + (offset + page.length) }
})
const provider: ListenerMailProvider = {
  version: 1,
  async resolve(id) { return boxes.has(id) ? inbox(id) : undefined },
  async open(binding) {
    const id = binding.inboxId
    if (revoked.has(id) || binding.accountId !== inbox(id).accountId) throw new Error('private provider error')
    return {
      inbox: inbox(redirect ?? id),
      current: () => !revoked.has(id),
      checkpoint: async () => id + ':' + boxes.get(id)!.length,
      read: (cursor, limit) => read(id, cursor, limit),
    }
  },
}

async function start(mailProvider?: ListenerMailProvider) {
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Listeners, mailProvider ? { mailProvider } : {})
}

function api() {
  const { handlers } = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
  return buildApi(async <T>(name: string, ...args: unknown[]) => await handlers[name]!(...args) as T, () => () => {}).listeners
}

function draft(inboxId = 'orders', rule = 'subject is "Order ready"'): ListenerDraft {
  return {
    name: 'Orders', source: { kind: 'email', inboxId }, rule,
    action: { kind: 'board-task', agentId, prompt: 'Review the order.' },
  }
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-listener-mail-'))
  boxes = new Map([['orders', []], ['returns', []]])
  revoked = new Set()
  redirect = undefined
  beforeReadReturns = () => {}
  read.mockClear()
  await start(provider)
  projectId = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Operations' }).id
  agentId = ctx.bots.create({ name: 'Builder', role: 'developer', runtime: 'free', model: '', instructions: '' }).id
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(dataDir, { recursive: true, force: true })
})

it('requires a configured provider and credential before saving a paused inbox listener', async () => {
  await ctx.fiber.dispose()
  await start()
  await expect(api().save(projectId, draft())).rejects.toThrow(LISTENER_MAIL_UNAVAILABLE)
  expect(await api().list(projectId)).toEqual([])
  expect(read).not.toHaveBeenCalled()
})

it('skips initial backlog and messages received while paused', async () => {
  const client = api()
  const { id, enabled, source } = await client.save(projectId, draft())
  expect(enabled).toBe(false)
  expect(source).toEqual({ kind: 'email', inbox: inbox('orders') })
  boxes.get('orders')!.push(mail('backlog'))
  await client.pause(projectId, id, false)
  await ctx.listeners.pollMail()
  expect(await client.log(projectId, id)).toEqual([])
  await client.pause(projectId, id, true)
  boxes.get('orders')!.push(mail('during-pause'))
  await ctx.listeners.pollMail()
  expect(read).toHaveBeenCalledTimes(1)
  await client.pause(projectId, id, false)
  boxes.get('orders')!.push(mail('new'))
  await ctx.listeners.pollMail()
  ctx.listeners.dispatch()
  expect(read.mock.calls.map(([, cursor]) => cursor)).toEqual(['orders:1', 'orders:2'])
  expect((await client.log(projectId, id)).map(run => run.outcome.status)).toEqual(['handed-off'])
  expect(ctx.projects.board(projectId)).toHaveLength(1)
})

it('resumes from the durable cursor after restart and deduplicates a repeated provider ID', async () => {
  const { id } = await api().save(projectId, draft())
  await api().pause(projectId, id, false)
  boxes.get('orders')!.push(mail('first'))
  await ctx.listeners.pollMail()
  expect((await api().log(projectId, id))[0]?.outcome.status).toBe('queued')
  await ctx.fiber.dispose()
  await start(provider)
  boxes.get('orders')!.push(mail('first'), mail('second'))
  await ctx.listeners.pollMail()
  ctx.listeners.dispatch()
  expect(read.mock.calls.map(([, cursor]) => cursor)).toEqual(['orders:0', 'orders:1'])
  expect((await api().log(projectId, id)).map(run => run.outcome.status)).toEqual(['handed-off', 'handed-off'])
  expect(ctx.projects.board(projectId)).toHaveLength(2)
  expect(await api().list(projectId)).toEqual([expect.objectContaining({ id, source: { kind: 'email', inbox: inbox('orders') } })])
  expect(JSON.stringify(await api().list(projectId))).not.toContain('orders:3')
})

it('rolls back receipts when the checkpoint write fails and retries from the same cursor', async () => {
  const { id } = await api().save(projectId, draft())
  await api().pause(projectId, id, false)
  boxes.get('orders')!.push(mail('first'), mail('second'))
  ctx.db.database.exec(`CREATE TEMP TRIGGER fail_mail_checkpoint BEFORE UPDATE OF draft ON listeners
    BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`)
  await ctx.listeners.pollMail()
  expect(await api().log(projectId, id)).toEqual([])
  ctx.db.database.exec('DROP TRIGGER fail_mail_checkpoint')
  await ctx.listeners.pollMail()
  await ctx.listeners.pollMail()
  expect(read.mock.calls.map(([, cursor]) => cursor)).toEqual(['orders:0', 'orders:0', 'orders:2'])
  expect(await api().log(projectId, id)).toHaveLength(2)
})

it('discards an in-flight page after credential revocation and refuses resume while revoked', async () => {
  const { id } = await api().save(projectId, draft())
  await api().pause(projectId, id, false)
  boxes.get('orders')!.push(mail('new'))
  beforeReadReturns = () => { revoked.add('orders') }
  await ctx.listeners.pollMail()
  await ctx.listeners.pollMail()
  expect(await api().log(projectId, id)).toEqual([])
  expect(read).toHaveBeenCalledTimes(1)
  revoked.clear()
  beforeReadReturns = () => {}
  await ctx.listeners.pollMail()
  expect(read.mock.calls.map(([, cursor]) => cursor)).toEqual(['orders:0', 'orders:0'])
  expect(await api().log(projectId, id)).toHaveLength(1)
  await api().pause(projectId, id, true)
  revoked.add('orders')
  await expect(api().pause(projectId, id, false)).rejects.toThrow(LISTENER_MAIL_UNAVAILABLE)
  expect((await api().list(projectId))[0]?.enabled).toBe(false)
})

it('isolates inbox bindings, cursors and stable message IDs', async () => {
  const orders = await api().save(projectId, draft())
  redirect = 'orders'
  await expect(api().save(projectId, draft('returns'))).rejects.toThrow(LISTENER_MAIL_UNAVAILABLE)
  redirect = undefined
  const returns = await api().save(projectId, draft('returns'))
  await expect(api().save(projectId, { ...draft('returns'), id: orders.id })).rejects.toThrow('change its inbox')
  boxes.get('orders')!.push(mail('backlog'))
  await api().pause(projectId, orders.id, false)
  await api().pause(projectId, returns.id, false)
  boxes.get('orders')!.push(mail('same'))
  boxes.get('returns')!.push(mail('same'))
  await ctx.listeners.pollMail()
  expect(read.mock.calls.map(([id, cursor]) => [id, cursor])).toEqual(
    expect.arrayContaining([['orders', 'orders:1'], ['returns', 'returns:0']]),
  )
  ctx.listeners.dispatch()
  expect((await api().log(projectId, orders.id))[0]?.outcome.status).toBe('handed-off')
  expect((await api().log(projectId, returns.id))[0]?.outcome.status).toBe('handed-off')
})

it('projects metadata without accessing attachments or granting trust to the From address', async () => {
  const { id } = await api().save(projectId, draft('orders', 'verifiedsender is "orders@example.com"'))
  await api().pause(projectId, id, false)
  const attachment = vi.fn(() => { throw new Error('Attachment accessed') })
  const unverified = { ...mail('unverified'), get attachments() { return attachment() } }
  const verified = { ...mail('verified'), verifiedSender: 'orders@example.com', get attachments() { return attachment() } }
  boxes.get('orders')!.push(unverified, verified)
  await ctx.listeners.pollMail()
  const receipts = ctx.db.database.prepare('SELECT fields FROM listener_runs ORDER BY rowid').all() as { fields: string }[]
  expect(receipts.map(row => JSON.parse(row.fields))).toEqual([
    { sender: 'orders@example.com', subject: 'Order ready', received: '2026-11-24T12:00:00.000Z' },
    { sender: 'orders@example.com', verifiedsender: 'orders@example.com', subject: 'Order ready', received: '2026-11-24T12:00:00.000Z' },
  ])
  ctx.listeners.dispatch()
  expect((await api().log(projectId, id)).map(run => run.outcome.status)).toEqual(['handed-off', 'no-match'])
  expect(attachment).not.toHaveBeenCalled()
})

it('dry runs synthetic metadata without using credentials or advancing the cursor', async () => {
  const client = api()
  const { id } = await client.save(projectId, draft())
  await client.pause(projectId, id, false)
  revoked.add('orders')
  expect(await client.test(projectId, id, { subject: 'Order ready', attachments: ['ignored'] })).toMatchObject({
    run: { outcome: { status: 'test-match' } }, preview: { prompt: 'Review the order.' },
  })
  expect(read).not.toHaveBeenCalled()
  expect(ctx.projects.board(projectId)).toEqual([])
  revoked.clear()
  boxes.get('orders')!.push(mail('new'))
  await ctx.listeners.pollMail()
  expect(read.mock.calls.map(([, cursor]) => cursor)).toEqual(['orders:0'])
  expect((await client.log(projectId, id)).map(run => run.outcome.status)).toEqual(['queued', 'test-match'])
})
