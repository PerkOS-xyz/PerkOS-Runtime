/** Newline-delimited JSON, the streaming format of the Ollama API. */

/**
 * Split a byte stream into parsed JSON lines.
 * @param body - the response body.
 * @returns each non-empty line, parsed.
 */
export async function* ndjson(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    buffer += decoder.decode(value, { stream: !done })
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line !== '') yield JSON.parse(line) as unknown
      newline = buffer.indexOf('\n')
    }
    if (done) break
  }
  const rest = buffer.trim()
  if (rest !== '') yield JSON.parse(rest) as unknown
}

/**
 * Read a field from a parsed JSON object.
 * @param value - parsed JSON.
 * @param key - field name.
 * @returns the field value, or undefined.
 */
export function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined
}
