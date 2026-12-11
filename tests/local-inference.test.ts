import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Engine } from '../src/main/core/engine'
import { openReservedInferenceRuntime } from '../src/main/core/reserved-inference-runtime'
import { LocalInference } from '../src/main/local-inference'
import { BuiltinAdmission } from '../src/main/plugins/runtime-builtin/admission'
import { LOCAL_INFERENCE_RESERVATION } from '../src/shared/contract'

const model = 'fixture-model'
const nativeKey = 'engine-key'
const body = { model, messages: [{ role: 'user', content: 'Hello' }] }
let native: Server | undefined
let api: LocalInference | undefined
let admission: BuiltinAdmission | undefined
const profiles: string[] = []
const receiptFile = () => {
  const folder = mkdtempSync(join(tmpdir(), 'perkos-inference-receipt-'))
  profiles.push(folder)
  return join(folder, 'inference-receipt.json')
}
const reopenReceipt = (file: string) => new LocalInference(async () => { throw new Error('Receipt reopened without a running model') }, file)

afterEach(() => {
  api?.stop()
  admission?.close()
  admission = undefined
  native?.close()
  native?.closeAllConnections()
  api = undefined
  native = undefined
  for (const folder of profiles.splice(0)) rmSync(folder, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function fixture(withhold = false, engineReply?: () => { mime: string; text: string; status?: number } | undefined, file?: string, observeSlots = false, engineSlots?: number) {
  let forwarded = 0
  let closed = false
  let payload: unknown
  let key: string | undefined
  let selectedModel = model
  let slotStatus = 200
  const slotChecks: Array<string | undefined> = []
  async function read(request: IncomingMessage) {
    let data = ''
    for await (const piece of request) data += piece.toString()
    return JSON.parse(data)
  }
  native = createServer(async (request, response) => {
    if (request.url === '/slots?fail_on_no_slot=1' && request.method === 'GET') {
      slotChecks.push(request.headers.authorization)
      response.writeHead(slotStatus, { 'Content-Type': 'application/json' }).end(JSON.stringify({ detail: 'private slot detail' }))
      return
    }
    const input = await read(request)
    forwarded++
    payload = input
    key = request.headers.authorization
    const reply = engineReply?.()
    if (reply !== undefined) {
      response.writeHead(reply.status ?? 200, { 'Content-Type': reply.mime })
      response.write(reply.text.slice(0, 17))
      response.end(reply.text.slice(17))
    } else if (input.messages?.[0]?.content === 'fixture error') {
      response.writeHead(503).end()
    } else if (withhold) {
      response.on('close', () => { closed = true })
    } else if (input.stream) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('data: {"chunk":"fixture"}\n\n')
      response.on('close', () => { closed = true })
    } else {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ path: request.url }))
    }
  })
  native.listen(0, '127.0.0.1')
  await once(native, 'listening')
  const addr = native.address()
  if (addr === null || typeof addr === 'string') throw new Error('No fixture address.')
  const gate = engineSlots === undefined ? undefined : new BuiltinAdmission(addr.port, nativeKey, engineSlots)
  admission = gate
  const baseURL = gate === undefined ? `http://127.0.0.1:${addr.port}/v1` : await gate.start()
  const apiKey = gate?.apiKey ?? nativeKey
  api = new LocalInference(async () => {
    const route = async () => ({ id: 'fixture', routeClass: 'local' as const,
      baseURL, apiKey, model: selectedModel, label: 'Fixture', contextWindow: 32768, maxTokens: 8192,
      ...(gate === undefined ? {} : { reserveSlot: () => gate.reserve() }) })
    return { model: selectedModel, route, reservationRoute: observeSlots || gate !== undefined ? route : undefined }
  }, file)
  const connection = await api.start()
  const request = (path: string, input?: unknown, header?: Record<string, string>, signal?: AbortSignal) =>
    fetch(connection.origin + path, {
      method: input === undefined ? 'GET' : 'POST', signal,
      headers: { authorization: `Bearer ${connection.key}`, 'content-type': 'application/json', ...header },
      body: input === undefined ? undefined : JSON.stringify(input),
    })
  return {
    api, connection, request, forwarded: () => forwarded, closed: () => closed, payload: () => payload, key: () => key,
    chooseModel: (value: string) => { selectedModel = value },
    slotChecks, setSlotStatus: (status: number) => { slotStatus = status },
    internal: (path: string, input: object, signal?: AbortSignal, credential = apiKey) =>
      fetch(new URL(path, baseURL), { method: 'POST', signal,
        headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' }, body: JSON.stringify(input) }),
  }
}

async function linkedReservation(provider: LocalInference) {
  const selection = await provider.linkedModel()
  return provider.reserveForLink({ ...selection, expiresAt: Date.now() + LOCAL_INFERENCE_RESERVATION.durationMs,
    signal: new AbortController().signal, check() {}, ended() {} })
}

describe('linked reservations in the provider', () => {
  it('uses the local chat validator and counts usage without a loopback credential', async () => {
    const stream = 'data: {"choices":[{"delta":{"content":"Ready"}}]}\n\n'
      + 'data: {"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\ndata: [DONE]\n\n'
    const server = await fixture(false, () => ({ mime: 'text/event-stream', text: stream }), undefined, false, 1)
    const signal = new AbortController().signal
    const ordinary = await server.api.reserve()
    expect((await server.api.linkedChat(ordinary.id, JSON.stringify(body), signal)).status).toBe(401)
    expect(server.api.revokeReservation(ordinary.id)).toBe(true)

    const linked = await linkedReservation(server.api)
    const send = (request: unknown) => server.api.linkedChat(linked.id, JSON.stringify(request), signal)
    expect(linked).not.toHaveProperty('key')
    expect((await server.request('/v1/chat/completions', body, { authorization: `Bearer ${linked.id}` })).status).toBe(401)
    expect((await send({ ...body, messages: [{ role: 'user', content: 'é'.repeat(LOCAL_INFERENCE_RESERVATION.maxBodyBytes) }] })).status).toBe(413)
    expect(server.api.reservation()?.requestsLeft).toBe(linked.requestsLeft)
    expect((await send({ ...body, model: 'different-model' })).status).toBe(400)
    expect((await send({ ...body, max_completion_tokens: LOCAL_INFERENCE_RESERVATION.maxOutputTokens + 1 })).status).toBe(400)
    expect(server.forwarded()).toBe(0)

    const answer = await send({ ...body, stream: true, baseURL: 'http://outside.invalid/' })
    expect(answer.status).toBe(200)
    expect(answer.headers.get('content-type')).toBe('text/event-stream')
    expect(await answer.text()).toBe(stream)
    expect(server.payload()).toMatchObject({ model, max_tokens: LOCAL_INFERENCE_RESERVATION.maxOutputTokens })
    expect(server.payload()).not.toHaveProperty('baseURL')
    expect(server.key()).toBe(`Bearer ${nativeKey}`)
    await expect.poll(() => server.api.reservationUsage()).toMatchObject({
      admitted: 3, completed: 1, failed: 2, upstreamRequests: 1, tokenUsage: { counted: 1, input: 7, output: 2 },
    })
  })

  it.each(['consumer cancels', 'provider revokes'] as const)('runs one linked generation and cancels it when the %s', async how => {
    const server = await fixture(false, undefined, undefined, false, 1)
    const linked = await linkedReservation(server.api)
    const prompt = JSON.stringify({ ...body, stream: true })
    const signal = new AbortController().signal
    const response = await server.api.linkedChat(linked.id, prompt, signal)
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('fixture')
    expect((await server.api.linkedChat(linked.id, prompt, signal)).status).toBe(429)
    expect(server.forwarded()).toBe(1)
    if (how === 'consumer cancels') await reader.cancel()
    else {
      expect(server.api.revokeReservation(linked.id)).toBe(true)
      await expect(reader.read()).rejects.toThrow()
    }
    await expect.poll(server.closed).toBe(true)
    await expect.poll(() => server.api.reservationUsage()).toMatchObject({ admitted: 1, completed: 0, cancelled: 1, upstreamRequests: 1 })
  })

  it('turns an empty upstream success into a linked failure without opening a body stream', async () => {
    const server = await fixture(false, () => ({ mime: 'application/json', text: '', status: 204 }), undefined, false, 1)
    const linked = await linkedReservation(server.api)
    const response = await server.api.linkedChat(linked.id, JSON.stringify(body), new AbortController().signal)
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ error: { type: 'api_error' } })
    await expect.poll(() => server.api.reservationUsage()).toMatchObject({ admitted: 1, failed: 1, completed: 0, upstreamRequests: 1 })
  })

  it('counts a linked transport deadline as a failure before the shared deadline fires', async () => {
    const server = await fixture(true, undefined, undefined, false, 1)
    const linked = await linkedReservation(server.api)
    const transport = new AbortController()
    const pending = server.api.linkedChat(linked.id, JSON.stringify(body), transport.signal)
    await expect.poll(server.forwarded).toBe(1)
    transport.abort(new DOMException('The linked deadline elapsed.', 'TimeoutError'))
    await pending
    await expect.poll(() => server.api.reservationUsage()).toMatchObject({ admitted: 1, failed: 1, cancelled: 0, upstreamRequests: 1 })
  })

  it('reports the shared reserved deadline before a linked stream opens', async () => {
    const server = await fixture(true, undefined, undefined, false, 1)
    const linked = await linkedReservation(server.api)
    const timeout = new AbortController()
    const original = AbortSignal.timeout
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms =>
      ms === LOCAL_INFERENCE_RESERVATION.requestTimeoutMs ? timeout.signal : original(ms))
    const pending = server.api.linkedChat(linked.id, JSON.stringify(body), new AbortController().signal)
    await expect.poll(server.forwarded).toBe(1)
    timeout.abort()
    expect((await pending).status).toBe(504)
    await expect.poll(() => server.api.reservationUsage()).toMatchObject({ admitted: 1, failed: 1, cancelled: 0, upstreamRequests: 1 })
  })
})

