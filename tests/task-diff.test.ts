import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import type { Task, TaskDiff, TaskFileRead } from '../src/shared/contract'
import { gitTaskComparisonPoints, gitTaskDiff, gitTaskVersions } from '../src/main/core/git'
import { journalPerformance, MINUTE_MS } from '../src/main/core/perf'
import { Chats } from '../src/main/core/chats'
import { Log } from '../src/main/core/log'
import { projectAudit } from '../src/main/core/project-audit'
import { Runtimes } from '../src/main/core/runtimes'
import { Work, workPrompt } from '../src/main/core/work'
import { LinkUnavailable } from '../src/main/core/node-link'
import { OplogSync } from '../src/main/core/oplog-sync'
import { Bots } from '../src/main/core/bots'
import { Projects } from '../src/main/core/projects'
import { Orgs } from '../src/main/core/orgs'
import { sharedData } from './shared-data'
import type { TaskFolderEntry } from '../src/shared/contract'

// These integration tests create real repositories and read several saved
// versions through dozens of Git subprocesses. The default five-second test
// budget (and ten-second hook budget) can expire when other checks are running.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const cli = vi.hoisted(() => ({ gh: '' }))
vi.mock('../src/main/core/cli', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/core/cli')>()
  return { ...actual, findCli: (name: string, env?: NodeJS.ProcessEnv) => name === 'gh' ? cli.gh : actual.findCli(name, env) }
})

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

