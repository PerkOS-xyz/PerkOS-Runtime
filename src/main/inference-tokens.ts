import { Transform } from 'node:stream'
import { LOCAL_INFERENCE_RESERVATION } from '../shared/contract'
import { field, usageOf } from './core/json'
import type { InferencePath } from './inference-input'

interface Tokens {
  input: number
  output: number
}

// A reservation bounds the number of responses contributing to the totals.
const maxTokens = Math.floor(Number.MAX_SAFE_INTEGER / LOCAL_INFERENCE_RESERVATION.requests)
const maxObservedBytes = 512 * 1024

function tokenCount(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maxTokens) return value
}

function both(input: unknown, output: unknown): Tokens | undefined {
  const prompt = tokenCount(input)
  const completion = tokenCount(output)
  if (prompt !== undefined && completion !== undefined) return { input: prompt, output: completion }
}

function jsonTokens(path: InferencePath, event: unknown): Tokens | undefined {
  if (path === '/v1/chat/completions') {
    const usage = usageOf(event)
    return both(usage?.prompt, usage?.output)
  }
  const usage = field(event, 'usage')
  return both(field(usage, 'input_tokens'), field(usage, 'output_tokens'))
}

function parseJson(value: string): unknown {
  try { return JSON.parse(value) as unknown }
  // Silent: accounting is optional when an engine omits or malforms its usage data.
  catch { return undefined }
}

function streamTokens(path: InferencePath, contents: string): Tokens | undefined {
  let chat: Tokens | undefined
  let messageInput: unknown
  let messageOutput: unknown
  for (const event of contents.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).replace(/^ /, '')).join('\n')
    if (!data) continue
    if (data === '[DONE]') return chat
    const frame = parseJson(data)
    const type = field(frame, 'type')
    if (type === 'error' || type === 'response.failed') return
    if (path === '/v1/chat/completions') chat = jsonTokens(path, frame) ?? chat
    else if (path === '/v1/responses' && type === 'response.completed') return jsonTokens(path, field(frame, 'response'))
    else if (path === '/v1/messages') {
      if (type === 'message_start') messageInput = field(field(field(frame, 'message'), 'usage'), 'input_tokens')
      if (type === 'message_delta') messageOutput = field(field(frame, 'usage'), 'output_tokens') ?? messageOutput
      if (type === 'message_stop') return both(messageInput, messageOutput)
    }
  }
}

export function observeInferenceTokens(path: InferencePath, contentType: string): {
  stream?: Transform
  tokens(): Tokens | undefined
} {
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase()
  if (mime !== 'application/json' && mime !== 'text/event-stream') return { tokens: () => undefined }
  let captured: Buffer[] | undefined = []
  let size = 0
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (captured !== undefined) {
        size += chunk.length
        if (size > maxObservedBytes) captured = undefined
        else captured.push(chunk)
      }
      done(null, chunk)
    },
  })
  return {
    stream,
    tokens: () => {
      if (captured === undefined) return
      const body = Buffer.concat(captured, size).toString('utf8')
      captured = undefined
      return mime === 'text/event-stream' ? streamTokens(path, body) : jsonTokens(path, parseJson(body))
    },
  }
}
