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
    'scripts/notifications.py': "notify('tasks/changed')\n",
    'vendor/library.ts': "bus.emit('tasks/changed')\n",
    '.env.local': 'TOPIC=tasks/changed\n',
  })
  git('checkout', '-qb', 'task')
  commit({ 'src/task-only.ts': "bus.emit('tasks/changed')\n", 'tests/consumer.test.ts': 'assert(true)\n' })
  const task = { name: 'Replace tasks/changed.', prompt: "Update bus.on('tasks/changed', refresh).", files: ['src/consumer.ts'] }

  expect(await searchBuilderScope(notice('src/producer.ts', 'src/consumer.ts'), task, folder, main, project, new AbortController().signal))
    .toEqual({ added: ['src/producer.ts', 'scripts/notifications.py', 'tests/board.test.ts', 'tests/direct.test.ts', 'tests/producer.test.ts'] })
})

it('finds consumers of exported names and calls from the task and the requested files', async () => {
  const main = commit({
    'src/publisher.ts': "import { notify as send } from './notify'\nexport const taskUpdate = () => send(finishRefresh(1))\n",
    'src/notify.ts': 'export function notify() {}\n',
    'src/consumer.ts': 'notify()\n',
    'src/receiver.ts': 'taskUpdate()\n',
    'src/legacy.ts': 'finishRefresh(1)\n',
    'src/other.ts': 'taskUpdateLater()\nfinishRefreshLater(1)\n',
  })
  const task = { name: 'Revise the publish flow', prompt: 'Replace finishRefresh(1) as part of this change.' }

  expect(await searchBuilderScope(notice('src/publisher.ts'), task, folder, main, project, new AbortController().signal))
    .toEqual({ added: ['src/publisher.ts', 'src/consumer.ts', 'src/legacy.ts', 'src/notify.ts', 'src/receiver.ts'] })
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

it('holds a discovery that includes a protected file and keeps the complete list', async () => {
  const main = commit({
    'src/producer.ts': "bus.emit('tasks/changed')\n",
    'src/consumer.ts': "bus.on('tasks/changed', refresh)\n",
    'package.json': '{"topic":"tasks/changed"}\n',
  })
  const task = { name: 'Migrate the event', prompt: '' }
  const result = await searchBuilderScope(notice('src/producer.ts'), task, folder, main, project, new AbortController().signal)

  expect(result).toEqual({
    error: 'The request includes an invalid file path or a protected path ("package.json"). Requested paths are "src/producer.ts", "package.json", "src/consumer.ts".',
  })
})

it('rejects a request for a path through a symbolic link', async () => {
  const main = commit({ 'src/publisher.ts': "bus.emit('tasks/changed')\n" })
  symlinkSync(join(folder, 'src'), join(folder, 'linked'), 'dir')
  const task = { name: 'Replace the event', prompt: 'Replace tasks/changed' }

  expect(await searchBuilderScope(notice('linked/publisher.ts'), task, folder, main, project, new AbortController().signal))
    .toEqual({ error: expect.stringContaining('invalid file path') })
})
