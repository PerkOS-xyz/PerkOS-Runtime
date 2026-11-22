import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { watchLessons } from '../src/main/core/lessons'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })))

function fixture(answer: string) {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-lessons-'))
  dirs.push(dataDir)
  const board = Array.from({ length: 35 }, (_, i) => ({
    id: String(i), code: 'P-' + i, name: 'Task ' + i, createdOn: 'local', status: 'Done',
    statusAt: i < 10 ? 100 + i : i, // The second batch arrives late from sync.
  }))
  let count = 0
  const consult = vi.fn(async (_prompt: string) => answer)
  const addLesson = vi.fn()
  const write = vi.fn()
  const ctx = {
    nodes: { self: () => ({ id: 'local' }) },
    projects: { list: () => [{ id: 'p', router: { nodeId: 'local' } }], board: () => board.slice(0, count) },
    work: { consult }, knowledge: { addLesson, lessons: () => 'Known lesson', rules: () => 'Known rule' },
    log: { write, query: async ({ taskId }: { taskId: string }) => ({ cursor: null, entries: taskId === '0' ? [
      { event: 'task.sent_back', data: { note: 'x'.repeat(400) } },
      ...['merge.checks_failed', 'repair.split', 'task.needs_person'].map(event => ({ event })),
    ] : [{ event: 'task.needs_person', data: { reasonKind: 'ready-for-review' } }] }) },
  } as unknown as Context
  return { start: () => watchLessons(ctx, dataDir, 0), finish: (n: number) => { count = n }, consult, addLesson, write }
}

it('consults once for ten Done tasks with their evidence and stores grounded lessons', async () => {
  const f = fixture('[{"text":"Name the test.","tasks":["P-0"]},{"text":"Invented evidence.","tasks":["P-99"]}]')
  const pass = f.start()
  await pass()
  f.finish(9)
  await pass()
  expect(f.consult).not.toHaveBeenCalled()
  f.finish(10)
  await Promise.all([pass(), pass()])
  expect(f.consult).toHaveBeenCalledTimes(1)
  const prompt = JSON.parse(f.consult.mock.calls[0]![0].split('\n').at(-1)!)
  expect(prompt.tasks.map((task: { code: string }) => task.code)).toEqual(Array.from({ length: 10 }, (_, i) => 'P-' + i))
  expect(prompt).toMatchObject({ lessons: 'Known lesson', rules: 'Known rule' })
  expect(prompt.tasks[0]).toMatchObject({ name: 'Task 0', sentBack: 1, sendBackNotes: ['x'.repeat(300)], split: true, mergeChecksFailed: true, stoppedForPerson: true })
  expect(prompt.tasks[1].stoppedForPerson).toBe(false)
  expect(f.addLesson).toHaveBeenCalledExactlyOnceWith('p', { text: 'Name the test.', evidence: ['P-0'] })
  expect(f.write).toHaveBeenCalledExactlyOnceWith('info', 'sparky.lessons', { projectId: 'p', data: { stored: 1 } })
})

it('consumes a bad answer across restarts and waits for ten more Done tasks', async () => {
  const f = fixture('bad JSON')
  const firstPass = f.start()
  await firstPass()
  f.finish(10)
  await firstPass()
  f.finish(19)
  const pass = f.start()
  await pass()
  expect(f.consult).toHaveBeenCalledTimes(1)
  f.finish(20)
  await pass()
  expect(f.consult).toHaveBeenCalledTimes(2)
  expect(f.addLesson).not.toHaveBeenCalled()
  expect(f.write).toHaveBeenLastCalledWith('info', 'sparky.lessons', { projectId: 'p', data: { stored: 0 } })
})

it('baselines existing Done tasks and consults only after ten new completions', async () => {
  const f = fixture('[]')
  f.finish(25)
  await f.start()()
  expect(f.consult).not.toHaveBeenCalled()

  const pass = f.start()
  f.finish(34)
  await pass()
  expect(f.consult).not.toHaveBeenCalled()
  f.finish(35)
  await pass()
  expect(f.consult).toHaveBeenCalledTimes(1)
  const prompt = JSON.parse(f.consult.mock.calls[0]![0].split('\n').at(-1)!)
  expect(prompt.tasks.map((task: { code: string }) => task.code)).toEqual(
    Array.from({ length: 10 }, (_, i) => 'P-' + (25 + i)),
  )
})
