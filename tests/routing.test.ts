import { expect, it } from 'vitest'
import { pickBuilder } from '../src/shared/routing'

const older = { id: 'z', runtime: 'local', free: true, idleSince: 1 }
const newer = { id: 'a', runtime: 'remote', free: true, idleSince: 2 }
const neverUsed = { id: 'b', runtime: 'local', free: true }
const busy = { id: '0', runtime: 'remote', free: false }

it.each([
  { builders: [older, newer], want: { agentId: newer.id, runtime: older.runtime }, builder: newer, rule: 'wanted' },
  { builders: [older, newer, busy], want: { agentId: busy.id, runtime: newer.runtime }, builder: newer, rule: 'runtime' },
  { builders: [older, busy], want: { runtime: busy.runtime }, builder: older, rule: 'free' },
  { builders: [older, newer, busy], want: {}, builder: older, rule: 'idle' },
  { builders: [older, neverUsed, newer], want: { runtime: 'local' }, builder: neverUsed, rule: 'idle' },
  { builders: [older, { ...newer, idleSince: 1 }], want: {}, builder: { ...newer, idleSince: 1 }, rule: 'id' },
])('picks by $rule regardless of input order', ({ builders, want, builder, rule }) => {
  for (let index = 0; index < builders.length; index++) {
    const reordered = [...builders.slice(index), ...builders.slice(0, index)]
    expect(pickBuilder(reordered, want)).toEqual({ builder, rule })
    expect(pickBuilder(reordered.reverse(), want)).toEqual({ builder, rule })
  }
})

it('has no pick when there are no builders', () => {
  expect(pickBuilder([])).toBeUndefined()
})
