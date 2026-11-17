import { expect, it, vi } from 'vitest'
import { CheckLine } from '../src/main/core/check-line'

function latch() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

it('runs in request order and updates the task blocking each waiting card', async () => {
  const line = new CheckLine(), first = latch(), second = latch()
  const order: string[] = [], waiting = vi.fn()
  const a = line.run({ code: 'A' }, async () => { order.push('A'); await first.promise })
  const b = line.run({ code: 'B' }, async () => { order.push('B'); await second.promise })
  const c = line.run({ code: 'C', waiting }, async () => { order.push('C') })
  await Promise.resolve()
  expect(order).toEqual(['A'])
  expect(waiting).toHaveBeenLastCalledWith('A')
  first.release(); await a
  expect(order).toEqual(['A', 'B'])
  expect(waiting).toHaveBeenLastCalledWith('B')
  second.release(); await Promise.all([b, c])
  expect(order).toEqual(['A', 'B', 'C'])
})

it('removes a stopped waiter without running it or blocking the next task', async () => {
  const line = new CheckLine(), hold = latch(), stop = new AbortController()
  const a = line.run({ code: 'A' }, () => hold.promise)
  const checks = vi.fn(), next = vi.fn(async () => {})
  const b = line.run({ code: 'B', signal: stop.signal }, checks)
  const rejected = expect(b).rejects.toThrow()
  const c = line.run({ code: 'C' }, next)
  stop.abort(); await rejected
  hold.release(); await Promise.all([a, c])
  expect(checks).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledOnce()
})

it('releases the line when a check throws', async () => {
  const line = new CheckLine(), checks = vi.fn(async () => 42)
  const a = line.run({ code: 'A' }, async () => { throw new Error('broken') })
  const b = line.run({ code: 'B' }, checks)
  await expect(a).rejects.toThrow('broken')
  await expect(b).resolves.toBe(42)
})

it('journals one wait and one admission with milliseconds waited', async () => {
  const line = new CheckLine(), hold = latch(), write = vi.fn()
  const a = line.run({ code: 'A' }, () => hold.promise)
  const b = line.run({ code: 'B', log: { write } as any, fields: { taskCode: 'B' } }, async () => {})
  hold.release(); await Promise.all([a, b])
  expect(write.mock.calls.map(call => call[1])).toEqual(['check.waiting', 'check.started'])
  expect(write.mock.calls[1]![2]).toMatchObject({ taskCode: 'B', data: { durationMs: expect.any(Number) } })
})
