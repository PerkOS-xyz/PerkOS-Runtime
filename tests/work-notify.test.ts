import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { BrowserWindow } from 'electron'
import type { CoordinationMessageView } from '../src/main/core/coordinator'
import type { CoreEvent, Task } from '../src/shared/contract'

const show = vi.hoisted(() => vi.fn())
const onNotice = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ app: { setBadgeCount: vi.fn() }, Notification: class {
  static isSupported() { return true }
  on = onNotice
  show = show
} }))
import { notifyLinkRequests, notifyWork, showNotice } from '../src/main/notify'
import { activeMergeStalls } from '../src/main/merge-stall'
import { saveNoticeWebhookUrl, watchNoticeWebhook } from '../src/main/notices'
import { MERGE_TURN_TIMED_OUT } from '../src/shared/review-exits'
import { DEFAULT_NOTICE_PREFS } from '../src/shared/notice-prefs'
import type { BoardNotice } from '../src/main/core/board-queue'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); show.mockClear(); onNotice.mockClear() })

it('posts once per stop from the owner even when a desktop window is focused', async () => {
  vi.useFakeTimers()
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-work-notify-'))
  const address = 'https://notify.example.com/perkos'
  saveNoticeWebhookUrl(dataDir, address)
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
  const log = vi.fn()
  const project = { id: 'p', name: 'Runtime', review: 'reviewer' }
  const base: Task = { id: 't', code: 'TASK-42', projectId: 'p', ownerNode: 'owner', name: 'Check work', prompt: 'Private prompt',
    status: 'In progress', priority: 'Medium', createdAt: 1, updatedAt: 1 }
  let tasks: Task[] = [base]
  let messages: CoordinationMessageView[] = []
  const start = (id: string) => {
    const ctx = new Context()
    ctx.provide('nodes')
    ctx.provide('projects')
    ctx.provide('coordinator')
    ctx.provide('profile')
    ctx.provide('log')
    ctx.set('nodes', { self: () => ({ id }), list: () => [{ id: id === 'owner' ? 'viewer' : 'owner' }] })
    ctx.set('projects', { list: () => [project], project: () => project, board: () => tasks })
    ctx.set('coordinator', { messages: () => messages })
    ctx.set('profile', { noticePrefs: () => DEFAULT_NOTICE_PREFS })
    ctx.set('log', { error: log })
    watchNoticeWebhook(ctx, dataDir)
    return ctx
  }
  const owner = start('owner')
  const viewer = start('viewer')
  const window = { isDestroyed: () => false, isFocused: () => true, webContents: { send: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }
  const stop = notifyWork(owner, window as unknown as BrowserWindow)
  const change = (task: Task): void => {
    tasks = [task]
    for (const ctx of [viewer, owner]) ctx.emit('board/changed', { projectId: project.id, revision: 1, changes: [{ topic: 'tasks', id: task.id }] })
    vi.advanceTimersByTime(10_000)
  }
  const question = (next: CoordinationMessageView[]): void => {
    messages = next
    for (const ctx of [viewer, owner]) ctx.emit('board/changed', { projectId: project.id, revision: 1, changes: [{ topic: 'messages' }] })
  }
  try {
    change({ ...base, status: 'Review', result: 'Ready for the reviewer agent.' })
    change({ ...base, status: 'Review', reviewNotice: 'No reachable reviewer' })
    expect(fetch).not.toHaveBeenCalled()
    const review: Task = { ...base, status: 'Review', reviewNotice: 'Stopped after 3 reviewer rounds. The person needs to review this task.' }
    change(review)
    const check = (index: number, cause: string, action: string) => expect(fetch).toHaveBeenNthCalledWith(index, address, {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' }, signal: expect.any(AbortSignal),
      body: JSON.stringify({ taskCode: 'TASK-42', cause, action }),
    })
    check(1, 'Stopped after 3 reviewer rounds', 'Review the task in PerkOS.')
    question([{ id: 'question', from: 'viewer', fromName: 'Viewer', to: 'person', taskId: base.id, kind: 'question', text: 'What next?', ts: 2 }])
    change({ ...review, reviewNotice: 'Sparky asked you about it.', updatedAt: 3 })
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(log).toHaveBeenCalledExactlyOnceWith('app.notify', 'notice webhook', expect.objectContaining({ message: 'The notice webhook returned HTTP 503.' }), expect.objectContaining({ taskId: base.id }))
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(show).not.toHaveBeenCalled()

    question([])
    change(base)
    const failed: Task = { ...base, status: 'Backlog', dispatchState: 'failed', error: 'The model is unavailable.', commandBlockId: 'first' }
    change(failed)
    check(2, 'The model is unavailable.', 'Open the task in PerkOS to resolve the stop.')
    change({ ...failed, error: 'The model is still unavailable.', updatedAt: 4 })
    expect(fetch).toHaveBeenCalledTimes(2)
    change({ ...failed, commandBlockId: 'second' })
    check(3, 'The model is unavailable.', 'Open the task in PerkOS to resolve the stop.')
    change(base)
    change({ ...failed, commandBlockId: 'second' })
    check(4, 'The model is unavailable.', 'Open the task in PerkOS to resolve the stop.')
    change({ ...failed, commandBlockId: 'second', ownerNode: 'viewer' })
    change({ ...failed, code: 'TASK-43', id: 'other-task', ownerNode: 'elsewhere' })
    expect(fetch).toHaveBeenCalledTimes(4)
  } finally {
    stop()
    await owner.fiber.dispose()
    await viewer.fiber.dispose()
    rmSync(dataDir, { force: true, recursive: true })
  }
})

it('opens Devices when a system notice for a new link request is clicked', () => {
  vi.spyOn(console, 'info').mockImplementation(() => {})
  let requests: (count: number, fresh: boolean) => void = () => {}
  const ctx = { on: vi.fn((_, listener) => { requests = listener; return () => {} }) }
  let focused = true
  const send = vi.fn()
  const window = { isDestroyed: () => false, isFocused: () => focused, isMinimized: () => false,
    show: vi.fn(), focus: vi.fn(), webContents: { send } }
  notifyLinkRequests(ctx as unknown as Context, window as unknown as BrowserWindow)
  expect(ctx.on).toHaveBeenCalledWith('link/requests', expect.any(Function))
  requests(1, true)
  focused = false
  requests(0, false)
  expect(show).not.toHaveBeenCalled()
  requests(1, true)
  expect(show).toHaveBeenCalledOnce()
  onNotice.mock.calls.find(([event]) => event === 'click')![1]()
  expect(window.focus).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledWith('perkos:event', { type: 'link/open' })
})

it('keeps system notices working when their console writes fail', () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {
    throw Object.assign(new Error('write EIO'), { code: 'EIO' })
  })
  const error = vi.spyOn(console, 'error').mockImplementation(() => {
    throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
  })
  const window = { isDestroyed: () => false } as BrowserWindow
  expect(() => showNotice(window, 'Title', 'Body')).not.toThrow()
  expect(show).toHaveBeenCalledOnce()
  expect(info).toHaveBeenCalledOnce()
  const failed = onNotice.mock.calls.find(([event]) => event === 'failed')![1]
  expect(() => failed({}, 'System refused the notice')).not.toThrow()
  expect(error).toHaveBeenCalledOnce()
})

