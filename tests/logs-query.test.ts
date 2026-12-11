import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createApi } from '../src/main/api'
import { queryAll, localJournal } from '../src/main/core/logs-query'
import { callTool } from '../src/coordinator/tools'
import type { Coordinator } from '../src/coordinator/client'
import type { LogEntry, LogQuery } from '../src/shared/logs'

afterEach(() => vi.useRealTimers())
const entry = (n: number): LogEntry => ({ ts: new Date(n * 1000).toISOString(), level: 'info', event: 'task.started', nodeId: '', computer: '', by: null })
function fixture(local = [entry(4), entry(2)], remote = [entry(3), entry(1)]) {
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

it('removes older Knowledge titles from aggregated reads and exports', async () => {
  const previous = { ...entry(1), event: 'knowledge.sent', data: { titles: ['Old confidential title'] } }
  const { ctx } = fixture([], [previous])
  const result = await queryAll(ctx, {}, ['remote'])
  expect(result.entries).toEqual([expect.objectContaining({ data: { sourceCount: 1 } })])
  expect(JSON.stringify(result)).not.toContain('Old confidential title')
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

it('exports the same merged journal as queryAll, in pages of up to 2,000 lines', async () => {
  const local = Array.from({ length: 1_100 }, (_, i) => entry(2_200 - i * 2))
  const remote = Array.from({ length: 1_100 }, (_, i) => entry(2_199 - i * 2))
  const { ctx, log } = fixture(local, remote)
  const filter = { eventPrefix: 'task.' }
  const computers = ['local', 'remote']
  const first = await queryAll(ctx, { ...filter, limit: 2_000 }, computers)
  const second = await queryAll(ctx, { ...filter, limit: 2_000, cursor: first.cursor }, computers)
  const expected = [...first.entries, ...second.entries].map(line => JSON.stringify(line) + '\n')
  expect(expected).toHaveLength(2_200)
  log.query.mockClear()
  const written: string[] = []
  const { handlers } = createApi(ctx, {
    local: true, pickFolder: async () => undefined, openExternal: async () => {},
    saveLogs: async lines => {
      for await (const line of lines) written.push(line)
      return true
    },
  })
  await expect(handlers['logs.export']!(filter, computers)).resolves.toBe(true)
  expect(written).toEqual(expected)
  expect(log.query.mock.calls.map(([request]) => request.limit)).toEqual([2_000, 2_000])
})

it('caps log export at 20,000 entries', async () => {
  const { ctx } = fixture(Array.from({ length: 20_001 }, (_, i) => entry(20_001 - i)))
  let count = 0
  const { handlers } = createApi(ctx, {
    local: true, pickFolder: async () => undefined, openExternal: async () => {},
    saveLogs: async lines => {
      for await (const _line of lines) count++
      return true
    },
  })
  await expect(handlers['logs.export']!({}, ['local'])).resolves.toBe(true)
  expect(count).toBe(20_000)
})

it('only allows the app window with a save dialog to export logs', async () => {
  const { ctx } = fixture()
  const saveLogs = vi.fn(async () => true)
  const base = { pickFolder: async () => undefined, openExternal: async () => {} }
  for (const scope of ['view', 'coordinate'] as const) {
    const { handlers } = createApi(ctx, { ...base, local: false, scope, device: 'Reader', saveLogs })
    expect(() => handlers['logs.export']!({})).toThrow()
    expect(() => handlers['nodes.call']!('remote', 'logs.export', [{}])).toThrow()
  }
  const peer = createApi(ctx, { ...base, local: false, peer: 'remote', saveLogs })
  expect(() => peer.handlers['logs.export']!({})).toThrow()
  const missingDialog = createApi(ctx, { ...base, local: true })
  await expect(missingDialog.handlers['logs.export']!({})).rejects.toThrow()
  expect(saveLogs).not.toHaveBeenCalled()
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

it('serves historical and current process CPU in one-core units in Settings and coordinator logs', async () => {
  const current = { ...entry(4), event: 'node.load', data: {
    cores: 12, processCpuUnit: 'percentOfOneCore', main: { cpuPct: 105 }, window: { cpuPct: 84.96, memoryMb: 4 }, gpu: { cpuPct: 30 },
  } }
  const historical = { ...entry(3), event: 'node.load', data: {
    cores: 12, main: { cpuPct: 105 }, window: { cpuPct: 7.08, memoryMb: 4 }, gpu: { cpuPct: 2.5 },
  } }
  const { ctx } = fixture([current, historical], [historical])
  const expected = { ...current.data, window: { cpuPct: expect.closeTo(85, 1), memoryMb: 4 } }
  expect((await localJournal(ctx)).entries.map(line => line.data)).toEqual([expected, expected])
  expect((await queryAll(ctx)).entries.map(line => line.data)).toEqual([expected, expected, expected])
  const call = vi.fn(async (method: string) => method === 'nodes.self' ? { id: 'local' }
    : method === 'nodes.list' ? [{ id: 'remote' }] : { entries: [historical], truncated: false })
  const client = { call } as unknown as Coordinator
  await expect(callTool(client, 'logs_query', { computer: 'remote' })).resolves.toMatchObject({
    entries: [{ data: expected }],
  })
})
