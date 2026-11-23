import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { LISTENER_LIMITS } from '../src/main/core/listener-store'
import { ListenerWebhook } from '../src/main/core/listener-webhook'
import { Listeners } from '../src/main/core/listeners'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Secrets, type SecretBox } from '../src/main/core/secrets'
import type { ListenerWebhookKey } from '../src/shared/contract'
import { sharedData } from './shared-data'

const now = 1_800_000_000_000
const body = '{ "event": "réady", "private": "ignored" }\n'
const box: SecretBox = {
  available: async () => true,
  encrypt: async value => Buffer.from(value).reverse(),
  decrypt: async value => value.reverse().toString(),
}
let dataDir: string
let ctx: Context
let projectId: string
let id: string
let credential: ListenerWebhookKey

async function start() {
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Secrets, { dataDir, box })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Listeners, { now: () => now })
  await ctx.plugin(ListenerWebhook, { dataDir, now: () => now, timeoutMs: 500 })
  await ctx.listenerWebhook.ready
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-listener-webhook-'))
  await start()
  projectId = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Operations' }).id
  const { id: agentId } = ctx.bots.create({ name: 'Builder', role: 'developer', runtime: 'free', model: '', instructions: '' })
  id = ctx.listeners.save(projectId, {
    name: 'Report', source: { kind: 'local-webhook' }, rule: 'event is "réady"',
    action: { kind: 'board-task', agentId, prompt: 'Check the report.' },
  }).id
  ctx.listeners.pause(projectId, id, false)
  credential = await ctx.listenerWebhook.rotateKey(projectId, id)
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(dataDir, { recursive: true, force: true })
})

function sign(deliveryId: string, content: string, key = credential.key, timestamp = String(now / 1000)) {
  return {
    'x-perkos-timestamp': timestamp,
    'x-perkos-delivery': deliveryId,
    'x-perkos-signature': 'sha256=' + createHmac('sha256', key).update(timestamp + '\n' + deliveryId + '\n' + content).digest('hex'),
  }
}

function post(headers: Record<string, string>, content = body, url = credential.url, stall = false) {
  return new Promise<{ status: number | undefined; retryAfter: string | undefined }>((resolve, reject) => {
    const req = request(url, { method: 'POST', headers, agent: false }, res => {
      res.on('error', reject)
      res.resume()
      res.on('end', () => resolve({ status: res.statusCode, retryAfter: res.headers['retry-after'] }))
    })
    req.on('error', reject)
    if (stall) req.write(content)
    else req.end(content)
  })
}

it('accepts signed original bytes, durably deduplicates retries and dispatches once', async () => {
  expect(new URL(credential.url).hostname).toBe('127.0.0.1')
  expect(await post(sign('one', body))).toMatchObject({ status: 202 })
  expect(await post(sign('one', body))).toMatchObject({ status: 200 })
  expect(ctx.listeners.log(projectId, id)).toMatchObject([{ outcome: { status: 'queued' } }])
  ctx.listeners.dispatch()
  await ctx.fiber.dispose()
  await start()
  expect(ctx.listenerWebhook.endpoint(projectId, id)).toEqual({ url: credential.url, keyIssued: true })
  expect(await post(sign('one', body))).toMatchObject({ status: 200 })
  expect(ctx.listeners.log(projectId, id)).toMatchObject([{ outcome: { status: 'handed-off' } }])
})

it('rejects unsigned or modified envelopes and stale, future or malformed timestamps', async () => {
  expect(await post({})).toMatchObject({ status: 401 })
  expect(await post(sign('one', '{}'))).toMatchObject({ status: 401 })
  expect(await post({ ...sign('one', body), 'x-perkos-delivery': 'two' })).toMatchObject({ status: 401 })
  expect(await post({ ...sign('one', body), 'x-perkos-timestamp': '1800000001' })).toMatchObject({ status: 401 })
  for (const timestamp of ['1799999699', '1800000301', '1e9']) {
    expect(await post(sign('one', body, credential.key, timestamp))).toMatchObject({ status: 401 })
  }
  expect(await post(sign('one', '{'), '{')).toMatchObject({ status: 400 })
  expect(ctx.listeners.log(projectId, id)).toEqual([])
})

