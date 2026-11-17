import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { gitTaskDiff } from '../src/main/core/git'
import { Bots } from '../src/main/core/bots'
import { Projects } from '../src/main/core/projects'
import { Orgs } from '../src/main/core/orgs'
import { sharedData } from './shared-data'
import type { TaskFolderEntry } from '../src/shared/contract'

let dir: string
let repo: string
let ctx: Context
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const write = (name: string, value: string): void => writeFileSync(join(repo, name), value)
const handlers = (local = true) => createApi(ctx, { local, scope: 'view', pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
const read = (id: string, local = true) => handlers(local)['tasks.diff']!(id)

it('marks the correct line when a hunk function heading contains +digits', async () => {
  const value = task()
  const lines = ['total = base +9', ...Array.from({ length: 11 }, (_, i) => `  line ${i + 2}`)]
  write('heading.txt', lines.join('\n') + '\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'heading fixture')
  git(repo, 'config', 'branch.main.perkos-base', git(repo, 'rev-parse', 'HEAD'))
  lines[9] = 'changed line 10'
  write('heading.txt', lines.join('\n') + '\n')
  expect(git(repo, 'diff', '--', 'heading.txt')).toContain('@@ -7,6 +7,6 @@ total = base +9')
  expect(await handlers(false)['tasks.file']!(value.id, 'heading.txt')).toMatchObject({ changedLines: [10] })
})

it('lists folders first and sorts each kind by name', async () => {
  const value = task()
  mkdirSync(join(repo, 'z-folder'))
  mkdirSync(join(repo, 'a-folder'))
  write('a-file', 'text')
  const listing = await handlers(false)['tasks.folder']!(value.id, '') as TaskFolderEntry[]
  const folders = listing.filter(entry => entry.kind === 'folder')
  const files = listing.filter(entry => entry.kind === 'file')
  expect(listing).toEqual([...folders, ...files])
  expect(folders.map(entry => entry.name)).toEqual(['.git', 'a-folder', 'z-folder'])
  expect(files.map(entry => entry.name)).toEqual(['a-file', 'changed', 'deleted', 'old'])
})

it('returns plain filesystem errors to paired viewers without owner paths', async () => {
  const value = task()
  const api = handlers(false)
  for (const [method, path, reason] of [
    ['tasks.folder', 'changed', 'That is a file, not a folder.'],
    ['tasks.folder', 'missing', 'That path does not exist.'],
    ['tasks.file', 'missing', 'That path does not exist.'],
    ['tasks.file', 'changed/child', 'That is a file, not a folder.'],
  ] as const) {
    await expect(api[method]!(value.id, path)).rejects.toThrow(new Error(reason))
    try { await api[method]!(value.id, path) }
    catch (error) { expect(String(error)).not.toContain(dir) }
  }
})

it('browses only the requested directory and refuses escapes and protected content', async () => {
  const value = task()
  mkdirSync(join(repo, 'nested'))
  write('nested/plain.txt', 'hello\n')
  write('.env', 'secret')
  write('private.pem', 'secret')
  write('large.txt', 'x'.repeat(200_001))
  write('binary', 'a\0b')
  symlinkSync(dir, join(repo, 'outside'))
  const api = handlers(false)
  const listing = await api['tasks.folder']!(value.id, '')
  expect(listing).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'nested', kind: 'folder' }),
    expect.objectContaining({ name: '.env', reason: 'Protected' }),
    expect.objectContaining({ name: 'private.pem', reason: 'Protected' }),
  ]))
  expect(JSON.stringify(listing)).not.toContain('plain.txt')
  expect(await api['tasks.folder']!(value.id, 'nested')).toEqual([
    expect.objectContaining({ name: 'plain.txt', kind: 'file', state: 'added', size: 6 }),
  ])
  for (const path of ['../repo/changed', join(repo, 'changed'), 'outside']) {
    await expect(api['tasks.folder']!(value.id, path)).rejects.toThrow('inside')
    await expect(api['tasks.file']!(value.id, path)).rejects.toThrow('inside')
  }
  for (const path of ['.env', 'private.pem']) expect(await api['tasks.file']!(value.id, path)).toMatchObject({ reason: 'protected' })
  expect(await api['tasks.file']!(value.id, 'large.txt')).toMatchObject({ reason: 'size-limit' })
  expect(await api['tasks.file']!(value.id, 'binary')).toMatchObject({ reason: 'binary' })
  expect(await api['tasks.file']!(value.id, 'nested/plain.txt')).toMatchObject({ text: 'hello\n', changedLines: [1] })
  symlinkSync(join(repo, '.env'), join(repo, 'alias'))
  expect(await api['tasks.file']!(value.id, 'alias')).toMatchObject({ reason: 'protected' })
})

it('routes folder and file reads through the owner for a paired viewer', async () => {
  const value = task()
  vi.spyOn(ctx.projects, 'task').mockReturnValue({ ...value, ownerNode: 'away' })
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ id: 'away', state: 'online' } as ReturnType<typeof ctx.nodes.list>[number]])
  const call = vi.spyOn(ctx.nodes, 'call').mockResolvedValue({ text: 'remote' })
  for (const method of ['tasks.folder', 'tasks.file']) {
    expect(await handlers(false)[method]!(value.id, 'nested')).toEqual({ text: 'remote' })
    expect(call).toHaveBeenLastCalledWith('away', method, [value.id, 'nested'], expect.objectContaining({ scope: 'view' }))
  }
})

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-task-diff-'))
  repo = join(dir, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.com')
  for (const name of ['changed', 'old', 'deleted']) write(name, name + '\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'base')
  git(repo, 'config', 'branch.main.perkos-base', git(repo, 'rev-parse', 'HEAD'))
  ctx = new Context()
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
})
afterEach(async () => { vi.restoreAllMocks(); await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) })

