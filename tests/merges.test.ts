import { expect, it } from 'vitest'
import { mergeCardState, pendingMerges } from '../src/shared/merges'
import type { Task } from '../src/shared/contract'

const request = (state: string, mergedBy?: string) => ({ id: 'r', head: 'h', pr: 'https://github.com/a/b/pull/1', summary: 's', state, reason: '', ...(mergedBy === undefined ? {} : { mergedBy }) })
const task = (id: string, state: string, dispatchState: Task['dispatchState'] = 'awaiting_merge', mergedBy?: string) => ({ id, mergeRequest: request(state, mergedBy), dispatchState })
const merger = { merger: { nodeId: 'n', agentId: 'a', name: 'Codex' } }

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
