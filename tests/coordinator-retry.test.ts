import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'

const peers = vi.hoisted(() => [] as any[])
vi.mock('node:fs/promises', () => ({ readFile: async () => '{"token":"test"}' }))
vi.mock('ws', () => ({ WebSocket: class extends EventEmitter {
  static OPEN = 1
  readyState = 0
  constructor() { super(); peers.push(this) }
  emit(event: string, ...args: any[]): boolean {
    if (event === 'open') this.readyState = 1
    if (event === 'close') this.readyState = 3
    return super.emit(event, ...args)
  }
  send(): void {}
  terminate(): void { this.emit('error', new Error('closed')); this.emit('close') }
} }))
import { Coordinator } from '../src/coordinator/client'

afterEach(() => { peers.length = 0; vi.useRealTimers() })

it('warns that a timed-out request may still have been applied', async () => {
  vi.useFakeTimers()
  const client = new Coordinator()
  const call = client.call('tasks.stop', ['TASK-1'])
  const rejection = expect(call).rejects.toHaveProperty(
    'message',
    'PerkOS did not answer in time. The request may still have been applied. Read the board before retrying.'
  )
  await vi.advanceTimersByTimeAsync(0)
  peers[0].emit('open')
  await vi.advanceTimersByTimeAsync(30000)
  await rejection
  client.close()
})

it('ends a pending wait when a linked computer cannot replay its history', async () => {
  vi.useFakeTimers()
  const client = new Coordinator()
  const initial = client.connect()
  await vi.advanceTimersByTimeAsync(0)
  peers[0].emit('open')
  await initial
  const waiting = client.wait(['TASK-1'], ['finished'])
  await vi.advanceTimersByTimeAsync(0)
  peers[0].emit('message', JSON.stringify({ seq: 4, event: { type: 'node/reset', nodeId: 'linked' } }))
  await expect(waiting).resolves.toBe('Event history expired. Read the board, then wait again.')
  client.close()
})

it('backs off failed reconnects, caps at 30 seconds and resets on open', async () => {
  vi.useFakeTimers()
  const client = new Coordinator()
  const initial = client.connect()
  await vi.advanceTimersByTimeAsync(0)
  peers[0].emit('open')
  await initial
  const waiting = client.wait([], [], 600000)
  await vi.advanceTimersByTimeAsync(0)
  peers[0].emit('close')
  for (const delay of [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    const count = peers.length
    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(peers).toHaveLength(count)
    await vi.advanceTimersByTimeAsync(1)
    expect(peers).toHaveLength(count + 1)
    peers.at(-1).terminate()
  }
  await vi.advanceTimersByTimeAsync(30000)
  peers.at(-1).emit('open')
  await vi.advanceTimersByTimeAsync(0)
  peers.at(-1).emit('close')
  const count = peers.length
  await vi.advanceTimersByTimeAsync(500)
  expect(peers).toHaveLength(count + 1)
  client.close()
  await waiting
})

it.each([401, 403])('stops after %s until another call', async statusCode => {
  vi.useFakeTimers()
  const client = new Coordinator()
  const initial = client.connect()
  await vi.advanceTimersByTimeAsync(0)
  peers[0].emit('open')
  await initial
  const waiting = client.wait([], [], 600000)
  await vi.advanceTimersByTimeAsync(0)
  peers[0].emit('close')
  await vi.advanceTimersByTimeAsync(500)
  peers[1].emit('unexpected-response', {}, { statusCode, resume() {} })
  await vi.advanceTimersByTimeAsync(60000)
  expect(peers).toHaveLength(2)
  const call = client.call('tasks.list').catch(() => {})
  await vi.advanceTimersByTimeAsync(0)
  expect(peers).toHaveLength(3)
  client.close()
  await call
  await waiting
})

it('does not reconnect while idle', async () => {
  vi.useFakeTimers()
  const client = new Coordinator()
  const initial = client.connect()
  await vi.advanceTimersByTimeAsync(0)
  peers[0].emit('open')
  await initial
  peers[0].emit('close')
  await vi.advanceTimersByTimeAsync(60000)
  expect(peers).toHaveLength(1)
  client.close()
})
