import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { searchBuilderScope } from '../src/main/core/scope-search'

let folder: string
const project = { id: 'project', orgId: 'org', name: 'Project', goal: '', createdAt: 0, updatedAt: 0 }
const git = (...args: string[]): string => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trim()
const notice = (...files: string[]): string => JSON.stringify({ action: 'missing_allowed_file', files })

function write(path: string, content: string): void {
  const file = join(folder, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function commit(files: Record<string, string>): string {
  for (const [path, content] of Object.entries(files)) write(path, content)
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Files')
  return git('rev-parse', 'HEAD')
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'perkos-scope-search-'))
  git('init', '-q', '-b', 'main')
})

afterEach(() => { rmSync(folder, { recursive: true, force: true }) })

it('searches the pinned tree and adds linked tests of the matching files', async () => {
  const main = commit({
    'src/producer.ts': "setTimeout(() => bus.emit('tasks/changed'), 10)\n",
    'src/consumer.ts': "bus.on('tasks/changed', refresh)\n",
    'src/other.ts': "bus.on('tasks/changed-later', refresh)\nsetTimeout(refresh, 10)\n",
    'src/facade.ts': "export * from './consumer'\n",
    'tests/board.test.ts': "import '../src/facade'\n",
    'tests/producer.test.ts': 'assert(true)\n',
    'tests/direct.test.ts': "expect(event).toBe('tasks/changed')\n",
    'scripts/notifications.ts': "notify('tasks/changed')\n",
    'vendor/library.ts': "bus.emit('tasks/changed')\n",
    '.env.local': 'TOPIC=tasks/changed\n',
  })
  git('checkout', '-qb', 'task')
  commit({ 'src/task-only.ts': "bus.emit('tasks/changed')\n", 'tests/consumer.test.ts': 'assert(true)\n' })
  const task = { name: 'Replace tasks/changed.', prompt: "Update bus.on('tasks/changed', refresh).", files: ['src/consumer.ts'] }

  expect(await searchBuilderScope(notice('src/producer.ts', 'src/consumer.ts'), task, folder, main, project, new AbortController().signal))
    .toEqual({ added: ['src/producer.ts', 'tests/board.test.ts', 'tests/direct.test.ts', 'tests/producer.test.ts'] })
})

it('finds uses of exports and calls named in the task', async () => {
  const main = commit({
    'src/publisher.ts': "import { notify as send } from './notify'\nexport const taskUpdate = () => send(finishRefresh(1))\n",
    'src/notify.ts': 'export function notify() {}\n',
    'src/consumer.ts': 'notify()\n',
    'src/receiver.ts': 'taskUpdate()\n',
    'src/alias.ts': "import { taskUpdate as update } from './publisher'\nupdate()\n",
    'src/unused.ts': "import { taskUpdate } from './publisher'\n",
    'src/legacy.ts': 'finishRefresh(1)\n',
    'src/other.ts': '// Call taskUpdate or finishRefresh here someday.\ntaskUpdateLater()\nfinishRefreshLater(1)\n',
  })
  const task = { name: 'Revise the publish flow', prompt: 'Update `taskUpdate` and replace finishRefresh(1).' }

  expect(await searchBuilderScope(notice('src/publisher.ts'), task, folder, main, project, new AbortController().signal))
    .toEqual({ added: ['src/publisher.ts', 'src/alias.ts', 'src/legacy.ts', 'src/receiver.ts'] })
})

it('keeps the TASK-873 request to the six requested paths and reports the extra test', async () => {
  const files = ['src/main/core/project-chat.ts', 'sparky-desk.ts', 'work.ts', 'projects.ts', 'board.ts', 'src/shared/contract.ts']
  const consumers = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [
    `src/renderer/view-${i}.tsx`, "import type { Task } from '../shared/contract'\nhistory(); send(); clear(); answer();\n",
  ]))
  const main = commit({
    ...consumers,
    [files[0]!]: 'export const projectBrief = () => chats.history()\n',
    'src/main/core/sparky-desk.ts': 'export const deskBrief = () => chats.send()\n',
    'src/main/core/work.ts': 'export class Work {}\n',
    'src/main/core/projects.ts': 'export class Projects {}\n',
    'src/main/core/board.ts': 'export const board = {}\n',
    [files[5]!]: 'export interface Task {}\nexport interface ChatMessage {}\n',
    'src/report.ts': "import { projectBrief } from './main/core/project-chat'\nprojectBrief()\n",
    'tests/contract-consumer.test.ts': "import type { Task } from '../src/shared/contract'\nconst task: Task = {}\n",
    'tests/project-chat.test.ts': "import '../src/main/core/project-chat'\n",
    'README.md': 'Task, history, send, clear, answer, projectBrief\n',
    'docs/plan.json': '{"name":"ChatMessage"}\n',
  })
  const task = {
    name: 'Keep chat threads in order',
    prompt: 'Update `chats.history`, `chats.send`, `chats.clear`, and `chats.answer`.\nFiles: ' + files.join(', '),
  }

  const result = await searchBuilderScope(notice(...files), task, folder, main, project, new AbortController().signal)
  expect(result).toEqual({
    added: files,
    excludedMatches: ['- "tests/project-chat.test.ts" (related test for src/main/core/project-chat.ts)'],
    dropped: ['answer', 'clear', 'history', 'send'],
  })
})

