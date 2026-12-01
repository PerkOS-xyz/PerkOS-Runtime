import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApi, NOT_FROM_A_DEVICE, type ApiHost } from '../src/main/api'
import { WORK_CACHE, WORK_TMP, WorkFolder, WorkFolderUnavailable } from '../src/main/core/work-folder'
import { makeMergeTemp, makeTempOrSystem, npmCacheEnvironment, releaseWorkFolderTemp, tempEnvironment, tempRoots, useWorkFolderTemp } from '../src/main/core/run-temp'

let root: string
let data: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-work-folder-')))
  data = join(root, 'data')
  mkdirSync(data)
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

it('lists mounted disks with their free space and persists the local choice', async () => {
  const storage = new WorkFolder(data)
  expect(storage.workFolder()).toBe(root)
  expect(storage.workTmp()).toBe(join(root, WORK_TMP))
  expect(existsSync(join(root, WORK_TMP))).toBe(true)

  const { disks } = await storage.status()
  const internal = disks.find(disk => disk.internal)
  expect(internal?.totalBytes).toBeGreaterThan(0)
  expect(internal?.freeBytes).toBeGreaterThanOrEqual(0)

  const chosen = join(root, 'other disk')
  mkdirSync(chosen)
  storage.select(chosen)
  const restarted = new WorkFolder(data)
  expect(restarted.workFolder()).toBe(chosen)
  expect(restarted.workTmp()).toBe(join(chosen, WORK_TMP))
  restarted.select(null)
  expect(new WorkFolder(data).workFolder()).toBe(root)
})

it('creates temp folders only on the chosen disk and recognizes it when it returns', () => {
  const storage = new WorkFolder(data)
  const chosen = join(root, 'other disk')
  const disconnected = join(root, 'disconnected')
  mkdirSync(chosen)
  storage.select(chosen)
  renameSync(chosen, disconnected)
  mkdirSync(chosen)

  expect(() => storage.workTmp()).toThrow(WorkFolderUnavailable)
  expect(existsSync(join(chosen, WORK_TMP))).toBe(false)
  expect(existsSync(join(root, WORK_TMP))).toBe(false)

  rmSync(chosen, { recursive: true })
  renameSync(disconnected, chosen)
  rmSync(join(chosen, WORK_TMP), { recursive: true })
  expect(storage.workTmp()).toBe(join(chosen, WORK_TMP))
  expect(existsSync(join(chosen, WORK_TMP))).toBe(true)
})

it('names its temporary and cache folders for PerkOS, never a generic tmp or cache another program may use', () => {
  // The default work folder is the data folder's parent, such as ~/Library/Application Support/PerkOS Bot.
  const storage = new WorkFolder(data)
  expect(storage.workTmp()).toBe(join(root, '.perkos-tmp'))
  expect(storage.workCache('npm')).toBe(join(root, '.perkos-cache', 'npm'))
  storage.select(null)
  const chosen = join(root, 'shared disk')
  mkdirSync(join(chosen, 'tmp'), { recursive: true })
  writeFileSync(join(chosen, 'tmp', 'other-program.lock'), 'x')
  storage.select(chosen)
  expect(readdirSync(chosen).sort()).toEqual(['.perkos-cache', '.perkos-tmp', '.perkos-work-folder', 'tmp'])
  expect(readdirSync(root).filter(name => name === 'tmp' || name === 'cache')).toEqual([])
  // The `tmp` of earlier versions is only read, for the app's own leftovers.
  expect(storage.legacyTmpFolders).toEqual([join(chosen, 'tmp'), join(root, 'tmp')])
  expect(readdirSync(join(chosen, 'tmp'))).toEqual(['other-program.lock'])
})

it('keeps an npm cache the person set, and takes npm\'s own default as no choice', () => {
  const storage = new WorkFolder(data)
  useWorkFolderTemp(storage)
  try {
    const work = { npm_config_cache: join(root, WORK_CACHE, 'npm') }
    expect(npmCacheEnvironment({})).toEqual(work)
    expect(npmCacheEnvironment({ npm_config_cache: join(homedir(), '.npm') })).toEqual(work)
    expect(npmCacheEnvironment({ npm_config_cache: '/Volumes/Fast/npm' })).toEqual({})
    expect(npmCacheEnvironment({ NPM_CONFIG_CACHE: '/Volumes/Fast/npm' })).toEqual({})
  } finally { releaseWorkFolderTemp(storage) }
})

it('refuses work folder changes from a linked computer, phone, or coordinator', () => {
  const ctx = new Context()
  const pickFolder = vi.fn(async () => root)
  const host: ApiHost = { local: false, pickFolder, openExternal: async () => {} }
  for (const caller of [
    { ...host, peer: 'linked' },
    { ...host, scope: 'act', device: 'Phone' },
    { ...host, scope: 'coordinate', device: 'Coordinator' },
  ] satisfies ApiHost[]) {
    const { handlers } = createApi(ctx, caller)
    expect(() => handlers['nodes.chooseWorkFolder']!(root)).toThrow(NOT_FROM_A_DEVICE)
    expect(() => handlers['nodes.chooseWorkFolder']!(null)).toThrow(NOT_FROM_A_DEVICE)
  }
  expect(pickFolder).not.toHaveBeenCalled()
})

it('makes a merge check\'s temporary folder in the work folder, and waits while its disk is missing', async () => {
  const storage = new WorkFolder(data)
  const chosen = join(root, 'other disk')
  mkdirSync(chosen)
  storage.select(chosen)
  useWorkFolderTemp(storage)
  try {
    const temporary = await makeMergeTemp('perkos-merge-')
    expect(dirname(temporary)).toBe(storage.workTmp())
    expect(tempRoots()).toContain(join(chosen, WORK_TMP))
    expect(npmCacheEnvironment({})).toEqual({ npm_config_cache: join(chosen, WORK_CACHE, 'npm') })

    // The disk is unplugged and an empty folder takes its mount path: work waits and nothing is made there.
    renameSync(chosen, join(root, 'disconnected'))
    mkdirSync(chosen)
    await expect(makeMergeTemp('perkos-merge-')).rejects.toThrow(WorkFolderUnavailable)
    expect(readdirSync(chosen)).toEqual([])
    // The app's own chores fall back to the system's temporary folder, and programs keep their inherited one.
    const chore = await makeTempOrSystem('perkos-chore-')
    expect(dirname(chore)).toBe(tmpdir())
    rmSync(chore, { recursive: true })
    expect(tempEnvironment()).toEqual({})
    expect(npmCacheEnvironment({})).toEqual({})
    expect(tempRoots()).toEqual([tmpdir()])
  } finally { releaseWorkFolderTemp(storage) }
})

it('reads the system\'s temporary folder only in the temporary folder helper', () => {
  const sources = join(__dirname, '..', 'src')
  const callers = readdirSync(sources, { recursive: true, encoding: 'utf8' })
    .filter(file => /\.[cm]?[jt]sx?$/.test(file) && !/\.test\.[cm]?[jt]sx?$/.test(file))
    .filter(file => /\btmpdir\s*\(|mkdtemp(?:Sync)?\s*\(\s*join\s*\(\s*tmpdir/.test(readFileSync(join(sources, file), 'utf8')))
    .map(file => relative(sources, join(sources, file)).split('\\').join('/'))
  expect(callers).toEqual(['main/core/run-temp.ts'])
})
