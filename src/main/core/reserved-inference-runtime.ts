import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { LOCAL_INFERENCE_RESERVATION } from '../../shared/contract'
import { inferenceInput } from '../inference-input'
import { observeChatCompletion } from '../inference-tokens'
import { field } from './json'
import type { BotRuntime, EngineRoute } from './runtime'

interface Config {
  /** A loopback listener supplied by the host, such as an already authenticated device forward. */
  origin: string
  model: string
  credential: string
  signal?: AbortSignal
  observeCompletion?: boolean
}

interface CompletionCounts {
  stop: number
  length: number
  toolCalls: number
  unknown: number
}

const host = '127.0.0.1'
const path = '/v1/chat/completions'
const { maxOutputTokens, maxBodyBytes, requestTimeoutMs } = LOCAL_INFERENCE_RESERVATION
const keyPattern = /^[A-Za-z0-9_-]{43}$/

function loopback(origin: string): string {
  if (!URL.canParse(origin)) throw new Error('Use the loopback origin supplied by the host.')
  const url = new URL(origin)
  if (url.origin !== origin || url.protocol !== 'http:' || url.hostname !== host || !url.port) {
    throw new Error('Use the exact loopback origin supplied by the host for this reservation.')
  }
  return url.origin
}

class BodyTooLarge extends Error {}

async function readBytes(stream: AsyncIterable<Uint8Array>, limit: number): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  let bytes = 0
  for await (const chunk of stream) {
    bytes += chunk.length
    if (bytes > limit) throw new BodyTooLarge()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, bytes)
}

async function readWindow(origin: string, model: string, credential: string, stop: AbortSignal): Promise<number> {
  const response = await fetch(origin + '/v1/models', {
    headers: { authorization: `Bearer ${credential}` }, redirect: 'error',
    signal: AbortSignal.any([stop, AbortSignal.timeout(2000)]),
  })
  if (!response.ok || response.body === null) {
    await response.body?.cancel()
    throw new Error('The reserved inference credential is unavailable.')
  }
  let body: unknown
  try { body = JSON.parse((await readBytes(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), 8192)).toString('utf8')) }
  catch { throw new Error('The reserved model returned invalid metadata.') }
  const data = field(body, 'data')
  const entry = Array.isArray(data) && data.length === 1 ? data[0] : undefined
  const limits = field(entry, 'perkos_reservation')
  const context = field(limits, 'contextWindow')
  if (field(body, 'object') !== 'list' || field(entry, 'object') !== 'model' || field(entry, 'id') !== model ||
    field(limits, 'maxOutputTokens') !== maxOutputTokens ||
    field(limits, 'maxBodyBytes') !== maxBodyBytes || typeof context !== 'number' || !Number.isSafeInteger(context) || context <= maxOutputTokens) {
    throw new Error('The reserved model or its confirmed limits did not match.')
  }
  return context
}

function reject(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' })
  response.end(JSON.stringify({ error: { message } }))
}

