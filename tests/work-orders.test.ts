import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkOrders } from '../src/main/core/work-orders'

const order = { agentId: 'agent', folder: '/work', prompt: 'Build this.' }

beforeEach(() => vi.useFakeTimers({ now: 1000 }))
afterEach(() => vi.useRealTimers())

it('opens, takes and resolves an order with the exact hand-in text', async () => {
  const orders = new WorkOrders()
  expect(orders.take(order.agentId)).toBeUndefined()
  const offered = orders.offer(order)
  expect(orders.open(order.agentId)).toEqual({ ...order, offeredAt: 1000 })
  vi.advanceTimersByTime(20)
  const taken = { ...order, offeredAt: 1000, takenAt: 1020 }
  expect(orders.take(order.agentId)).toEqual(taken)
  expect(orders.open(order.agentId)).toEqual(taken)
  expect(orders.handIn(order.agentId, ' Done. ')).toBe(true)
  await expect(offered).resolves.toBe(' Done. ')
  expect(orders.open(order.agentId)).toBeUndefined()
  expect(orders.handIn(order.agentId, 'Again')).toBe(false)
})

it('refuses duplicate offers and blank summaries without losing the order', async () => {
  const orders = new WorkOrders()
  const offered = orders.offer(order)
  await expect(orders.offer(order)).rejects.toThrow('already has an open work order')
  expect(orders.handIn(order.agentId, '')).toBe(false)
  expect(orders.handIn(order.agentId, '  ')).toBe(false)
  expect(orders.handIn(order.agentId, 'Done')).toBe(true)
  await expect(offered).resolves.toBe('Done')
})

it('rejects a released order with the given reason', async () => {
  const orders = new WorkOrders()
  const offered = orders.offer(order)
  expect(orders.release(order.agentId, 'Disconnected.')).toBe(true)
  await expect(offered).rejects.toThrow('Disconnected.')
  expect(orders.open(order.agentId)).toBeUndefined()
  expect(orders.release(order.agentId, 'Again')).toBe(false)
})

it('rejects on abort even after being taken, and refuses a pre-aborted signal', async () => {
  const orders = new WorkOrders()
  const controller = new AbortController()
  const offered = orders.offer(order, { signal: controller.signal })
  orders.take(order.agentId)
  controller.abort()
  await expect(offered).rejects.toThrow('Stopped.')
  await expect(orders.offer(order, { signal: controller.signal })).rejects.toThrow('Stopped.')
  expect(orders.open(order.agentId)).toBeUndefined()
})

it('expires only untaken orders and allows a new offer after expiry', async () => {
  const orders = new WorkOrders()
  const offered = orders.offer(order, { takeWithinMs: 100 })
  vi.advanceTimersByTime(99)
  expect(orders.open(order.agentId)).toBeDefined()
  vi.advanceTimersByTime(1)
  await expect(offered).rejects.toThrow('The outside session did not take the task in time.')
  expect(orders.open(order.agentId)).toBeUndefined()

  const taken = orders.offer(order, { takeWithinMs: 100 })
  orders.take(order.agentId)
  vi.advanceTimersByTime(100)
  expect(orders.handIn(order.agentId, 'Done')).toBe(true)
  await expect(taken).resolves.toBe('Done')
})
