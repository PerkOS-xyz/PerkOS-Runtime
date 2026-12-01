import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { CheckLine, autoSlots, loadCheckSlots, saveCheckSlots, testWorkers, type CheckSlot } from '../src/main/core/check-line'

function latch() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

/** A line on a computer with the given cores and load, with a fixed number of slots or Auto. */
function lineOf(setting: CheckLine['setting'], cores = 12, load = 0) {
  const line = new CheckLine({ cores: () => cores, load: () => load })
  line.setting = setting
  return line
}

it('keeps a merge check queued if its disk disconnects while a slot is occupied', async () => {
  const line = lineOf(1), active = latch()
  let connected = true
  const first = line.run({ code: 'A' }, () => active.promise)
  const run = vi.fn(async () => {})
  const queued = line.run({ code: 'B', kind: 'merge', canStart: () => connected }, run)
  connected = false
  active.release()
  await first
  expect(line.running).toBe(0)
  expect(line.depth).toBe(1)
  expect(run).not.toHaveBeenCalled()
  line.holdMergesForDisk(true)
  connected = true
  line.recheck()
  expect(line.depth).toBe(1)
  line.holdMergesForDisk(false)
  await queued
  expect(run).toHaveBeenCalledOnce()
})

it('holds queued merge checks for disk space and leaves running work alone', async () => {
  const line = lineOf(1)
  const running = latch()
  const active = line.run({ code: 'active', kind: 'merge' }, () => running.promise)
  const next = vi.fn(async () => {})
  const merge = line.run({ code: 'next', kind: 'merge' }, next)
  line.holdMergesForDisk(true)
  running.release()
  await active
  await line.run({ code: 'existing build', kind: 'build' }, async () => {})
  expect(next).not.toHaveBeenCalled()
  expect(line.depth).toBe(1)
  line.holdMergesForDisk(false)
  await merge
  expect(next).toHaveBeenCalledOnce()
})

