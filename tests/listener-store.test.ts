import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ListenerDraft } from '../src/shared/contract'
import { compileListenerRule, matchesListenerRule } from '../src/shared/listeners'
import { MIGRATIONS, openDatabase, transactor } from '../src/main/core/db'
import { LISTENER_LIMITS, ListenerStore } from '../src/main/core/listener-store'

const draft: ListenerDraft = {
  name: 'Paid invoices',
  source: { kind: 'local-webhook' },
  rule: 'When event is "invoice.paid"',
  action: { kind: 'board-task', agentId: 'billing', prompt: 'Review the invoice.' },
}
const directories: string[] = []
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function storeFor(database: ReturnType<typeof openDatabase>, now?: () => number) {
  return new ListenerStore({ database, transaction: transactor(database) }, 'local-computer', now)
}

it('upgrades schema 4 without losing existing state and deduplicates across restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-listeners-'))
  directories.push(dir)
  const file = join(dir, 'perkos.db')
  {
    using legacy = openDatabase(file, MIGRATIONS.filter(step => step.version <= 4))
    legacy.exec("INSERT INTO versions (scope, node, seq) VALUES ('project', 'peer', 23)")
  }
  let id: string
  {
    using database = openDatabase(file)
    expect(database.prepare('SELECT seq FROM versions').get()?.seq).toBe(23)
    expect(database.prepare('PRAGMA user_version').get()?.user_version).toBe(MIGRATIONS.at(-1)!.version)
    const store = storeFor(database)
    id = store.save('project', draft).id
    store.setEnabled('project', id, true)
    expect(store.accept('project', id, 'delivery', { event: 'invoice.paid' })).toBe('queued')
  }
  using reopened = openDatabase(file)
  const store = storeFor(reopened)
  expect(store.get('project', id)?.enabled).toBe(true)
  expect(store.accept('project', id, 'delivery', { event: 'changed' })).toBe('duplicate')
  expect(store.nextPending('project', id)?.event.fields).toEqual({ event: 'invoice.paid' })
  expect(store.log('project', id)).toHaveLength(1)
})

it('scopes lookup, editing, run updates, and cascading cleanup to a project', () => {
  using database = openDatabase(':memory:')
  const store = storeFor(database)
  const first = store.save('one', draft)
  const second = store.save('two', draft)
  expect(store.get('two', first.id)).toBeUndefined()
  expect(store.list('two')).toEqual([second])
  expect(() => store.save('two', { ...draft, id: first.id })).toThrow('Listener not found')
  expect(store.setEnabled('two', first.id, true)).toBe(false)
  expect(store.remove('two', first.id)).toBe(false)
  expect(store.accept('two', first.id, 'key', {})).toBe('missing')
  store.setEnabled('one', first.id, true)
  store.setEnabled('two', second.id, true)
  expect(store.accept('one', first.id, 'key', {})).toBe('queued')
  expect(store.accept('two', second.id, 'key', {})).toBe('queued')
  const run = store.nextPending('one', first.id)!.run
  expect(store.nextPending('two', first.id)).toBeUndefined()
  expect(store.complete('two', first.id, run.id, { status: 'no-match' })).toBe(false)
  expect(store.recordTest('two', first.id, true)).toBeUndefined()
  expect(store.log('two', first.id)).toEqual([])
  store.removeProject('one')
  expect(store.list('one')).toEqual([])
  expect(store.log('one', first.id)).toEqual([])
  expect(store.list('two')).toHaveLength(1)
  expect(store.log('two', second.id)).toHaveLength(1)
  expect(store.remove('two', second.id)).toBe(true)
  expect(database.prepare('SELECT count(*) AS count FROM listener_runs').get()?.count).toBe(0)
})

