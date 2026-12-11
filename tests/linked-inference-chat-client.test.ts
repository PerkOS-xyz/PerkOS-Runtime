import { expect, it, vi } from 'vitest'
import { Nodes } from '../src/main/core/nodes'
import { LOCAL_INFERENCE_RESERVATION } from '../src/shared/contract'
import { LINKED_INFERENCE_CANCEL, LINKED_INFERENCE_CHUNK_BYTES, LINKED_INFERENCE_PULL, LINKED_INFERENCE_RESPONSE_BYTES,
  LINKED_INFERENCE_START, type LinkedInferenceBinding } from '../src/shared/linked-inference'

const binding: LinkedInferenceBinding = { projectId: 'project', seatId: 'builder', agentId: 'agent', revision: 'a'.repeat(64) }
const request = '{"model":"fixture","messages":[],"stream":true}'
const grant = 'fixture-grant'
const node = 'provider'
const headers = { status: 200, contentType: 'text/event-stream' }

function client(respond: (method: string) => unknown) {
  const rpc = vi.fn(async (_node: string, method: string, _args: unknown[], _identity?: string) => respond(method))
  const nodes = Object.create(Nodes.prototype) as Nodes
  Object.defineProperty(nodes, 'liveInference', { value: rpc })
  const open = (signal = new AbortController().signal, body = request) => nodes.linkedInferenceChat(node, grant, binding, body, signal)
  return { open, rpc }
}

it('starts once and pulls one bounded chunk only as the consumer reads', async () => {
  const messages = [{ chunk: 'YWJj' }, { chunk: 'ZA==' }, { done: true }]
  const { open, rpc } = client(method => method === LINKED_INFERENCE_START ? headers : messages.shift())
  const response = await open()
  expect(response.status).toBe(200)
  expect(response.headers.get('Content-Type')).toBe('text/event-stream')
  const [opening] = rpc.mock.calls
  expect(opening).toEqual([node, LINKED_INFERENCE_START, [grant, binding, expect.stringMatching(/^[a-f0-9-]{36}$/), request], undefined])
  const turn = opening![2][2]
  const reader = response.body!.getReader()
  await Promise.resolve()
  expect(rpc).toHaveBeenCalledTimes(1)
  await expect(reader.read()).resolves.toEqual({ done: false, value: Buffer.from('abc') })
  await Promise.resolve()
  expect(rpc.mock.calls).toHaveLength(2)
  await expect(reader.read()).resolves.toEqual({ done: false, value: Buffer.from('d') })
  await expect(reader.read()).resolves.toMatchObject({ done: true })
  expect(rpc.mock.calls.slice(1)).toEqual(Array(3).fill([node, LINKED_INFERENCE_PULL, [grant, binding, turn], undefined]))
})