it('delivers startup, focused reminders, one hold transition, settlement, and disposes', () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  vi.spyOn(console, 'info').mockImplementation(() => {})
  let tasks: Task[] = ['a', 'b', 'c'].map(id => ({ id, projectId: 'p', name: id, prompt: '', status: 'Review', priority: 'Medium', result: 'Done', createdAt: 0, updatedAt: 0 }))
  const project = { id: 'p', name: 'Runtime changes', autoRun: true, reviewLimit: 4 }
  const callbacks = new Map<string, (notice?: BoardNotice) => void>()
  const ctx = {
    projects: { list: () => [project], board: () => tasks },
    profile: { noticePrefs: () => DEFAULT_NOTICE_PREFS },
    coordinator: { messages: () => [] },
    nodes: { self: () => ({ id: 'local' }), list: () => [] },
    on: (event: string, callback: (notice?: BoardNotice) => void) => { callbacks.set(event, callback); return () => callbacks.delete(event) },
  }
  let focused = true
  const send = vi.fn()
  const window = { isDestroyed: () => false, isFocused: () => focused, webContents: { send, on: vi.fn(), removeListener: vi.fn() } }
  const stop = notifyWork(ctx as unknown as Context, window as unknown as BrowserWindow)
  expect(show).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenLastCalledWith('perkos:event', expect.objectContaining({ text: expect.stringContaining('3 tasks have alerts'), announce: true }))
  vi.advanceTimersByTime(15 * 60_000)
  expect(show).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenLastCalledWith('perkos:event', expect.objectContaining({ announce: true }))
  focused = false
  project.reviewLimit = 3
  callbacks.get('projects/changed')!()
  vi.advanceTimersByTime(500)
  expect(show).toHaveBeenCalledTimes(2)
  callbacks.get('board/changed')!({ projectId: 'p', revision: 1, changes: [{ topic: 'tasks' }] })
  vi.advanceTimersByTime(10_000)
  expect(show).toHaveBeenCalledTimes(2)
  tasks = tasks.map((task, index) => index === 0 ? { ...task, status: 'Done' } : task)
  callbacks.get('board/changed')!({ projectId: 'p', revision: 1, changes: [{ topic: 'tasks' }] })
  vi.advanceTimersByTime(10_000)
  vi.advanceTimersByTime(30 * 60_000)
  expect(show).toHaveBeenCalledTimes(3)
  expect(send).toHaveBeenLastCalledWith('perkos:event', expect.objectContaining({ text: expect.stringContaining('2 tasks have alerts') }))
  tasks = tasks.map(task => ({ ...task, status: 'Done' }))
  callbacks.get('board/changed')!({ projectId: 'p', revision: 1, changes: [{ topic: 'tasks' }] })
  vi.advanceTimersByTime(10_000)
  expect(send).toHaveBeenLastCalledWith('perkos:event', expect.objectContaining({ text: undefined }))
  vi.advanceTimersByTime(60 * 60_000)
  expect(show).toHaveBeenCalledTimes(3)
  stop()
  expect(callbacks.size).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
})

