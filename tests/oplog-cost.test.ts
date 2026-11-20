import { expect, it, vi } from 'vitest'
import { openDatabase, transactor } from '../src/main/core/db'
import { OpLog } from '../src/main/core/oplog'

it('seeks past each recent cursor in a 200,000-operation log', () => {
  using database = openDatabase(':memory:')
  database.exec(`
    WITH RECURSIVE sequence(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM sequence WHERE n < 100000)
    INSERT INTO ops (id, scope, node, seq, lamport, entity, entity_id, field, value, at)
    SELECT node || ':' || n, 'global', node, n, n, 'task', 't1', 'status', '"Done"', '2026-11-20'
    FROM sequence CROSS JOIN (SELECT 'a' AS node UNION ALL SELECT 'b');
    INSERT INTO versions VALUES ('global', 'a', 100000), ('global', 'b', 100000);
    ANALYZE;
  `)
  const prepare = vi.spyOn(database, 'prepare')
  const log = new OpLog(database, 'local', transactor(database))
  const sql = prepare.mock.calls.map(([query]) => query).find(query => query.includes('json_each'))!
  prepare.mockRestore()

  const cursor = { a: 99_998, b: 99_999 }
  const args = [JSON.stringify(cursor), 'global', 1000] as const
  const oldSql = `SELECT o.* FROM ops o LEFT JOIN json_each(?) v ON v.key = o.node
    WHERE o.scope = ? AND o.seq > COALESCE(v.value, 0) ORDER BY o.lamport, o.node LIMIT ?`
  const plan = (query: string) => database.prepare('EXPLAIN QUERY PLAN ' + query).all(...args).map(row => row['detail']).join('\n')
  expect(plan(oldSql)).toContain('ops_order (scope=?)')
  expect(plan(sql)).toMatch(/SEARCH o USING INDEX .* \(scope=\? AND node=\? AND seq>\?\)/)
  const ids = ['a:99999', 'a:100000', 'b:100000']
  expect(log.since('global', cursor).map(op => op.id)).toEqual(ids)
  expect(log.since('global', cursor, 2).map(op => op.id)).toEqual(ids.slice(0, 2))
  expect(log.since('global', { a: 100_000 }, 2).map(op => op.id)).toEqual(['b:1', 'b:2'])
  expect(log.since('global', log.vector('global'))).toEqual([])

  const before = () => database.prepare(oldSql).all(...args).map(row => row['id'])
  const after = () => log.since('global', cursor).map(op => op.id)
  expect(before()).toEqual(after())
  const medianMs = (read: () => unknown) => {
    const samples = Array.from({ length: 11 }, () => {
      const started = performance.now()
      read()
      return performance.now() - started
    })
    return samples.sort((a, b) => a - b)[5]!.toFixed(3)
  }
  console.info(`oplog.since, 200,000 operations and 3 unseen, median of 11 calls: ${medianMs(before)} ms before, ${medianMs(after)} ms after`)
})