it('saves paused, retains pause outcomes, and discards pending payloads on pause', () => {
  using database = openDatabase(':memory:')
  const store = storeFor(database)
  expect(() => store.save('project', { ...draft, rule: 'always' })).toThrow('Supported fields')
  const { id } = store.save('project', draft)
  expect(store.get('project', id)).toMatchObject({ enabled: false, ownerNode: 'local-computer' })
  expect(store.accept('project', id, 'paused-delivery', {})).toBe('paused')
  store.setEnabled('project', id, true)
  expect(store.accept('project', id, 'paused-delivery', {})).toBe('duplicate')
  expect(store.accept('project', id, 'queued-delivery', { event: 'invoice.paid' })).toBe('queued')
  const queued = store.nextPending('project', id)!
  store.setEnabled('project', id, false)
  expect(store.complete('project', id, queued.run.id, { status: 'no-match' })).toBe(false)
  store.setEnabled('project', id, true)
  expect(store.nextPending('project', id)).toBeUndefined()
  expect(store.log('project', id).map(run => run.outcome.status)).toEqual(['paused', 'paused'])
  expect(database.prepare('SELECT fields FROM listener_runs WHERE fields IS NOT NULL').all()).toEqual([])
})

it('stores only normalized pending data and records redacted outcomes and independent test results', () => {
  using database = openDatabase(':memory:')
  const store = storeFor(database)
  const { id } = store.save('project', draft)
  expect(store.recordTest('project', id, true)?.outcome).toEqual({ status: 'test-match' })
  store.setEnabled('project', id, true)
  store.accept('project', id, 'private-delivery-key', {
    event: 'invoice.paid', environment: 'x'.repeat(257), token: 'secret',
  })
  const { run, event } = store.nextPending('project', id)!
  expect(event.fields).toEqual({ event: 'invoice.paid' })
  expect(matchesListenerRule(compileListenerRule(draft.source.kind, draft.rule), event)).toBe(true)
  expect(JSON.stringify(database.prepare('SELECT * FROM listener_runs').all())).not.toMatch(/private-delivery-key|secret/)
  expect(() => store.complete('project', id, run.id, { status: 'handed-off', taskId: 'sender text' })).toThrow('generated task ID')
  const outcome = { status: 'handed-off', taskId: '1'.repeat(64) } as const
  expect(store.complete('project', id, run.id, outcome)).toBe(true)
  expect(store.complete('project', id, run.id, { status: 'no-match' })).toBe(false)
  expect(store.log('project', id).map(entry => entry.outcome)).toEqual([outcome, { status: 'test-match' }])
  expect(database.prepare('SELECT fields FROM listener_runs WHERE fields IS NOT NULL').all()).toEqual([])
})

it('bounds the queue and keeps expired delivery keys through the retention window', () => {
  using database = openDatabase(':memory:')
  let now = 100
  const store = storeFor(database, () => now)
  const { id } = store.save('project', draft)
  store.setEnabled('project', id, true)
  for (let i = 0; i < LISTENER_LIMITS.pendingPerListener; i += 1) {
    expect(store.accept('project', id, String(i), { event: 'pending' })).toBe('queued')
  }
  expect(store.accept('project', id, 'overflow', {})).toBe('full')
  expect(store.accept('project', id, '0', {})).toBe('duplicate')
  now += LISTENER_LIMITS.pendingMs
  expect(store.nextPending('project', id)).toBeUndefined()
  store.prune()
  expect(store.log('project', id)).toHaveLength(LISTENER_LIMITS.pendingPerListener)
  expect(store.log('project', id).every(run => run.outcome.status === 'expired')).toBe(true)
  expect(database.prepare('SELECT fields FROM listener_runs WHERE fields IS NOT NULL').all()).toEqual([])
  expect(store.accept('project', id, '0', {})).toBe('duplicate')
  expect(store.accept('project', id, 'overflow', {})).toBe('queued')
  now = 100 + LISTENER_LIMITS.retentionMs
  store.prune()
  expect(store.log('project', id).map(run => run.outcome.status)).toEqual(['expired'])
  expect(store.accept('project', id, '0', {})).toBe('queued')
})

it('applies ledger backpressure without removing existing deduplication keys', () => {
  using database = openDatabase(':memory:')
  const store = storeFor(database, () => 1)
  const { id } = store.save('project', draft)
  expect(store.accept('project', id, 'retained', {})).toBe('paused')
  database.prepare(
    'INSERT INTO listener_runs (project_id, listener_id, id, received_at, status) WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?) SELECT ?, ?, n, 1, ? FROM seq',
  ).run(LISTENER_LIMITS.ledgerRows - 1, 'project', id, 'test-match')
  expect(store.accept('project', id, 'retained', {})).toBe('duplicate')
  expect(store.accept('project', id, 'new', {})).toBe('full')
  expect(() => store.recordTest('project', id, false)).toThrow('ledger is full')
})
