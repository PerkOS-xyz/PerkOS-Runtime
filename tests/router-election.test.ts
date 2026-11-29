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
  expect(electRouter(projectId, ['full', 'small', 'large'], statuses, now)).toBe(statuses.large)
})

it('elects the same single computer on a tie regardless of candidate or report order', () => {
  const first = report('a', { limit: 4 })
  const second = report('b', { limit: 7, working: 2, queued: 1 })
  for (const ids of [['a', 'b'], ['b', 'a']]) {
    const statuses = Object.fromEntries(ids.map(id => [id, id === 'a' ? first : second]))
    const winner = electRouter(projectId, ids, statuses, now)
    expect(ids.filter(id => id === winner?.nodeId)).toEqual(['a'])
  }
})

it('uses the freshness cutoff at election time and allows bounded clock skew', () => {
  const statuses = {
    edge: report('edge', { at: now - ROUTER_STATUS_MAX_AGE_MS }),
    expired: report('expired', { at: now - ROUTER_STATUS_MAX_AGE_MS - 1, limit: 20 }),
    skewed: report('skewed', { at: now + 500, limit: 1 }),
    future: report('future', { at: now + ROUTER_STATUS_MAX_AGE_MS + 2, limit: 20 }),
  }
  const ids = Object.keys(statuses)
  expect(electRouter(projectId, ids, statuses, now)).toBe(statuses.edge)
  expect(electRouter(projectId, ids, statuses, now + 1)).toBe(statuses.skewed)
})

it('returns no winner when every candidate lacks an eligible report', () => {
  const statuses = {
    mismatched: report('another-computer'),
    incompatible: report('incompatible', { version: ROUTING_VERSION - 1 }),
    stopped: report('stopped', { stopped: true }),
    updating: report('updating', { updating: true }),
    unrelated: report('unrelated', { projects: {} }),
    stale: report('stale', { at: now - ROUTER_STATUS_MAX_AGE_MS - 1 }),
    missing: undefined,
  }
  expect(electRouter(projectId, Object.keys(statuses), statuses, now)).toBeUndefined()
})

it('counts blocked or overbooked capacity as zero and can still elect a router', () => {
  const statuses = {
    a: report('a', { limit: 4, working: 3, queued: 2 }),
    b: report('b', { hold: { kind: 'merge' } }),
    c: report('c', { takes: false }),
    d: report('d', { limit: 1, projects: { [projectId]: { folder: false, held: false, builders: [] } } }),
  }
  expect(electRouter(projectId, Object.keys(statuses), statuses, now)).toBe(statuses.d)
  expect(electRouter(projectId, ['c', 'b', 'a'], statuses, now)).toBe(statuses.a)
})