it('rejects the old key after rotation and keeps the same address', async () => {
  const next = await ctx.listenerWebhook.rotateKey(projectId, id)
  expect(next.url).toBe(credential.url)
  expect(next.key).not.toBe(credential.key)
  expect(await post(sign('one', body))).toMatchObject({ status: 401 })
  expect(await post(sign('one', body, next.key))).toMatchObject({ status: 202 })
})

it('caps declared and streamed sizes and times out a stalled body without reserving its delivery ID', async () => {
  const big = 'x'.repeat(64 * 1024 + 1)
  expect(await post({ ...sign('one', body), 'Content-Length': String(big.length) }, body)).toMatchObject({ status: 413 })
  expect(await post({ ...sign('one', big), 'Transfer-Encoding': 'chunked' }, big)).toMatchObject({ status: 413 })
  expect(await post({ ...sign('one', body), 'Content-Length': String(Buffer.byteLength(body)) }, '{', credential.url, true))
    .toMatchObject({ status: 408 })
  expect(ctx.listeners.log(projectId, id)).toEqual([])
  expect(await post(sign('one', body))).toMatchObject({ status: 202 })
})

it('gives retryable backpressure for new deliveries while acknowledging duplicates', async () => {
  for (let i = 0; i < LISTENER_LIMITS.pendingPerListener; i++) {
    expect(await post(sign('delivery-' + i, body))).toMatchObject({ status: 202 })
  }
  expect(await post(sign('delivery-0', body))).toMatchObject({ status: 200 })
  const retry = sign('retry', body)
  expect(await post(retry)).toEqual({ status: 503, retryAfter: '1' })
  ctx.listeners.dispatch()
  expect(await post(retry)).toMatchObject({ status: 202 })
})

it.each(['listener', 'project'])('revokes the signing key on %s deletion', async (target) => {
  expect(storedWebhookKeys()).toHaveLength(1)
  if (target === 'listener') ctx.listeners.remove(projectId, id)
  else ctx.projects.remove(projectId)
  expect(storedWebhookKeys()).toEqual([])
  expect(await post(sign('one', body))).toMatchObject({ status: 401 })
})

function storedWebhookKeys(): string[] {
  return Object.keys(JSON.parse(readFileSync(join(dataDir, 'secrets.json'), 'utf8')))
    .filter(ref => ref.startsWith('listener-webhook/'))
}

it('revokes a key whose encryption finishes after the project is deleted', async () => {
  let finishEncryption!: (sealed: Buffer) => void
  const encryption = new Promise<Buffer>(resolve => { finishEncryption = resolve })
  let markStarted!: () => void
  const started = new Promise<void>(resolve => { markStarted = resolve })
  const spy = vi.spyOn(box, 'encrypt').mockImplementationOnce(() => {
    markStarted()
    return encryption
  })
  try {
    const issuing = ctx.listenerWebhook.rotateKey(projectId, id)
    const rejected = expect(issuing).rejects.toThrow('Listener not found')
    await started
    ctx.projects.remove(projectId)
    finishEncryption(Buffer.from('sealed test key'))
    await rejected
    expect(storedWebhookKeys()).toEqual([])
  } finally {
    spy.mockRestore()
  }
})

it('closes live connections and releases the port on disposal', async () => {
  const url = new URL(credential.url)
  const socket = connect(Number(url.port), url.hostname)
  await once(socket, 'connect')
  const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
  let socketError: NodeJS.ErrnoException | undefined
  socket.on('error', error => { socketError = error })
  await ctx.fiber.dispose()
  await closed
  if (socketError) expect(socketError.code).toBe('ECONNRESET')
  await expect(post(sign('one', body))).rejects.toMatchObject({ code: 'ECONNREFUSED' })
})
