export type InferencePath = '/v1/chat/completions' | '/v1/responses' | '/v1/messages' | '/v1/messages/count_tokens'

type Fields = Record<string, unknown>

function object(value: unknown): Fields {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object.')
  return value as Fields
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected a JSON array.')
  return value
}

function pick(value: Fields, keys: string[]): Fields {
  return Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]))
}

function block(value: unknown, path: InferencePath): Fields {
  const item = object(value)
  if (['text', 'input_text', 'output_text'].includes(String(item.type)) && typeof item.text === 'string') return { type: item.type, text: item.text }
  if (path.startsWith('/v1/messages')) {
    if (item.type === 'tool_use') return pick(item, ['type', 'id', 'name', 'input'])
    if (item.type === 'tool_result') return { ...pick(item, ['type', 'tool_use_id', 'is_error']), content: content(item.content, path) }
  }
  throw new Error('This endpoint accepts text and client function tools.')
}

function content(value: unknown, path: InferencePath): unknown {
  if (value === undefined || value === null || typeof value === 'string') return value
  return list(value).map(item => block(item, path))
}

function messages(value: unknown, path: InferencePath): Fields[] {
  return list(value).map(entry => {
    const message = object(entry)
    if (!['user', 'assistant', 'system', 'developer', 'tool', 'function'].includes(String(message.role))) throw new Error('Unsupported message role.')
    return {
      ...pick(message, ['type', 'id', 'status', 'role', 'name', 'tool_call_id']),
      content: content(message.content, path),
      ...(message.tool_calls === undefined ? {} : { tool_calls: list(message.tool_calls).map(call => {
        const item = object(call)
        if (item.type !== 'function') throw new Error('This endpoint accepts client function tools.')
        return { ...pick(item, ['type', 'id']), function: pick(object(item.function), ['name', 'arguments']) }
      }) }),
    }
  })
}

export function inferenceInput(path: InferencePath, value: unknown, model: string, maxTokens: number): Fields {
  const input = object(value)
  if (input.model !== model) throw new Error('Choose the model listed by this API.')
  if (input.background === true || input.store === true || input.previous_response_id !== undefined || input.conversation !== undefined) {
    throw new Error('Send conversation history with each request.')
  }
  const forwarded = pick(input, ['model', 'temperature', 'top_p', 'top_k', 'seed', 'stop', 'stop_sequences', 'stream', 'stream_options', 'tool_choice', 'parallel_tool_calls'])
  if (input.tools !== undefined) {
    forwarded.tools = list(input.tools).map(definition => {
      const tool = object(definition)
      if (path.startsWith('/v1/messages')) {
        if (tool.type !== undefined && tool.type !== 'custom') throw new Error('This endpoint accepts client function tools.')
        return pick(tool, ['name', 'description', 'input_schema'])
      }
      if (tool.type !== 'function') throw new Error('This endpoint accepts client function tools.')
      return path === '/v1/responses' ? pick(tool, ['type', 'name', 'description', 'parameters', 'strict'])
        : { type: 'function', function: pick(object(tool.function), ['name', 'description', 'parameters', 'strict']) }
    })
  }
  if (input.tool_choice !== undefined && typeof input.tool_choice !== 'string') {
    const choice = object(input.tool_choice)
    if (!['auto', 'any', 'none', 'tool', 'function', 'required'].includes(String(choice.type))) throw new Error('Unsupported tool choice.')
    forwarded.tool_choice = {
      ...pick(choice, ['type', 'name', 'disable_parallel_tool_use']),
      ...(choice.function === undefined ? {} : { function: pick(object(choice.function), ['name']) }),
    }
  }
  if (path === '/v1/responses') {
    forwarded.store = false
    if (typeof input.instructions === 'string') forwarded.instructions = input.instructions
    forwarded.input = typeof input.input === 'string' ? input.input : list(input.input).map(entry => {
      const item = object(entry)
      if (item.type === 'function_call') return pick(item, ['type', 'call_id', 'name', 'arguments', 'id', 'status'])
      if (item.type === 'function_call_output' && typeof item.output === 'string') return pick(item, ['type', 'call_id', 'output', 'id', 'status'])
      if (item.type !== undefined && item.type !== 'message') throw new Error('Unsupported Responses input item.')
      return messages([item], path)[0]
    })
  } else {
    forwarded.messages = messages(input.messages, path)
    if (path.startsWith('/v1/messages') && input.system !== undefined) forwarded.system = content(input.system, path)
  }
  if (input.reasoning_effort === 'none' || objectIfPresent(input.reasoning)?.effort === 'none' ||
      objectIfPresent(input.thinking)?.type === 'disabled' || objectIfPresent(input.chat_template_kwargs)?.enable_thinking === false) {
    forwarded.chat_template_kwargs = { enable_thinking: false }
  }
  if (path !== '/v1/messages/count_tokens') {
    const output = path === '/v1/responses' ? 'max_output_tokens'
      : path === '/v1/chat/completions' && input.max_completion_tokens !== undefined ? 'max_completion_tokens' : 'max_tokens'
    const limit = input[output] ?? Math.min(4096, maxTokens)
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > maxTokens) {
      throw new Error(`Set the output token limit between 1 and ${maxTokens}.`)
    }
    forwarded[output] = limit
  }
  return forwarded
}

function objectIfPresent(value: unknown): Fields | undefined {
  return value === undefined || value === null ? undefined : object(value)
}