it('tells a stopped task once when the lead asks the person about it and the escalation then closes', () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  vi.spyOn(console, 'info').mockImplementation(() => {})
  const base: Task = { id: 't1', projectId: 'p', code: 'TASK-1', name: 't1', prompt: '', status: 'In progress', priority: 'Medium', createdAt: 0, updatedAt: 0 }
  let tasks: Task[] = [base]
  let messages: Array<Record<string, unknown>> = []
  const callbacks = new Map<string, (notice?: BoardNotice) => void>()
  const ctx = {
    projects: { list: () => [{ id: 'p', name: 'Runtime changes' }], board: () => tasks },
    profile: { noticePrefs: () => DEFAULT_NOTICE_PREFS },
    coordinator: { messages: () => messages },
    nodes: { self: () => ({ id: 'local' }), list: () => [] },
    on: (event: string, callback: (notice?: BoardNotice) => void) => { callbacks.set(event, callback); return () => callbacks.delete(event) },
  }
  const window = { isDestroyed: () => false, isFocused: () => false, webContents: { send: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }
  const stop = notifyWork(ctx as unknown as Context, window as unknown as BrowserWindow)
  const change = (): void => { callbacks.get('board/changed')!({ projectId: 'p', revision: 1, changes: [{ topic: 'tasks' }] }); vi.advanceTimersByTime(10_000) }
  expect(show).toHaveBeenCalledTimes(0)
  // The task stops while the lead is still deciding it: nothing for the person yet.
  tasks = [{ ...base, dispatchState: 'failed', error: 'no model' }]
  messages = [{ id: 'm1', projectId: 'p', from: 'sparky', to: 'lead', taskId: 't1', text: 'stuck', ok: false, at: 0 }]
  change()
  expect(show).toHaveBeenCalledTimes(0)
  // The lead asks the person: one notice.
  messages = [{ id: 'm1', projectId: 'p', from: 'sparky', to: 'lead', taskId: 't1', text: 'stuck', ok: true, at: 0 }, { id: 'm2', projectId: 'p', from: 'sparky', to: 'person', taskId: 't1', text: 'TASK-1 stopped: what now?', ok: false, at: 1 }]
  change()
  expect(show).toHaveBeenCalledTimes(1)
  // The question is resolved while the task stays failed: it shows as stopped, and is not told again.
  messages = messages.map(message => ({ ...message, ok: true }))
  change()
  expect(show).toHaveBeenCalledTimes(1)
  stop()
})