it.each([false, true])('reports two extra tests when the builder requests five files (protected match: %s)', async protectedMatch => {
  const files = ['src/producer.ts', 'src/consumer.ts', 'src/board.ts', 'src/work.ts', 'src/settings.ts']
  const main = commit({
    ...Object.fromEntries(files.map(path => [path, 'export {}\n'])),
    'tests/event.test.ts': "expect(event).toBe('tasks/changed')\n",
    'tests/producer.test.ts': "import '../src/producer'\n",
  })
  const task = { name: 'Replace tasks/changed', prompt: '' }
  const settings = protectedMatch ? { ...project, mergeSensitivePaths: ['tests/event.test.ts'] } : project

  expect(await searchBuilderScope(notice(...files), task, folder, main, settings, new AbortController().signal)).toEqual({
    added: files,
    excludedMatches: [
      '- "tests/event.test.ts" (matched tasks/changed)',
      '- "tests/producer.test.ts" (related test for src/producer.ts)',
    ],
  })
})

it.each([1, 3])('holds seven explicit paths with two already allowed and %i search matches', async count => {
  const files = Array.from({ length: 7 }, (_, index) => `src/file-${index}.ts`)
  const extras = Array.from({ length: count }, (_, index) => `tests/event-${index}.test.ts`)
  const main = commit({
    ...Object.fromEntries(files.map(path => [path, 'export {}\n'])),
    ...Object.fromEntries(extras.map(path => [path, "expect(event).toBe('tasks/changed')\n"])),
  })
  const task = { name: 'Replace tasks/changed', prompt: '', files: files.slice(0, 2) }

  expect(await searchBuilderScope(notice(...files), task, folder, main, project, new AbortController().signal)).toEqual({
    error: [
      'Adding more than 6 files needs your decision.',
      'Builder’s files', ...files.map(path => `- "${path}"`),
      'Files found by search', ...extras.map(path => `- "${path}" (matched tasks/changed)`),
    ].join('\n'),
    builderFiles: files.slice(2),
  })
})

it('holds seven explicit paths even when all are already allowed', async () => {
  const files = Array.from({ length: 7 }, (_, index) => `src/file-${index}.ts`)
  const task = { name: 'Update the files', prompt: '', files }

  expect(await searchBuilderScope(notice(...files), task, folder, undefined, project, new AbortController().signal)).toEqual({
    error: expect.stringContaining('more than 6 files'),
  })
})

it('does not seed names or related tests from a shared contract', async () => {
  const main = commit({
    'src/shared/contract.ts': 'export interface Task {}\n',
    'src/consumer.ts': "import type { Task } from './shared/contract'\nexport const task: Task = {}\n",
    'src/dynamic.ts': "const load = () => import('shared/contract')\n",
    'src/parser.ts': "import ts from 'typescript'\nts.createSourceFile()\n",
    'tests/contract.test.ts': "import '../src/shared/contract'\n",
    'tests/unused.test.ts': "import type { Task } from '../src/shared/contract'\n",
  })
  const signal = new AbortController().signal
  const files = notice('src/shared/contract.ts')
  const task = { name: 'Update task fields', prompt: 'Update the types in `contract.ts`.' }
  expect(await searchBuilderScope(files, task, folder, main, project, signal))
    .toEqual({ added: ['src/shared/contract.ts'] })
  expect(await searchBuilderScope(files, { ...task, prompt: 'Change interface Task.' }, folder, main, project, signal))
    .toEqual({ added: ['src/shared/contract.ts', 'src/consumer.ts'] })
  expect(await searchBuilderScope(files, { ...task, prompt: 'Change the shared/contract module.' }, folder, main, project, signal))
    .toEqual({ added: ['src/shared/contract.ts'] })
})

