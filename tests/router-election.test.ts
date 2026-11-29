import { expect, it } from 'vitest'
import { electRouter, ROUTER_STATUS_MAX_AGE_MS, ROUTING_VERSION, type RouterStatus } from '../src/shared/routing'

const projectId = 'project'
const now = 600_000

function report(nodeId: string, patch: Partial<RouterStatus> = {}): RouterStatus {
  return {
    version: ROUTING_VERSION, at: now, nodeId, name: nodeId,
    stopped: false, updating: false, updatePending: false, takes: true,
    limit: 4, working: 0, queued: 0, builders: [],
    projects: { [projectId]: { folder: true, held: false, builders: [] } },
    ...patch,
  }
}

it('elects the online computer with the most slots left after running and queued work', () => {
  const statuses = {
    full: report('full', { limit: 12, working: 6, queued: 6 }),
    small: report('small', { limit: 3 }),
    large: report('large', { limit: 10, working: 4, queued: 2 }),
    offline: report('offline', { limit: 20 }),
  }
  expect(electRouter(projectId, ['full', 'small', 'large'], statuses, now, { selfId: 'full', mergerId: 'small' }))
    .toEqual({ winner: statuses.large, reachedAll: true })
})

it('elects the same single computer on a tie regardless of candidate or report order', () => {
  const first = report('a', { limit: 4 })
  const second = report('b', { limit: 7, working: 2, queued: 1 })
  const reports = { a: first, b: second, c: report('c', { limit: 5, working: 1 }) }
  for (const ids of [['a', 'b', 'c'], ['b', 'c', 'a'], ['c', 'a', 'b']] as const) {
    const statuses = Object.fromEntries(ids.map(id => [id, reports[id]]))
    for (const selfId of ids) {
      expect(electRouter(projectId, ids, statuses, now, { selfId })).toEqual({ winner: first, reachedAll: true })
    }
  }
})

it('uses the freshness cutoff at election time and allows bounded clock skew', () => {
  const statuses = {
    edge: report('edge', { at: now - ROUTER_STATUS_MAX_AGE_MS }),
    skewed: report('skewed', { at: now + 500, limit: 1 }),
  }
  const ids = Object.keys(statuses)
  const options = { selfId: 'skewed', mergerId: 'skewed' }
  expect(electRouter(projectId, ids, statuses, now, options)).toEqual({ winner: statuses.edge, reachedAll: true })
  expect(electRouter(projectId, ids, statuses, now + 1, options)).toEqual({ winner: statuses.skewed, reachedAll: false })
  expect(electRouter(projectId, ids, statuses, now - ROUTER_STATUS_MAX_AGE_MS, { selfId: 'edge' }))
    .toEqual({ winner: undefined, reachedAll: false })
})

it('counts fresh reports from stopped and updating computers toward reachability', () => {
  const statuses = {
    self: report('self', { limit: 1 }),
    stopped: report('stopped', { stopped: true, limit: 20 }),
    updating: report('updating', { updating: true, limit: 20 }),
  }
  expect(electRouter(projectId, Object.keys(statuses), statuses, now, { selfId: 'self' }))
    .toEqual({ winner: statuses.self, reachedAll: true })
})

it.each([
  ['missing', undefined],
  ['from another computer', report('another-computer')],
  ['incompatible', report('peer', { version: ROUTING_VERSION - 1 })],
  ['missing the project', report('peer', { projects: {} })],
  ['stale', report('peer', { at: now - ROUTER_STATUS_MAX_AGE_MS - 1 })],
])('requires the merger when a peer report is %s', (_reason, peer) => {
  const statuses = { self: report('self'), peer }
  const ids = Object.keys(statuses)
  expect(electRouter(projectId, ids, statuses, now, { selfId: 'self' })).toEqual({ winner: undefined, reachedAll: false })
  expect(electRouter(projectId, ids, statuses, now, { selfId: 'self', mergerId: 'peer' }))
    .toEqual({ winner: undefined, reachedAll: false })
  expect(electRouter(projectId, ids, statuses, now, { selfId: 'self', mergerId: 'self' }))
    .toEqual({ winner: statuses.self, reachedAll: false })
})

it.each(['mini', undefined])('elects at most one computer during a partition with merger %s', mergerId => {
  const ids = ['mini', 'studio', 'omarchy']
  const winners = ids.flatMap(selfId => {
    const { winner, reachedAll } = electRouter(projectId, ids, { [selfId]: report(selfId) }, now, { selfId, mergerId })
    expect(reachedAll).toBe(false)
    return winner === undefined ? [] : [winner.nodeId]
  })
  expect(winners).toEqual(mergerId === undefined ? [] : [mergerId])
})

it('requires an eligible local merger even if another reachable computer has free capacity', () => {
  const statuses = {
    merger: report('merger', { updating: true }),
    peer: report('peer', { limit: 20 }),
  }
  const ids = ['merger', 'peer', 'unreachable']
  for (const selfId of ['merger', 'peer']) {
    expect(electRouter(projectId, ids, statuses, now, { selfId, mergerId: 'merger' }))
      .toEqual({ winner: undefined, reachedAll: false })
  }
})

it('counts blocked or overbooked capacity as zero and can still elect a router', () => {
  const statuses = {
    a: report('a', { limit: 4, working: 3, queued: 2 }),
    b: report('b', { hold: { kind: 'merge' } }),
    c: report('c', { takes: false }),
    d: report('d', { limit: 1, projects: { [projectId]: { folder: false, held: false, builders: [] } } }),
  }
  expect(electRouter(projectId, Object.keys(statuses), statuses, now, { selfId: 'a' }).winner).toBe(statuses.d)
  expect(electRouter(projectId, ['c', 'b', 'a'], statuses, now, { selfId: 'a' }).winner).toBe(statuses.a)
})