describe('desktop local inference API', () => {
  it('authenticates before loading a model and limits its routes to inference', async () => {
    const server = await fixture()
    expect((await server.request('/v1/models', undefined, { authorization: 'Bearer invalid' })).status).toBe(401)
    expect((await server.request('/v1/models', undefined, { origin: 'https://example.test' })).status).toBe(403)
    expect(await (await server.request('/v1/models')).json()).toMatchObject({ data: [{ id: model }] })
    expect((await server.request('/slots', body)).status).toBe(404)
    expect(server.forwarded()).toBe(0)
    expect(await server.api.status()).toEqual(server.connection)
    server.api.stop()
    expect(await server.api.status()).toBeNull()
    const restarted = await server.api.start()
    expect(restarted.key).not.toEqual(server.connection.key)
    expect((await fetch(restarted.origin + '/v1/models', { headers: { authorization: `Bearer ${server.connection.key}` } })).status).toBe(401)
  })

  it('forwards each dialect with a private engine key', async () => {
    const server = await fixture()
    for (const path of ['/v1/chat/completions', '/v1/messages', '/v1/messages/count_tokens', '/v1/responses']) {
      const input = path === '/v1/responses' ? { model, input: 'Hello' } : body
      const headers = path.startsWith('/v1/messages') ? { 'x-api-key': server.connection.key, authorization: '' } : undefined
      const response = await server.request(path, input, headers)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ path })
      expect(server.key()).toBe(`Bearer ${nativeKey}`)
    }
    expect(server.payload()).toMatchObject({ model, input: 'Hello', store: false })
  })

  it('allows function descriptions and keeps unsupported request content out of the engine', async () => {
    const server = await fixture()
    const bad = [
      { ...body, model: 'another-model' },
      { ...body, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.test/image' } }] }] },
      { ...body, tools: [{ type: 'web_search' }] },
      { ...body, max_tokens: 9000 },
    ]
    for (const input of bad) expect((await server.request('/v1/chat/completions', input)).status).toBe(400)
    expect((await server.request('/v1/responses', { model, input: 'Hello', previous_response_id: 'old' })).status).toBe(400)
    expect(server.forwarded()).toBe(0)
    const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }]
    expect((await server.request('/v1/chat/completions', { ...body, tools, chat_template: 'override' })).status).toBe(200)
    expect(server.payload()).toMatchObject({ tools })
    expect(server.payload()).not.toHaveProperty('chat_template')
  })

  it('checks the engine before issuing a reservation and before spending its request allowance', async () => {
    const server = await fixture(false, undefined, receiptFile(), true)
    server.setSlotStatus(503)
    await expect(server.api.reserve()).rejects.toThrow('no available slots')
    expect(server.api.reservation()).toBeNull()
    expect(server.api.reservationUsage()).toBeNull()

    server.setSlotStatus(200)
    const lease = await server.api.reserve()
    const headers = { authorization: `Bearer ${lease.key}` }
    server.setSlotStatus(503)
    const busy = await server.request('/v1/chat/completions', body, headers)
    expect(busy.status).toBe(429)
    expect(await busy.text()).not.toContain('private slot detail')
    server.setSlotStatus(404)
    expect((await server.request('/v1/chat/completions', body, headers)).status).toBe(503)
    expect((await server.request('/slots?fail_on_no_slot=1', undefined, headers)).status).toBe(404)
    expect(server.forwarded()).toBe(0)
    expect(server.api.reservation()?.requestsLeft).toBe(lease.requestsLeft)
    expect(server.api.reservationUsage()).toMatchObject({ admitted: 0, failed: 0, upstreamRequests: 0 })

    server.setSlotStatus(200)
    const result = await server.request('/v1/chat/completions', body, headers)
    expect(result.status).toBe(200)
    await result.json()
    expect(server.slotChecks).toEqual(Array(5).fill(`Bearer ${nativeKey}`))
    expect(server.forwarded()).toBe(1)
    expect(server.api.reservation()?.requestsLeft).toBe(lease.requestsLeft - 1)
    await expect.poll(() => server.api.reservationUsage()).toMatchObject({ admitted: 1, completed: 1, upstreamRequests: 1 })
  })

  it.each([1, 2])('reserves one of %i engine slots against PerkOS requests through the same HTTP route', async slots => {
    const server = await fixture(false, undefined, undefined, false, slots)
    const controller = new AbortController()
    const open = await server.internal('/v1/chat/completions', { ...body, stream: true }, controller.signal)
    expect((await open.body!.getReader().read()).done).toBe(false)
    if (slots === 1) {
      await expect(server.api.reserve()).rejects.toThrow('no available slots')
      controller.abort()
      await expect.poll(server.closed).toBe(true)
    }
    const lease = await server.api.reserve()
    const headers = { authorization: 'Bearer ' + lease.key }
    expect((await server.internal('/completion', body)).status).toBe(429)
    expect((await server.internal('/v1/chat/completions', body, undefined, lease.key)).status).toBe(401)
    expect(await (await server.internal('/tokenize', body)).json()).toEqual({ path: '/tokenize' })
    const result = await server.request('/v1/chat/completions', { ...body, stream: true }, headers)
    expect(result.status).toBe(200)
    const reader = result.body!.getReader()
    expect((await reader.read()).done).toBe(false)
    expect(server.key()).toBe('Bearer ' + nativeKey)
    expect(server.api.revokeReservation(lease.id)).toBe(true)
    await expect(reader.read()).rejects.toThrow()
    expect(await (await server.internal('/completion', body)).json()).toEqual({ path: '/completion' })
    controller.abort()
  })

  it.each([
    { context: 32768, engineSlots: 1 },
    { context: null, engineSlots: undefined },
  ])('reports reservation limits to its credential with effective context $context', async ({ context, engineSlots }) => {
    const server = await fixture(false, undefined, undefined, true, engineSlots)
    const entry = { object: 'model', id: model, created: 0, owned_by: 'perkos' }
    const ordinaryModels = { object: 'list', data: [entry] }
    const reservation = await server.api.reserve()
    const headers = { authorization: `Bearer ${reservation.key}` }
    expect(await (await server.request('/v1/models')).json()).toEqual(ordinaryModels)
    const models = await server.request('/v1/models', undefined, headers)
    expect(models.headers.get('cache-control')).toBe('no-store')
    expect(await models.json()).toEqual({ object: 'list', data: [{ ...entry, perkos_reservation: {
      maxOutputTokens: LOCAL_INFERENCE_RESERVATION.maxOutputTokens,
      maxBodyBytes: LOCAL_INFERENCE_RESERVATION.maxBodyBytes,
      contextWindow: context,
    } }] })
    expect(server.api.reservation()?.requestsLeft).toBe(reservation.requestsLeft)
    expect(server.slotChecks).toEqual([`Bearer ${nativeKey}`])
    expect(server.forwarded()).toBe(0)
    expect(server.api.revokeReservation(reservation.id)).toBe(true)
    const revoked = await server.request('/v1/models', undefined, headers)
    expect(revoked.status).toBe(401)
    expect(await revoked.text()).not.toContain('perkos_reservation')
    expect(await (await server.request('/v1/models')).json()).toEqual(ordinaryModels)
  })

  it('rejects an unconfirmed model, owner credential, or unprovisioned origin', async () => {
    const server = await fixture()
    const lease = await server.api.reserve()
    const config = { origin: lease.origin, credential: lease.key, model }
    await expect(openReservedInferenceRuntime(config)).rejects.toThrow('confirmed limits')
    await expect(openReservedInferenceRuntime({ ...config, credential: server.connection.key })).rejects.toThrow('confirmed limits')
    await expect(openReservedInferenceRuntime({ ...config, model: 'a-different-model' })).rejects.toThrow('confirmed limits')
    await expect(openReservedInferenceRuntime({ ...config, origin: lease.origin + '/v1' })).rejects.toThrow('exact loopback')
    await expect(openReservedInferenceRuntime({ ...config, origin: 'http://localhost:65432' })).rejects.toThrow('exact loopback')
    expect(server.api.reservation()?.requestsLeft).toBe(lease.requestsLeft)
    expect(server.forwarded()).toBe(0)
  })

  it('uses the exact reserved model for Ask first and rejects over-budget serialized turns locally', async () => {
    const calls = [
      { name: 'read', arguments: { file_path: 'draft.md' } },
      { name: 'edit', arguments: { file_path: 'draft.md', old_string: 'Before', new_string: 'After' } },
    ]
    const envelopes: unknown[] = []
    let server: Awaited<ReturnType<typeof fixture>>
    server = await fixture(false, () => {
      envelopes.push(server.payload())
      const tool = calls[envelopes.length - 1]
      const chunk = (delta: unknown, finish_reason: string | null) => 'data: ' + JSON.stringify({
        id: `inference-fixture-${envelopes.length}`, object: 'chat.completion.chunk', created: 1, model,
        choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n'
      const first = tool === undefined ? { role: 'assistant', content: 'Edited the synthetic draft.' }
        : { role: 'assistant', tool_calls: [{ index: 0, id: 'call-' + tool.name, type: 'function',
          function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] }
      return { mime: 'text/event-stream', text: chunk(first, null) + chunk({}, tool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n' }
    }, undefined, true, 1)
    const lease = await server.api.reserve()
    const config = { origin: lease.origin, credential: lease.key, model }
    await expect(openReservedInferenceRuntime({ ...config, model: 'another-model' })).rejects.toThrow('confirmed limits')
    const connection = await openReservedInferenceRuntime({ ...config, observeCompletion: true })
    const ctx = new Context()
    const root = mkdtempSync(join(tmpdir(), 'perkos-reserved-engine-'))
    profiles.push(root)
    try {
      await ctx.plugin(Engine, { dataDir: join(root, 'profile') })
      const { runtime } = connection
      const route = await runtime.route!(model)
      expect(route).toMatchObject({ model, contextWindow: 32768, maxTokens: 512 })
      expect(route.apiKey).not.toBe(lease.key)
      expect(route.routeClass).toBeUndefined()
      expect(runtime.accessLevels).toEqual(['ask'])
      expect(ctx.engine.serves(runtime)).toBe(true)
      await expect(runtime.route!('another-model')).rejects.toThrow('Only the model')
      await expect(runtime.route!(model, [route.id])).rejects.toThrow('Only the model')
      const draft = join(root, 'draft.md')
      writeFileSync(draft, 'Before\n')
      const run = (id: string, text: string) => ctx.engine.turn({ chatId: id, folder: root, runtime, model, text,
        access: 'ask', persona: 'Use the tools in the supplied folder.', earlier: '', signal: AbortSignal.timeout(15000),
        onStatus() {}, onText() {}, onTool() {}, onApproval() {}, onUsage() {} })
      const done = await run('editable', 'Read draft.md, then edit Before to After.')
      expect(done.outcome).toEqual({ kind: 'completed' })
      expect(done.tools.map(({ name, state }) => ({ name, state }))).toEqual([
        { name: 'read', state: 'done' }, { name: 'edit', state: 'done' },
      ])
      expect(readFileSync(draft, 'utf8')).toBe('After\n')
      expect(envelopes).toHaveLength(3)
      expect(connection.completionCounts()).toEqual({ stop: 1, length: 0, toolCalls: 2, unknown: 0 })
      const first = envelopes[0] as { max_tokens?: number; max_completion_tokens?: number }
      expect(first.max_tokens ?? first.max_completion_tokens).toBe(512)
      expect(first).toMatchObject({ model, tools: expect.arrayContaining([
        expect.objectContaining({ function: expect.objectContaining({ name: 'read' }) }),
        expect.objectContaining({ function: expect.objectContaining({ name: 'edit' }) }),
      ]) })
      expect(envelopes[1]).toMatchObject({ messages: expect.arrayContaining([
        expect.objectContaining({ role: 'tool', tool_call_id: 'call-read', content: expect.stringContaining('Before') }),
      ]) })
      const left = server.api.reservation()?.requestsLeft
      expect(left).toBe(lease.requestsLeft - 3)
      const tooBig = await run('oversize', 'A'.repeat(LOCAL_INFERENCE_RESERVATION.maxBodyBytes))
      expect(tooBig.outcome).toMatchObject({ kind: 'error', message: expect.stringContaining('byte limit') })
      expect(server.api.reservation()?.requestsLeft).toBe(left)
      expect(envelopes).toHaveLength(3)
      const headers = { authorization: `Bearer ${route.apiKey}`, 'content-type': 'application/json' }
      expect((await fetch(route.baseURL + '/chat/completions', { headers })).status).toBe(404)
      expect((await fetch(route.baseURL + '/chat/completions', { method: 'POST', headers,
        body: JSON.stringify({ ...body, model: 'other-model' }) })).status).toBe(400)
      expect((await fetch(route.baseURL + '/chat/completions', { method: 'POST', headers,
        body: JSON.stringify({ ...body, max_tokens: 513 }) })).status).toBe(400)
      expect(server.api.reservation()?.requestsLeft).toBe(left)
      expect(server.api.revokeReservation(lease.id)).toBe(true)
      await expect(runtime.route!(model)).rejects.toThrow('connection ended')
      await expect(fetch(route.baseURL + '/chat/completions')).rejects.toThrow()
    } finally {
      connection.close()
      await ctx.fiber.dispose()
    }
  })

  it('records only allowed reasons for completed reserved replies while leaving their bytes intact', async () => {
    const chunk = (reason: string) => JSON.stringify({ choices: [{ index: 0, finish_reason: reason, message: { content: 'private fixture' } }] })
    const length = chunk('length')
    const unknown = chunk('private reason')
    const unfinished = 'data: ' + chunk('tool_calls') + '\n\n'
    const replies = [
      { mime: 'application/json; charset=utf-8', text: length },
      { mime: 'application/json', text: unknown },
      { mime: 'text/event-stream', text: unfinished },
    ]
    let sent = 0
    const server = await fixture(false, () => replies[sent++], undefined, true, 1)
    const lease = await server.api.reserve()
    const connection = await openReservedInferenceRuntime({ origin: lease.origin, credential: lease.key, model, observeCompletion: true })
    try {
      const route = await connection.runtime.route!(model)
      const headers = { authorization: 'Bearer ' + route.apiKey, 'content-type': 'application/json' }
      for (const reply of replies) {
        const response = await fetch(route.baseURL + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body) })
        expect(await response.text()).toBe(reply.text)
      }
      expect(connection.completionCounts()).toEqual({ stop: 0, length: 1, toolCalls: 0, unknown: 2 })
    } finally { connection.close() }
  })

  it.each(['host', 'owner'] as const)('closes inference and its relay after %s cancellation', async who => {
    const server = await fixture(true, undefined, undefined, true, 1)
    const lease = await server.api.reserve()
    const controller = new AbortController()
    const connection = await openReservedInferenceRuntime({ origin: lease.origin, credential: lease.key, model, signal: controller.signal })
    try {
      const route = await connection.runtime.route!(model)
      const pending = fetch(route.baseURL + '/chat/completions', { method: 'POST', headers: {
        authorization: `Bearer ${route.apiKey}`, 'content-type': 'application/json',
      }, body: JSON.stringify(body) }).then(response => response.status, () => 'closed')
      await expect.poll(server.forwarded).toBe(1)
      if (who === 'host') controller.abort()
      else expect(server.api.revokeReservation(lease.id)).toBe(true)
      expect(await pending).toBe(who === 'host' ? 'closed' : 401)
      await expect.poll(server.closed).toBe(true)
      await expect(fetch(route.baseURL + '/chat/completions')).rejects.toThrow()
    } finally {
      connection.close()
    }
  })

  it('reserves the slot for a second client and frees it when that client uses its bounded allowance', async () => {
    const server = await fixture(false, undefined, undefined, false, 1)
    const lease = await server.api.reserve()
    const headers = { authorization: `Bearer ${lease.key}` }
    const { requests, maxBodyBytes, maxOutputTokens } = LOCAL_INFERENCE_RESERVATION
    expect(lease.key).not.toBe(server.connection.key)
    expect(server.api.reservation()).toEqual({ model, id: lease.id, expiresAt: lease.expiresAt, requestsLeft: requests })
    await expect(server.api.reserve()).rejects.toThrow('End the active reservation')
    expect((await server.request('/v1/models')).status).toBe(200)
    expect(await (await server.request('/v1/models', undefined, headers)).json()).toMatchObject({ data: [{ id: model }] })
    expect((await server.request('/inference/revokeReservation', { id: lease.id }, headers)).status).toBe(404)
    expect((await server.request('/v1/messages', body)).status).toBe(429)
    expect((await server.request('/v1/chat/completions', { ...body, messages: [{ role: 'user', content: 'a'.repeat(maxBodyBytes) }] }, headers)).status).toBe(413)
    expect((await server.request('/v1/chat/completions', { ...body, max_tokens: maxOutputTokens + 1 }, headers)).status).toBe(400)
    expect(server.forwarded()).toBe(0)
    expect(server.api.reservation()?.requestsLeft).toBe(requests - 1)

    const engineError = { ...body, messages: [{ role: 'user', content: 'fixture error' }] }
    expect((await server.request('/v1/chat/completions', engineError, headers)).status).toBe(502)
    expect(server.api.reservation()?.requestsLeft).toBe(requests - 2)
    for (let attempt = 0; attempt < requests - 2; attempt++) {
      const result = await server.request('/v1/responses', { model, input: 'Hello' }, { authorization: '', 'x-api-key': lease.key })
      expect(result.status).toBe(200)
      await result.json()
      expect(server.payload()).toMatchObject({ max_output_tokens: maxOutputTokens })
      expect(server.key()).toBe(`Bearer ${nativeKey}`)
    }
    expect((await server.request('/v1/messages', body, headers)).status).toBe(429)
    const normal = await server.request('/v1/messages', { ...body, max_tokens: maxOutputTokens + 1 })
    expect(normal.status).toBe(200)
    expect(server.payload()).toMatchObject({ max_tokens: maxOutputTokens + 1 })
    expect(server.api.reservation()?.requestsLeft).toBe(0)
    await expect.poll(() => server.api.reservationUsage()).toMatchObject({
      id: lease.id, model, admitted: requests, completed: requests - 2, failed: 2, cancelled: 0, upstreamRequests: requests - 1,
    })
    const reading = server.api.reservationUsage()!
    expect(reading.upstreamElapsedMs).toEqual(expect.any(Number))
    expect(JSON.stringify(reading)).not.toContain(lease.key)
    expect(JSON.stringify(reading)).not.toContain('fixture error')
    server.api.revokeReservation(lease.id)
    server.api.stop()
    expect(server.api.reservationUsage()).toEqual({ ...reading, state: 'ended' })
    await server.api.start()
    const next = await server.api.reserve()
    expect(server.api.reservationUsage()).toMatchObject({ id: next.id, admitted: 0, completed: 0, upstreamRequests: 0 })
  })

  it('reconciles only the token counts the engine reports on completed reserved generations', async () => {
    const data = (fields: unknown) => 'data: ' + JSON.stringify(fields) + '\r\n\r\n'
    const json = (value: unknown) => ({ mime: 'application/json', text: JSON.stringify(value) })
    const stream = (text: string) => ({ mime: 'text/event-stream', text })
    const cases: Array<{ path: string; mime: string; text: string; streaming?: boolean }> = [
      { path: '/v1/chat/completions', ...json({ usage: { prompt_tokens: 17, completion_tokens: 5 } }) },
      { path: '/v1/chat/completions', streaming: true,
        ...stream(data({ usage: null }) + data({ usage: { prompt_tokens: 11, completion_tokens: 3 } }) + 'data: [DONE]\r\n\r\n') },
      { path: '/v1/messages', streaming: true,
        ...stream(data({ type: 'message_start', message: { usage: { input_tokens: 23, output_tokens: 1 } } })
          + data({ type: 'message_delta', usage: { output_tokens: 4 } }) + data({ type: 'message_delta', usage: { output_tokens: 7 } })
          + data({ type: 'message_stop' })) },
      { path: '/v1/responses', streaming: true,
        ...stream(data({ type: 'response.completed', response: { usage: { input_tokens: 13, output_tokens: 2 } } })) },
      { path: '/v1/messages/count_tokens', ...json({ input_tokens: 1000 }) },
      { path: '/v1/messages', ...json({ usage: { input_tokens: -1, output_tokens: 9 } }) },
      { path: '/v1/responses', ...json({ text: 'x'.repeat(512 * 1024), usage: { input_tokens: 1, output_tokens: 2 } }) },
      { path: '/v1/chat/completions', streaming: true,
        ...stream(data({ usage: { prompt_tokens: 900, completion_tokens: 100 } })) },
    ]
    let index = 0
    const server = await fixture(false, () => cases[index++])
    const lease = await server.api.reserve()
    const headers = { authorization: 'Bearer ' + lease.key }
    for (const { path, streaming, text } of cases) {
      const input = path === '/v1/responses' ? { model, input: 'Hello' } : body
      const result = await server.request(path, { ...input, ...(streaming ? { stream: true } : {}) }, headers)
      expect(result.status).toBe(200)
      expect(await result.text()).toEqual(text)
    }
    await expect.poll(() => server.api.reservationUsage()).toMatchObject({
      completed: cases.length, tokenUsage: { counted: 4, unreported: 3, input: 64, output: 17 },
    })
    const reading = server.api.reservationUsage()!
    reading.tokenUsage!.input = 0
    expect(server.api.reservationUsage()?.tokenUsage?.input).toBe(64)
    await (await server.request('/v1/chat/completions', body)).text()
    expect(server.api.reservationUsage()?.tokenUsage?.counted).toBe(4)
  })

  it('reopens a normally closed reservation as a receipt without restoring any keys or content', async () => {
    const file = receiptFile()
    const responseText = 'fixture-private-result'
    const reply = { text: responseText, usage: { prompt_tokens: 9, completion_tokens: 4 } }
    const server = await fixture(false, () => ({ mime: 'application/json', text: JSON.stringify(reply) }), file)
    const reservation = await server.api.reserve()
    const prompt = 'fixture-private-request'
    const response = await server.request('/v1/chat/completions', { ...body, messages: [{ role: 'user', content: prompt }] },
      { authorization: 'Bearer ' + reservation.key })
    await response.json()
    await expect.poll(() => server.api.reservationUsage()?.completed).toBe(1)
    server.api.stop()

    const reopened = reopenReceipt(file)
    expect(await reopened.status()).toBeNull()
    expect(reopened.reservation()).toBeNull()
    expect(reopened.reservationUsage()).toEqual(server.api.reservationUsage())
    expect(reopened.reservationUsage()).toMatchObject({
      id: reservation.id, state: 'ended', admitted: 1, completed: 1, upstreamRequests: 1,
      tokenUsage: { counted: 1, unreported: 0, input: 9, output: 4 },
    })
    const persisted = readFileSync(file, 'utf8')
    for (const secret of [reservation.key, server.connection.key, nativeKey, prompt, responseText]) {
      expect(persisted).not.toContain(secret)
    }

    await server.api.start()
    const next = await server.api.reserve()
    expect(reopenReceipt(file).reservationUsage()).toMatchObject({ id: next.id, admitted: 0, completed: 0 })
    expect(readFileSync(file, 'utf8')).not.toContain(reservation.id)
  })

  it('reports a restart when closing began before an engine request settled', async () => {
    const file = receiptFile()
    writeFileSync(file, JSON.stringify({ version: 1, usage: {
      id: '099e5e2a-ec48-4531-85ad-51044cb19a78', model, state: 'ended',
      admitted: 1, completed: 0, failed: 0, cancelled: 0, upstreamRequests: 1, upstreamElapsedMs: 0,
    } }))
    const reopened = reopenReceipt(file)
    expect(reopened.reservation()).toBeNull()
    expect(reopened.reservationUsage()).toMatchObject({ state: 'restarted', admitted: 1, upstreamRequests: 1,
      completed: 0, failed: 0, cancelled: 0 })
  })

  it('reopens a killed process with an unresolved request and preserves only observed outcomes', async () => {
    const file = receiptFile()
    const source = String.raw`
      import { createServer } from 'node:http'
      import { once } from 'node:events'
      import { LocalInference } from './src/main/local-inference.ts'
      const native = createServer((request, response) => {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write('data: {"private":"response","usage":{"prompt_tokens":99,"completion_tokens":99}}\n\n')
      })
      native.listen(0, '127.0.0.1')
      await once(native, 'listening')
      const handler = new LocalInference(async () => ({ model: 'fixture', route: async () => ({
        routeClass: 'local', model: 'fixture', baseURL: 'http://127.0.0.1:' + native.address().port + '/v1', apiKey: 'fixture-engine-key'
      }) }), process.argv[1])
      await handler.start()
      const lease = await handler.reserve()
      const response = await fetch(lease.origin + '/v1/chat/completions', {
        method: 'POST', headers: { authorization: 'Bearer ' + lease.key, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fixture', messages: [{ role: 'user', content: 'fixture-in-progress' }], stream: true }),
      })
      await response.body.getReader().read()
      process.send({ id: lease.id, status: response.status })
    `
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source, file], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    const exited = once(child, 'exit')
    try {
      const ready = await Promise.race([once(child, 'message').then(([value]) => value), exited.then(() => { throw new Error('Inference fixture exited before observing a request') })])
      expect(ready).toMatchObject({ status: 200 })
      const id = (ready as { id: string }).id
      expect(child.kill('SIGKILL')).toBe(true)
      await exited

      const reopened = reopenReceipt(file)
      expect(await reopened.status()).toBeNull()
      expect(reopened.reservation()).toBeNull()
      expect(reopened.reservationUsage()).toMatchObject({
        id, state: 'restarted', admitted: 1, completed: 0, failed: 0, cancelled: 0, upstreamRequests: 1, upstreamElapsedMs: 0,
        tokenUsage: { counted: 0, unreported: 0, input: 0, output: 0 },
      })
      const persisted = readFileSync(file, 'utf8')
      for (const privateValue of ['fixture-engine-key', 'fixture-in-progress', 'private']) expect(persisted).not.toContain(privateValue)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited
    }
  })

  it.each(['revokes', 'expires'] as const)('%s a live reservation, cancels its stream and restores ordinary access', async action => {
    const file = receiptFile()
    const server = await fixture(false, undefined, file, false, 1)
    if (action === 'expires') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const lease = await server.api.reserve()
    const headers = { authorization: `Bearer ${lease.key}` }
    const result = await server.request('/v1/chat/completions', { ...body, stream: true }, headers)
    expect(result.status).toBe(200)
    expect((await result.body?.getReader().read())?.done).toBe(false)
    expect((await server.request('/v1/messages', body, headers)).status).toBe(429)
    if (action === 'revokes') {
      expect(server.api.revokeReservation('different-reservation')).toBe(false)
      expect(server.api.revokeReservation(lease.id)).toBe(true)
    } else {
      vi.advanceTimersByTime(LOCAL_INFERENCE_RESERVATION.durationMs)
      vi.useRealTimers()
    }
    await expect.poll(server.closed).toBe(true)
    expect(server.api.reservation()).toBeNull()
    await expect.poll(() => server.api.reservationUsage()).toMatchObject({
      id: lease.id, state: 'ended', admitted: 1, completed: 0, failed: 0, cancelled: 1, upstreamRequests: 1,
    })
    const reopened = reopenReceipt(file)
    expect(reopened.reservation()).toBeNull()
    expect(reopened.reservationUsage()).toEqual(server.api.reservationUsage())
    expect((await server.request('/v1/models', undefined, headers)).status).toBe(401)
    expect((await server.request('/v1/messages', body)).status).toBe(200)
    const next = await server.api.reserve()
    expect(next.key).not.toBe(lease.key)
    expect(server.api.revokeReservation(lease.id)).toBe(false)
    expect(server.api.reservation()?.id).toBe(next.id)
  })

  it('keeps the reserved model fixed and clears credentials when the API stops', async () => {
    const server = await fixture()
    const lease = await server.api.reserve()
    const auth = { authorization: `Bearer ${lease.key}` }
    server.chooseModel('another-model')
    expect((await server.request('/v1/messages', { ...body, model: 'another-model' }, auth)).status).toBe(409)
    expect(server.forwarded()).toBe(0)
    server.api.stop()
    expect(server.api.reservation()).toBeNull()
    const restarted = await server.api.start()
    expect((await fetch(restarted.origin + '/v1/models', { headers: auth })).status).toBe(401)
  })

  it.each([false, true])('times out when the engine never sends headers (reserved %s)', async reserved => {
    const server = await fixture(true)
    const lease = reserved ? await server.api.reserve() : undefined
    const timeout = reserved ? LOCAL_INFERENCE_RESERVATION.requestTimeoutMs : 120_000
    const deadline = new AbortController()
    const original = AbortSignal.timeout
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === timeout ? deadline.signal : original(ms))
    const pending = server.request('/v1/chat/completions', body, lease === undefined ? undefined : { authorization: `Bearer ${lease.key}` })
    await expect.poll(server.forwarded).toBe(1)
    deadline.abort()
    expect((await pending).status).toBe(504)
    await expect.poll(server.closed).toBe(true)
  })

  it('cancels the engine stream when the client disconnects and releases the slot', async () => {
    const server = await fixture()
    const controller = new AbortController()
    const result = await server.request('/v1/chat/completions', { ...body, stream: true }, undefined, controller.signal)
    const reader = result.body?.getReader()
    expect((await reader?.read())?.done).toBe(false)
    await expect(server.api.reserve()).rejects.toThrow('Wait for the current inference request')
    expect((await server.request('/v1/responses', { model, input: 'Hello' })).status).toBe(429)
    controller.abort()
    await expect.poll(server.closed).toBe(true)
    expect((await server.request('/v1/messages', body)).status).toBe(200)
  })
})
