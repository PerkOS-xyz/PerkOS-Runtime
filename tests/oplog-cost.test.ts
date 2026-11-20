import { expect, it, vi } from 'vitest'
import { openDatabase, transactor } from '../src/main/core/db'
import { MAX_BATCH, OpLog, type Vector } from '../src/main/core/oplog'
import { BeforeApply } from './fixtures/oplog-before-apply'

// Run timing samples with OPLOG_BENCHMARK=1 npm test -- tests/oplog-cost.test.ts.
const benchmark = process.env.OPLOG_BENCHMARK === '1'
// Seeding 200,000 rows can take longer on a busy check runner.
const largeLogTest = { timeout: 30_000 }

function seed(database: ReturnType<typeof openDatabase>) {
  database.exec(`
    WITH RECURSIVE sequence(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM sequence WHERE n < 100000)
    INSERT INTO ops (id, scope, node, seq, lamport, entity, entity_id, field, value, at)
    SELECT node || ':' || n, 'global', node, n, n, 'task', 't1', 'status', '"Done"', '2026-11-20'
    FROM sequence CROSS JOIN (SELECT 'a' AS node UNION ALL SELECT 'b');
    INSERT INTO versions VALUES ('global', 'a', 100000);
  `)
}

function medianMs(samples: number[]) {
  return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]!.toFixed(3)
}

it('seeks past each recent cursor in a 200,000-operation log, including writers without versions', largeLogTest, () => {
  using database = openDatabase(':memory:')
  seed(database)
  const prepare = vi.spyOn(database, 'prepare')
  const log = new OpLog(database, 'local', transactor(database))
  const sql = prepare.mock.calls.map(([query]) => query).find(query => query.includes('json_each'))!
  prepare.mockRestore()

  const cursor = { a: 99_998, b: 99_999 }
  const args = [JSON.stringify(cursor), 'global', 1000] as const
  const oldSql = `SELECT o.* FROM ops o LEFT JOIN json_each(?) v ON v.key = o.node
    WHERE o.scope = ? AND o.seq > COALESCE(v.value, 0) ORDER BY o.lamport, o.node LIMIT ?`
  const oldPlan = database.prepare('EXPLAIN QUERY PLAN ' + oldSql).all(...args).map(row => row['detail']).join('\n')
  const plan = database.prepare('EXPLAIN QUERY PLAN ' + sql)
    .all({ $cursor: args[0], $scope: args[1], $limit: args[2] }).map(row => row['detail']).join('\n')
  expect(oldPlan).toContain('ops_order (scope=?)')
  expect(plan).toMatch(/SEARCH ops USING COVERING INDEX .* \(scope=\? AND node>\?\)/)
  expect(plan).toMatch(/SEARCH o USING INDEX .* \(scope=\? AND node=\? AND seq>\?\)/)
  expect(log.vector('global')).toEqual({ a: 100_000 })
  const ids = ['a:99999', 'a:100000', 'b:100000']
  expect(log.since('global', cursor).map(op => op.id)).toEqual(ids)
  expect(log.since('global', cursor, 2).map(op => op.id)).toEqual(ids.slice(0, 2))
  expect(log.since('global', { a: 100_000 }, 2).map(op => op.id)).toEqual(['b:1', 'b:2'])
  expect(log.since('global', { a: 100_000, b: 100_000 })).toEqual([])

  const before = (vector: Vector = cursor, limit = MAX_BATCH) => database.prepare(oldSql)
    .all(JSON.stringify(vector), 'global', limit).map(({ recorded_at, entity_id, value, ...row }) =>
      ({ ...row, entityId: entity_id, value: JSON.parse(value as string) }))
  const after = () => log.since('global', cursor)
  expect(before()).toEqual(after())
  const vectors: Vector[] = [{}, { a: 100_000 }, cursor]
  for (const vector of vectors) {
    expect(log.since('global', vector, 2)).toEqual(before(vector, 2))
  }
  if (!benchmark) return

  const measure = (read: () => unknown) =>
    medianMs(Array.from({ length: 11 }, () => {
      const started = performance.now()
      read()
      return performance.now() - started
    }))
  console.info(`oplog.since, 200,000 operations and 3 unseen, median of 11 calls: ${measure(before)} ms before, ${measure(after)} ms after`)
})

it('applies a 1,000-operation batch to a 200,000-operation log', largeLogTest, () => {
  using database = openDatabase(':memory:')
  seed(database)
  // Each sample runs inside a transaction that the benchmark rolls back.
  const inSample = <T>(run: () => T): T => run()
  const before = new BeforeApply(database, 'local', inSample)
  const after = new OpLog(database, 'local', inSample)
  const batch = Array.from({ length: MAX_BATCH }, (_, index) => ({
    id: `peer:${index + 1}`, scope: 'global', node: 'peer', seq: index + 1, lamport: 100_001 + index,
    entity: 'task', entityId: 't2', field: 'status', value: { data: 'x'.repeat(512), index },
    base: index === 0 ? null : `peer:${index}`, at: '2026-11-20',
  }))
  const lastField = database.prepare("SELECT op, value FROM state WHERE scope = 'global' AND entity = 'task' AND entity_id = 't2' AND field = 'status'")
  const measure = (log: BeforeApply | OpLog) => {
    database.exec('BEGIN')
    try {
      // The outer transaction restores the same history before each run.
      const started = performance.now()
      const report = log.apply('global', batch)
      const elapsed = performance.now() - started
      expect(report).toEqual({ applied: MAX_BATCH, known: 0, waiting: 0, refused: 0, conflicts: 0 })
      expect(lastField.get()).toEqual({ op: 'peer:1000', value: JSON.stringify(batch.at(-1)!.value) })
      return elapsed
    } finally {
      database.exec('ROLLBACK')
    }
  }
  measure(before)
  measure(after)
  if (!benchmark) return

  const beforeSamples: number[] = []
  const afterSamples: number[] = []
  const sampleCount = 3
  for (let index = 0; index < sampleCount; index++) {
    beforeSamples.push(measure(before))
    afterSamples.push(measure(after))
  }
  console.info(`oplog.apply, 200,000 existing operations and 1,000 incoming, median of ${sampleCount} calls: ${medianMs(beforeSamples)} ms before, ${medianMs(afterSamples)} ms after`)
})
