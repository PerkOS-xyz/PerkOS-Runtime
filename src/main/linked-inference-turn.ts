import { LOCAL_INFERENCE_RESERVATION } from '../shared/contract'
import { LINKED_INFERENCE_CHUNK_BYTES, LINKED_INFERENCE_RESPONSE_BYTES, type LinkedInferenceChunk, type LinkedInferenceStart } from '../shared/linked-inference'

/** One live response. The consumer pulls bounded chunks in order. */
export class LinkedInferenceTurn {
  private readonly controller = new AbortController()
  private readonly signal: AbortSignal
  private reader?: ReadableStreamDefaultReader<Uint8Array>
  private remainder = Buffer.alloc(0)
  private bytes = 0
  private reading = false

  constructor(readonly id: string, connection: AbortSignal, ended: () => void) {
    this.signal = AbortSignal.any([this.controller.signal, connection, AbortSignal.timeout(LOCAL_INFERENCE_RESERVATION.requestTimeoutMs)])
    this.signal.addEventListener('abort', () => {
      ended()
      this.remainder = Buffer.alloc(0)
      // Silent: The turn has ended even if the reader has already closed with an error.
      void this.reader?.cancel().catch(() => {})
    }, { once: true })
  }

  async start(open: (signal: AbortSignal) => Promise<Response>): Promise<LinkedInferenceStart> {
    this.signal.throwIfAborted()
    try {
      const response = await open(this.signal)
      if (this.signal.aborted) {
        await response.body?.cancel()
        this.signal.throwIfAborted()
      }
      if (!response.ok) {
        await response.body?.cancel()
        this.close()
        return { status: response.status >= 400 && response.status < 500 ? response.status : 502 }
      }
      const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
      if (response.body === null || (contentType !== 'application/json' && contentType !== 'text/event-stream')) {
        await response.body?.cancel()
        throw new Error('The model returned an unsupported response.')
      }
      this.reader = response.body.getReader()
      this.signal.throwIfAborted()
      return { status: 200, contentType }
    } catch (error) {
      this.close()
      throw error
    }
  }

  async pull(): Promise<LinkedInferenceChunk> {
    this.signal.throwIfAborted()
    const reader = this.reader
    if (reader === undefined || this.reading) throw new Error('Finish the pending inference call first.')
    this.reading = true
    try {
      if (this.remainder.length === 0) {
        const next = await reader.read()
        this.signal.throwIfAborted()
        if (next.done) {
          this.close()
          return { done: true }
        }
        this.bytes += next.value.byteLength
        if (next.value.byteLength === 0 || this.bytes > LINKED_INFERENCE_RESPONSE_BYTES) {
          throw new Error('The model returned an invalid linked inference chunk.')
        }
        this.remainder = Buffer.from(next.value)
      }
      const chunk = this.remainder.subarray(0, LINKED_INFERENCE_CHUNK_BYTES).toString('base64')
      this.remainder = this.remainder.subarray(LINKED_INFERENCE_CHUNK_BYTES)
      return { chunk }
    } catch (error) {
      this.close()
      throw error
    } finally { this.reading = false }
  }

  close(): void { this.controller.abort() }
}
