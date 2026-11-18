import type { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { createApi, NOT_FOR_AN_AGENT, NOT_FROM_A_DEVICE } from '../src/main/api'
import { queryAll } from '../src/main/core/logs-query'
import { callTool } from '../src/coordinator/tools'
import type { Coordinator } from '../src/coordinator/client'
import type { LogEntry, LogQuery } from '../src/shared/logs'

const host = { local: false, pickFolder: async () => undefined, openExternal: async () => {} }
function line(id: string, day: number): LogEntry {
  return { ts: new Date(Date.UTC(2026, 10, day)).toISOString(), computer: id, nodeId: id, level: 'warn', event: 'review.failed', taskCode: 'P-1', msg: 'Retry', data: { count: 2 }, by: null }
}
function fixture() {
  const self = { id: 'laptop', name: 'Laptop' }
  const nodes = [
    { id: 'studio', name: 'Studio' },
    { id: 'offline', name: 'Offline' },
    { id: 'old', name: 'Old version' },
  ]
  const remote = vi.fn(async (id: string, _method?: string, _args?: unknown[]) => {
    if (id === 'offline') throw new Error('Computer is offline')
    if (id === 'old') throw new Error('Unknown call')
    return { entries: [line(id, 17)], truncated: false, cursor: null }
  })
  const query = vi.fn().mockResolvedValue({ entries: [line(self.id, 16)], truncated: false, cursor: null })
  const ctx = { nodes: { self: () => self, list: () => nodes, call: remote }, get: () => ({ query }) } as unknown as Context
  return { ctx, self, nodes, remote, query }
}

it('allows journal reads for view and coordinate devices and refuses an agent run', async () => {
  const { ctx } = fixture()
  for (const scope of ['view', 'coordinate'] as const) {
    const { handlers } = createApi(ctx, { ...host, scope })
    await expect(handlers['logs.query']!({ taskCode: 'P-1' })).resolves.toMatchObject({ entries: [line('laptop', 16)] })
    expect(() => handlers['logs.export']!({})).toThrow()
  }
  const { handlers } = createApi(ctx, { ...host, peer: 'studio', asking: { for: { kind: 'agent', agentId: 'builder' }, scope: 'view' } })
  expect(() => handlers['logs.query']!({})).toThrow(NOT_FOR_AN_AGENT)
  expect(() => handlers['logs.queryAll']!({})).toThrow(NOT_FOR_AN_AGENT)
  expect(() => handlers['nodes.call']!('old', 'logs.query', [{}])).toThrow(NOT_FOR_AN_AGENT)
})

it('merges local and linked entries, and reports both kinds of unanswered computers', async () => {
  const { ctx, remote } = fixture()
  const result = await queryAll(ctx, { level: 'warn' })
  expect(result.entries).toEqual([line('studio', 17), line('laptop', 16)])
  expect(result.computers).toEqual([
    { id: 'laptop', name: 'Laptop', answered: true, truncated: false, error: null },
    { id: 'studio', name: 'Studio', answered: true, truncated: false, error: null },
    { id: 'offline', name: 'Offline', answered: false, truncated: false, error: 'Computer is offline' },
    { id: 'old', name: 'Old version', answered: false, truncated: false, error: 'Unknown call' },
  ])
  expect(remote).toHaveBeenCalledTimes(3)
  expect(remote).toHaveBeenCalledWith('studio', 'logs.query', [expect.objectContaining({ level: 'warn' })], expect.any(Object))
})

it('reports an unanswered computer after 15 seconds', async () => {
  vi.useFakeTimers()
  try {
    const { ctx, remote } = fixture()
    remote.mockImplementation(() => new Promise(() => {}))
    const result = queryAll(ctx, {}, ['laptop', 'studio'])
    await vi.advanceTimersByTimeAsync(15_000)
    const finished = await result
    expect(finished.entries).toEqual([line('laptop', 16)])
    expect(finished.computers[1]).toMatchObject({ id: 'studio', answered: false, error: expect.stringContaining('15 seconds') })
  } finally { vi.useRealTimers() }
})

it('continues a merged result at each computer’s own cursor', async () => {
  const { ctx, query, remote } = fixture()
  const own = [line('laptop', 16), line('laptop', 14)]
  const linked = [line('studio', 17), line('studio', 15)]
  const page = (entries: LogEntry[], filter: LogQuery) => ({
    entries: filter.cursor === 'after-first' ? entries.slice(1) : entries,
    positions: filter.cursor === 'after-first' ? ['after-second'] : ['after-first', 'after-second'],
    cursor: null, truncated: false,
  })
  query.mockImplementation(async filter => page(own, filter))
  remote.mockImplementation(async (_id: string, _method?: string, args?: unknown[]) => page(linked, args?.[0] as LogQuery))
  const selection = ['laptop', 'studio']
  const first = await queryAll(ctx, { limit: 3 }, selection)
  expect(first.entries).toEqual([linked[0], own[0], linked[1]])
  const next = await queryAll(ctx, { limit: 3, cursor: first.cursor }, selection)
  expect(next.entries).toEqual([own[1]])
  expect(next.cursor).toBeNull()
})

it('exports the filtered merged lines as JSONL only from the window', async () => {
  const { ctx } = fixture()
  const filter = { eventPrefix: 'review.' }
  const computers = ['laptop', 'studio']
  const shown = await queryAll(ctx, filter, computers)
  let saved = ''
  const saveLogs = vi.fn(async (lines: AsyncIterable<string>) => {
    for await (const line of lines) saved += line
    return true
  })
  const { handlers } = createApi(ctx, { ...host, local: true, saveLogs })
  await expect(handlers['logs.export']!(filter, computers)).resolves.toBe(true)
  expect(saved).toBe(shown.entries.map(entry => JSON.stringify(entry) + '\n').join(''))
  const remote = createApi(ctx, { ...host, saveLogs })
  expect(() => remote.handlers['logs.export']!(filter, computers)).toThrow(NOT_FROM_A_DEVICE)
})

it('validates coordinator inputs and reads each linked computer when asked for all', async () => {
  const { self, nodes } = fixture()
  const call = vi.fn(async (method: string, args?: unknown[]) => {
    if (method === 'nodes.self') return self
    if (method === 'nodes.list') return nodes
    return { entries: [line(method === 'nodes.call' ? String(args?.[0]) : self.id, 17)], truncated: false, cursor: null }
  })
  const client = { call } as unknown as Coordinator
  await expect(callTool(client, 'logs_query', { limit: 2001 })).rejects.toThrow('valid limit')
  await expect(callTool(client, 'logs_query', { level: 'urgent' })).rejects.toThrow('Choose level')
  await expect(callTool(client, 'logs_query', { unknown: true })).rejects.toThrow('unknown field')
  const result = await callTool(client, 'logs_query', { computer: 'all', project: 'p', task: 'P-1', level: 'warn', event: 'review.', limit: 9 })
  for (const node of nodes) expect(call).toHaveBeenCalledWith('nodes.call', [node.id, 'logs.query', [expect.objectContaining({ projectId: 'p', task: 'P-1', level: 'warn', eventPrefix: 'review.', limit: 9 })]])
  expect(result).toMatchObject({ entries: expect.arrayContaining([{ ts: line('studio', 17).ts, computer: 'studio', level: 'warn', event: 'review.failed', taskCode: 'P-1', msg: 'Retry', data: { count: 2 } }]) })
})