it('announces a blocked builder once and names it even in a grouped notice', () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  const base: Task = { id: 't1', projectId: 'p', name: 'Build', prompt: '', status: 'In progress', priority: 'Medium', createdAt: 0, updatedAt: 0 }
  let tasks = [base, { ...base, id: 'review', status: 'Review' as const }]
  const callbacks = new Map<string, (notice?: BoardNotice) => void>()
  const ctx = {
    projects: { list: () => [{ id: 'p', name: 'Runtime changes' }], board: () => tasks },
    profile: { noticePrefs: () => DEFAULT_NOTICE_PREFS },
    coordinator: { messages: () => [] },
    nodes: { self: () => ({ id: 'local' }), list: () => [] },
    on: (event: string, callback: (notice?: BoardNotice) => void) => { callbacks.set(event, callback); return () => callbacks.delete(event) },
  }
  const window = { isDestroyed: () => false, isFocused: () => false, webContents: { send: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }
  const stop = notifyWork(ctx as unknown as Context, window as unknown as BrowserWindow)
  try {
    const blocked: Task = { ...base, status: 'Backlog', dispatchState: 'failed', error: 'Scout cannot run commands.', commandBlockId: 'run', commandAttempt: { id: 'run', denied: true, ran: false } }
    tasks = [blocked, tasks[1]!]
    callbacks.get('board/changed')!({ projectId: 'p', revision: 1, changes: [{ topic: 'tasks' }] })
    vi.advanceTimersByTime(10_000)
    expect(log).toHaveBeenLastCalledWith('[notice] Shown', { title: '2 tasks have alerts in Runtime changes', body: 'Scout cannot run commands.' })
    tasks = [blocked]
    callbacks.get('board/changed')!({ projectId: 'p', revision: 1, changes: [{ topic: 'tasks' }] })
    vi.advanceTimersByTime(60 * 60_000)
    expect(show).toHaveBeenCalledTimes(2)
  } finally { stop() }
})