it('drops names found in over 25 code files and keeps names at the limit', async () => {
  const main = commit({
    ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`callers/${i}.ts`, 'send(); send();\n'])),
    ...Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`listeners/${i}.ts`, "bus.on('tasks/changed', refresh)\n"])),
    'docs/extra.md': 'tasks/changed\n',
    'scripts/extra.ts': "bus.on('tasks/changed', refresh)\n",
  })
  const task = { name: 'Replace the event', prompt: 'Replace tasks/changed and `send`.' }
  const result = await searchBuilderScope(notice('listeners/0.ts'), task, folder, main, project, new AbortController().signal)
  expect(result).toEqual({
    added: ['listeners/0.ts'],
    dropped: ['send'],
    excludedMatches: Array.from({ length: 24 }, (_, i) => `listeners/${i + 1}.ts`).sort()
      .map(path => `- "${path}" (matched tasks/changed)`),
  })
})

it('adds non-code files and scripts only when explicitly requested', async () => {
  const assets = ['README.md', 'docs/plan.json', 'docs/example.ts', 'tests/ui.snap', 'assets/theme.json',
    'assets/chat.svg', 'scripts/notify.ts', 'tests/__snapshots__/ui.ts']
  const main = commit({
    'src/producer.ts': "bus.emit('tasks/changed')\n",
    ...Object.fromEntries(assets.map(path => [path, "bus.on('tasks/changed', refresh)\n"])),
  })
  const task = { name: 'Replace tasks/changed', prompt: '' }
  const signal = new AbortController().signal
  const settings = { ...project, mergeSensitivePaths: [] }
  expect(await searchBuilderScope(notice('src/producer.ts'), task, folder, main, settings, signal))
    .toEqual({ added: ['src/producer.ts'] })
  for (const path of assets) {
    expect(await searchBuilderScope(notice(path), task, folder, main, settings, signal))
      .toEqual({ added: [path, 'src/producer.ts'] })
  }
})

it('refuses an explicitly requested lockfile with an empty project sensitive-path list', async () => {
  const main = commit({ 'package-lock.json': '{"lockfileVersion":3}\n' })
  const task = { name: 'Update dependencies', prompt: '' }
  const settings = { ...project, mergeSensitivePaths: [] }
  expect(await searchBuilderScope(notice('package-lock.json'), task, folder, main, settings, new AbortController().signal))
    .toEqual({ error: 'The request includes an invalid file path or a protected path ("package-lock.json"). Requested paths are "package-lock.json".' })
})

it('keeps a request for an isolated file to that file', async () => {
  const main = commit({
    'src/isolated.ts': 'export const isolated = true\n',
    'src/other.ts': 'export const isolatedLater = true\n',
  })
  const task = { name: 'Update the fixture', prompt: 'Adjust the default value.' }

  expect(await searchBuilderScope(notice('src/isolated.ts'), task, folder, main, project, new AbortController().signal))
    .toEqual({ added: ['src/isolated.ts'] })
})

it('holds a discovery of protected source and rejects explicitly requested protected files', async () => {
  const main = commit({
    'src/producer.ts': "bus.emit('tasks/changed')\n",
    'src/consumer.ts': "bus.on('tasks/changed', refresh)\n",
    'package.json': '{"topic":"tasks/changed"}\n',
  })
  const task = { name: 'Migrate tasks/changed', prompt: '' }
  const signal = new AbortController().signal
  const result = await searchBuilderScope(notice('src/producer.ts'), task, folder, main,
    { ...project, mergeSensitivePaths: ['src/consumer.ts'] }, signal)

  expect(result).toEqual({
    error: 'The request includes an invalid file path or a protected path ("src/consumer.ts"). Requested paths are "src/producer.ts", "src/consumer.ts".',
  })
  expect(await searchBuilderScope(notice('src/producer.ts', 'package.json'), task, folder, main, project, signal)).toEqual({
    error: 'The request includes an invalid file path or a protected path ("package.json"). Requested paths are "src/producer.ts", "package.json".',
  })
})

it('rejects a request for a path through a symbolic link', async () => {
  const main = commit({ 'src/publisher.ts': "bus.emit('tasks/changed')\n" })
  symlinkSync(join(folder, 'src'), join(folder, 'linked'), 'dir')
  const task = { name: 'Replace the event', prompt: 'Replace tasks/changed' }

  expect(await searchBuilderScope(notice('linked/publisher.ts'), task, folder, main, project, new AbortController().signal))
    .toEqual({ error: expect.stringContaining('invalid file path') })
})
