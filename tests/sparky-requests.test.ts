import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { openDatabase, transactor } from '../src/main/core/db'
import { OpLog } from '../src/main/core/oplog'
import { SparkyRequests, watchRequests } from '../src/main/core/sparky-requests'

it('keeps older open requests and recent history, truncates local words, and remembers which parts were told', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-sparky-requests-'))
  using database = openDatabase(':memory:')
  const oplog = new OpLog(database, 'first', transactor(database))
  try {
    const store = new SparkyRequests(dir, oplog)
    expect(store.list()).toEqual([])
    const draft = {
      id: '0', words: '📋'.repeat(301), at: 100,
      parts: [{ projectId: 'console', key: 'form', brief: 'Build the form.', taskIds: ['task-1'] }],
    }
    store.add(draft)
    for (let index = 1; index <= 51; index++) {
      store.add({ ...draft, id: String(index), at: 100 + index, ...(index < 50 && { closed: true }) })
    }
    store.markTold('50', 'console')
    const reopened = new SparkyRequests(dir, oplog)
    const list = reopened.list()
    expect(list.map(request => request.id)).toEqual(['0', ...Array.from({ length: 50 }, (_, index) => String(index + 2))])
    const lastTold = { ...draft, id: '50', at: 150, words: '📋'.repeat(300), parts: [{ ...draft.parts[0], told: true }] }
    expect(list.at(-2)).toEqual(lastTold)
    expect(reopened.add({ ...draft, id: '50' })).toEqual(lastTold)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reports each part and task once, and closes only after every project finishes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-sparky-requests-'))
  using database = openDatabase(':memory:')
  const oplog = new OpLog(database, 'first', transactor(database))
  vi.useFakeTimers()
  let stop: (() => void) | undefined
  try {
    const store = new SparkyRequests(dir, oplog)
    store.add({
      id: 'request-1', words: 'Manage the desks', at: 100,
      parts: ['console', 'public', 'docs'].map(projectId => ({
        projectId, key: projectId, brief: 'Update the desk.', taskIds: [projectId + '-1'],
      })),
    })
    const projects = [{ id: 'console', name: 'Console' }, { id: 'public', name: 'Public' }]
    const publicTask = { id: 'public-1', status: 'Review', code: 'PUB-1', name: 'Show the desks', updatedAt: 100 }
    const board = vi.fn((id: string) => id === 'public'
      ? [publicTask]
      : [{ id: id + '-1', status: 'Done', updatedAt: 100 }])
    const postOnce = vi.fn()
    const write = vi.fn()
    watchRequests({
      effect: (start: () => () => void) => { stop = start() },
      oplog,
      bots: { list: () => [{ id: 'home-chat', name: 'Sparky' }] },
      projects: { list: () => projects, board },
      coordinator: { messages: () => [] },
      chats: { postOnce },
      log: { write, error: (event: string, where: string, error: unknown) => { throw error } },
    } as unknown as Context, dir)

    vi.advanceTimersByTime(59_999)
    expect(postOnce).not.toHaveBeenCalled()
    vi.advanceTimersByTime(120_001)
    expect(postOnce.mock.calls.map(([chat, message]) => [chat, message.source, message.content])).toEqual([
      ['home-chat', 'PerkOS Runtime', 'Console finished its part of "Manage the desks" (1 tasks).'],
      ['home-chat', 'PerkOS Runtime', 'Public needs you for its part of "Manage the desks": PUB-1 Show the desks.'],
    ])
    publicTask.status = 'Done'
    vi.advanceTimersByTime(60_000)
    expect(store.list()[0]?.closed).toBeUndefined()
    expect(board).not.toHaveBeenCalledWith('docs')

    projects.push({ id: 'docs', name: 'Docs' })
    vi.advanceTimersByTime(120_000)
    expect(postOnce.mock.calls.map(([, message]) => message.sparkyProjectName)).toEqual([
      'Console', 'Public', 'Public', 'Docs', undefined,
    ])
    expect(postOnce.mock.calls.slice(2).map(([, message]) => message.content)).toEqual([
      'Public finished its part of "Manage the desks" (1 tasks).',
      'Docs finished its part of "Manage the desks" (1 tasks).',
      '3 projects finished "Manage the desks".',
    ])
    expect(store.list()[0]?.closed).toBe(true)
    expect(write.mock.calls.map(([, event, fields]) => [event, fields.projectId, fields.data])).toEqual([
      ['sparky.request_part', 'console', { requestId: 'request-1', outcome: 'finished' }],
      ['sparky.request_part', 'public', { requestId: 'request-1', outcome: 'needs-person' }],
      ['sparky.request_part', 'public', { requestId: 'request-1', outcome: 'finished' }],
      ['sparky.request_part', 'docs', { requestId: 'request-1', outcome: 'finished' }],
    ])
  } finally {
    stop?.()
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('continues an open request on a second computer and shares its reports without sharing chat text', () => {
  const firstDir = mkdtempSync(join(tmpdir(), 'perkos-sparky-requests-'))
  const secondDir = mkdtempSync(join(tmpdir(), 'perkos-sparky-requests-'))
  using firstDb = openDatabase(':memory:')
  using secondDb = openDatabase(':memory:')
  const firstLog = new OpLog(firstDb, 'first', transactor(firstDb))
  const secondLog = new OpLog(secondDb, 'second', transactor(secondDb))
  vi.useFakeTimers()
  let stop: (() => void) | undefined
  try {
    const first = new SparkyRequests(firstDir, firstLog)
    const second = new SparkyRequests(secondDir, secondLog)
    const draft = first.add({
      id: 'request-1', at: 100, words: 'Only the first computer should know these words',
      parts: [
        { projectId: 'console', key: 'console', brief: 'Private console brief', taskIds: ['console-1'] },
        { projectId: 'public', key: 'public', brief: 'Private public brief', taskIds: ['public-1', 'public-2'] },
      ],
    })
    first.markTold(draft.id, 'console')
    draft.parts[0]!.reportedFinished = true
    draft.parts[1]!.reportedNeedsPerson = ['public-1']
    first.save(draft)
    expect(second.list()).toEqual([])
    const firstOps = firstLog.since('global', secondLog.vector('global'))
    expect(secondLog.apply('global', firstOps).applied).toBe(firstOps.length)
    expect(second.list()).toEqual([{
      id: draft.id, at: draft.at, words: '', parts: [
        { projectId: 'console', key: 'console', brief: '', taskIds: ['console-1'], told: true, reportedFinished: true },
        { projectId: 'public', key: 'public', brief: '', taskIds: ['public-1', 'public-2'], reportedNeedsPerson: ['public-1'] },
      ],
    }])

    const publicTasks = ['public-1', 'public-2'].map((id, index) => ({
      id, status: 'Review', code: `PUB-${index + 1}`, name: 'Show the desks', updatedAt: 100,
    }))
    const postOnce = vi.fn()
    watchRequests({
      effect: (start: () => () => void) => { stop = start() },
      oplog: secondLog,
      bots: { list: () => [{ id: 'second-home-chat', name: 'Sparky' }] },
      projects: {
        list: () => [{ id: 'console', name: 'Console' }, { id: 'public', name: 'Public' }],
        board: (id: string) => id === 'console' ? [{ id: 'console-1', status: 'Done' }] : publicTasks,
      },
      coordinator: { messages: () => [] },
      chats: { postOnce },
      log: { write: vi.fn(), error: (_event: string, _where: string, error: unknown) => { throw error } },
    } as unknown as Context, secondDir)
    vi.advanceTimersByTime(60_000)
    for (const task of publicTasks) task.status = 'Done'
    vi.advanceTimersByTime(120_000)
    expect(postOnce.mock.calls.map(([chat, message]) => [chat, message.content])).toEqual([
      ['second-home-chat', 'Public needs you for its part of the Sparky Admin request: PUB-2 Show the desks.'],
      ['second-home-chat', 'Public finished its part of the Sparky Admin request (2 tasks).'],
      ['second-home-chat', '2 projects finished the Sparky Admin request.'],
    ])
    expect(first.list()[0]?.closed).toBeUndefined()
    const secondOps = secondLog.since('global', firstLog.vector('global'))
    expect(firstLog.apply('global', secondOps).applied).toBe(secondOps.length)
    expect(first.list()).toEqual([{
      ...draft, closed: true, parts: [
        { ...draft.parts[0], told: true },
        { ...draft.parts[1], reportedFinished: true, reportedNeedsPerson: ['public-1', 'public-2'] },
      ],
    }])

    const history = JSON.stringify(firstLog.since('global', {}))
    for (const text of [draft.words, ...draft.parts.map(part => part.brief), ...postOnce.mock.calls.map(([, message]) => message.content)]) {
      expect(history).not.toContain(text)
    }
    expect(readFileSync(join(firstDir, 'sparky-requests.json'), 'utf8')).toContain(draft.words)
  } finally {
    stop?.()
    vi.useRealTimers()
    rmSync(firstDir, { recursive: true, force: true })
    rmSync(secondDir, { recursive: true, force: true })
  }
})

it('imports existing open local requests with their progress', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-sparky-requests-'))
  using database = openDatabase(':memory:')
  const oplog = new OpLog(database, 'first', transactor(database))
  try {
    const legacy = {
      id: 'old-request', words: 'Old chat text', at: 100,
      parts: [{ projectId: 'console', key: 'form', brief: 'Old private brief', taskIds: ['task-1'], told: true, reportedNeedsPerson: ['task-1'] }],
    }
    writeFileSync(join(dir, 'sparky-requests.json'), JSON.stringify([legacy]))
    const store = new SparkyRequests(dir, oplog)
    expect(store.list()).toEqual([legacy])
    const ops = oplog.since('global', {})
    expect(ops.map(op => op.value)).toEqual([100, [{ projectId: 'console', key: 'form', taskIds: ['task-1'] }], true, true])
    expect(store.list()).toEqual([legacy])
    expect(oplog.since('global', {})).toEqual(ops)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
