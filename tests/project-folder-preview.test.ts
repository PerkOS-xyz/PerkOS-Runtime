import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { previewNewProjectFolder, projectDestination } from '../src/main/core/project-folder-preview'
import { WorkFolder } from '../src/main/core/work-folder'

const disk = vi.hoisted(() => ({ devices: new Map<string, bigint>(), available: new Map<string, bigint>() }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    statSync: (path: string, options: { bigint?: true; throwIfNoEntry: false }) => {
      const dev = disk.devices.get(path)
      return dev === undefined ? fs.statSync(path, options) : { dev }
    },
    statfsSync: (path: string) => ({ bsize: 1024n, bavail: disk.available.get(path) ?? 4n * 1024n ** 2n }),
  }
})

const repository = { owner: 'cafe', name: 'website', revision: 3 }
const scope = { projectId: 'cafe-project', nodeId: 'target', repository }

it.each([
  ['darwin', '/Users/ana', '/Users/ana/PerkOS/Projects/cafe/website'],
  ['linux', '/home/ana', '/home/ana/PerkOS/Projects/cafe/website'],
  ['win32', 'C:\\Users\\ana', 'C:\\Users\\ana\\PerkOS\\Projects\\cafe\\website'],
] as const)('uses the %s home and path syntax', (platform, home, expected) => {
  expect(projectDestination(repository, undefined, home, platform)).toBe(expected)
})

it('rejects traversal, paths outside home, and reserved Windows names', () => {
  for (const path of ['/home/ana/../ana/repo', '/home/anabel/repo', '/home/ana/.git/objects', 'repo']) {
    expect(() => projectDestination(repository, path, '/home/ana', 'linux')).toThrow('inside this computer’s home')
  }
  for (const path of ['D:\\Users\\ana\\repo', 'C:\\Users\\ana\\NUL.txt', 'C:\\Users\\ana\\repo.', 'C:\\Users\\ana\\repo:stream']) {
    expect(() => projectDestination(repository, path, 'C:\\Users\\ana', 'win32')).toThrow('valid folder names')
  }
})

describe('target folder inspection', () => {
  let root: string
  let home: string
  let data: string
  let worktrees: string
  let destination: string
  const check = vi.fn(async () => 'unusable' as const)
  const preview = () => previewNewProjectFolder(scope, undefined, data, check)

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-preview-')))
    home = join(root, 'home')
    data = join(root, 'data')
    worktrees = join(root, 'data-worktrees')
    mkdirSync(home)
    mkdirSync(data)
    vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', home)
    destination = projectDestination(repository)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    check.mockClear()
    disk.devices.clear()
    disk.available.clear()
    rmSync(root, { recursive: true, force: true })
  })

  it('proposes cloning into a vacant location without creating any directories', async () => {
    expect(await preview()).toEqual({
      status: 'confirm', proposal: { version: 1, ...scope, destination, action: 'clone' },
      volumes: [{ kind: 'shared', path: root, availableBytes: 4 * 1024 ** 3, requiredBytes: 2 * 1024 ** 3 }],
    })
    expect(check).not.toHaveBeenCalled()
    expect(existsSync(join(home, 'PerkOS'))).toBe(false)
    expect(existsSync(worktrees)).toBe(false)
  })

  it.each(['file', 'link', 'case collision', 'empty directory'])('blocks a conflicting %s', async kind => {
    if (kind === 'file') writeFileSync(join(home, 'PerkOS'), '')
    if (kind === 'link') symlinkSync(data, join(home, 'PerkOS'), 'junction')
    if (kind === 'case collision') mkdirSync(join(home, 'perkos'))
    if (kind === 'empty directory') mkdirSync(destination, { recursive: true })
    expect(await preview()).toEqual({ status: 'blocked', reason: 'occupied', destination })
    if (kind === 'empty directory') expect(check).toHaveBeenCalledWith(destination, repository)
    else expect(check).not.toHaveBeenCalled()
  })

  it.each(['destination', 'worktrees', 'shared'] as const)('reports low space on the %s volume', async kind => {
    mkdirSync(worktrees)
    disk.devices.set(home, 1n)
    disk.devices.set(data, 3n)
    disk.devices.set(worktrees, kind === 'shared' ? 1n : 2n)
    const path = kind === 'destination' ? home : worktrees
    disk.available.set(path, 16n)
    expect(await preview()).toEqual({
      status: 'blocked', reason: 'space', destination,
      volumes: [{ kind, path, availableBytes: 16 * 1024, requiredBytes: (kind === 'shared' ? 2 : 1) * 1024 ** 3 }],
    })
  })

  it('uses an existing project worktree directory on a different volume', async () => {
    const project = join(worktrees, scope.projectId)
    mkdirSync(project, { recursive: true })
    disk.devices.set(worktrees, 1n)
    disk.devices.set(home, 1n)
    disk.devices.set(project, 2n)
    disk.available.set(project, 16n)
    expect(await preview()).toEqual({
      status: 'blocked', reason: 'space', destination,
      volumes: [{ kind: 'worktrees', path: project, availableBytes: 16 * 1024, requiredBytes: 1024 ** 3 }],
    })
  })

  it('checks the selected work disk before offering to clone a project', async () => {
    const selected = join(root, 'external')
    mkdirSync(selected)
    const workFolder = new WorkFolder(data)
    workFolder.select(selected)
    disk.devices.set(home, 1n)
    disk.devices.set(selected, 2n)
    disk.available.set(selected, 32n)
    expect(await previewNewProjectFolder(scope, undefined, data, check, workFolder)).toEqual({
      status: 'blocked', reason: 'space', destination,
      volumes: [{ kind: 'worktrees', path: selected, availableBytes: 32 * 1024, requiredBytes: 1024 ** 3 }],
    })
  })

  it('refuses a worktree root redirected into the app data folder', async () => {
    symlinkSync(data, worktrees, 'junction')
    await expect(preview()).rejects.toThrow('The task worktree path must be a directory without redirects.')
  })
})