it('runs in request order and updates the task blocking each waiting card', async () => {
  const line = lineOf(1), first = latch(), second = latch()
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

it('runs two checks at once with 2 slots and a third waits', async () => {
  const line = lineOf(2), first = latch(), second = latch()
  const order: string[] = [], waiting = vi.fn()
  const a = line.run({ code: 'A' }, async () => { order.push('A'); await first.promise })
  const b = line.run({ code: 'B' }, async () => { order.push('B'); await second.promise })
  const c = line.run({ code: 'C', waiting }, async () => { order.push('C') })
  await Promise.resolve()
  expect(order).toEqual(['A', 'B'])
  expect(line.running).toBe(2)
  expect(waiting).toHaveBeenCalledWith('A')
  second.release(); await b
  expect(order).toEqual(['A', 'B', 'C'])
  first.release(); await Promise.all([a, c])
  expect(line.running).toBe(0)
})

it('gives the next free slot to a merge check before an older build check', async () => {
  const line = lineOf(1), hold = latch()
  const order: string[] = []
  const a = line.run({ code: 'A', kind: 'build' }, () => hold.promise)
  const b = line.run({ code: 'B', kind: 'build' }, async () => { order.push('B') })
  const c = line.run({ code: 'C', kind: 'build' }, async () => { order.push('C') })
  expect(line.mergeWaitingOrRunning).toBe(false)
  const m1 = line.run({ code: 'M1', kind: 'merge' }, async () => {
    expect(line.mergeWaitingOrRunning).toBe(true)
    order.push('M1')
  })
  const m2 = line.run({ code: 'M2', kind: 'merge' }, async () => { order.push('M2') })
  expect(line.mergeWaitingOrRunning).toBe(true)
  hold.release()
  await Promise.all([a, b, c, m1, m2])
  expect(line.mergeWaitingOrRunning).toBe(false)
  expect(order).toEqual(['M1', 'M2', 'B', 'C'])
})

it('admits a deferred merge retry only when all ordinary checks have finished', async () => {
  const line = lineOf(2), first = latch(), second = latch(), last = latch()
  const retry = vi.fn(async () => {})
  const a = line.run({ code: 'A' }, () => first.promise)
  const b = line.run({ code: 'B' }, () => second.promise)
  const m = line.run({ code: 'retry', kind: 'merge', whenIdle: true }, retry)
  const c = line.run({ code: 'C', kind: 'build' }, () => last.promise)
  first.release(); await a
  second.release(); await b
  expect(retry).not.toHaveBeenCalled()
  last.release(); await Promise.all([c, m])
  expect(retry).toHaveBeenCalledOnce()
})

it('removes waiters whose notices throw and preserves the running result and queue order', async () => {
  const line = lineOf(1), hold = latch()
  const order: string[] = []
  const broken = vi.fn(async () => {})
  const a = line.run({ code: 'A' }, async () => { await hold.promise; return 42 })
  const initial = line.run({ code: 'initial', kind: 'merge', waiting: () => { throw new Error('initial wait') } }, broken)
  const initialRejected = expect(initial).rejects.toThrow('initial wait')
  const b = line.run({ code: 'B' }, async () => { order.push('B') })
  const updated = line.run({ code: 'updated', waiting: holder => {
    if (holder === 'M') throw new Error('updated wait')
  } }, broken)
  const updatedRejected = expect(updated).rejects.toThrow('updated wait')
  const c = line.run({ code: 'C' }, async () => { order.push('C') })
  const merge = line.run({ code: 'M', kind: 'merge' }, async () => { order.push('M') })
  hold.release()
  await expect(a).resolves.toBe(42)
  await Promise.all([initialRejected, updatedRejected, b, c, merge])
  expect(broken).not.toHaveBeenCalled()
  expect(order).toEqual(['M', 'B', 'C'])
})

it('runs checks and releases the slot when ready and log notices throw', async () => {
  const line = lineOf(1), hold = latch()
  const fail = () => { throw new Error('notice failed') }
  const waiting = vi.fn(), ready = vi.fn(fail), write = vi.fn(fail)
  const order: string[] = []
  const a = line.run({ code: 'A' }, () => hold.promise)
  const b = line.run({ code: 'B', waiting, ready, log: { write } as any }, async () => { order.push('B'); return 42 })
  const c = line.run({ code: 'C' }, async () => { order.push('C') })
  hold.release()
  await expect(b).resolves.toBe(42)
  await Promise.all([a, c])
  expect(waiting).toHaveBeenCalledWith('A')
  expect(ready).toHaveBeenCalledOnce()
  expect(write.mock.calls).toHaveLength(2)
  expect(order).toEqual(['B', 'C'])
})

it('releases a slot when its next turn is aborted during handoff', async () => {
  const line = lineOf(1), hold = latch(), stop = new AbortController()
  const a = line.run({ code: 'A' }, () => hold.promise)
  const skipped = vi.fn(async () => {})
  const b = line.run({ code: 'B', signal: stop.signal }, skipped)
  const rejected = expect(b).rejects.toThrow('stopped during handoff')
  const c = line.run({ code: 'C', waiting: holder => {
    if (holder === 'B') stop.abort(new Error('stopped during handoff'))
  } }, async () => 42)
  hold.release()
  await Promise.all([a, rejected, expect(c).resolves.toBe(42)])
  expect(skipped).not.toHaveBeenCalled()
})

it('picks 1, 2 and 3 slots for 4, 12 and 14 cores, and one less under high load, never 0', () => {
  expect(autoSlots(4, 0.1)).toBe(1)
  expect(autoSlots(7, 0.1)).toBe(1)
  expect(autoSlots(8, 0.1)).toBe(2)
  expect(autoSlots(12, 0.1)).toBe(2)
  expect(autoSlots(14, 0.1)).toBe(3)
  expect(autoSlots(4, 2)).toBe(1)
  expect(autoSlots(12, 0.9)).toBe(1)
  expect(autoSlots(14, 0.81)).toBe(2)
  expect(autoSlots(14, 0.8)).toBe(3)
  expect(lineOf('auto', 12, 0).slots()).toBe(2)
  expect(lineOf('auto', 12, 12).slots()).toBe(1)
  expect(lineOf('auto', 4, 100).slots()).toBe(1)
  expect(lineOf(3, 4, 100).slots()).toBe(3)
})

it('reads the load each time a slot is handed out', async () => {
  let load = 0
  const line = new CheckLine({ cores: () => 12, load: () => load })
  const first = latch(), order: string[] = []
  const a = line.run({ code: 'A' }, async ({ workers }) => { expect(workers).toBe(2); order.push('A'); await first.promise })
  load = 12
  expect(line.status()).toMatchObject({ slots: 1, workers: 1 })
  const b = line.run({ code: 'B' }, async ({ workers }) => { expect(workers).toBe(1); order.push('B') })
  await Promise.resolve()
  expect(order).toEqual(['A'])
  first.release(); await Promise.all([a, b])
  expect(order).toEqual(['A', 'B'])
})

it.each(['build', 'merge'] as const)('caps %s check workers at free cores', async kind => {
  await lineOf(1, 14, 10.4).run({ code: 'check', kind }, async slot => {
    expect(slot.workers).toBe(3)
  })
})

it('shares the free core budget between concurrent checks', async () => {
  const line = lineOf(2, 14, 10)
  const build = line.run({ code: 'build', kind: 'build' }, async slot => slot.workers)
  const merge = line.run({ code: 'merge', kind: 'merge' }, async slot => slot.workers)
  await expect(Promise.all([build, merge])).resolves.toEqual([2, 2])
})

it('gives each check a worker limit that follows the slots', async () => {
  expect(testWorkers(12, 1)).toBe(12)
  expect(testWorkers(12, 2)).toBe(6)
  expect(testWorkers(14, 3)).toBe(4)
  expect(testWorkers(2, 4)).toBe(1)
  const seen: CheckSlot[] = []
  await lineOf(2, 12).run({ code: 'A' }, async slot => { seen.push(slot) })
  await lineOf(3, 12).run({ code: 'B' }, async slot => { seen.push(slot) })
  await lineOf('auto', 4).run({ code: 'C' }, async slot => { seen.push(slot) })
  expect(seen.map(slot => slot.workers)).toEqual([2, 2, 4])
  expect(lineOf(2, 12).status()).toEqual({ setting: 2, slots: 2, cores: 12, workers: 2 })
})

it('removes a stopped waiter without running it or blocking the next task', async () => {
  const line = lineOf(1), hold = latch(), stop = new AbortController()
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

it('frees the slot of a running check that is stopped', async () => {
  const line = lineOf(1), stop = new AbortController(), running = latch()
  const a = line.run({ code: 'A', signal: stop.signal }, () => new Promise<void>((_, reject) => {
    stop.signal.addEventListener('abort', () => reject(new Error('Stopped.')))
    running.release()
  }))
  const next = vi.fn(async () => {})
  const b = line.run({ code: 'B' }, next)
  await running.promise
  expect(next).not.toHaveBeenCalled()
  stop.abort()
  await expect(a).rejects.toThrow('Stopped.')
  await b
  expect(next).toHaveBeenCalledOnce()
})

it('releases the line when a check throws', async () => {
  const line = lineOf(1), checks = vi.fn(async () => 42)
  const a = line.run({ code: 'A' }, async () => { throw new Error('broken') })
  const b = line.run({ code: 'B' }, checks)
  await expect(a).rejects.toThrow('broken')
  await expect(b).resolves.toBe(42)
})

it('journals one wait and one admission with milliseconds waited, naming the task holding the slot', async () => {
  const line = lineOf(1), hold = latch(), write = vi.fn(), waiting = vi.fn()
  const a = line.run({ code: 'A' }, () => hold.promise)
  const b = line.run({ code: 'B', waiting, log: { write } as any, fields: { taskCode: 'B' } }, async () => {})
  hold.release(); await Promise.all([a, b])
  expect(write.mock.calls.map(call => call[1])).toEqual(['check.waiting', 'check.started'])
  expect(write.mock.calls[0]![2]).toMatchObject({ taskCode: 'B', data: { runningTaskCode: 'A', tasksAhead: 1 } })
  expect(write.mock.calls[1]![2]).toMatchObject({ taskCode: 'B', data: { durationMs: expect.any(Number) } })
  expect(waiting).toHaveBeenCalledWith('A')
})

it('tells a waiting turn the task now holding the slot when a check ends and the computer is still busy', async () => {
  let load = 0
  const line = new CheckLine({ cores: () => 12, load: () => load })
  const first = latch(), second = latch(), waiting = vi.fn(), order: string[] = []
  const a = line.run({ code: 'A' }, () => first.promise)
  const b = line.run({ code: 'B' }, () => second.promise)
  load = 12
  const c = line.run({ code: 'C', waiting }, async () => { order.push('C') })
  expect(waiting).toHaveBeenLastCalledWith('A')
  first.release(); await a
  expect(order).toEqual([])
  expect(waiting).toHaveBeenLastCalledWith('B')
  expect(waiting).toHaveBeenCalledTimes(2)
  second.release(); await Promise.all([b, c])
  expect(order).toEqual(['C'])
})

it('starts a waiting check when more slots are chosen and workers are available', async () => {
  const line = lineOf(1, 12, 10), hold = latch(), next = vi.fn(async () => {})
  const a = line.run({ code: 'A' }, () => hold.promise)
  const b = line.run({ code: 'B' }, next)
  await Promise.resolve()
  expect(next).not.toHaveBeenCalled()
  line.choose(2)
  await b
  expect(next).toHaveBeenCalledOnce()
  hold.release(); await a
})

it('does not journal a wait when a slot is free', async () => {
  const line = lineOf(2), hold = latch(), write = vi.fn()
  const a = line.run({ code: 'A' }, () => hold.promise)
  await line.run({ code: 'B', log: { write } as any }, async () => {})
  expect(write.mock.calls.map(call => call[1])).toEqual(['check.started'])
  expect(write.mock.calls[0]?.[2]).toMatchObject({ data: { waited: false, tasksAhead: 0, durationMs: 0 } })
  hold.release(); await a
})

it('keeps the setting on this computer, Auto when missing or unreadable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-slots-'))
  try {
    const line = lineOf(3)
    loadCheckSlots(dir, line)
    expect(line.setting).toBe('auto')
    saveCheckSlots(dir, 2, line)
    line.setting = 'auto'
    loadCheckSlots(dir, line)
    expect(line.setting).toBe(2)
    for (const stored of ['{"setting":7}', 'not json']) {
      writeFileSync(join(dir, 'check-slots.json'), stored)
      loadCheckSlots(dir, line)
      expect(line.setting).toBe('auto')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('finishes active checks while holding new builder checks for an update', async () => {
  const line = lineOf(1)
  const active = latch()
  const first = line.run({ code: 'ACTIVE' }, () => active.promise)
  await Promise.resolve()
  line.holdForUpdate(true)
  const controller = new AbortController()
  const started = vi.fn()
  const queued = line.run({ code: 'WAIT', kind: 'build', signal: controller.signal }, async () => { started() })
  const stopped = expect(queued).rejects.toThrow('Paused for an app update')
  active.release()
  await first
  expect(started).not.toHaveBeenCalled()
  controller.abort(new Error('Paused for an app update'))
  await stopped
  line.holdForUpdate(false)
  await line.run({ code: 'AFTER' }, async () => { started() })
  expect(started).toHaveBeenCalledOnce()
})

it.each([2, 3, 4])('shares a %i-worker budget and queues checks even with slots available', async budget => {
  const line = new CheckLine({ cores: () => 16, load: () => 0 }, budget)
  line.choose(4)
  const hold = latch(), stop = new AbortController()
  const active = Array.from({ length: budget }, (_, index) =>
    line.run({ code: String(index), kind: index === 0 ? 'build' : 'merge' }, async ({ workers }) => {
      expect(workers).toBe(1)
      await hold.promise
    }))
  const skipped = vi.fn(async () => {})
  const canceled = line.run({ code: 'canceled', kind: 'merge', signal: stop.signal }, skipped)
  const rejected = expect(canceled).rejects.toThrow('canceled')
  const write = vi.fn()
  const next = vi.fn(async ({ workers }: CheckSlot) => workers)
  const delayed = line.run({ code: 'delayed', kind: 'merge', log: { write } as any }, next)
  expect(line.running).toBe(budget)
  expect(line.depth).toBe(2)
  expect(next).not.toHaveBeenCalled()
  stop.abort(new Error('canceled'))
  await rejected
  expect(line.depth).toBe(1)
  hold.release()
  await Promise.all(active)
  await expect(delayed).resolves.toBe(1)
  expect(skipped).not.toHaveBeenCalled()
  expect(write.mock.calls[1]?.[2]).toMatchObject({ data: { waited: true, workerCap: 1 } })
  expect(line.running).toBe(0)
})

it('keeps existing worker reservations when the slot setting changes', async () => {
  const line = lineOf(1, 16), hold = latch()
  const first = line.run({ code: 'build' }, async ({ workers }) => {
    expect(workers).toBe(4)
    await hold.promise
  })
  line.choose(4)
  const merge = vi.fn(async ({ workers }: CheckSlot) => workers)
  const next = line.run({ code: 'merge', kind: 'merge' }, merge)
  await Promise.resolve()
  expect(merge).not.toHaveBeenCalled()
  hold.release()
  await first
  await expect(next).resolves.toBe(1)
})
