import { expect, it } from 'vitest'
import { mergeCardState, mergeTurnWaiting, ownerMergeLine, pendingMerges } from '../src/shared/merges'
import type { Task } from '../src/shared/contract'

const request = (state: string, mergedBy?: string) => ({ id: 'r', head: 'h', pr: 'https://github.com/a/b/pull/1', summary: 's', state, reason: '', ...(mergedBy === undefined ? {} : { mergedBy }) })
const task = (id: string, state: string, dispatchState: Task['dispatchState'] = 'awaiting_merge', mergedBy?: string) => ({ id, mergeRequest: request(state, mergedBy), dispatchState })
const merger = { merger: { nodeId: 'n', agentId: 'a', name: 'Codex' } }

it('shows the queue position from the computer handling the merge', () => {
  const notice = 'Waiting for its merge turn: 3rd, behind TASK-340'
  const owned = { ...task('owner', 'ready'), approvalBy: 'reviewer', ownerNode: 'other', reviewNotice: notice }
  const selected = { ...task('selected', 'merging'), mergeRequest: { ...request('merging'), reason: notice } }
  expect(ownerMergeLine(merger, owned)).toBe(notice)
  expect(mergeTurnWaiting(owned)).toBe(notice)
  expect(mergeTurnWaiting(selected)).toBe(notice)
  expect(mergeTurnWaiting({ ...selected, dispatchState: undefined })).toBeUndefined()
})

it('keeps merged pull requests out of the tray and puts the ones waiting for the person first', () => {
  const tasks = [task('done', 'merged', 'queued', 'Merged by Codex'), task('blocked', 'blocked'), task('preparing', 'preparing'), task('ready', 'ready')]
  expect(pendingMerges(merger, tasks).map(each => each.id)).toEqual(['ready', 'blocked', 'preparing'])
})

it('shows no card without a merger, a merge request, or a task waiting to merge', () => {
  expect(mergeCardState({}, task('x', 'ready'))).toBeUndefined()
  expect(mergeCardState(merger, { dispatchState: 'awaiting_merge' })).toBeUndefined()
  expect(mergeCardState(merger, task('x', 'ready', 'queued'))).toBeUndefined()
  expect(mergeCardState(merger, task('x', 'ready'))).toBe('ready')
})

it('holds a stale ready request while the owner merges and restores it on a fallback notice', () => {
  const remote = { ...task('remote', 'ready'), approvalBy: 'reviewer', ownerNode: 'other', ownerName: 'Laptop' }
  expect(ownerMergeLine(merger, remote)).toBe('Merging on Laptop')
  expect(mergeCardState(merger, remote)).toBeUndefined()
  expect(pendingMerges(merger, [remote])).toEqual([])
  for (const reviewNotice of ['Waiting for you: GitHub is unavailable', 'Needs a manual merge on GitHub: the pull request has conflicts']) {
    expect(ownerMergeLine(merger, { ...remote, reviewNotice })).toBeUndefined()
    expect(mergeCardState(merger, { ...remote, reviewNotice })).toBe('ready')
  }
  expect(mergeCardState(merger, { ...remote, approvalBy: 'person' })).toBe('ready')
  expect(mergeCardState(merger, { ...remote, ownerNode: 'n' })).toBe('ready')
})

it('holds the card of a reviewer-approved task the merger owns itself, until the owner needs the person', () => {
  const reviewer = { ...merger, review: 'reviewer' as const }
  const own = { ...task('own', 'ready'), approvalBy: 'reviewer', ownerNode: 'n', ownerName: 'Here' }
  expect(ownerMergeLine(reviewer, own)).toBe('Merging on Here')
  expect(mergeCardState(reviewer, own)).toBeUndefined()
  expect(pendingMerges(reviewer, [own])).toEqual([])
  for (const reviewNotice of ['Waiting for you: GitHub is unavailable', 'Needs a manual merge on GitHub: changes package.json']) {
    expect(mergeCardState(reviewer, { ...own, reviewNotice })).toBe('ready')
  }
  expect(ownerMergeLine({ ...merger, review: 'person' as const }, own)).toBeUndefined()
  expect(ownerMergeLine(reviewer, { ...own, approvalBy: 'person' })).toBeUndefined()
})
