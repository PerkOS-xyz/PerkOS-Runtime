import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { listenBoard, type BoardChange } from '../src/main/core/board-queue'
import { journalPerformance, timed } from '../src/main/core/perf'

let ctx: Context
beforeEach(() => {
  vi.useFakeTimers()
  ctx = new Context()
})
afterEach(async () => {
  await ctx.fiber.dispose()
  vi.useRealTimers()
})

function change(revision: number, changes: BoardChange[], projectId = 'p'): void {
  ctx.emit('board/changed', { projectId, revision, changes })
}

it('filters fields and gathers the newest matching notice per id without a board payload', async () => {
  const received = vi.fn()
  listenBoard(ctx, 'status', { tasks: ['status'] }, 1_000, received)
  change(1, [{ topic: 'tasks', id: 't', fields: ['activity'] }])
  await vi.advanceTimersByTimeAsync(1_000)
  expect(received).not.toHaveBeenCalled()
  const task = { topic: 'tasks', id: 't', fields: ['status'] } as const
  change(2, [task])
  await vi.advanceTimersByTimeAsync(0)
  change(3, [task])
  const newest = { ...task, fields: ['status', 'dispatchState'] }
  change(4, [newest])
  change(5, [{ ...task, fields: ['activity'] }])
  change(6, [{ ...task, id: 'other' }])
  change(7, [task], 'another-project')
  await vi.advanceTimersByTimeAsync(999)
  expect(received).toHaveBeenCalledExactlyOnceWith([{ projectId: 'p', revision: 2, changes: [task] }])
  await vi.advanceTimersByTimeAsync(1)
  expect(received).toHaveBeenLastCalledWith([
    { projectId: 'p', revision: 6, changes: [newest, { ...task, id: 'other' }] },
    { projectId: 'another-project', revision: 7, changes: [task] },
  ])
  expect(received).toHaveBeenCalledTimes(2)
})

it('defers a write made inside an asynchronous listener until a later turn', async () => {
  let finish!: () => void
  const write = { topic: 'messages', id: 'message', fields: ['ok'] } as const
  const received = vi.fn(async () => {
    if (received.mock.calls.length !== 1) return
    await new Promise<void>(resolve => { finish = resolve })
    change(2, [write])
  })
  listenBoard(ctx, 'coordinator', { tasks: true, messages: true }, 2_000, received)
  const task = { topic: 'tasks', id: 't', fields: ['status'] } as const
  change(1, [task])
  await vi.advanceTimersByTimeAsync(2_000)
  expect(received).toHaveBeenCalledExactlyOnceWith([{ projectId: 'p', revision: 1, changes: [task] }])
  finish()
  await Promise.resolve()
  expect(received).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(received).toHaveBeenLastCalledWith([{ projectId: 'p', revision: 2, changes: [write] }])
  expect(received).toHaveBeenCalledTimes(2)
})

it('counts notices and batches by topic and listener and cancels a pending batch on disposal', async () => {
  let now = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  const write = vi.fn()
  const stopPerf = journalPerformance({ write })
  const received = vi.fn(async () => {
    now += 2
    await Promise.resolve()
    timed('board.read', () => {
      timed('task.read', () => { now += 4 })
    })
  })
  const stop = listenBoard(ctx, 'desktop', { messages: true, plans: true }, 5_000, received)
  const message = { topic: 'messages', id: 'm', fields: ['text'] } as const
  const plan = { topic: 'plans', id: 'p', fields: ['state'] } as const
  try {
    change(1, [message, plan])
    change(2, [message, plan])
    await vi.advanceTimersByTimeAsync(0)
    expect(received).toHaveBeenCalledExactlyOnceWith([{ projectId: 'p', revision: 2, changes: [message, plan] }])
    change(3, [message])
    stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(received).toHaveBeenCalledTimes(1)
    const totals = { notices: 3, batches: 1, mainThreadMs: 3 }
    expect(write).toHaveBeenCalledWith('info', 'perf.counters', { data: expect.objectContaining({
      'board.queue.messages': totals,
      'board.queue.messages.desktop': totals,
      'board.queue.plans': { ...totals, notices: 2 },
      'board.queue.plans.desktop': { ...totals, notices: 2 },
    }) })
  } finally {
    stopPerf()
    clock.mockRestore()
  }
})
