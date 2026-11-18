import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createApi } from '../src/main/api'
import { queryAll, localJournal } from '../src/main/core/logs-query'
import { callTool } from '../src/coordinator/tools'
import type { Coordinator } from '../src/coordinator/client'
import type { LogEntry, LogQuery } from '../src/shared/logs'

afterEach(() => vi.useRealTimers())
const entry = (n: number): LogEntry => ({ ts: new Date(n * 1000).toISOString(), level: 'info', event: 'task.started', nodeId: '', computer: '', by: null })
function fixture() {
  const local = [entry(4), entry(2)]
  const remote = [entry(3), entry(1)]
  const page = (lines: LogEntry[], filter: LogQuery) => {
    const offset = Number(filter.cursor ?? 0)
    const entries = lines.slice(offset, offset + (filter.limit ?? 200))
    const end = offset + entries.length
    return { entries, positions: entries.map((_, i) => String(offset + i + 1)), start: String(offset), truncated: end < lines.length, cursor: end < lines.length ? String(end) : null, files: [] }
  }
  const call = vi.fn(async (id: string, _method: string, args: unknown[]) => {
    if (id === 'offline') throw new Error('Offline')
    if (id === 'old') throw new Error('Unknown call')
    return page(remote, args[0] as LogQuery)
  })
  const log = { query: vi.fn(async (filter: LogQuery) => page(local, filter)), auditFiles: async () => [] }
  const ctx = { nodes: { self: () => ({ id: 'local', name: 'Local' }), list: () => ['remote', 'offline', 'old'].map(id => ({ id, name: id })), call }, get: () => log } as unknown as Context
  return { ctx, call, log }
}

it('reports answered, offline and older computers and continues each source independently', async () => {
  const { ctx, call } = fixture()
  const first = await queryAll(ctx, { limit: 1 })
  expect(first.entries.map(line => line.ts)).toEqual([entry(4).ts])
  expect(first.computers).toMatchObject([{ answered: true }, { answered: true }, { answered: false, error: 'Offline' }, { answered: false, error: 'Unknown call' }])
  const second = await queryAll(ctx, { limit: 1, cursor: first.cursor })
  const third = await queryAll(ctx, { limit: 1, cursor: second.cursor })
  const fourth = await queryAll(ctx, { limit: 1, cursor: third.cursor })
  expect([...first.entries, ...second.entries, ...third.entries, ...fourth.entries].map(line => line.ts)).toEqual([4, 3, 2, 1].map(n => entry(n).ts))
  expect(call).toHaveBeenCalledWith('remote', 'logs.query', [expect.objectContaining({ positions: true })], expect.anything())
})

it('reports a never answering computer after fifteen seconds', async () => {
  vi.useFakeTimers()
  const { ctx, call } = fixture()
  call.mockImplementation(() => new Promise(() => {}))
  const waiting = queryAll(ctx, {}, ['remote'])
  await vi.advanceTimersByTimeAsync(14_999)
  let done = false
  void waiting.then(() => { done = true })
  expect(done).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect((await waiting).computers).toMatchObject([{ answered: false, error: expect.stringContaining('15 seconds') }])
})

it('checks filter types and redacts returned lines', async () => {
  const { ctx, log } = fixture()
  for (const filter of [{ positions: 'yes' }, { manifest: 1 }, { limit: 2001 }, { level: 'bad' }, { task: 42 }]) await expect(localJournal(ctx, filter)).rejects.toThrow()
  log.query.mockResolvedValue({ entries: [{ ...entry(1), msg: 'token=secret' }], positions: ['1'], start: '0', cursor: null, truncated: false, files: [] })
  expect((await localJournal(ctx)).entries[0]!.msg).toBe('[redacted]')
})

it('allows view and coordinate devices and closes direct and relayed reads to agents', async () => {
  const { ctx } = fixture()
  const base = { local: false, pickFolder: async () => undefined, openExternal: async () => {} }
  for (const scope of ['view', 'coordinate'] as const) {
    const { handlers } = createApi(ctx, { ...base, scope, device: 'Reader' })
    await expect(handlers['logs.query']!({})).resolves.toHaveProperty('entries')
    await expect(handlers['logs.queryAll']!({}, ['local'])).resolves.toHaveProperty('entries')
    await expect(handlers['nodes.call']!('remote', 'logs.query', [{}])).resolves.toHaveProperty('entries')
  }
  const { handlers } = createApi(ctx, { ...base, peer: 'remote', asking: { for: { kind: 'agent', agentId: 'a' } } })
  for (const method of ['logs.query', 'logs.queryAll']) {
    expect(() => handlers[method]!({})).toThrow()
    expect(() => handlers['nodes.call']!('remote', method, [{}])).toThrow()
  }
})

it('the coordinator validates fields and reads each computer through nodes.call', async () => {
  const call = vi.fn(async (method: string) => method === 'nodes.self' ? { id: 'local', name: 'Local' } : method === 'nodes.list' ? [{ id: 'remote', name: 'Remote' }] : { entries: [entry(1)], truncated: false })
  const client = { call } as unknown as Coordinator
  await expect(callTool(client, 'logs_query', { limit: 2001 })).rejects.toThrow()
  await expect(callTool(client, 'logs_query', { from: 1 })).rejects.toThrow()
  const result = await callTool(client, 'logs_query', { computer: 'all', event: 'task.', limit: 10 })
  expect(call).toHaveBeenCalledWith('nodes.call', ['remote', 'logs.query', [{ eventPrefix: 'task.', limit: 10 }]])
  expect(result).toMatchObject({ computers: [{ answered: true }, { answered: true }] })
})
