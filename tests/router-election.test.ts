import { expect, it } from 'vitest'
import type { Task } from '../src/shared/contract'
import { electRouter, routerPredecessors, ROUTER_STATUS_MAX_AGE_MS, ROUTING_VERSION, type RouterStatus } from '../src/shared/routing'

const projectId = 'project'
const now = 600_000
const fiveMinutes = 300_000
const order = ['laptop', 'studio', 'mini']

function report(nodeId: string, patch: Partial<RouterStatus> = {}): RouterStatus {
  return {
    version: ROUTING_VERSION, at: now, nodeId, name: nodeId,
    stopped: false, updating: false, updatePending: false, takes: true,
    limit: 4, working: 0, queued: 0, builders: [],
    projects: { [projectId]: { folder: true, held: false, builders: [] } },
    ...patch,
  }
}

function takeover(selfId: string, at: number, lastReplies: Map<string, number>, status = report(selfId, { at }), board: Task[] = [], reachable: string[] = []) {
  return electRouter(projectId, selfId, status, at, routerPredecessors(order, 'laptop', selfId),
    id => at - (lastReplies.get(id) ?? at) >= fiveMinutes, board, id => reachable.includes(id))
}

it('lets only the next computer take over when both can check only the silent router', () => {
  const laptopOnly = new Map([['laptop', now - fiveMinutes]])
  expect(takeover('studio', now - 1, laptopOnly)).toBeUndefined()
  expect(takeover('studio', now, laptopOnly)?.nodeId).toBe('studio')
  expect(takeover('mini', now, laptopOnly)).toBeUndefined()
})

it('lets a later computer take over at the silence cutoff for the last predecessor', () => {
  const replies = new Map([['laptop', now - fiveMinutes - 1000], ['studio', now - fiveMinutes]])
  expect(takeover('mini', now - 1, replies)).toBeUndefined()
  expect(takeover('mini', now, replies)?.nodeId).toBe('mini')
})

it('checks from the current router and wraps around the saved order', () => {
  expect(routerPredecessors(order, 'studio', 'mini')).toEqual(['studio'])
  const ahead = routerPredecessors(order, 'studio', 'laptop')
  expect(ahead).toEqual(['studio', 'mini'])
  expect(electRouter(projectId, 'laptop', report('laptop'), now, ahead, id => id !== 'studio', [], () => true)).toBeUndefined()
  expect(routerPredecessors(order, 'studio', 'studio')).toBeUndefined()
  expect(routerPredecessors(order, 'laptop', 'unlisted')).toBeUndefined()
})

it('starts at the top of the saved order when the current router is outside it', () => {
  expect(routerPredecessors(order, 'other', 'studio')).toEqual(['other', 'laptop'])
})

it.each([
  { nodeId: 'other' },
  { version: ROUTING_VERSION - 1 },
  { at: now - ROUTER_STATUS_MAX_AGE_MS - 1 },
  { projects: {} },
  { stopped: true },
  { updating: true },
] satisfies Partial<RouterStatus>[])('requires an eligible local router status (%j)', patch => {
  const replies = new Map([['laptop', now - fiveMinutes]])
  expect(takeover('studio', now, replies, report('studio', patch))).toBeUndefined()
})

it('allows the next computer to route while all its builder slots are busy', () => {
  const full = report('studio', { working: 4, takes: false })
  const replies = new Map([['laptop', now - fiveMinutes]])
  expect(takeover('studio', now, replies, full)).toBe(full)
})

it('requires a connection to every remote owner with work ready to route', () => {
  const replies = new Map([['laptop', now - fiveMinutes]])
  const status = report('studio')
  const waiting: Task = {
    id: 'waiting', projectId, name: 'Waiting', prompt: '', status: 'Backlog', priority: 'Medium', ownerNode: 'mini', createdAt: 1, updatedAt: 1,
  }
  const working: Task = { ...waiting, id: 'working', status: 'In progress', ownerNode: 'laptop' }
  const blocked: Task = { ...waiting, id: 'blocked', parents: ['working'], ownerNode: 'laptop' }
  const local: Task = { ...waiting, id: 'local', ownerNode: 'studio' }
  const board = [waiting, working, blocked, local]
  expect(takeover('studio', now, replies, status, board)).toBeUndefined()
  expect(takeover('studio', now, replies, status, board, ['mini'])).toBe(status)
})