it('shows a local daily summary while the window is focused', async () => {
  const ctx = new Context()
  ctx.provide('projects')
  ctx.provide('profile')
  ctx.set('projects', { list: () => [] })
  ctx.set('profile', { noticePrefs: () => DEFAULT_NOTICE_PREFS })
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  const window = { isDestroyed: () => false, isFocused: () => true, webContents: { send: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }
  const stop = notifyWork(ctx, window as unknown as BrowserWindow)
  const digest = {
    projectId: 'p', projectName: 'Runtime', since: 1, until: 2,
    merged: [], mergedCount: 0, running: [], runningCount: 0, needsYou: [], text: 'Runtime has an update.',
  }
  try {
    ctx.emit('task/milestone', { type: 'task/milestone', milestone: 'digest', projectId: 'p', at: 2, digest })
    expect(show).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith('[notice] Shown', { title: 'Today in Runtime', body: digest.text })
  } finally {
    stop()
    await ctx.fiber.dispose()
  }
})

const minute = 60_000
const start = Date.UTC(2026, 10, 21, 2, 7)
const approved: Task = {
  id: 'task', projectId: 'p', name: 'Build', prompt: '', status: 'Review', priority: 'Medium',
  dispatchState: 'awaiting_merge', approvalBy: 'person', approvedHead: 'head', mergeApproval: { at: start },
  pr: 'https://github.com/example/repo/pull/1', reviewNotice: 'Approved by the person.', createdAt: start, updatedAt: start,
}
const waitingCard: NonNullable<Task['mergeRequest']> = {
  id: 'merge', head: 'head', pr: approved.pr!, summary: '', state: 'merging',
  reason: 'Waiting for the project merge turn for 0s (held by TASK-343 for 5m 1s).',
}
const merged = (id: string, at: number): Task => ({
  ...approved, id, status: 'Done', dispatchState: undefined,
  proof: [{ status: 'passed', label: 'Merged', at }],
})

function watchMerges(initial: Task[]) {
  vi.useFakeTimers()
  vi.setSystemTime(start)
  let tasks = initial
  const callbacks = new Map<string, (notice?: BoardNotice) => void>()
  const ctx = {
    projects: { list: () => [{ id: 'p', name: 'Runtime changes' }], board: () => tasks },
    profile: { noticePrefs: () => DEFAULT_NOTICE_PREFS },
    coordinator: { messages: () => [] },
    nodes: { self: () => ({ id: 'viewer' }), list: () => [] },
    on: (event: string, callback: (notice?: BoardNotice) => void) => { callbacks.set(event, callback); return () => callbacks.delete(event) },
  }
  const events: Array<Extract<CoreEvent, { type: 'merge/stall' }>> = []
  const send = (_channel: string, event: CoreEvent) => { if (event.type === 'merge/stall') events.push(event) }
  const on = vi.fn<(event: string, callback: () => void) => void>()
  const window = { isDestroyed: () => false, isFocused: () => true, webContents: { send, on, removeListener: vi.fn() } }
  const stop = notifyWork(ctx as unknown as Context, window as unknown as BrowserWindow)
  return {
    events, stop, active: activeMergeStalls(ctx as unknown as Context),
    reload() {
      on.mock.calls.find(([event]) => event === 'did-finish-load')![1]()
    },
    change(next: Task[]) {
      tasks = next
      callbacks.get('board/changed')!({ projectId: 'p', revision: 1, changes: [{ topic: 'tasks' }] })
      vi.advanceTimersByTime(10_000)
    },
  }
}

it('raises one alert for the project after 30 minutes, carries it across retries, and clears it on a merge', () => {
  const previous = merged('previous', start - 7 * minute)
  const first = { ...approved, mergeRequest: waitingCard }
  // The second computer uses the owner-side notice, without a merger card.
  const second = { ...approved, id: 'second', approvalBy: 'reviewer', reviewNotice: 'Waiting for the project merge turn for 0s (holder unknown).' }
  const watch = watchMerges([first, second, previous])
  try {
    vi.advanceTimersByTime(5 * minute)
    watch.change([{ ...first, mergeRequest: { ...waitingCard, state: 'retry', blockedAt: Date.now(), reason: MERGE_TURN_TIMED_OUT } }, second, previous])
    vi.advanceTimersByTime(2 * minute)
    watch.change([{ ...first, mergeRequest: { ...waitingCard, reason: '' } }, second, previous])
    watch.change([first, second, previous])
    vi.advanceTimersByTime(start + 30 * minute - Date.now())
    expect(watch.events).toEqual([])

    vi.advanceTimersByTime(minute)
    expect(watch.events).toEqual([{
      type: 'merge/stall', projectId: 'p', alert: {
        since: start, at: start + 31 * minute,
        text: '2 approved tasks have been waiting for the merge turn since 2026-11-21 02:07 UTC. Last merge at 2026-11-21 02:00 UTC. TASK-343 holds the merge turn.',
      },
    }])
    expect(watch.active.get('p')).toBe(watch.events[0]?.alert)

    vi.advanceTimersByTime(59 * minute)
    expect(watch.events).toHaveLength(1)
    vi.advanceTimersByTime(minute)
    expect(watch.events).toHaveLength(2)
    expect(watch.events[1]?.alert?.at).toBe(start + 91 * minute)

    watch.change([first, second, previous, merged('new', Date.now())])
    expect(watch.events.at(-1)).toEqual({ type: 'merge/stall', projectId: 'p' })
    expect(watch.active.has('p')).toBe(false)
    vi.advanceTimersByTime(29 * minute)
    expect(watch.events).toHaveLength(3)
  } finally { watch.stop() }
})

it('replays the active merge stall on window reload without resetting the hourly reminder', () => {
  const watch = watchMerges([{ ...approved, mergeRequest: waitingCard }])
  try {
    vi.advanceTimersByTime(31 * minute)
    expect(watch.events).toHaveLength(1)
    const first = watch.events[0]
    vi.advanceTimersByTime(15 * minute)
    watch.reload()
    expect(watch.events).toEqual([first, first])

    vi.advanceTimersByTime(44 * minute)
    expect(watch.events).toHaveLength(2)
    vi.advanceTimersByTime(minute)
    expect(watch.events).toHaveLength(3)
    expect(watch.events[2]?.alert?.at).toBe(start + 91 * minute)
  } finally { watch.stop() }
})

it('does not raise a merge stall while merges are flowing or for tasks waiting for the person', () => {
  const waiting = { ...approved, mergeRequest: waitingCard }
  const person = { ...approved, id: 'person', mergeRequest: { ...waitingCard, state: 'ready', reason: '' } }
  const watch = watchMerges([waiting, person])
  try {
    const history: Task[] = []
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(20 * minute)
      history.push(merged('merged-' + i, Date.now()))
      watch.change([waiting, person, ...history])
      expect(watch.events).toEqual([])
    }
    watch.change([person, ...history])
    vi.advanceTimersByTime(61 * minute)
    expect(watch.events).toEqual([])
  } finally { watch.stop() }
})