describe('saving a task file', () => {
  beforeEach(async () => {
    git(repo, 'switch', '-qc', 'task')
    await ctx.plugin(Log, { dataDir: dir })
    await ctx.plugin(Runtimes)
    await ctx.plugin(Chats, { dataDir: dir })
    await ctx.plugin(Work, { dataDir: dir, tidyMs: 0 })
  })

  const editable = () => ctx.projects.record(task().id, { branch: 'task' })
  const finish = (id: string) => handlers()['tasks.finishEditing']!(id)
  const readFile = async (id: string): Promise<TaskFileRead> => await handlers()['tasks.file']!(id, 'changed') as TaskFileRead
  const save = (id: string, path: string, hash: string | undefined, contents = 'edited\n') =>
    handlers()['tasks.writeFile']!(id, path, hash, contents)
  const contents = () => readFileSync(join(repo, 'changed'), 'utf8')

  it('replaces an existing file with its current hash and preserves executable permissions', async () => {
    const value = editable()
    chmodSync(join(repo, 'changed'), 0o755)
    const { hash } = await readFile(value.id)
    expect(hash).toMatch(/^[a-f0-9]{64}$/)
    const saved = await save(value.id, 'changed', hash, '\uFEFFedit 🌱\r\n') as TaskFileRead
    expect(contents()).toBe('\uFEFFedit 🌱\r\n')
    expect(statSync(join(repo, 'changed')).mode & 0o777).toBe(0o755)
    expect(await readFile(value.id)).toMatchObject({ hash: saved.hash, text: saved.text })
    expect(saved.hash).not.toBe(hash)
  })

  it('records agent work before a save and attributes only the literal saved path to the person', async () => {
    const value = editable()
    write('file[1].txt', 'agent work\n')
    write('file1.txt', 'another file\n')
    const { hash } = await handlers()['tasks.file']!(value.id, 'file[1].txt') as TaskFileRead
    const linked = createApi(ctx, {
      local: false, peer: 'studio', asking: { for: { kind: 'person' } },
      pickFolder: async () => undefined, openExternal: async () => undefined,
    }).handlers
    await linked['tasks.writeFile']!(value.id, 'file[1].txt', hash, 'person work\n')
    expect(git(repo, 'show', 'HEAD:file[1].txt')).toBe('agent work')
    write('file1.txt', 'unrelated staged work\n')
    git(repo, 'add', 'file1.txt')
    await finish(value.id)

    expect(git(repo, 'log', '-2', '--format=%s')).toBe('Edited by the person\nRecord unfinished task work before editing')
    expect(git(repo, 'show', '--format=', '--name-only', 'HEAD')).toBe('file[1].txt')
    expect(git(repo, 'show', 'HEAD:file[1].txt')).toBe('person work')
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('file1.txt')
    const audit = await projectAudit(ctx, value.projectId)
    expect(audit.tasks[0]?.entries).toContainEqual(expect.objectContaining({
      event: 'edited', source: 'journal', by: 'computer:studio/person:window', files: ['file[1].txt'],
    }))
    const task = ctx.projects.task(value.id)!
    const project = ctx.projects.project(value.projectId)!
    expect(workPrompt({ task, project, business: 'Demo', agent: {} as never })).toContain('Keep the person\'s edits in these files when working on the task:\n"file[1].txt"')
  })

  it('records neither a commit nor an event when a session restores the committed contents', async () => {
    const value = editable()
    const head = git(repo, 'rev-parse', 'HEAD')
    const { hash, text } = await readFile(value.id)
    const saved = await save(value.id, 'changed', hash) as TaskFileRead
    await save(value.id, 'changed', saved.hash, text)
    await finish(value.id)
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
    expect(ctx.projects.task(value.id)?.editedAt).toBeUndefined()
    expect((await projectAudit(ctx, value.projectId)).tasks[0]?.entries.map(entry => entry.event)).not.toContain('edited')
  })

  it('keeps the edit pending when it contains a secret and allows correcting it before approval', async () => {
    const value = editable()
    const { hash } = await readFile(value.id)
    const saved = await save(value.id, 'changed', hash, '+++ -----BEGIN ' + 'PRIVATE KEY-----\n') as TaskFileRead
    await expect(handlers()['tasks.approve']!(value.id)).rejects.toThrow('look like they carry a key')
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('base')
    await save(value.id, 'changed', saved.hash, 'corrected\n')
    await handlers()['tasks.approve']!(value.id)
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('Edited by the person')
  })

  it.each(['start', 'sendBack'])('records saved files before the person asks to %s', async action => {
    const value = editable()
    await save(value.id, 'changed', (await readFile(value.id)).hash)
    const start = vi.spyOn(ctx.work, 'start').mockImplementation(() => {
      expect(git(repo, 'log', '-1', '--format=%s')).toBe('Edited by the person')
      expect(ctx.projects.task(value.id)?.editedFiles).toEqual(['changed'])
    })
    await handlers()[`tasks.${action}`]!(value.id, 'Keep the edits')
    expect(start).toHaveBeenCalledOnce()
  })

  it('refuses to attribute a later on-disk change to the person without a fresh save', async () => {
    const value = editable()
    await save(value.id, 'changed', (await readFile(value.id)).hash)
    write('changed', 'external work\n')
    await expect(finish(value.id)).rejects.toThrow('changed on disk')
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('base')
    const { hash, text } = await readFile(value.id)
    await save(value.id, 'changed', hash, text)
    await finish(value.id)
    expect(git(repo, 'show', 'HEAD:changed')).toBe('external work')
  })

  it('accepts one of two saves from the same snapshot', async () => {
    const value = editable()
    const { hash } = await readFile(value.id)
    const first = save(value.id, 'changed', hash, 'first')
    const second = save(value.id, 'changed', hash, 'second')
    await expect(second).rejects.toThrow('changed on disk')
    await expect(first).resolves.toMatchObject({ text: 'first' })
    expect(contents()).toBe('first')
  })

  it('refuses a stale hash and leaves the file, inode and directory intact', async () => {
    const value = editable()
    const { hash } = await readFile(value.id)
    write('changed', 'external edit\n')
    const before = statSync(join(repo, 'changed'))
    const entries = readdirSync(repo)
    await expect(save(value.id, 'changed', hash)).rejects.toThrow('changed on disk')
    expect(contents()).toBe('external edit\n')
    expect(statSync(join(repo, 'changed')).ino).toBe(before.ino)
    expect(readdirSync(repo)).toEqual(entries)
  })

  it('refuses escapes, protected paths, symlinks, absent files and invalid text', async () => {
    const value = editable()
    const { hash } = await readFile(value.id)
    write('.env', 'changed\n')
    symlinkSync(join(repo, 'changed'), join(repo, 'alias'))
    symlinkSync(repo, join(repo, 'alias-dir'))
    write('binary', '\0')
    write('large', 'a'.repeat(200_001))
    for (const [path, message] of [
      ['../repo/changed', 'inside the task folder'], ['.env', 'protected'], ['.git/config', 'protected'],
      ['alias', 'Symbolic links'], ['alias-dir/changed', 'Symbolic links'], ['absent', 'no longer exists'],
      ['binary', 'existing UTF-8 text'], ['large', 'existing UTF-8 text'],
    ]) await expect(save(value.id, path!, hash)).rejects.toThrow(message!)
    await expect(save(value.id, 'changed', hash, '\0')).rejects.toThrow('Only UTF-8 text')
    await expect(save(value.id, 'changed', hash, 'é'.repeat(100_001))).rejects.toThrow('too large')
    expect(contents()).toBe('changed\n')
    expect(readFileSync(join(repo, '.env'), 'utf8')).toBe('changed\n')
  })

  it('refuses queued, working, reviewing, awaiting-merge, folderless and Done tasks', async () => {
    const value = editable()
    const { hash } = await readFile(value.id)
    const lookup = vi.spyOn(ctx.projects, 'task')
    const states: [Partial<Task>, string][] = [
      [{ dispatchState: 'queued' }, 'busy'],
      [{ dispatchState: 'working' }, 'busy'],
      [{ reviewAttempt: 'review' }, 'busy'],
      [{ dispatchState: 'awaiting_merge', pr: 'https://github.com/example/repo/pull/1' }, 'waiting to merge'],
      [{ worktree: undefined }, 'folder no longer exists'],
      [{ status: 'Done' }, 'Done'],
    ]
    for (const [state, message] of states) {
      lookup.mockReturnValue({ ...value, ...state })
      await expect(save(value.id, 'changed', hash)).rejects.toThrow(message)
    }
    expect(contents()).toBe('changed\n')
  })

  it('refuses saves until the owner finishes checking pull requests', async () => {
    const value = editable()
    const { hash } = await readFile(value.id)
    let finish!: (count: number) => void
    const pending = new Promise<number>(resolve => { finish = resolve })
    vi.spyOn(ctx.work as unknown as { lookAtMerges(): Promise<number> }, 'lookAtMerges').mockReturnValueOnce(pending)
    const checking = ctx.work.checkMerges()
    const before = statSync(join(repo, 'changed'))
    const entries = readdirSync(repo)
    try {
      await expect(save(value.id, 'changed', hash)).rejects.toThrow('checking pull requests')
      expect(contents()).toBe('changed\n')
      expect(statSync(join(repo, 'changed')).ino).toBe(before.ino)
      expect(readdirSync(repo)).toEqual(entries)
    } finally {
      finish(0)
      await checking
    }
    await expect(save(value.id, 'changed', hash)).resolves.toMatchObject({ text: 'edited\n' })
  })

  it('forwards the window’s save to the owner and refuses paired devices and agents', async () => {
    const value = editable()
    const { hash } = await readFile(value.id)
    vi.spyOn(ctx.projects, 'task').mockReturnValue({ ...value, ownerNode: 'away' })
    vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ id: 'away', state: 'online' } as ReturnType<typeof ctx.nodes.list>[number]])
    const result = { path: 'changed', text: 'edited\n', hash: 'new hash' }
    const call = vi.spyOn(ctx.nodes, 'call').mockResolvedValue(result)
    const args = [value.id, 'changed', hash, 'edited\n']
    const host = { local: false, pickFolder: async () => undefined, openExternal: async () => undefined }
    const paired = createApi(ctx, { ...host, scope: 'act' }).handlers
    const agent = createApi(ctx, { ...host, peer: 'away', asking: { for: { kind: 'agent', agentId: 'test-agent' } } }).handlers
    expect(() => paired['tasks.writeFile']!(...args)).toThrow()
    expect(() => agent['tasks.writeFile']!(...args)).toThrow()
    expect(call).not.toHaveBeenCalled()
    expect(await save(value.id, 'changed', hash)).toBe(result)
    expect(call).toHaveBeenCalledWith('away', 'tasks.writeFile', args, expect.objectContaining({ for: { kind: 'person' } }))
  })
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
  call.mockRejectedValueOnce(new LinkUnavailable('connection lost'))
  expect(await read(value.id)).toMatchObject({ reason: 'unreachable' })
})

