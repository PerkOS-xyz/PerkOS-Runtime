import { expect, it, vi } from 'vitest'
import { openLinkedInferenceRuntime } from '../src/main/core/reserved-inference-runtime'
import type { EngineRoute } from '../src/main/core/runtime'
import { LOCAL_INFERENCE_RESERVATION as limits } from '../src/shared/contract'
import type { LinkedInferenceModels } from '../src/shared/linked-inference'

const model = 'linked-fixture'
const sample = { model, messages: [{ role: 'user', content: 'Reply to this synthetic turn.' }], stream: true }
const payload = JSON.stringify(sample)
const metadata: LinkedInferenceModels = { model, contextWindow: 12_288, maxBodyBytes: limits.maxBodyBytes,
  maxOutputTokens: limits.maxOutputTokens, requestsLeft: limits.requests }

function request(route: EngineRoute, body = payload, path = '/chat/completions', token = route.apiKey) {
  return fetch(route.baseURL + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body })
}

it('opens an Ask-first tool route for the linked model and passes only validated chat to the provider', async () => {
  const models = vi.fn(async () => metadata)
  const chat = vi.fn(async (_body: string, _signal: AbortSignal) => new Response('data: {"delta":"fixture"}\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  }))
  const connection = await openLinkedInferenceRuntime({ model, signal: new AbortController().signal, models, chat })
  try {
    const status = await connection.runtime.status()
    expect(status).toMatchObject({ id: 'reserved-inference', state: 'ready', defaultModel: model, local: false, tools: true, accessLevels: ['ask'] })
    expect(status.routeClass).toBeUndefined()
    expect(connection.runtime.contextWindow?.(model)).toBe(metadata.contextWindow)
    const route = await connection.runtime.route!(model)
    expect(new URL(route.baseURL).hostname).toBe('127.0.0.1')
    expect(route.routeClass).toBeUndefined()
    expect(route.maxTokens).toBe(limits.maxOutputTokens)
    await expect(connection.runtime.route!('other-model')).rejects.toThrow('authorized')
    await expect(connection.runtime.route!(model, [route.id])).rejects.toThrow('authorized')
    expect((await request(route, payload, '/chat/completions', 'wrong-key')).status).toBe(401)
    expect((await request(route, payload, '/responses')).status).toBe(404)
    expect((await request(route, JSON.stringify({ ...sample, model: 'other-model' }))).status).toBe(400)
    expect((await request(route, JSON.stringify({ ...sample, max_completion_tokens: limits.maxOutputTokens + 1 }))).status).toBe(400)
    expect((await request(route, JSON.stringify({ ...sample, messages: [{ role: 'user', content: 'é'.repeat(limits.maxBodyBytes) }] }))).status).toBe(413)
    expect(chat).not.toHaveBeenCalled()

    const response = await request(route)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(await response.text()).toBe('data: {"delta":"fixture"}\n\n')
    expect(chat).toHaveBeenCalledExactlyOnceWith(payload, expect.any(AbortSignal))
    expect(models.mock.calls.length).toBeGreaterThanOrEqual(2)
  } finally {
    connection.close()
  }
})

it.each([
  { model: 'different-model' },
  { requestsLeft: 0 },
  { maxBodyBytes: limits.maxBodyBytes + 1 },
  { maxOutputTokens: limits.maxOutputTokens + 1 },
  { contextWindow: limits.maxOutputTokens },
])('refuses the linked route before opening on invalid metadata %j', async override => {
  const chat = vi.fn()
  await expect(openLinkedInferenceRuntime({ model, signal: new AbortController().signal,
    models: async () => ({ ...metadata, ...override }), chat })).rejects.toThrow('could not be confirmed')
  expect(chat).not.toHaveBeenCalled()
})

it('lets the final admitted response finish while rejecting a further generation after its quota reaches zero', async () => {
  let finish!: () => void
  let remaining = 1
  const models = vi.fn(async () => ({ ...metadata, requestsLeft: remaining }))
  const chat = vi.fn(async () => {
    remaining--
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"delta":"last"}\n\n'))
        finish = () => controller.close()
      },
    }), { headers: { 'content-type': 'text/event-stream' } })
  })
  const connection = await openLinkedInferenceRuntime({ model, signal: new AbortController().signal, models, chat })
  try {
    const route = await connection.runtime.route!(model)
    const response = await request(route)
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('last')
    expect(await connection.runtime.status()).toMatchObject({ state: 'ready' })
    expect((await request(route)).status).toBe(429)
    finish()
    expect((await reader.read()).done).toBe(true)
    expect((await request(route)).status).toBe(503)
    expect(await connection.runtime.status()).toMatchObject({ state: 'unavailable' })
    expect(chat).toHaveBeenCalledOnce()
  } finally {
    connection.close()
  }
})

it.each(['holder stops', 'provider changes context'] as const)('closes the relay when the %s', async reason => {
  const stopped = new AbortController()
  let context = metadata.contextWindow
  const chat = vi.fn()
  const models = vi.fn(async () => ({ ...metadata, contextWindow: context }))
  const connection = await openLinkedInferenceRuntime({ model, signal: stopped.signal, models, chat })
  try {
    const route = await connection.runtime.route!(model)
    if (reason === 'holder stops') stopped.abort()
    else context++
    expect(await connection.runtime.status()).toMatchObject({ state: 'unavailable' })
    await expect(request(route)).rejects.toThrow()
    expect(chat).not.toHaveBeenCalled()
  } finally {
    stopped.abort()
    connection.close()
  }
})