it('refuses a cancelled or oversized request before sending Start', async () => {
  const { open, rpc } = client(() => headers)
  const stopped = new AbortController()
  stopped.abort()
  await expect(open(stopped.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await expect(open(undefined, 'é'.repeat(LOCAL_INFERENCE_RESERVATION.maxBodyBytes / 2 + 1))).rejects.toThrow('response is unavailable')
  expect(rpc).not.toHaveBeenCalled()
})

it('keeps only the status from provider errors and never retries a failed Start', async () => {
  const { open, rpc } = client(() => ({ status: 429 }))
  const response = await open()
  expect(response.status).toBe(429)
  expect(response.body).toBeNull()
  expect(rpc).toHaveBeenCalledOnce()
  const failing = client(method => {
    if (method === LINKED_INFERENCE_START) throw new Error('provider private details')
    return true
  })
  await expect(failing.open()).rejects.toThrow(/^The linked inference response is unavailable\.$/)
  expect(failing.rpc.mock.calls.map(([, method]) => method)).toEqual([LINKED_INFERENCE_START, LINKED_INFERENCE_CANCEL])
})

it('cancels while Start is pending and cleans up a late grant without a second Start', async () => {
  let start!: (value: typeof headers) => void
  const started = new Promise<typeof headers>(resolve => { start = resolve })
  let cancels = 0
  const { open, rpc } = client(method => {
    if (method === LINKED_INFERENCE_START) return started
    if (++cancels === 1) throw new Error('Lost cancellation reply')
    return true
  })
  const abort = new AbortController()
  const opening = open(abort.signal)
  abort.abort(new Error('private cancellation reason'))
  await expect(opening).rejects.toMatchObject({ name: 'AbortError', message: 'The linked inference request was cancelled.' })
  expect(cancels).toBe(1)
  start(headers)
  await expect.poll(() => cancels).toBe(2)
  expect(rpc.mock.calls.map(([, method]) => method)).toEqual([LINKED_INFERENCE_START, LINKED_INFERENCE_CANCEL, LINKED_INFERENCE_CANCEL])
  const startTurn = rpc.mock.calls[0]![2][2]
  expect(rpc.mock.calls.slice(1).map(([, , args]) => args)).toEqual(Array(2).fill([grant, binding, startTurn]))
})

it('cancels on consumer close without pulling and aborts an outstanding read without publishing the late bytes', async () => {
  const ordinary = client(method => method === LINKED_INFERENCE_START ? headers : true)
  const response = await ordinary.open()
  await response.body!.cancel()
  expect(ordinary.rpc.mock.calls.map(([, method]) => method)).toEqual([LINKED_INFERENCE_START, LINKED_INFERENCE_CANCEL])

  let respond!: (value: { chunk: string }) => void
  const delayed = new Promise<{ chunk: string }>(resolve => { respond = resolve })
  const { open, rpc } = client(method => method === LINKED_INFERENCE_START ? headers : method === LINKED_INFERENCE_PULL ? delayed : true)
  const abort = new AbortController()
  const streamed = await open(abort.signal)
  const reader = streamed.body!.getReader()
  const pending = reader.read()
  await expect.poll(() => rpc.mock.calls.some(([, method]) => method === LINKED_INFERENCE_PULL)).toBe(true)
  abort.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  respond({ chunk: 'YWJj' })
  await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' })
  expect(rpc.mock.calls.map(([, method]) => method)).toEqual([LINKED_INFERENCE_START, LINKED_INFERENCE_PULL, LINKED_INFERENCE_CANCEL])
})

it.each(['AA', 'AB==', 'AA== ', '', Buffer.alloc(LINKED_INFERENCE_CHUNK_BYTES + 1).toString('base64')])(
  'refuses a noncanonical, empty, or oversized chunk %#', async chunk => {
    const { open, rpc } = client(method => method === LINKED_INFERENCE_START ? headers : { chunk })
    const response = await open()
    await expect(response.arrayBuffer()).rejects.toThrow(/^The linked inference response is unavailable\.$/)
    expect(rpc.mock.calls.map(([, method]) => method)).toEqual([LINKED_INFERENCE_START, LINKED_INFERENCE_PULL, LINKED_INFERENCE_CANCEL])
  },
)

it('keeps remote error messages out of body read failures', async () => {
  const { open, rpc } = client(method => {
    if (method === LINKED_INFERENCE_START) return headers
    if (method === LINKED_INFERENCE_PULL) throw new Error('private provider detail')
    return true
  })
  await expect((await open()).text()).rejects.toThrow(/^The linked inference response is unavailable\.$/)
  expect(rpc.mock.calls.map(([, method]) => method)).toEqual([LINKED_INFERENCE_START, LINKED_INFERENCE_PULL, LINKED_INFERENCE_CANCEL])
})

it('enforces the total response limit across individually valid chunks', async () => {
  const full = Buffer.alloc(LINKED_INFERENCE_CHUNK_BYTES).toString('base64')
  const { open, rpc } = client(method => method === LINKED_INFERENCE_START ? headers : { chunk: full })
  const response = await open()
  const reader = response.body!.getReader()
  for (let read = 0; read < LINKED_INFERENCE_RESPONSE_BYTES / LINKED_INFERENCE_CHUNK_BYTES; read++) {
    const piece = await reader.read()
    expect(piece.value?.byteLength).toBe(LINKED_INFERENCE_CHUNK_BYTES)
  }
  await expect(reader.read()).rejects.toThrow(/^The linked inference response is unavailable\.$/)
  expect(rpc.mock.calls.at(-1)?.[1]).toBe(LINKED_INFERENCE_CANCEL)
})