it('reports remote review restrictions without presenting unavailable versions', async () => {
  const value = { ...task(), ownerNode: 'away' }
  const node = { id: 'away', name: 'Other Mac', state: 'online' } as ReturnType<typeof ctx.nodes.list>[number]
  vi.spyOn(ctx.projects, 'task').mockReturnValue(value)
  const nodes = vi.spyOn(ctx.nodes, 'list').mockReturnValue([node])
  const call = vi.spyOn(ctx.nodes, 'call').mockRejectedValue(new Error('This computer is not allowed to see state here.'))
  expect(await read(value.id)).toMatchObject({ reason: 'access-denied', files: [] })
  call.mockRejectedValueOnce(new Error('a private path on the other computer'))
  const failed = await read(value.id)
  expect(failed).toMatchObject({ reason: 'failed', files: [] })
  expect(JSON.stringify(failed)).not.toContain('a private path')
  await ctx.plugin(OplogSync)
  const sync = vi.spyOn(ctx.oplogSync, 'sync').mockResolvedValue([])
  call.mockClear()
  const waiting = await read(value.id)
  expect(waiting).toMatchObject({ reason: 'sync-required', message: expect.stringContaining('did not synchronize') })
  expect(waiting).not.toHaveProperty('versions')
  expect(call).not.toHaveBeenCalled()

  nodes.mockReturnValue([{ ...node, state: 'offline' }])
  sync.mockClear()
  expect(await read(value.id)).toMatchObject({ reason: 'unreachable', message: expect.stringContaining('offline') })
  expect(sync).not.toHaveBeenCalled()
})

