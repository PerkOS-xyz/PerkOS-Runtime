// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { MergeStallWatch } from '../src/main/merge-stall'
// @ts-expect-error The Node test tsconfig has no JSX setting. Vitest loads the renderer component.
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'
import type { Project, Task } from '../src/shared/contract'
import { formatMergeTurnWait } from '../src/shared/merges'
import { isMergeTurnWaiting, MERGE_RUNNING, reviewExit } from '../src/shared/review-exits'

const since = Date.parse('2026-11-30T12:00:00Z')
const pr = 'https://github.com/a/b/pull/42'
const project: Project = {
  id: 'project', orgId: 'org', name: 'Board', goal: '', review: 'person', mergeAfterApproval: true,
  merger: { nodeId: 'studio', agentId: 'merger', name: 'Studio' }, createdAt: since, updatedAt: since,
}
const waiting: Task = {
  id: 'waiting', projectId: project.id, name: 'Waiting task', code: 'TASK-806', prompt: '', priority: 'Medium',
  status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'person', pr, approvedHead: 'head', createdAt: since, updatedAt: since,
  mergeApproval: { at: since },
  mergeRequest: { id: 'request', head: 'head', pr, state: 'merging', summary: '',
    reason: 'Waiting for the project merge turn (held by TASK-868).' },
  mergeTurnWait: { since, holder: 'TASK-868', holderSince: since - 60_000 },
}
const holder: Task = {
  id: 'holder', projectId: project.id, name: 'Holding task', code: 'TASK-868', prompt: '', priority: 'Medium',
  status: 'Review', dispatchState: 'awaiting_merge', createdAt: since, updatedAt: since,
  mergeTurn: { startedAt: since - 60_000, expiresAt: since + 600_000, computer: 'Studio' },
}

it.each(['full', 'compact'])('updates elapsed time on the %s board and in the dialog without a board update', async density => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(since + 172_000)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkos', { projects: { list: async () => [project] },
    coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} })
  const node = document.body.appendChild(document.createElement('div'))
  const root = createRoot(node)
  try {
    await act(async () => root.render(createElement(ProjectBoard, {
      project, tasks: [waiting, holder], crews: [], agents: [], work: [], open: { version: 1, taskIds: [waiting.id] }, onEdit: () => {},
    })))
    if (density === 'compact') {
      await act(async () => node.querySelector<HTMLButtonElement>('[aria-label="Compact view"]')!.click())
    }
    const card = node.querySelector(density === 'compact' ? '.board-compact-task .board-card-live' : '.merge-approval [role="status"]')
    const dialog = node.querySelector('.task-dialog-actions [role="status"]')
    const before = 'Waiting for the project merge turn for 2m 52s (held by TASK-868 for 3m 52s).'
    expect(card?.textContent).toBe(before)
    const holderLines = [...node.querySelectorAll('.board-card-live')].map(status => status.textContent)
    expect(holderLines.filter(line => line?.startsWith('Merge turn held by TASK-868'))).toEqual([])
    expect(dialog?.textContent).toBe('PerkOS will merge this pull request. ' + before)
    await act(async () => vi.advanceTimersByTimeAsync(3_000))
    const after = 'Waiting for the project merge turn for 2m 55s (held by TASK-868 for 3m 55s).'
    expect(card?.textContent).toBe(after)
    expect(dialog?.textContent).toBe('PerkOS will merge this pull request. ' + after)
  } finally {
    await act(async () => root.unmount())
    node.remove()
    localStorage.clear()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})

it.each([' while a computer cools.', ' due to low disk space. 2 GB free.'])('shows elapsed time during a machine hold%s', reason => {
  expect(formatMergeTurnWait('Waiting for the project merge turn' + reason, { since }, since + 172_000))
    .toBe('Waiting for the project merge turn for 2m 52s' + reason)
})

it.each([
  waiting,
  { ...waiting, mergeTurnWait: undefined, mergeRequest: { ...waiting.mergeRequest!,
    reason: 'Waiting for the project merge turn for 31m 0s (held by TASK-868 for 32m 0s).' } },
])('classifies saved and legacy waits and detects a stall after a restart', task => {
  const notice = task.mergeRequest!.reason
  expect(isMergeTurnWaiting(notice)).toBe(true)
  expect(MERGE_RUNNING.test(notice)).toBe(true)
  expect(reviewExit(notice)).toMatchObject({ kind: 'none' })
  const now = since + 31 * 60_000
  const watch = new MergeStallWatch()
  watch.observe([task], now)
  expect(watch.current(now)).toMatchObject({ since, text: expect.stringContaining('TASK-868 holds the merge turn.') })
})
