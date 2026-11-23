import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { SparkyRequests, watchRequests } from '../src/main/core/sparky-requests'

it('persists the last 50 requests, truncates the words, and remembers which parts were told', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-sparky-requests-'))
  try {
    const store = new SparkyRequests(dir)
    expect(store.list()).toEqual([])
    const draft = {
      id: '0', words: '📋'.repeat(301), at: 100,
      parts: [{ projectId: 'console', key: 'form', brief: 'Build the form.', taskIds: ['task-1'] }],
    }
    for (let index = 0; index <= 50; index++) store.add({ ...draft, id: String(index) })
    store.markTold('50', 'console')
    const reopened = new SparkyRequests(dir)
    const list = reopened.list()
    expect(list.map(request => request.id)).toEqual(Array.from({ length: 50 }, (_, index) => String(index + 1)))
    expect(list.at(-1)).toEqual({
      ...draft, id: '50', words: '📋'.repeat(300), parts: [{ ...draft.parts[0], told: true }],
    })
    expect(reopened.add({ ...draft, id: '50' })).toEqual(list.at(-1))
    expect(JSON.parse(readFileSync(join(dir, 'sparky-requests.json'), 'utf8'))).toEqual(list)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reports each part and task once, and closes only after every project finishes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-sparky-requests-'))
  vi.useFakeTimers()
  let stop: (() => void) | undefined
  try {
    const store = new SparkyRequests(dir)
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