it('discards a remote diff when the task attempt changes during the read', async () => {
  const attempt = { attemptId: 'attempt', runId: 'first-run', runNumber: 1, agentId: 'builder' }
  const current = { ...task(), ownerNode: 'away', attempt }
  const lookup = vi.spyOn(ctx.projects, 'task').mockReturnValue(current)
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ id: 'away', name: 'Other Mac', state: 'online' } as ReturnType<typeof ctx.nodes.list>[number]])
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => {
    lookup.mockReturnValue({ ...current, attempt: { ...attempt, runId: 'second-run', runNumber: 2 } })
    return { files: [{ path: 'old-result' }] }
  })
  expect(await read(current.id)).toMatchObject({ reason: 'review-changed', files: [] })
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


it('gives a task that never had a folder its own API sentence', async () => {
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'No repository' })
  const value = ctx.projects.createTask({ projectId: project.id, name: 'Not started' })
  const result = await read(value.id) as TaskDiff
  expect(result).toMatchObject({ reason: 'no-folder', message: 'This task has no folder yet.' })
  expect(result.versions?.find(version => version.name === 'Now in the folder')?.reason).toBe('This task has no folder yet.')
})

describe('saved task versions', () => {
let repo: string
let task: Task
let head: string
let reader: typeof import('../src/main/core/git').hostGithub
const versions = (value: Task, folder?: string) => gitTaskVersions(value, folder, reader)
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
const github = (sha: string) => {
  reader = async () => JSON.stringify({ merged: true, head: { sha } })
}
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'task-diff-'))
  cli.gh = join(repo, 'gh-fixture')
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.com')
  writeFileSync(join(repo, 'file.txt'), 'base\n')
  git('add', 'file.txt'); git('commit', '-qm', 'Base')
  git('config', 'branch.task.perkos-base', git('rev-parse', 'HEAD'))
  git('config', 'branch.task.perkos-start', git('rev-parse', 'HEAD'))
  writeFileSync(join(repo, 'file.txt'), 'reviewed\n')
  git('add', 'file.txt'); git('commit', '-qm', 'Reviewed')
  head = git('rev-parse', 'HEAD')
  task = { id: 'task', projectId: 'project', branch: 'task', worktree: join(repo, 'removed'), approvedHead: head,
    pr: 'https://github.com/test/repo/pull/1', reviews: [{ state: 'approved', tree: git('rev-parse', 'HEAD^{tree}') }] } as Task
  github(head)
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

it('shows reviewed and merged trees as the same after folder removal', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
  const write = vi.fn()
  const stop = journalPerformance({ write })
  try {
    const result = await versions(task, repo)
    vi.advanceTimersByTime(MINUTE_MS)
    const counters = write.mock.calls.find(([, event]) => event === 'perf.counters')?.[2]?.data
    expect(counters?.['git.rev-parse']?.count).toBe(5)
    expect(counters?.['git.rev-parse.cache-hit']?.count).toBe(2)
    expect(result.reviewedAndMerged).toBe('same')
    for (const name of ['What the reviewer saw', 'What was approved', 'What was merged']) {
      const version = result.versions.find(version => version.name === name)!
      expect(version.reason).toBeUndefined()
      expect(version.files[0]).toMatchObject({ path: 'file.txt' })
      expect(version.files[0]?.diff).toContain('+reviewed')
    }
    expect(result.versions.at(-1)?.reason).toBe('The task’s folder no longer exists.')
  } finally {
    stop()
    vi.useRealTimers()
  }
})

