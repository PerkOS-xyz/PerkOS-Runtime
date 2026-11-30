import { describe, expect, it } from 'vitest'
import { connectionDrop, CONNECTION_RETRY_MS } from '../src/shared/runtime-exits'

describe('terminal model connection failures', () => {
  it.each([500, 502, 503, 504, 529])('recognizes HTTP %s', status => {
    expect(connectionDrop('unexpected status ' + status + ': upstream connect error')).toBe('server-error')
  })

  it.each([
    ['unexpected status 429: upstream rate limit', 'rate-limited'],
    ['API Error: 429 Too Many Requests', 'rate-limited'],
    ['429 tests passed', undefined],
    ['Reconnecting... 2/5 (unexpected status 503 Service Unavailable: upstream connect error or disconnect/reset before headers)', 'server-error'],
    ['Reconnecting... 2/5 (stream disconnected before completion: WebSocket protocol error: Connection reset without closing handshake)', 'stream-disconnected'],
    ['Connection reset without closing handshake', 'connection-reset'],
    ['Timed out while connecting to the model service', 'connect-timeout'],
    ['connect ETIMEDOUT 127.0.0.1', 'connect-timeout'],
    ['Running\nReconnecting... 2/5\n', 'reconnecting'],
    ['Reconnecting... 2/5\nTypecheck failed', undefined],
    ['The check timed out', undefined],
    ['500 tests failed', undefined],
    ['Command refused', undefined],
    ['The command stopped with code unknown.', undefined],
  ])('classifies %j', (message, kind) => {
    expect(connectionDrop(message)).toBe(kind)
  })

  it('waits two, five and fifteen minutes before the three retries', () => {
    expect(CONNECTION_RETRY_MS).toEqual([120_000, 300_000, 900_000])
  })
})