it('uses the timeout recorded by an older computer and says when the turn cannot be read', () => {
  const watch = watchMerges([{
    ...approved, mergeApproval: undefined,
    mergeRequest: { ...waitingCard, state: 'retry', blockedAt: start, reason: MERGE_TURN_TIMED_OUT },
  }])
  try {
    vi.advanceTimersByTime(26 * minute)
    expect(watch.events).toHaveLength(1)
    expect(watch.events[0]?.alert?.text).toBe('1 approved task has been waiting for the merge turn since 2026-11-21 02:02 UTC. No merge recorded. The merge turn cannot be read.')
  } finally { watch.stop() }
})

it('keeps the hourly limit if the board briefly has no merge-turn waits', () => {
  const task = { ...approved, mergeRequest: waitingCard }
  const watch = watchMerges([task])
  try {
    vi.advanceTimersByTime(31 * minute)
    watch.change([])
    watch.change([task])
    vi.advanceTimersByTime(59 * minute - 1000)
    expect(watch.events).toHaveLength(2)
    expect(watch.events[1]?.alert).toBeUndefined()

    vi.advanceTimersByTime(minute)
    expect(watch.events).toHaveLength(3)
    expect(watch.events[2]?.alert?.at).toBe(start + 91 * minute)
  } finally { watch.stop() }
})
