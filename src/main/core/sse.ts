/** Server-sent events as OpenAI-compatible servers stream them (`data: {...}` lines). */

/**
 * Yield the parsed JSON of each `data:` line until `data: [DONE]`.
 * @param body - the response body.
 * @returns each event's JSON payload.
 */
export async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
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
      if (line.startsWith('data:')) {
        const data = line.slice('data:'.length).trim()
        if (data === '[DONE]') return
        if (data !== '') yield JSON.parse(data) as unknown
      }
      newline = buffer.indexOf('\n')
    }
    if (done) return
  }
}
