import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import type { PrivacyNote } from '../src/shared/knowledge-privacy'
import { privacyFilter, saveKnowledgePrivacy } from '../src/main/core/knowledge-privacy'
import { KnowledgeSanitizer } from '../src/main/core/knowledge-sanitize'
import { watchLessons } from '../src/main/core/lessons'
import type { Work } from '../src/main/core/work'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })))

function fixture(answer: string, roles: { router?: { nodeId: string }; merger?: { nodeId: string } } = { router: { nodeId: 'local' } }, nodeId = 'local') {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-lessons-'))
  dirs.push(dataDir)
  const board = Array.from({ length: 35 }, (_, i) => ({
    id: String(i), code: 'P-' + i, name: 'Task ' + i, createdOn: 'local', status: 'Done',
    statusAt: i < 10 ? 100 + i : i, // The second batch arrives late from sync.
  }))
  let count = 0
  const consult = vi.fn(async (..._args: Parameters<Work['consult']>) => answer)
  const addLesson = vi.fn()
  const write = vi.fn()
  const known = (id: string, text: string) => (_project: string, canRead: (note: PrivacyNote) => boolean, sanitizer?: KnowledgeSanitizer) =>
    canRead({ id, scopeId: 'project:p' }) ? sanitizer?.mask(text) ?? text : ''
  const ctx = {
    nodes: { self: () => ({ id: nodeId }) },
    projects: { list: () => [{ id: 'p', ...roles }], board: () => board.slice(0, count) },
    work: { consult },
    knowledge: {
      addLesson, lessons: known('lesson', 'Known lesson'), rules: known('rule', 'Known rule for sample@example.test'),
      privacyFilter: (routeClass: Parameters<typeof privacyFilter>[1]) => privacyFilter(dataDir, routeClass, () => undefined),
    },
    log: { write, query: async ({ taskId }: { taskId: string }) => ({ cursor: null, entries: taskId === '0' ? [
      { event: 'task.sent_back', data: { note: 'x'.repeat(400) } },
      ...['merge.checks_failed', 'repair.split', 'task.needs_person'].map(event => ({ event })),
    ] : [{ event: 'task.needs_person', data: { reasonKind: 'ready-for-review' } }] }) },
  } as unknown as Context
  const makePrivate = () => {
    saveKnowledgePrivacy(dataDir, { kind: 'note', id: 'lesson' }, 'private')
    saveKnowledgePrivacy(dataDir, { kind: 'note', id: 'rule' }, 'trusted')
  }
  return { start: () => watchLessons(ctx, dataDir, 0), finish: (n: number) => { count = n }, consult, addLesson, write, makePrivate }
}

it.each([
  ['router', { router: { nodeId: 'designated' }, merger: { nodeId: 'local' } }, 'designated', 'local'],
  ['merger', { merger: { nodeId: 'designated' } }, 'designated', 'local'],
  ['task owner when neither role is set', {}, 'local', 'other'],
] as const)('consults only on the %s computer', async (_role, roles, eligible, ineligible) => {
  const answer = '[{"text":"Name the test.","tasks":["P-1"]}]'
  const other = fixture(answer, roles, ineligible)
  const chosen = fixture(answer, roles, eligible)
  const otherPass = other.start()
  const chosenPass = chosen.start()
  other.finish(1)
  chosen.finish(1)
  await Promise.all([otherPass(), chosenPass()])
  other.finish(11)
  chosen.finish(11)
  await Promise.all([otherPass(), chosenPass()])
  expect(other.consult).not.toHaveBeenCalled()
  expect(other.addLesson).not.toHaveBeenCalled()
  expect(chosen.consult).toHaveBeenCalledTimes(1)
  expect(chosen.addLesson).toHaveBeenCalledTimes(1)
})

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
  expect(prompt).toMatchObject({ lessons: 'Known lesson', rules: 'Known rule for sample@example.test' })
  const [, , taskId, kind, buildPrompt, projectId] = f.consult.mock.calls[0]!
  const sanitizer = new KnowledgeSanitizer()
  expect({ taskId, kind, projectId }).toEqual({ taskId: undefined, kind: 'repair', projectId: 'p' })
  expect(JSON.parse(buildPrompt!('own-vendor', sanitizer).split('\n').at(-1)!)).toMatchObject({
    lessons: 'Known lesson', rules: 'Known rule for [EMAIL_1]',
  })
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

it('uses only Open knowledge to generate a lesson', async () => {
  const f = fixture('[{"text":"Name the test.","tasks":["P-0"]}]')
  f.makePrivate()
  const pass = f.start()
  await pass()
  f.finish(10)
  await pass()
  const prompt = JSON.parse(f.consult.mock.calls[0]![0].split('\n').at(-1)!)
  expect(prompt).toMatchObject({ lessons: '', rules: '' })
  expect(f.addLesson).toHaveBeenCalledExactlyOnceWith('p', { text: 'Name the test.', evidence: ['P-0'] })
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
