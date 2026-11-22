import { expect, it } from 'vitest'
import { readMergeGroup } from '../src/shared/merge-group-line'

const group = {
  base: 'a'.repeat(40),
  heads: ['c'.repeat(40), 'b'.repeat(64)],
  tree: 'd'.repeat(64),
  passed: false,
  at: 123,
  nodeId: 'computer',
}

it('copies only the merge group fields and preserves the head order', () => {
  const read = readMergeGroup({ ...group, extra: true })
  expect(read).toEqual(group)
  expect(read?.heads).not.toBe(group.heads)
})

it.each([
  ['wrong record type', 'merge group'],
  ['wrong base type', { ...group, base: 123 }],
  ['short base', { ...group, base: 'a'.repeat(39) }],
  ['long tree', { ...group, tree: 'a'.repeat(65) }],
  ['uppercase tree', { ...group, tree: 'A'.repeat(40) }],
  ['wrong heads type', { ...group, heads: group.heads.join(',') }],
  ['non-hexadecimal head', { ...group, heads: [group.heads[0], 'g'.repeat(40)] }],
  ['missing head entry', { ...group, heads: new Array(2) }],
  ['one head', { ...group, heads: group.heads.slice(0, 1) }],
  ['eleven heads', { ...group, heads: Array.from({ length: 11 }, (_, index) => index.toString(16).repeat(40)) }],
  ['repeated head', { ...group, heads: [group.heads[0], group.heads[0]] }],
  ['wrong passed type', { ...group, passed: 'false' }],
  ['wrong timestamp type', { ...group, at: '123' }],
  ['nonfinite timestamp', { ...group, at: Infinity }],
  ['wrong node ID type', { ...group, nodeId: 123 }],
  ['empty node ID', { ...group, nodeId: '' }],
])('ignores a merge group with %s', (_reason, value) => {
  expect(readMergeGroup(value)).toBeUndefined()
})
