import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { runUpdateCommand } from '../src/main/core/auto-update'
import { Housekeeping, housekeepingPreview } from '../src/main/core/housekeeping'
import type { Task } from '../src/shared/contract'

const DAY = 24 * 60 * 60_000
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'housekeeping-test-')))
  roots.push(root)
  const repo = join(root, 'repo')
  const dataDir = join(root, 'data')
  const tempDir = join(root, 'tmp')
  await Promise.all([repo, dataDir, tempDir].map(path => mkdir(path)))
  const git = (...args: string[]) => runUpdateCommand(repo, 'git', args)
  await git('init', '-b', 'main')
  await git('config', 'user.name', 'Housekeeper')
  await git('config', 'user.email', 'housekeeper@example.test')
  await writeFile(join(repo, 'file'), 'main\n')
  await git('add', 'file')
  await git('commit', '-m', 'main')
  let now = Date.now()
  let busy = false
  const log = { write: vi.fn(), error: vi.fn(), flush: vi.fn() }
  const tasks: Task[] = []
  const openTemps = vi.fn(async (_root: string) => new Set(['perkos-merge-group-open']))
  const newSweep = () => new Housekeeping({
    dataDir, tempDir, log, openTemps, now: () => now, idle: () => !busy,
    projects: { list: () => [{ id: 'project', folder: repo }], task: id => tasks.find(task => task.id === id), board: () => tasks },
  })
  const age = (path: string, ageMs = 2 * DAY) => utimes(path, new Date(now - ageMs), new Date(now - ageMs))
  const worktree = async (id: string) => {
    const path = join(dataDir, 'worktrees', 'project', id)
    await git('worktree', 'add', '-b', 'perkos/' + id, path)
    return path
  }
  return { repo, dataDir, tempDir, tasks, log, git, newSweep, worktree, age, openTemps,
    setBusy: (value: boolean) => { busy = value }, advance: (ms: number) => { now += ms }, now: () => now }
}

it('reports once, then removes only eligible folders, registrations, branches and images on the next idle day', async () => {
  const f = await fixture()
  const orphan = await f.worktree('orphan')
  await f.age(orphan)
  const dirty = await f.worktree('dirty')
  await writeFile(join(dirty, 'draft'), 'unsaved')
  await f.age(dirty)
  const unmerged = await f.worktree('unmerged')
  await runUpdateCommand(unmerged, 'git', ['commit', '--allow-empty', '-m', 'local work'])
  await f.age(unmerged)
  const dead = await f.worktree('dead')
  await rm(dead, { recursive: true })
  await f.git('branch', 'perkos/merged')
  const inUse = join(f.repo, '..', 'external')
  await f.git('worktree', 'add', '-b', 'perkos/in-use', inUse)
  const oldTemp = join(f.tempDir, 'perkos-update-old')
  const openTemp = join(f.tempDir, 'perkos-merge-group-open')
  const recent = join(f.tempDir, 'perkos-train-push-recent')
  await Promise.all([oldTemp, openTemp, recent].map(path => mkdir(path)))
  await Promise.all([oldTemp, openTemp].map(path => f.age(path)))
  const images = join(f.dataDir, 'proof-images')
  await mkdir(images)
  const retired = 'a'.repeat(64)
  const shared = 'b'.repeat(64)
  const retiredImage = join(images, retired + '.png')
  const sharedImage = join(images, shared + '.png')
  await Promise.all([retiredImage, sharedImage].map(path => writeFile(path, 'image')))
  const proof = (id: string) => ({ status: 'passed' as const, at: f.now(), label: 'Screenshot', image: { id, name: id + '.png', width: 1, height: 1 } })
  f.tasks.push(
    { id: 'closed', status: 'Done', statusAt: f.now() - 31 * DAY, updatedAt: f.now(), proof: [proof(retired), proof(shared)] } as Task,
    { id: 'active', status: 'In progress', proof: [proof(shared)] } as Task,
  )

  const sweep = f.newSweep()
  f.setBusy(true)
  await sweep.run()
  expect(f.openTemps).not.toHaveBeenCalled()
  expect(f.log.write).not.toHaveBeenCalled()
  expect(housekeepingPreview(f.dataDir)).toBeUndefined()

  f.setBusy(false)
  const data = { taskFolders: 1, worktrees: 1, branches: 3, tempFolders: 1, proofImages: 1 }
  await sweep.run()
  expect(f.log.error).not.toHaveBeenCalled()
  expect(f.log.write).toHaveBeenCalledWith('info', 'housekeeping.preview', expect.objectContaining({ data }))
  expect(housekeepingPreview(f.dataDir)).toMatchObject({ text: expect.stringContaining('would remove') })
  expect([orphan, oldTemp, retiredImage].every(existsSync)).toBe(true)
  expect(await f.git('worktree', 'list', '--porcelain')).toContain(dead)
  expect(await f.git('branch', '--list', 'perkos/merged')).toContain('perkos/merged')

  f.advance(DAY - 1)
  await f.newSweep().run()
  expect(f.log.write).toHaveBeenCalledTimes(1)
  f.setBusy(true)
  f.advance(1)
  await f.newSweep().run()
  expect(f.log.write).toHaveBeenCalledTimes(1)
  expect(existsSync(orphan)).toBe(true)

  f.setBusy(false)
  await f.newSweep().run()
  expect(f.log.error).not.toHaveBeenCalled()
  expect(f.log.write).toHaveBeenLastCalledWith('info', 'housekeeping.swept', expect.objectContaining({ data }))
  expect([orphan, oldTemp, retiredImage].some(existsSync)).toBe(false)
  expect([dirty, unmerged, inUse, openTemp, sharedImage].every(existsSync)).toBe(true)
  expect(await f.git('worktree', 'list', '--porcelain')).not.toContain(dead)
  expect(await f.git('branch', '--list', 'perkos/*')).not.toContain('perkos/merged')
  expect(await f.git('branch', '--list', 'perkos/*')).toContain('perkos/in-use')
})

it('keeps a missing checkout with staged work while releasing a clean missing checkout', async () => {
  const f = await fixture()
  const kept = await f.worktree('staged')
  const clean = await f.worktree('clean')
  await writeFile(join(kept, 'file'), 'staged draft')
  await runUpdateCommand(kept, 'git', ['add', 'file'])
  const admin = await runUpdateCommand(kept, 'git', ['rev-parse', '--absolute-git-dir'])
  const index = await readFile(join(admin, 'index'))
  await Promise.all([kept, clean].map(path => rm(path, { recursive: true })))
  await f.newSweep().run()
  f.advance(DAY)
  await f.newSweep().run()
  const registrations = await f.git('worktree', 'list', '--porcelain')
  expect(registrations).toContain(kept)
  expect(registrations).not.toContain(clean)
  expect(await readFile(join(admin, 'index'))).toEqual(index)
})
