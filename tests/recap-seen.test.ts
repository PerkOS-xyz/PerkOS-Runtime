import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it } from 'vitest'
import { firstDone, RECAP_ENTITY, RECAP_FIELD, RECAP_ID } from '../src/shared/recap'
import { sharedData } from './shared-data'

const machines: Array<{ ctx: Context; dir: string }> = []
afterEach(async () => {
  for (const { ctx, dir } of machines.splice(0)) {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

async function machine() {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-recap-'))
  const ctx = new Context()
  machines.push({ ctx, dir })
  await sharedData(ctx, dir)
  return ctx
}

it('writes the seen mark in the global shared records and reads it back', async () => {
  const ctx = await machine()
  expect(ctx.oplog.get('global', RECAP_ENTITY, RECAP_ID, RECAP_FIELD)).toBeUndefined()
  const written = ctx.oplog.write('global', RECAP_ENTITY, RECAP_ID, { [RECAP_FIELD]: 1_000 })
  expect(written).toHaveLength(1)
  expect(ctx.oplog.get('global', 'person', 'recap')).toEqual({ seenAt: 1_000 })
  // The mark travels like any shared change, so the other computers show the same range.
  expect(ctx.oplog.since('global', {}).map(op => [op.entity, op.entityId, op.field, op.value])).toEqual([['person', 'recap', 'seenAt', 1_000]])
  ctx.oplog.write('global', RECAP_ENTITY, RECAP_ID, { [RECAP_FIELD]: 2_000 })
  expect(ctx.oplog.get('global', 'person', 'recap', 'seenAt')).toEqual({ seenAt: 2_000 })
})

it('reads the history of task status from the shared records', async () => {
  const ctx = await machine()
  const scope = 'project:p1'
  ctx.oplog.write(scope, 'task', 't1', { status: 'In progress' })
  ctx.oplog.write(scope, 'task', 't1', { status: 'Done' })
  ctx.oplog.write(scope, 'task', 't2', { status: 'Done' })
  const history = ctx.oplog.history(scope, 'task', 'status').map(change => ({ taskId: change.entityId, status: String(change.value), at: change.at }))
  expect(history.map(change => [change.taskId, change.status])).toEqual([['t1', 'In progress'], ['t1', 'Done'], ['t2', 'Done']])
  // t2 was deleted from the board: only t1 counts.
  const found = firstDone(history, new Map([['t1', 'Done']]), { from: 0, to: Date.now() + 1000 })
  expect([...found.keys()]).toEqual(['t1'])
})
