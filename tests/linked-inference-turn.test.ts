import { expect, it } from 'vitest'
import { LinkedInferenceTurn } from '../src/main/linked-inference-turn'
import { LINKED_INFERENCE_CHUNK_BYTES, LINKED_INFERENCE_RESPONSE_BYTES } from '../src/shared/linked-inference'

it('reads on demand and splits a large provider chunk into bounded frames', async () => {
  const bytes = Buffer.from('✅'.repeat(LINKED_INFERENCE_CHUNK_BYTES), 'utf8')
  const payload = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close() } })
  const turn = new LinkedInferenceTurn('turn', new AbortController().signal, () => {})
  await expect(turn.start(async () => new Response(payload, { headers: { 'content-type': 'application/json' } })))
    .resolves.toEqual({ status: 200, contentType: 'application/json' })

  const parts = []
  for (let i = 0; i < 3; i++) {
    const frame = await turn.pull()
    expect(frame).toHaveProperty('chunk')
    if ('chunk' in frame) {
      const chunk = Buffer.from(frame.chunk, 'base64')
      expect(chunk.length).toBe(LINKED_INFERENCE_CHUNK_BYTES)
      parts.push(chunk)
    }
  }
  expect(Buffer.concat(parts)).toEqual(bytes)
  await expect(turn.pull()).resolves.toEqual({ done: true })
})

it('terminates a response that exceeds the total byte limit', async () => {
  const controller = new AbortController()
  const turn = new LinkedInferenceTurn('turn', new AbortController().signal, () => controller.abort())
  const payload = new Uint8Array(LINKED_INFERENCE_RESPONSE_BYTES + 1)
  await turn.start(async () => new Response(payload, { headers: { 'content-type': 'text/event-stream' } }))
  await expect(turn.pull()).rejects.toThrow('invalid linked inference chunk')
  expect(controller.signal.aborted).toBe(true)
})