it('compares the reviewed tree directly with changed merged work', async () => {
  writeFileSync(join(repo, 'file.txt'), 'merged later\n')
  git('add', 'file.txt'); git('commit', '-qm', 'Later change')
  github(git('rev-parse', 'HEAD'))
  const result = await versions(task, repo)
  expect(result.reviewedAndMerged).toBe('different')
  const comparison = result.versions.find(version => version.name === 'Compare reviewed with merged')!
  expect(comparison.comparedWith).toBe('What the reviewer saw')
  expect(comparison.files[0]?.diff).toContain('-reviewed')
  expect(comparison.files[0]?.diff).toContain('+merged later')
})

it('gives a missing commit its own reason and still offers other versions', async () => {
  task.approvedHead = 'f'.repeat(40)
  const result = await versions(task, repo)
  expect(result.versions.find(version => version.name === 'What was approved')?.reason).toContain('no longer available')
  expect(result.reviewedAndMerged).toBe('same')
})

it('distinguishes a task that never had a folder', async () => {
  delete task.worktree
  delete task.branch
  delete task.pr
  delete task.approvedHead
  delete task.reviews
  expect((await versions(task, repo)).versions.at(-1)?.reason).toBe('This task has no folder yet.')
})

it('keeps local versions available when GitHub cannot be reached', async () => {
  reader = async () => { throw new Error('GitHub is offline') }
  const result = await versions(task, repo)
  expect(result.versions.find(version => version.name === 'What was merged')?.reason).toContain('GitHub is offline')
  expect(result.versions[0]?.files[0]?.diff).toContain('+reviewed')
})

it('bounds a stalled GitHub read and still returns saved versions', async () => {
  reader = () => new Promise(() => {})
  // Time only the network read; local git work can take longer under load.
  const timeout = vi.spyOn(globalThis, 'setTimeout')
  const result = await versions(task, repo)
  expect(timeout).toHaveBeenCalledWith(expect.any(Function), 1_500)
  expect(result.versions.find(version => version.name === 'What was merged')?.reason).toContain('GitHub could not read the merged version')
  expect(result.versions[0]?.files[0]?.diff).toContain('+reviewed')
  expect(result.versions.find(version => version.name === 'What was approved')?.files[0]?.diff).toContain('+reviewed')
})

it('recognizes a cleaned-up folder when the task no longer carries its path', async () => {
  delete task.worktree
  expect((await versions(task, repo)).versions.at(-1)?.reason).toBe('The task’s folder no longer exists.')
})

it('keeps the immutable starting commit when the base branch moves', async () => {
  git('config', 'branch.task.perkos-start', git('rev-parse', 'HEAD~1'))
  git('config', 'branch.task.perkos-base', 'HEAD')
  const result = await versions(task, repo)
  expect(result.versions[0]?.files[0]?.diff).toContain('+reviewed')
})

it('offers the current folder including uncommitted and new files', async () => {
  task.worktree = repo
  writeFileSync(join(repo, 'file.txt'), 'current work\n')
  writeFileSync(join(repo, 'new.txt'), 'new work\n')
  const current = (await versions(task, repo)).versions.at(-1)!
  expect(current.reason).toBeUndefined()
  expect(current.files.find(file => file.path === 'file.txt')?.diff).toContain('+current work')
  expect(current.files.find(file => file.path === 'new.txt')?.diff).toContain('+new work')
})

it('gives a folder-less project the never-started sentence', async () => {
  const result = await versions({ id: 'new', projectId: 'plain', status: 'Done' } as Task)
  expect(result.versions.at(-1)?.reason).toBe('This task has no folder yet.')
})

it('reads the reviewed tree in Review before the task is approved', async () => {
  delete task.approvedHead
  const result = await versions(task, repo)
  expect(result.versions[0]?.reason).toBeUndefined()
  expect(result.versions[0]?.files[0]?.diff).toContain('+reviewed')
  expect(result.versions.find(version => version.name === 'What was approved')?.reason).toContain('not recorded')
})