const task = (folder = repo) => {
  const project = ctx.projects.list()[0] ?? ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Demo' })
  const value = ctx.projects.createTask({ projectId: project.id, name: 'Change files' })
  return ctx.projects.record(value.id, { worktree: folder })
}

it('reads added, changed, renamed and deleted files and uncommitted work without changing the index', async () => {
  write('changed', 'new content\n')
  renameSync(join(repo, 'old'), join(repo, 'renamed'))
  rmSync(join(repo, 'deleted'))
  git(repo, 'add', '-A')
  write('added\nwith newline', 'addition\n')
  const index = git(repo, 'diff', '--cached')
  const result = await gitTaskDiff(repo)
  expect(result.files.map(({ path, state, oldPath }) => ({ path, state, oldPath }))).toEqual(expect.arrayContaining([
    { path: 'changed', state: 'changed', oldPath: undefined },
    { path: 'renamed', state: 'renamed', oldPath: 'old' },
    { path: 'deleted', state: 'deleted', oldPath: undefined },
    { path: 'added\nwith newline', state: 'added', oldPath: undefined },
  ]))
  expect(result.files).toHaveLength(4)
  expect(result.files.find(file => file.path === 'renamed')?.diff).toContain('rename from old')
  expect(result.uncommitted).toBe(true)
  expect(git(repo, 'diff', '--cached')).toBe(index)
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'changes')
  expect(await gitTaskDiff(repo)).toMatchObject({ uncommitted: false, files: expect.any(Array) })
  expect((await gitTaskDiff(repo)).files).toHaveLength(4)
})

it('reports size omissions by filename', async () => {
  write('large', 'x'.repeat(1000))
  const result = await gitTaskDiff(repo, 100)
  expect(result.omitted).toEqual(['large'])
  expect(result.files).toEqual([])
})

it('explains a size-limited API read and names the files left out', async () => {
  const value = task()
  write('large.txt', 'x'.repeat(210_000))
  expect(await read(value.id)).toMatchObject({
    reason: 'size-limit', omitted: ['large.txt'], files: [],
    message: expect.stringContaining('large.txt'),
  })
})

it('distinguishes empty, removed, unreachable and failed reads', async () => {
  const value = task()
  expect(await read(value.id, false)).toMatchObject({ reason: 'empty', message: 'No file changed.', uncommitted: false })
  rmSync(repo, { recursive: true })
  expect(await read(value.id)).toMatchObject({ reason: 'missing-folder' })
  mkdirSync(repo)
  expect(await read(value.id)).toMatchObject({ reason: 'failed' })
  vi.spyOn(ctx.projects, 'task').mockReturnValue({ ...value, ownerNode: 'away', ownerName: 'Other Mac' })
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([])
  expect(await read(value.id)).toMatchObject({ reason: 'unreachable', computer: { id: 'away', name: 'Other Mac' } })
})

it('keeps same-named files of two tasks in their own worktrees', async () => {
  const one = task()
  const other = join(dir, 'other')
  git(repo, 'worktree', 'add', '-qb', 'other', other)
  git(other, 'config', 'branch.other.perkos-base', git(repo, 'rev-parse', 'HEAD'))
  const two = task(other)
  write('same.txt', 'first task\n')
  writeFileSync(join(other, 'same.txt'), 'second task\n')
  expect(JSON.stringify(await read(one.id))).toContain('+first task')
  expect(JSON.stringify(await read(one.id))).not.toContain('+second task')
  expect(JSON.stringify(await read(two.id))).toContain('+second task')
  expect(JSON.stringify(await read(two.id))).not.toContain('+first task')
})

it('forwards the read to the owner and returns its answer unchanged to a paired viewer', async () => {
  const value = task()
  vi.spyOn(ctx.projects, 'task').mockReturnValue({ ...value, ownerNode: 'away' })
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ id: 'away', name: 'Other Mac', state: 'online' } as ReturnType<typeof ctx.nodes.list>[number]])
  const answer = { computer: { id: 'away', name: 'Other Mac' }, readAt: 123, files: [], omitted: [], reason: 'empty' }
  const call = vi.spyOn(ctx.nodes, 'call').mockResolvedValue(answer)
  expect(await read(value.id, false)).toBe(answer)
  expect(call).toHaveBeenCalledWith('away', 'tasks.diff', [value.id], expect.objectContaining({ scope: 'view' }))
  call.mockRejectedValueOnce(new Error('connection lost'))
  expect(await read(value.id)).toMatchObject({ reason: 'unreachable' })
})

it('marks conflicts and returns comparison and task context', async () => {
  git(repo, 'switch', '-qc', 'side')
  write('changed', 'side\n')
  git(repo, 'commit', '-qam', 'side')
  git(repo, 'switch', '-q', 'main')
  write('changed', 'main\n')
  git(repo, 'commit', '-qam', 'main')
  try { git(repo, 'merge', 'side') } catch { /* expected conflict */ }
  const value = task()
  ctx.projects.record(value.id, { pr: 'https://github.com/example/repo/pull/1', agentId: 'worker', agentName: 'Worker' })
  expect(await read(value.id)).toMatchObject({
    computer: ctx.nodes.self(), agent: { id: 'worker', name: 'Worker' }, branch: 'main',
    base: expect.any(String), head: git(repo, 'rev-parse', 'HEAD'), readAt: expect.any(Number),
    pr: 'https://github.com/example/repo/pull/1', uncommitted: true,
    files: expect.arrayContaining([expect.objectContaining({ path: 'changed', state: 'in conflict' })]),
  })
})

