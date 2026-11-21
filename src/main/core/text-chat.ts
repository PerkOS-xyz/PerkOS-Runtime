import type { RuntimeChatRequest, RuntimeChunk } from './runtime'
import { field, usageOf } from './json'
import { concreteModel } from '../../shared/model'
import { sse } from './sse'

/** Shared text-only transport. No tool definitions, execution, workspace or local process. */
export async function* textChat(request: RuntimeChatRequest, endpoint: {
  id: string; label: string; baseUrl: string; key?: string; headers?: Record<string, string>; streamUsage?: boolean
}, responseFailure: (response: Response) => Promise<Error> = async response => new Error(`Model request failed (HTTP ${response.status}).`),
failure: (message: string) => Error = message => new Error(message)): AsyncGenerator<RuntimeChunk> {
  const messages = [
    ...(request.bot.instructions === '' ? [] : [{ role: 'system', content: request.bot.instructions }]),
    ...request.messages.map(message => ({ role: message.role, content: message.content })),
  ]
  let response: Response
  try {
    response = await fetch(`${endpoint.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        ...endpoint.headers,
        'content-type': 'application/json',
        ...(endpoint.key === undefined ? {} : { authorization: `Bearer ${endpoint.key}` }),
      },
      body: JSON.stringify({ model: request.model, messages, stream: true, ...(endpoint.streamUsage === true ? { stream_options: { include_usage: true } } : {}) }),
      signal: request.signal,
    })
  } catch (error) {
    if (request.signal.aborted) throw error
    throw failure(`Could not reach ${endpoint.label}.`)
  }
  if (!response.ok || response.body === null) throw await responseFailure(response)
  let thinking = false
  let identity: Extract<RuntimeChunk, { type: 'identity' }>['identity'] | undefined
  let tokens: ReturnType<typeof usageOf> | undefined
  for await (const event of sse(response.body)) {
    tokens = usageOf(event) ?? tokens
    const error = field(event, 'error')
    if (error !== undefined) throw failure(String(field(error, 'message') ?? 'The provider stopped the answer.'))
    const choices = field(event, 'choices')
    const delta = Array.isArray(choices) ? field(choices[0], 'delta') : undefined
    const content = field(delta, 'content')
    const hasText = typeof content === 'string' && content !== ''
    if (!hasText && !thinking) {
      const reasoning = field(delta, 'reasoning') ?? field(delta, 'reasoning_content')
      if (typeof reasoning === 'string' && reasoning !== '') {
        thinking = true
        yield { type: 'status', text: 'Thinking…' }
      }
    }
    const value = field(event, 'model')
    const reported = typeof value === 'string' ? concreteModel(value) : undefined
    const model = reported ?? (identity === undefined ? concreteModel(request.model) : undefined)
    const modelSource = reported ? 'reported' : 'flag'
    if (model !== undefined && (model !== identity?.model || modelSource !== identity.modelSource)) {
      identity = { model, modelSource }
      yield { type: 'identity', identity }
    }
    if (hasText) yield { type: 'text', delta: content }
  }
  if (tokens !== undefined) yield { type: 'usage', ...tokens, route: endpoint.id }
}