/** Use an operator-provisioned reservation without registering it as a general provider. */
export async function openReservedInferenceRuntime(config: Config): Promise<{
  runtime: BotRuntime
  completionCounts(): CompletionCounts | undefined
  close(): void
}> {
  const origin = loopback(config.origin)
  const { model, credential } = config
  if (!model.trim() || !keyPattern.test(credential)) throw new Error('Use the reservation’s model and current credential.')
  const stop = new AbortController()
  const lifetime = AbortSignal.any([stop.signal, AbortSignal.timeout(LOCAL_INFERENCE_RESERVATION.durationMs),
    ...(config.signal === undefined ? [] : [config.signal])])
  const contextWindow = await readWindow(origin, model, credential, lifetime)
  const relayKey = randomBytes(32).toString('base64url')
  const routeId = `reserved-inference-${randomUUID()}`
  const totals: CompletionCounts | undefined = config.observeCompletion ? { stop: 0, length: 0, toolCalls: 0, unknown: 0 } : undefined

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, (request, response) => {
    const address = server.address()
    const key = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1]
    if (!address || typeof address === 'string' || request.headers.host !== `${host}:${address.port}` ||
      (request.headers.origin !== undefined && request.headers.origin !== `http://${host}:${address.port}`) ||
      key === undefined || !timingSafeEqual(Buffer.from(key), Buffer.from(relayKey))) {
      return reject(response, 401, 'The reserved inference relay requires its current credential.')
    }
    if (request.method !== 'POST' || request.url !== path) return reject(response, 404, 'Unknown reserved inference route.')
    if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return reject(response, 415, 'Use application/json.')
    }
    void forward(request, response)
  })

  async function forward(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (Number(request.headers['content-length']) > maxBodyBytes) return reject(response, 413, 'The turn exceeds the reservation’s byte limit.')
    const disconnected = new AbortController()
    response.once('close', () => disconnected.abort())
    const signal = AbortSignal.any([lifetime, disconnected.signal, AbortSignal.timeout(requestTimeoutMs)])
    let body: Buffer
    try {
      body = await readBytes(request.iterator({ destroyOnReturn: false }), maxBodyBytes)
      const payload: unknown = JSON.parse(body.toString('utf8'))
      inferenceInput(path, payload, model, maxOutputTokens)
    } catch (error) {
      return error instanceof BodyTooLarge
        ? reject(response, 413, 'The turn exceeds the reservation’s byte limit.')
        : reject(response, 400, 'The turn violates the reserved model or output limit.')
    }
    try {
      const upstream = await fetch(origin + path, { method: 'POST', redirect: 'error', signal,
        headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: new Uint8Array(body) })
      if (!upstream.ok || upstream.body === null) {
        if ([401, 403, 409].includes(upstream.status)) response.once('close', close)
        await upstream.body?.cancel()
        return reject(response, upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502, 'The reserved model did not accept the turn.')
      }
      const contentType = upstream.headers.get('content-type') ?? 'application/json'
      response.writeHead(upstream.status, { 'content-type': contentType, 'cache-control': 'no-store' })
      const source = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0])
      const observer = totals && observeChatCompletion(contentType)
      if (observer?.stream) await pipeline(source, observer.stream, response, { signal })
      else await pipeline(source, response, { signal })
      if (totals !== undefined && observer !== undefined) totals[observer.result() ?? 'unknown']++
    } catch {
      const transportFailed = !lifetime.aborted && !disconnected.signal.aborted
      if (!response.destroyed && !response.headersSent) {
        if (transportFailed) response.once('close', close)
        reject(response, 503, 'The reserved model is unavailable.')
      } else {
        response.destroy()
        if (transportFailed) close()
      }
    }
  }

  function close() { stop.abort() }
  lifetime.addEventListener('abort', () => server.closeAllConnections(), { once: true })
  try {
    server.listen({ host, port: 0, signal: lifetime })
    await once(server, 'listening', { signal: lifetime })
  } catch {
    close()
    throw new Error('The reserved inference relay is unavailable.')
  }
  server.unref()
  const address = server.address()
  if (!address || typeof address === 'string') {
    close()
    throw new Error('The reserved inference relay is unavailable.')
  }
  async function recheck(): Promise<void> {
    try {
      if (await readWindow(origin, model, credential, lifetime) === contextWindow) return
    } catch { /* A failed reservation check closes the temporary relay. */ }
    close()
    throw new Error('The reserved inference connection ended or its context changed.')
  }
  const route: EngineRoute = { id: routeId, label: 'Reserved inference', model, baseURL: `http://${host}:${address.port}/v1`,
    apiKey: relayKey, contextWindow, maxTokens: maxOutputTokens }
  const runtime: BotRuntime = {
    id: 'reserved-inference', accessLevels: ['ask'],
    async status() {
      const ready = !lifetime.aborted && await recheck().then(() => true, () => false)
      return { id: runtime.id, label: route.label, where: 'Linked model', local: false, state: ready ? 'ready' : 'unavailable',
        detail: ready ? 'Using the selected reservation.' : 'The reservation is unavailable.', defaultModel: ready ? model : '', models: ready ? [model] : [], actions: [] }
    },
    async *chat() { throw new Error('Run reserved inference with the agent engine.') },
    async route(requested, avoid = []) {
      if (requested !== model || avoid.includes(route.id)) throw new Error('Only the model authorized by this reservation is available.')
      await recheck()
      return { ...route }
    },
  }
  // Give the host counts only, without retaining or exporting any response content.
  return { runtime, close, completionCounts: () => totals && { ...totals } }
}
