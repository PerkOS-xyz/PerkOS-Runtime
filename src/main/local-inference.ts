import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { PassThrough, Readable, type Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { EngineRoute, LocalEngineSlot } from './core/runtime'
import { LOCAL_INFERENCE_RESERVATION, type LocalInferenceConnection, type LocalInferenceProtocol, type LocalInferenceReservation, type LocalInferenceReservationUsage, type LocalInferenceReservedConnection } from '../shared/contract'
import type { LinkedInferenceGrant, LinkedInferenceModels } from '../shared/linked-inference'
import { inferenceInput, type InferencePath } from './inference-input'
import { observeInferenceTokens } from './inference-tokens'
import { MAX_RECEIPT_MODEL_LENGTH, readInferenceReceipt, writeInferenceReceipt } from './inference-receipt'

const maxBody = 1024 ** 2
const host = '127.0.0.1'
const chatPath = '/v1/chat/completions'
const paths = new Set<string>([chatPath, '/v1/responses', '/v1/messages', '/v1/messages/count_tokens'])
type Selected = { model: string; route(): Promise<EngineRoute>; reservationRoute?(): Promise<EngineRoute> }

interface Session {
  server: Server
  ready: Promise<LocalInferenceConnection>
  controller: AbortController
  key: string
  busy: boolean
  reservation?: Reservation
}

interface Reservation extends LocalInferenceReservation {
  engine?: { route: EngineRoute; slot: LocalEngineSlot }
  linkedContextWindow?: number
  digest?: Buffer
  usage: LocalInferenceReservationUsage
  controller: AbortController
  timer: ReturnType<typeof setTimeout>
  detachLink?: () => void
}

interface LinkedReservation {
  model: string
  client?: NonNullable<LocalInferenceReservation['linkedClient']>
  sessionSignal: AbortSignal
  expiresAt: number
  signal: AbortSignal
  check(): void
  ended(id: string): void
}

interface InferenceOutput {
  signal: AbortSignal
  reject(status: number, message: string): void
  open(status: number, contentType: string): Writable
}

const credentialDigest = (key: string): Buffer => createHash('sha256').update(key).digest()
const reservationView = ({ id, model, expiresAt, requestsLeft }: Reservation): LocalInferenceReservation => ({ id, model, expiresAt, requestsLeft })

function localModelEndpoint(route: EngineRoute, model: string): URL {
  const base = new URL(route.baseURL)
  if (route.routeClass !== 'local' || route.model !== model || base.protocol !== 'http:' ||
      base.hostname !== host || base.pathname !== '/v1' || base.username || base.password || base.search || base.hash) {
    throw new Error('The selected model is unavailable on this computer.')
  }
  return base
}

async function hasFreeSlot(base: URL, key: string, signal: AbortSignal): Promise<boolean> {
  const proof = await fetch(new URL('/slots?fail_on_no_slot=1', base), {
    headers: { Authorization: `Bearer ${key}` }, redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
  })
  // The engine can include per-slot data. Only use its capacity status.
  await proof.body?.cancel()
  if (proof.status === 503) return false
  if (proof.status !== 200) throw new Error('PerkOS could not check the local model capacity.')
  return true
}

function sendModel(response: ServerResponse, model: string, reservation?: Reservation): void {
  // Only a retained engine slot proves the window this reservation can use.
  const context = reservation?.engine?.route.contextWindow
  const limits = reservation === undefined ? undefined : {
    maxOutputTokens: LOCAL_INFERENCE_RESERVATION.maxOutputTokens,
    maxBodyBytes: LOCAL_INFERENCE_RESERVATION.maxBodyBytes,
    contextWindow: context !== undefined && Number.isSafeInteger(context) && context > 0 ? context : null,
  }
  reply(response, 200, { object: 'list', data: [{ object: 'model', id: model, created: 0, owned_by: 'perkos',
    ...(limits === undefined ? {} : { perkos_reservation: limits }) }] })
}

function reply(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(data))
}

function inferenceError(path: string, status: number, message: string): object {
  const type = status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : status >= 500 ? 'api_error' : 'invalid_request_error'
  return { ...(path.startsWith('/v1/messages') ? { type: 'error' } : {}), error: { type, message } }
}

function reject(response: ServerResponse, path: string, status: number, message: string): void {
  reply(response, status, inferenceError(path, status, message))
}