it('uses the immutable start when a later squash repeats the reviewed tree and origin/main moves', async () => {
  const base = git('rev-parse', 'HEAD~1')
  git('branch', 'task')
  git('config', 'branch.task.perkos-base', 'origin/main')
  git('switch', '-q', 'main')
  git('reset', '--hard', base)
  writeFileSync(join(repo, 'file.txt'), 'reviewed\n')
  git('add', 'file.txt'); git('commit', '-qm', 'Squash task')
  github(git('rev-parse', 'HEAD'))
  writeFileSync(join(repo, 'later.txt'), 'unrelated main work\n')
  git('add', 'later.txt'); git('commit', '-qm', 'Later main work')
  git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'))
  const result = await versions(task, repo)
  for (const name of ['What the reviewer saw', 'What was approved', 'What was merged']) {
    const version = result.versions.find(item => item.name === name)!
    expect(version.reason).toBeUndefined()
    expect(version.files.map(file => file.path)).toEqual(['file.txt'])
    expect(version.files[0]?.diff).toContain('+reviewed')
    expect(version.comparedWith).toContain(base.slice(0, 12))
  }
})
})

it('excludes main work merged into the task before review', async () => {
  const start = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'switch', '-qc', 'task')
  git(repo, 'config', 'branch.task.perkos-start', start)
  git(repo, 'config', 'branch.task.perkos-base', 'main')
  write('task.txt', 'task work\n')
  git(repo, 'add', 'task.txt'); git(repo, 'commit', '-qm', 'Task')
  git(repo, 'switch', '-q', 'main')
  write('other.txt', 'main work\n')
  git(repo, 'add', 'other.txt'); git(repo, 'commit', '-qm', 'Main')
  git(repo, 'switch', '-q', 'task')
  git(repo, 'merge', '--no-edit', 'main')
  const head = git(repo, 'rev-parse', 'HEAD')
  const value = { ...task(), branch: 'task', approvedHead: head, pr: 'https://github.com/test/repo/pull/1',
    reviews: [{ state: 'approved', tree: git(repo, 'rev-parse', 'HEAD^{tree}') }] } as Task
  git(repo, 'switch', '-q', 'main')
  git(repo, 'merge', '--no-ff', '--no-edit', 'task')
  const result = await gitTaskVersions(value, repo, async () => JSON.stringify({ merged: true, head: { sha: head } }))
  for (const version of result.versions.slice(0, 3)) {
    expect(version.reason).toBeUndefined()
    expect(version.files.map(file => file.path)).toEqual(['task.txt'])
  }
})

it('keeps all saved comparisons after branch configuration and folder paths are tidied', async () => {
  const start = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'switch', '-qc', 'task')
  git(repo, 'config', 'branch.task.perkos-start', start)
  git(repo, 'config', 'branch.task.perkos-base', 'main')
  write('task.txt', 'task work\n')
  git(repo, 'add', 'task.txt'); git(repo, 'commit', '-qm', 'Task')
  const head = git(repo, 'rev-parse', 'HEAD')
  const value = ctx.projects.record(task().id, { branch: 'task', approvedHead: head,
    pr: 'https://github.com/test/repo/pull/1' })
  const saved = ctx.projects.record(value.id, await gitTaskComparisonPoints(value, repo))
  expect(ctx.projects.task(saved.id)).toMatchObject({ diffStart: start, diffBase: start })
  git(repo, 'switch', '-q', 'main')
  git(repo, 'merge', '--no-ff', '--no-edit', 'task')
  git(repo, 'branch', '-D', 'task')
  const tidied = ctx.projects.record(saved.id, { branch: null, worktree: null })
  const result = await gitTaskVersions({ ...tidied, reviews: [{ state: 'approved', tree: git(repo, 'rev-parse', head + '^{tree}') }] } as Task,
    repo, async () => JSON.stringify({ merged: true, head: { sha: head } }))
  for (const version of result.versions.slice(0, 3)) {
    expect(version.reason).toBeUndefined()
    expect(version.files.map(file => file.path)).toEqual(['task.txt'])
  }
  expect(result.versions.at(-1)?.reason).toBe('The task’s folder no longer exists.')
  expect(await read(tidied.id)).toMatchObject({ reason: 'missing-folder', message: 'The task’s folder no longer exists.' })
  const unstarted = ctx.projects.createTask({ projectId: tidied.projectId, name: 'Not started' })
  expect(await read(unstarted.id)).toMatchObject({ reason: 'no-folder', message: 'This task has no folder yet.' })
})

it('calls a tidied task missing-folder when only its saved history remains', async () => {
  const value = ctx.projects.record(task().id, { worktree: null, branch: null, approvedHead: 'a'.repeat(40) })
  expect(await read(value.id)).toMatchObject({ reason: 'missing-folder', message: 'The task’s folder no longer exists.' })
})
