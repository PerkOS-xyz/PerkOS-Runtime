import { describe, expect, it } from 'vitest'
import { LINK_QUEUE_CHARS, LINK_QUEUE_EVENTS, LinkQueue } from '../src/main/core/link-queue'

describe('LinkQueue', () => {
  it('keeps only the newest waiting copy of a board and keeps event order', () => {
    const queue = new LinkQueue()
    queue.push('board-1 v1', 'node:a:tasks:p1')
    queue.push('event s11')
    queue.push('board-1 v2', 'node:a:tasks:p1')
    queue.push('board-2 v1', 'node:a:tasks:p2')
    expect([queue.shift(), queue.shift(), queue.shift(), queue.shift()]).toEqual(['event s11', 'board-1 v2', 'board-2 v1', undefined])
    expect(queue.queuedChars).toBe(0)
  })

  it('stays under the size cap through 200 changes of one relayed board while nothing is read', () => {
    const queue = new LinkQueue()
    const board = 'x'.repeat(4 * 1024 * 1024)
    for (let change = 0; change < 200; change++) expect(queue.push(board + change, 'node:a:tasks:p1')).toBe(true)
    expect(queue.length).toBe(1)
    expect(queue.queuedChars).toBeLessThan(LINK_QUEUE_CHARS)
  })

  it('holds a first sync of 457 events and 37 MB without reporting full', () => {
    const queue = new LinkQueue()
    const event = 'z'.repeat(Math.ceil(37 * 1024 * 1024 / 457))
    for (let index = 0; index < 457; index++) expect(queue.push(event, `tasks:p${index}`)).toBe(true)
  })

  it('reports full past the size cap, counting what the socket already holds', () => {
    const queue = new LinkQueue()
    const big = 'y'.repeat(LINK_QUEUE_CHARS / 4)
    expect(queue.push(big, 'node:a:tasks:p1')).toBe(true)
    expect(queue.push(big, 'node:a:tasks:p2')).toBe(true)
    expect(queue.push(big, 'node:a:tasks:p3', LINK_QUEUE_CHARS / 2)).toBe(false)
  })

  it('reports full past the event count, and events without a key are never dropped', () => {
    const queue = new LinkQueue()
    for (let event = 0; event < LINK_QUEUE_EVENTS; event++) expect(queue.push(`e${event}`)).toBe(true)
    expect(queue.push('one more')).toBe(false)
    expect(queue.length).toBe(LINK_QUEUE_EVENTS + 1)
    queue.clear()
    expect(queue.length).toBe(0)
    expect(queue.queuedChars).toBe(0)
  })
})