async function beforeAbort<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let abort!: () => void
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try { return await Promise.race([run(), interrupted]) }
  finally { signal.removeEventListener('abort', abort) }
}

function parseBody(body: string): unknown {
  try { return JSON.parse(body) as unknown }
  catch { throw new Error('Send a valid JSON request body.') }
}

async function readBody(request: IncomingMessage, limit: number, tooLarge: string, signal?: AbortSignal): Promise<unknown> {
  const chunks: Buffer[] = []
  const stop = () => request.destroy()
  let size = 0
  signal?.throwIfAborted()
  signal?.addEventListener('abort', stop, { once: true })
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      size += chunk.length
      if (size > limit) throw new Error(tooLarge)
      chunks.push(chunk)
    }
  } finally { signal?.removeEventListener('abort', stop) }
  return parseBody(Buffer.concat(chunks).toString('utf8'))
}

/** A temporary, loopback-only connection to the selected model on this desktop. */
export class LocalInference {
  private session?: Session
  private latestUsage?: LocalInferenceReservationUsage

  constructor(private readonly selected: () => Promise<Selected>, private readonly receiptFile?: string,
    private readonly receiptError?: (error: unknown) => void, private readonly reservationChanged?: () => void) {
    if (receiptFile !== undefined) this.latestUsage = readInferenceReceipt(receiptFile)
  }

  private recordUsage(usage: LocalInferenceReservationUsage): void {
    if (this.receiptFile === undefined || this.latestUsage !== usage) return
    try { writeInferenceReceipt(this.receiptFile, usage) }
    catch (error) { this.receiptError?.(error) }
  }

  status(): Promise<LocalInferenceConnection | null> {
    return this.session?.ready ?? Promise.resolve(null)
  }

