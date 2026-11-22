import { expect, it } from 'vitest'
import type { Task } from '../src/shared/contract'
import { followersInLine, MERGE_GROUP_AGE_MS, MERGE_GROUP_MAX, passedGroup, readMergeGroup } from '../src/shared/merge-group-line'
import { MERGE_AGAIN_TRIES } from '../src/shared/review-exits'

const group = {
  base: 'a'.repeat(40),
  heads: ['c'.repeat(40), 'b'.repeat(64)] satisfies [string, string],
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

const now = group.at + MERGE_GROUP_AGE_MS - 1

function approved(id: string, fields: Partial<Task> = {}): Task {
  return {
    id, projectId: 'project', name: id, prompt: '', priority: 'Medium', createdAt: 0, updatedAt: 0,
    status: 'Review', dispatchState: 'awaiting_merge', approvedHead: id, pushRepo: 'owner/repo',
    reviewedAt: 10,
    ...fields,
  }
}

it('orders followers by approval time and id, and caps the group size', () => {
  const first = approved('B', { mergeApproval: { at: 0 } })
  const tied = [approved('C', { reviewedAt: 0 }), approved('a', { mergeApproval: { at: 0 } })]
  const later = Array.from({ length: MERGE_GROUP_MAX }, (_, i) => approved(`later-${i}`, { reviewedAt: i + 1 }))
  const board = [...tied, ...later, first, approved('A', { reviewedAt: 0 })].reverse()
  expect(followersInLine(board, first, now)).toEqual([...tied, ...later].slice(0, MERGE_GROUP_MAX - 1))
})

it('leaves out followers that are ineligible or whose head failed combined checks', () => {
  const first = approved('first', { reviewedAt: 1 })
  const failed = approved('failed', { approvedHead: group.heads[0] })
  const retryNotice = 'Waiting for you: git: interrupted'
  const eligible = approved('eligible', { approvalBy: 'reviewer', reviewNotice: retryNotice })
  const mergeRequest = { id: 'request', head: 'head', pr: '', summary: '', reason: '' }
  const board = [
    first, failed, eligible, approved('holder', { status: 'Done', mergeGroup: group }),
    approved('not-review', { status: 'In progress' }),
    approved('not-waiting', { dispatchState: undefined }),
    approved('no-head', { approvedHead: undefined }),
    approved('no-time', { reviewedAt: undefined }),
    approved('other-repo', { pushRepo: 'owner/other' }),
    approved('earlier', { mergeApproval: { at: 0 } }),
    approved('no-retry', { approvalBy: 'reviewer', reviewNotice: 'Needs a person' }),
    approved('exhausted', { approvalBy: 'reviewer', reviewNotice: retryNotice, mergeAgain: { tries: MERGE_AGAIN_TRIES, at: 0 } }),
    ...['merged', 'blocked', 'dismissed'].map(state => approved(state, { mergeRequest: { ...mergeRequest, state } })),
  ]
  expect(followersInLine(board, first, now)).toEqual([eligible])
})

it('requires an approved head and time on the first task', () => {
  const follower = approved('later')
  expect(followersInLine([follower], approved('first', { approvedHead: undefined }), now)).toEqual([])
  expect(followersInLine([follower], approved('first', { reviewedAt: undefined }), now)).toEqual([])
})

it('stops grouping a failed head for the lifetime of its record', () => {
  const first = approved('first', { approvedHead: group.heads[0], reviewedAt: 1 })
  const follower = approved('later')
  const board = [first, follower, approved('holder', { status: 'Done', mergeGroup: group })]
  expect(followersInLine(board, first, group.at)).toEqual([])
  expect(followersInLine(board, first, now)).toEqual([])
  expect(followersInLine(board, first, now + 1)).toEqual([follower])
})

it('finds the latest current passing record that contains the head', () => {
  const latest = { ...group, passed: true, at: now - 1 }
  const groups = [
    { ...latest, at: now - MERGE_GROUP_AGE_MS },
    latest,
    { ...latest, at: latest.at - 1 },
    { ...latest, passed: false, at: now },
    { ...latest, heads: [group.base, group.tree], at: now },
  ]
  const board = groups.map((mergeGroup, i) => approved(String(i), { mergeGroup }))
  expect(passedGroup(board, group.heads[1], now)).toBe(latest)
  expect(passedGroup(board.slice(0, 1), group.heads[1], now)).toBeUndefined()
  expect(passedGroup(board, 'unknown', now)).toBeUndefined()
  expect(passedGroup(board, group.base, now)).toBe(groups[4])
})

it.each([
  [2 * 60_000, true],
  [5 * 60_000, true],
  [5 * 60_000 + 1, false],
  [10 * 60_000, false],
])('checks passing and failed records stamped %i ms ahead', (ahead, isCurrent) => {
  const passingGroup = { ...group, passed: true, at: now + ahead }
  const passingRecord = approved('passing-record', { mergeGroup: passingGroup })
  expect(passedGroup([passingRecord], group.heads[0], now)).toBe(isCurrent ? passingGroup : undefined)

  const first = approved('first', { reviewedAt: 1 })
  const followers = group.heads.map((head, i) => approved(`follower-${i}`, { approvedHead: head }))
  const failedRecord = approved('failed-record', { status: 'Done', mergeGroup: { ...group, at: now + ahead } })
  expect(followersInLine([first, ...followers, failedRecord], first, now))
    .toEqual(isCurrent ? [] : followers)
})
