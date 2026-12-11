import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { LOCAL_INFERENCE_RESERVATION } from '../../shared/contract'
import { readLinkedInferenceModels, type LinkedInferenceModels } from '../../shared/linked-inference'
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

interface LinkedConfig {
  model: string
  signal: AbortSignal
  models(signal: AbortSignal): Promise<LinkedInferenceModels>
  chat(body: string, signal: AbortSignal): Promise<Response>
}

interface ReservationTransport {
  model: string
  signal?: AbortSignal
  observeCompletion?: boolean
  linked?: true
  window(signal: AbortSignal): Promise<number>
  chat(body: string, signal: AbortSignal): Promise<Response>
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
const metadataFreshMs = 2000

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

async function untilAbort<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let stop!: () => void
  const interrupted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
  })
  try { return await Promise.race([run(), interrupted]) }
  finally { signal.removeEventListener('abort', stop) }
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
export async function openReservedInferenceRuntime(config: Config) {
  const origin = loopback(config.origin)
  const { model, credential } = config
  if (!model.trim() || !keyPattern.test(credential)) throw new Error('Use the reservation’s model and current credential.')
  return openRuntime({
    model, signal: config.signal, observeCompletion: config.observeCompletion,
    window: signal => readWindow(origin, model, credential, signal),
    chat: (body, signal) => fetch(origin + path, { method: 'POST', redirect: 'error', signal,
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body }),
  })
}

/** Expose just this Desk's confirmed reservation to its agent engine. */
export async function openLinkedInferenceRuntime(config: LinkedConfig) {
  const { model } = config
  if (!model.trim()) throw new Error('Use the reservation’s model.')
  return openRuntime({
    model, signal: config.signal, linked: true,
    window: async signal => {
      const limits = readLinkedInferenceModels(await config.models(signal))
      if (limits?.model !== model || limits.requestsLeft === 0) {
        throw new Error('The linked reservation model, limits or available quota could not be confirmed.')
      }
      return limits.contextWindow
    },
    chat: (body, signal) => config.chat(body, signal),
  })
}

async function openRuntime(config: ReservationTransport): Promise<{
  runtime: BotRuntime
  completionCounts(): CompletionCounts | undefined
  close(): void
}> {
  const { model } = config
  const stop = new AbortController()
  const lifetime = AbortSignal.any([stop.signal, AbortSignal.timeout(LOCAL_INFERENCE_RESERVATION.durationMs),
    ...(config.signal === undefined ? [] : [config.signal])])
  async function confirmWindow(signal: AbortSignal): Promise<number> {
    const check = AbortSignal.any([signal, AbortSignal.timeout(metadataFreshMs)])
    const context = await untilAbort(check, () => config.window(check))
    check.throwIfAborted()
    return context
  }
  const contextWindow = await confirmWindow(lifetime)
  let checkedAt = performance.now()
  let forwarding = false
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
    let body: string
    try {
      body = (await readBytes(request.iterator({ destroyOnReturn: false }), maxBodyBytes)).toString('utf8')
      const payload: unknown = JSON.parse(body)
      inferenceInput(path, payload, model, maxOutputTokens)
    } catch (error) {
      return error instanceof BodyTooLarge
        ? reject(response, 413, 'The turn exceeds the reservation’s byte limit.')
        : reject(response, 400, 'The turn violates the reserved model or output limit.')
    }
    if (config.linked && forwarding) return reject(response, 429, 'The reserved model is already answering a turn.')
    if (config.linked) forwarding = true
    let sent = false
    try {
      if (config.linked && performance.now() - checkedAt >= metadataFreshMs) await recheck(signal, true)
      signal.throwIfAborted()
      sent = true
      const upstream = await untilAbort(signal, async () => {
        const result = await config.chat(body, signal)
        if (signal.aborted) await result.body?.cancel()
        signal.throwIfAborted()
        return result
      })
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
    } finally {
      if (config.linked) {
        forwarding = false
        // The provider accounts for admitted turns. Refresh its remaining quota before the next one.
        if (sent) checkedAt = -Infinity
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
  async function recheck(signal = lifetime, turn = false): Promise<void> {
    signal.throwIfAborted()
    // The last admitted turn can still be streaming after its quota reaches zero.
    if (config.linked && forwarding && !turn) return
    try {
      if (await confirmWindow(signal) === contextWindow) {
        checkedAt = performance.now()
        return
      }
    } catch {
      if (signal.aborted && !lifetime.aborted) signal.throwIfAborted()
    }
    if (config.linked && forwarding && !turn) return
    if (!turn) close()
    throw new Error('The reserved inference connection ended or its context changed.')
  }
  const route: EngineRoute = { id: routeId, label: 'Reserved inference', model, baseURL: `http://${host}:${address.port}/v1`,
    apiKey: relayKey, contextWindow, maxTokens: maxOutputTokens }
  const runtime: BotRuntime = {
    id: 'reserved-inference', accessLevels: ['ask'],
    async status() {
      const ready = !lifetime.aborted && await recheck().then(() => true, () => false)
      return { id: runtime.id, label: route.label, where: 'Linked model', local: false, state: ready ? 'ready' : 'unavailable',
        detail: ready ? 'Using the selected reservation.' : 'The reservation is unavailable.', defaultModel: ready ? model : '',
        models: ready ? [model] : [], actions: [], tools: ready, accessLevels: ['ask'] }
    },
    contextWindow(requested) { return requested === model && !lifetime.aborted ? contextWindow : undefined },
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