  start(): Promise<LocalInferenceConnection> {
    if (this.session !== undefined) return this.session.ready
    const controller = new AbortController()
    const key = randomBytes(32).toString('base64url')
    const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192 },
      (request, response) => { void this.handle(session, request, response) })
    const ready = once(server, 'listening', { signal: controller.signal }).then(() => {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('The local inference port did not start.')
      return { origin: `http://${host}:${address.port}`, key }
    }).catch((error: unknown) => {
      if (this.session === session) this.stop()
      throw error
    })
    const session = { server, ready, controller, key, busy: false }
    this.session = session
    server.listen({ host, port: 0, signal: controller.signal })
    server.unref()
    return ready
  }

  stop(): null {
    const session = this.session
    this.session = undefined
    if (session !== undefined) {
      this.endReservation(session)
      session.controller.abort()
      session.server.closeAllConnections()
    }
    return null
  }

  reservation(): LocalInferenceReservation | null {
    const reservation = this.session && this.activeReservation(this.session)
    if (reservation === undefined) return null
    const { linkedClient } = reservation
    return { ...reservationView(reservation), ...(linkedClient && { linkedClient: { ...linkedClient } }) }
  }

  reservationUsage(): LocalInferenceReservationUsage | null {
    const usage = this.latestUsage
    return usage === undefined ? null : { ...usage, tokenUsage: usage.tokenUsage === undefined ? undefined : { ...usage.tokenUsage },
      upstreamElapsedMs: Math.round(usage.upstreamElapsedMs) }
  }

  async reserve(): Promise<LocalInferenceReservedConnection> {
    const key = randomBytes(32).toString('base64url')
    const { origin, reservation } = await this.openReservation(key)
    return { origin, key, ...reservationView(reservation) }
  }

  async linkedModel(): Promise<{ model: string; sessionSignal: AbortSignal }> {
    const session = this.session
    if (session === undefined) throw new Error('Start the local inference API on the provider.')
    const selected = await this.selected()
    this.requireReservable(session)
    if (selected.reservationRoute === undefined || selected.model.length === 0 || selected.model.length > 256) {
      throw new Error('Choose an installed model that can reserve a slot.')
    }
    return { model: selected.model, sessionSignal: session.controller.signal }
  }

  async reserveForLink(options: LinkedReservation): Promise<LinkedInferenceGrant> {
    const { reservation } = await this.openReservation(undefined, options)
    return reservationView(reservation)
  }

  linkedModels(id: string): LinkedInferenceModels | undefined {
    const reservation = this.session && this.activeReservation(this.session)
    if (reservation?.id !== id || reservation.digest !== undefined) return undefined
    const contextWindow = reservation.linkedContextWindow
    if (contextWindow === undefined || !Number.isSafeInteger(contextWindow) || contextWindow <= LOCAL_INFERENCE_RESERVATION.maxOutputTokens) {
      return undefined
    }
    return { model: reservation.model, contextWindow, maxBodyBytes: LOCAL_INFERENCE_RESERVATION.maxBodyBytes,
      maxOutputTokens: LOCAL_INFERENCE_RESERVATION.maxOutputTokens, requestsLeft: reservation.requestsLeft }
  }

  /** Use a linked slot inside the provider main process. Its request has no network credentials or target. */
  async linkedChat(id: string, body: string, signal: AbortSignal): Promise<Response> {
    const fail = (status: number, message: string) => Response.json(inferenceError(chatPath, status, message),
      { status, headers: { 'cache-control': 'no-store' } })
    const session = this.session
    const reserved = session && this.activeReservation(session)
    if (session === undefined || reserved?.id !== id || reserved.digest !== undefined) {
      return fail(401, 'The inference reservation is unavailable.')
    }
    if (signal.aborted) return fail(503, 'The inference request ended.')
    if (reserved.requestsLeft === 0) return fail(429, 'This reservation has used its request allowance.')
    if (session.busy) return fail(429, 'The local API is already handling a request.')
    if (this.linkedModels(id) === undefined) return fail(401, 'The inference reservation is unavailable.')
    const { maxBodyBytes } = LOCAL_INFERENCE_RESERVATION
    if (Buffer.byteLength(body, 'utf8') > maxBodyBytes) {
      return fail(413, `The reservation accepts request bodies up to ${maxBodyBytes / 1024} KiB.`)
    }

    const disconnected = new AbortController()
    return new Promise<Response>(resolve => {
      let opened = false
      const rejectRequest = (status: number, message: string) => {
        if (opened) return
        opened = true
        resolve(fail(status, message))
      }
      const unavailable = () => rejectRequest(503, 'The inference request ended.')
      void this.generate(session, reserved, chatPath, async () => parseBody(body), {
        signal: AbortSignal.any([signal, disconnected.signal]),
        reject: rejectRequest,
        open: (status, contentType) => {
          const highWaterMark = 16 * 1024
          const stream = new PassThrough({ highWaterMark })
          stream.once('close', () => { if (!stream.writableFinished) disconnected.abort() })
          const readable = Readable.toWeb(stream, {
            strategy: { highWaterMark, size: (chunk: Uint8Array) => chunk.byteLength },
          }) as ReadableStream<Uint8Array>
          const response = new Response(readable, { status, headers: { 'content-type': contentType, 'cache-control': 'no-store' } })
          opened = true
          resolve(response)
          return stream
        },
      }).then(unavailable, unavailable)
    })
  }

  private async openReservation(key: string | undefined, linked?: LinkedReservation): Promise<{ origin: string; reservation: Reservation }> {
    const session = this.session
    if (session === undefined) throw new Error('Start the local API first.')
    const { durationMs, requests } = LOCAL_INFERENCE_RESERVATION
    const linkedClient = linked?.client === undefined ? undefined : { ...linked.client }
    const requestLimit = linkedClient === undefined ? requests : linkedClient.requestLimit
    if (!Number.isSafeInteger(requestLimit) || requestLimit < 1 || requestLimit > requests) {
      throw new Error('The linked inference request limit is invalid.')
    }
    const check = () => {
      linked?.sessionSignal.throwIfAborted()
      linked?.signal.throwIfAborted()
      linked?.check()
      this.requireReservable(session)
    }
    check()
    const [{ origin }, selected] = await Promise.all([session.ready, this.selected()])
    const { model } = selected
    check()
    if (linked !== undefined && (linked.model !== model || selected.reservationRoute === undefined)) {
      throw new Error('The selected model changed. Approve another reservation.')
    }
    let route: EngineRoute | undefined
    if (selected.reservationRoute !== undefined) {
      route = await selected.reservationRoute()
      check()
      const contextWindow = route.contextWindow
      if (linked !== undefined && (route.reserveSlot === undefined || contextWindow === undefined
        || !Number.isSafeInteger(contextWindow) || contextWindow <= LOCAL_INFERENCE_RESERVATION.maxOutputTokens)) {
        throw new Error('The selected model did not confirm a reservable slot and context window.')
      }
      const base = localModelEndpoint(route, model)
      const signal = linked === undefined ? session.controller.signal : AbortSignal.any([session.controller.signal, linked.signal])
      const available = await hasFreeSlot(base, route.apiKey, signal)
      check()
      if (!available) throw new Error('The local model has no available slots. Try again when a request finishes.')
      const current = await this.selected()
      check()
      if (current.model !== model) throw new Error('The selected model changed. Try again.')
    }
    const now = Date.now()
    const expiresAt = Math.min(now + durationMs, linked?.expiresAt ?? Infinity)
    if (expiresAt <= now) throw new Error('The inference reservation has expired.')
    const engine = route?.reserveSlot === undefined ? undefined : { route, slot: route.reserveSlot() }
    if (engine?.slot.signal.aborted === true) {
      engine.slot.release()
      throw new Error('The local model could not hold this reservation.')
    }

    const id = randomUUID()
    const controller = new AbortController()
    const usage: LocalInferenceReservationUsage = { id, model: model.slice(0, MAX_RECEIPT_MODEL_LENGTH), state: 'active', admitted: 0, completed: 0, failed: 0, cancelled: 0,
      upstreamRequests: 0, upstreamElapsedMs: 0, tokenUsage: { counted: 0, unreported: 0, input: 0, output: 0 } }
    const end = () => this.endReservation(session, id)
    const reservation = {
      // A linked reservation is usable only by its authorized link. It has no loopback bearer.
      id, model, usage, engine, digest: key === undefined ? undefined : credentialDigest(key), requestsLeft: requestLimit, expiresAt,
      linkedClient, linkedContextWindow: linked === undefined ? undefined : route?.contextWindow,
      controller, timer: setTimeout(end, expiresAt - now).unref(),
      detachLink: linked === undefined ? undefined : () => {
        linked.signal.removeEventListener('abort', end)
        linked.ended(id)
      },
    }
    session.reservation = reservation
    engine?.slot.signal.addEventListener('abort', () => {
      if (session.reservation?.engine === engine) end()
    }, { once: true })
    linked?.signal.addEventListener('abort', end, { once: true })
    this.latestUsage = usage
    this.recordUsage(usage)
    if (linked?.signal.aborted) {
      end()
      linked.signal.throwIfAborted()
    }
    this.reservationChanged?.()
    return { origin, reservation }
  }

  revokeReservation(id: string): boolean {
    if (this.session === undefined || this.activeReservation(this.session)?.id !== id) return false
    this.endReservation(this.session, id)
    return true
  }

  private requireReservable(session: Session): void {
    if (this.session !== session) throw new Error('The local API restarted. Try again.')
    if (this.activeReservation(session) !== undefined) throw new Error('End the active reservation before creating another.')
    if (session.busy) throw new Error('Wait for the current inference request to finish.')
  }

  private activeReservation(session: Session): Reservation | undefined {
    const reservation = session.reservation
    if (reservation !== undefined && Date.now() >= reservation.expiresAt) {
      this.endReservation(session, reservation.id)
      return undefined
    }
    return reservation
  }

  private endReservation(session: Session, id = session.reservation?.id): void {
    const reservation = session.reservation
    if (reservation === undefined || reservation.id !== id) return
    session.reservation = undefined
    clearTimeout(reservation.timer)
    reservation.detachLink?.()
    reservation.usage.state = 'ended'
    this.recordUsage(reservation.usage)
    reservation.controller.abort()
    reservation.engine?.slot.release()
    this.reservationChanged?.()
  }

  async test(protocol: LocalInferenceProtocol): Promise<string> {
    const connection = await this.status()
    if (connection === null) throw new Error('Start the local API first.')
    const auth = { authorization: `Bearer ${connection.key}`, 'Content-Type': 'application/json' }
    const signal = AbortSignal.timeout(45_000)
    const models = await fetch(connection.origin + '/v1/models', { headers: auth, signal })
    if (!models.ok) throw new Error('The local API could not find a model.')
    const { data } = await models.json() as { data: Array<{ id: string }> }
    const model = data[0]?.id
    if (model === undefined) throw new Error('Choose a local model first.')
    const prompt = 'Reply with the single word Ready.'
    const messages = [{ role: 'user', content: prompt }]
    const path = protocol === 'messages' ? '/v1/messages' : protocol === 'responses' ? '/v1/responses' : '/v1/chat/completions'
    const body = protocol === 'responses' ? { input: prompt, max_output_tokens: 128 } : { messages, max_tokens: 128 }
    const result = await fetch(connection.origin + path, {
      method: 'POST', headers: auth, signal, body: JSON.stringify({ ...body, model, reasoning_effort: 'none' }),
    })
    if (!result.ok) throw new Error(`Connection test failed (HTTP ${result.status}).`)
    const answer = await result.json() as {
      content?: Array<{ text?: string }>
      choices?: Array<{ message?: { content?: string } }>
      output?: Array<{ content?: Array<{ text?: string }> }>
    }
    const text = answer.content?.map(item => item.text ?? '').join('')
      ?? answer.choices?.[0]?.message?.content
      ?? answer.output?.flatMap(item => item.content?.map(block => block.text ?? '') ?? []).join('')
    if (!text?.trim()) throw new Error('The model did not return text in the selected format.')
    return model
  }

  private async handle(session: Session, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url ?? ''
    const address = session.server.address()
    if (address === null || typeof address === 'string') return reject(response, path, 503, 'The local API is stopping.')
    const allowedHost = `${host}:${address.port}`
    if (request.headers.host !== allowedHost || (request.headers.origin !== undefined && request.headers.origin !== `http://${allowedHost}`)) {
      return reject(response, path, 403, 'Use the loopback address shown in Settings.')
    }
    const supplied = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/i)?.[1] ?? request.headers['x-api-key']
    if (typeof supplied !== 'string' || supplied.length !== session.key.length || !/^[A-Za-z0-9_-]+$/.test(supplied)) {
      return reject(response, path, 401, 'Provide the current local API key.')
    }
    const active = this.activeReservation(session)
    const reserved = active?.digest !== undefined && timingSafeEqual(credentialDigest(supplied), active.digest) ? active : undefined
    if (reserved === undefined && !timingSafeEqual(Buffer.from(supplied, 'ascii'), Buffer.from(session.key))) {
      return reject(response, path, 401, 'Provide the current local API key.')
    }
    const models = path === '/v1/models' && request.method === 'GET'
    if (!models && !(request.method === 'POST' && paths.has(path))) return reject(response, path, 404, 'Unknown inference endpoint.')
    if (models) {
      if (reserved !== undefined) return sendModel(response, reserved.model, reserved)
      const deadline = AbortSignal.timeout(120_000)
      try {
        const selected = await this.selected()
        if (response.destroyed || session.controller.signal.aborted) return
        deadline.throwIfAborted()
        return sendModel(response, selected.model)
      } catch {
        if (response.destroyed || session.controller.signal.aborted) return
        return deadline.aborted ? reject(response, path, 504, 'The local model did not answer in time.')
          : reject(response, path, 503, 'The selected local model is unavailable or still starting.')
      }
    }
    if (reserved === undefined && active !== undefined && active.requestsLeft > 0) {
      return reject(response, path, 429, 'Capacity is reserved for another local client.')
    }
    if (reserved?.requestsLeft === 0) return reject(response, path, 429, 'This reservation has used its request allowance.')
    if (session.busy) return reject(response, path, 429, 'The local API is already handling a request.')
    if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return reject(response, path, 415, 'Use application/json.')
    }
    const bodyLimit = reserved === undefined ? maxBody : LOCAL_INFERENCE_RESERVATION.maxBodyBytes
    const tooLarge = reserved === undefined ? 'Request body exceeds 1 MiB.' : `The reservation accepts request bodies up to ${bodyLimit / 1024} KiB.`
    if (Number(request.headers['content-length']) > bodyLimit) return reject(response, path, 413, tooLarge)

    const disconnected = new AbortController()
    const stop = (): void => disconnected.abort()
    response.once('close', stop)
    try {
      await this.generate(session, reserved, path as InferencePath, signal => readBody(request, bodyLimit, tooLarge, signal), {
        signal: disconnected.signal,
        reject: (status, message) => {
          if (response.destroyed) return
          if (response.headersSent) response.destroy()
          else reject(response, path, status, message)
        },
        open: (status, contentType) => response.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': contentType }),
      })
    } finally {
      response.removeListener('close', stop)
    }
  }

  private async generate(session: Session, reserved: Reservation | undefined, path: InferencePath,
    read: (signal?: AbortSignal) => Promise<unknown>, output: InferenceOutput): Promise<void> {
    session.busy = true
    const usage = reserved?.usage
    let charged = false
    let waitingForSlot = false
    const charge = () => {
      if (reserved === undefined || charged) return
      charged = true
      reserved.requestsLeft--
      reserved.usage.admitted++
      this.recordUsage(reserved.usage)
    }
    let upstreamStartedAt: number | undefined
    let completed = false
    let meter: ReturnType<typeof observeInferenceTokens> | undefined
    const deadline = AbortSignal.timeout(reserved === undefined ? 120_000 : LOCAL_INFERENCE_RESERVATION.requestTimeoutMs)
    const signal = AbortSignal.any([output.signal, session.controller.signal, deadline, ...(reserved === undefined ? [] : [reserved.controller.signal])])
    try {
      const selected = await beforeAbort(signal, () => this.selected())
      signal.throwIfAborted()
      if (reserved !== undefined && selected.model !== reserved.model) {
        return output.reject(409, 'The selected model changed. Create a new reservation for this model.')
      }
      let input: unknown
      try {
        const body = await read(reserved === undefined ? undefined : signal)
        input = inferenceInput(path, body, selected.model, reserved === undefined ? 8192 : LOCAL_INFERENCE_RESERVATION.maxOutputTokens)
      } catch (error) {
        if (reserved !== undefined) signal.throwIfAborted()
        if (!signal.aborted) output.reject(400, error instanceof Error ? error.message : 'Invalid inference request.')
        return
      }
      signal.throwIfAborted()
      const reservedRoute = reserved === undefined ? undefined : selected.reservationRoute
      waitingForSlot = reservedRoute !== undefined
      const route = reserved?.engine?.route ?? await beforeAbort(signal, reservedRoute ?? selected.route)
      const apiKey = reserved?.engine?.slot.apiKey ?? route.apiKey
      signal.throwIfAborted()
      const base = localModelEndpoint(route, selected.model)
      if (waitingForSlot && !await hasFreeSlot(base, apiKey, signal)) {
        return output.reject(429, 'The local model has no available slots. Try again when a request finishes.')
      }
      signal.throwIfAborted()
      waitingForSlot = false
      charge()
      if (usage !== undefined) {
        usage.upstreamRequests++
        this.recordUsage(usage)
        upstreamStartedAt = performance.now()
      }
      const upstream = await fetch(new URL(path, base), {
        method: 'POST', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(input),
      })
      // A successful status without a response body cannot carry an inference result.
      if (!upstream.ok || upstream.body === null || upstream.status === 204 || upstream.status === 205) {
        await upstream.body?.cancel()
        output.reject(upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502, 'The local model could not complete this request.')
        return
      }
      const contentType = upstream.headers.get('content-type') ?? 'application/json'
      if (usage !== undefined && path !== '/v1/messages/count_tokens') meter = observeInferenceTokens(path, contentType)
      const sink = output.open(upstream.status, contentType)
      const body = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0])
      if (meter?.stream === undefined) await pipeline(body, sink, { signal })
      else await pipeline(body, meter.stream, sink, { signal })
      completed = true
    } catch {
      if (output.signal.aborted || session.controller.signal.aborted) return
      if (reserved?.controller.signal.aborted) output.reject(401, 'The reservation ended.')
      else if (deadline.aborted) output.reject(504, 'The local model did not answer in time.')
      else output.reject(503, 'The selected local model is unavailable or still starting.')
    } finally {
      if (usage !== undefined && !waitingForSlot) {
        charge()
        if (upstreamStartedAt !== undefined) usage.upstreamElapsedMs += performance.now() - upstreamStartedAt
        if (completed) {
          usage.completed++
          const accounting = usage.tokenUsage
          if (meter !== undefined && accounting !== undefined) {
            const tokens = meter.tokens()
            if (tokens === undefined) accounting.unreported++
            else {
              accounting.counted++
              accounting.input += tokens.input
              accounting.output += tokens.output
            }
          }
        } else {
          const reason: unknown = output.signal.reason
          const timedOut = deadline.aborted || (reason instanceof DOMException && reason.name === 'TimeoutError')
          if (!timedOut && (output.signal.aborted || session.controller.signal.aborted || reserved?.controller.signal.aborted)) usage.cancelled++
          else usage.failed++
        }
        this.recordUsage(usage)
      }
      if (reserved?.requestsLeft === 0 && reserved.engine !== undefined) {
        const { slot } = reserved.engine
        reserved.engine = undefined
        slot.release()
      }
      session.busy = false
      if (charged && reserved?.linkedClient !== undefined && session.reservation === reserved) this.reservationChanged?.()
    }
  }
}
