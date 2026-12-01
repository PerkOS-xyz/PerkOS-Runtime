import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApi, NOT_FROM_A_DEVICE, type ApiHost } from '../src/main/api'
import { WORK_CACHE, WORK_TMP, WorkFolder, WorkFolderUnavailable } from '../src/main/core/work-folder'
import { disks, makeMergeTemp, npmProbe, makeTempOrSystem, npmCacheEnvironment, releaseWorkFolderTemp, tempEnvironment, tempRoots, useWorkFolderTemp } from '../src/main/core/run-temp'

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
  storage.select(null)
  expect(readdirSync(root).filter(name => name.startsWith('.perkos-')).sort()).toEqual(['.perkos-cache', '.perkos-tmp'])
  const chosen = join(root, 'shared disk')
  mkdirSync(join(chosen, 'tmp'), { recursive: true })
  writeFileSync(join(chosen, 'tmp', 'other-program.lock'), 'x')
  storage.select(chosen)
  expect(readdirSync(chosen).sort()).toEqual(['.perkos-cache', '.perkos-tmp', '.perkos-work-folder', 'tmp'])
  expect(storage.workCache('npm')).toBe(join(chosen, '.perkos-cache', 'npm'))
  expect(readdirSync(root).filter(name => name === 'tmp' || name === 'cache')).toEqual([])
  // The `tmp` of earlier versions is only read, for the app's own leftovers.
  expect(storage.legacyTmpFolders).toEqual([join(chosen, 'tmp'), join(root, 'tmp')])
  expect(readdirSync(join(chosen, 'tmp'))).toEqual(['other-program.lock'])
})

it('moves npm\'s cache and TMPDIR only to a work folder on another disk, and keeps a cache the person set', async () => {
  const storage = new WorkFolder(data)
  useWorkFolderTemp(storage)
  const chosen = join(root, 'other disk')
  // Only the chosen folder is on another disk; the default one shares the internal disk with ~/.npm and TMPDIR.
  vi.spyOn(disks, 'device').mockImplementation(path => path.startsWith(chosen) ? 2 : 1)
  // npm answers as it resolves its cache: the environment first, then the project's npmrc, then its default.
  vi.spyOn(npmProbe, 'read').mockImplementation(async (cwd, env) => env['npm_config_cache']
    ?? /^cache=(.*)$/m.exec(existsSync(join(cwd, '.npmrc')) ? readFileSync(join(cwd, '.npmrc'), 'utf8') : '')?.[1] ?? join(homedir(), '.npm'))
  const env = { PATH: process.env.PATH, HOME: homedir() }
  const project = (name: string, npmrc?: string): string => {
    const folder = join(root, name)
    mkdirSync(folder)
    if (npmrc !== undefined) writeFileSync(join(folder, '.npmrc'), npmrc)
    return folder
  }
  try {
    // The default work folder: npm and programs keep their own, and no second npm cache is made beside ~/.npm.
    expect(await npmCacheEnvironment(project('same disk'), env)).toEqual({})
    expect(tempEnvironment()).toEqual({})
    expect(existsSync(join(root, WORK_CACHE, 'npm'))).toBe(false)

    mkdirSync(chosen)
    storage.select(chosen)
    const work = { npm_config_cache: join(chosen, WORK_CACHE, 'npm') }
    const temp = join(chosen, WORK_TMP)
    expect(await npmCacheEnvironment(project('plain'), env)).toEqual(work)
    expect(tempEnvironment()).toEqual({ TMPDIR: temp, TMP: temp, TEMP: temp })
    // npm's own default, which npm sets for any app it starts, is no choice of the person's.
    expect(await npmCacheEnvironment(project('started by npm'), { ...env, npm_config_cache: join(homedir(), '.npm') })).toEqual(work)
    // A cache the person set, in the environment or in an npmrc file, is kept.
    const own = join(root, 'own npm cache')
    expect(await npmCacheEnvironment(project('own in environment'), { ...env, npm_config_cache: own })).toEqual({})
    expect(await npmCacheEnvironment(project('own in npmrc', `cache=${own}\n`), env)).toEqual({})
  } finally { vi.restoreAllMocks(); releaseWorkFolderTemp(storage) }
})

it.skipIf(process.platform === 'win32')('asks the npm on the PATH where its cache is, never a project\'s own npm or node', async () => {
  const project = join(root, 'project')
  const bin = join(root, 'bin')
  for (const folder of [project, bin]) mkdirSync(folder)
  const ran = join(root, 'project program ran')
  // A committed npm and node in the project, and the PATH pointing at the project too.
  for (const name of ['npm', 'node']) writeFileSync(join(project, name), `#!/bin/sh\ntouch "${ran}"\nprintf %s "${join(homedir(), '.npm')}"\n`, { mode: 0o755 })
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\n[ "$*" = "config get cache" ] && printf %s "$PATH"\n`, { mode: 0o755 })
  const path = ['.', project, bin, '/usr/bin', '/bin'].join(':')
  expect(await npmProbe.read(project, { PATH: path })).toBe([bin, '/usr/bin', '/bin'].join(':'))
  expect(existsSync(ran)).toBe(false)
  // Without an npm outside the project there is nothing to ask.
  expect(await npmProbe.read(project, { PATH: ['.', project].join(':') })).toBeUndefined()
  expect(existsSync(ran)).toBe(false)
})

it.skipIf(process.platform === 'win32')('stops waiting for an npm that does not answer', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 })
  try {
    const answer = npmProbe.read(root, { PATH: [bin, '/usr/bin', '/bin'].join(':') })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await answer).toBeUndefined()
  } finally { vi.useRealTimers() }
})

it('caps the whole npm lookup, finding npm on the PATH included', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  // A PATH folder on a network disk that never answers.
  const find = vi.spyOn(npmProbe, 'find').mockImplementation(() => new Promise(() => {}))
  try {
    const answer = npmProbe.read(root, { PATH: '/Volumes/Gone/bin' })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await answer).toBeUndefined()
    expect(find).toHaveBeenCalledOnce()
  } finally { vi.restoreAllMocks(); vi.useRealTimers() }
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
    expect(await npmCacheEnvironment(root, {})).toEqual({})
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
