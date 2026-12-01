import { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApi, NOT_FROM_A_DEVICE, type ApiHost } from '../src/main/api'
import { journalPerformance } from '../src/main/core/perf'
import { isTaskTempFolder, WORK_CACHE, WORK_TMP, WorkFolder, WorkFolderUnavailable } from '../src/main/core/work-folder'
import { currentTaskStep, disks, outsideTaskStep, makeMergeTemp, npmProbe, makeTempOrSystem, npmCacheEnvironment, releaseWorkFolderTemp, removeTaskTemp, STEP_TMPDIR_MAX, stepTempEnvironment, taskFolderInUse, tempEnvironment, tempRoot, tempRoots, useWorkFolderTemp, withTaskStep } from '../src/main/core/run-temp'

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

describe('Windows npm cache lookup', () => {
  const project = 'D:\\Work\\project'
  const install = 'C:\\Program Files\\nodejs'
  const node = install + '\\node.exe'
  const cli = install + '\\node_modules\\npm\\bin\\npm-cli.js'
  const cache = 'C:\\Users\\Ada\\AppData\\Local\\npm-cache'

  beforeEach(() => {
    vi.spyOn(npmProbe, 'platform').mockReturnValue('win32')
    vi.spyOn(npmProbe, 'execFile').mockImplementation((_file, _args, _options, callback) => {
      callback?.(null, `${cache}\r\n`, '')
      return new ChildProcess()
    })
  })

  afterEach(() => vi.restoreAllMocks())

  it.each([
    { name: 'an unquoted Path entry', entry: install },
    { name: 'a quoted Path entry', entry: `"${install}"` },
  ])('reads npm cache with $name and excludes project folders', async ({ entry }) => {
    const files = new Set([node, cli, install + '\\npm.cmd'])
    const runnable = vi.spyOn(npmProbe, 'runnable').mockImplementation(async file => files.has(file))
    const system = 'C:\\Windows\\System32'
    const env = { Path: ['.', 'node_modules\\.bin', project, '"d:\\work\\PROJECT\\bin"', entry, system].join(';') }

    expect(await npmProbe.read(project, env)).toBe(cache)
    expect(runnable.mock.calls).toEqual([[node, true], [cli, true]])
    expect(npmProbe.execFile).toHaveBeenCalledExactlyOnceWith(node, [cli, 'config', 'get', 'cache'], {
      cwd: project,
      env: { Path: [install, system].join(';'), NoDefaultCurrentDirectoryInExePath: '1' },
      windowsHide: true,
    }, expect.any(Function))
  })

  it('gives no answer from a shim without npm-cli.js', async () => {
    const shim = 'C:\\Users\\Ada\\AppData\\Local\\Volta\\bin'
    const shimNode = shim + '\\node.exe'
    const files = new Set([shimNode, shim + '\\npm.cmd'])
    const runnable = vi.spyOn(npmProbe, 'runnable').mockImplementation(async file => files.has(file))

    expect(await npmProbe.read(project, { Path: shim })).toBeUndefined()
    expect(runnable.mock.calls).toEqual([[shimNode, true], [shim + '\\node_modules\\npm\\bin\\npm-cli.js', true]])
    expect(npmProbe.execFile).not.toHaveBeenCalled()
  })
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

it('gives each step of a task its own folder in the task\'s folder and removes it when the step ends', async () => {
  const storage = new WorkFolder(data)
  const folder = storage.taskTmp('task-1')
  expect(dirname(folder)).toBe(join(root, WORK_TMP))
  expect(basename(folder)).toMatch(/^[a-f0-9]{12}$/)
  expect(storage.taskTmp('task-1')).toBe(folder)
  // Another copy of the app with its own data folder never shares the task's folder.
  const otherData = join(root, 'other data')
  mkdirSync(otherData)
  expect(new WorkFolder(otherData).taskTmp('task-1')).not.toBe(folder)
  let step: string | undefined
  await withTaskStep('task-1', 'merge', () => storage.taskTmp('task-1'), async () => {
    // Nothing is made until the step asks for a temporary folder.
    expect(currentTaskStep()?.path).toBeUndefined()
    step = tempRoot()
    expect(dirname(step)).toBe(folder)
    expect(basename(step)).toMatch(/^m-[a-zA-Z0-9]{6}$/)
    // A step inside it, of the same task too, gets a folder of its own.
    await withTaskStep('task-1', 'check', () => storage.taskTmp('task-1'), async () => {
      expect(dirname(tempRoot())).toBe(folder)
      expect(tempRoot()).not.toBe(step)
    })
    expect(taskFolderInUse(folder)).toBe(true)
    expect(await removeTaskTemp(folder, 'task-1')).toBe(false)
    expect(existsSync(step)).toBe(true)
  })
  // The step's files go in the background; its task's folder counts as in use until they are gone.
  await expect.poll(() => existsSync(step!)).toBe(false)
  await expect.poll(() => taskFolderInUse(folder)).toBe(false)
  expect(currentTaskStep()).toBeUndefined()
  // Only the folder whose marker names the task goes, and it leaves nothing behind.
  expect(await removeTaskTemp(folder, 'task-2')).toBe(false)
  expect(existsSync(folder)).toBe(true)
  expect(await removeTaskTemp(folder, 'task-1')).toBe(true)
  expect(existsSync(folder)).toBe(false)
  expect(readdirSync(join(root, WORK_TMP)).filter(name => name.startsWith('perkos-task-cleanup-'))).toEqual([])
})

it.each([
  { folder: 'without a step folder', createFolder: false },
  { folder: 'after removing a step folder', createFolder: true },
])('logs a cleanup callback failure $folder', async ({ createFolder }) => {
  const write = vi.fn()
  const stopJournal = journalPerformance({ write })
  try {
    const result = await withTaskStep('task-1', 'build', () => data, async () => {
      if (createFolder) tempRoot()
      return 'finished'
    }, () => { throw new Error('cleanup failed') })
    expect(result).toBe('finished')
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith('warn', 'error.caught', expect.objectContaining({
      taskId: 'task-1',
      data: expect.objectContaining({ message: 'cleanup failed' }),
    })))
  } finally { stopJournal() }
})

it('never lets a step that ends remove the folder of one it set going, of the same task too', async () => {
  const storage = new WorkFolder(data)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let later: Promise<void> | undefined
  let laterFolder: string | undefined
  let outer: string | undefined
  let outside: unknown = 'unset'
  await withTaskStep('task-1', 'build', () => storage.taskTmp('task-1'), async () => {
    outer = tempRoot()
    // A review it sets going without waiting for it.
    later = withTaskStep('task-1', 'review', () => storage.taskTmp('task-1'), async () => {
      laterFolder = tempRoot()
      await held
      expect(existsSync(laterFolder)).toBe(true)
    })
    outsideTaskStep(() => { outside = currentTaskStep() })
  })
  expect(outside).toBeUndefined()
  expect(laterFolder).not.toBe(outer)
  await expect.poll(() => existsSync(outer!)).toBe(false)
  expect(existsSync(laterFolder!)).toBe(true)
  release()
  await later
  await expect.poll(() => existsSync(laterFolder!)).toBe(false)
})

it('removes the step folders a crashed run left in a task\'s folder, but never one a step of this app uses', async () => {
  const storage = new WorkFolder(data)
  const folder = storage.taskTmp('task-1')
  const crashed = join(folder, 'm-AbC123')
  mkdirSync(join(crashed, 'perkos-merge-4242-XyZ789'), { recursive: true })
  writeFileSync(join(crashed, 'perkos-merge-4242-XyZ789', 'file'), 'x')
  writeFileSync(join(folder, 'b-notdir'), 'a file is not a step folder')
  await withTaskStep('task-1', 'merge', () => storage.taskTmp('task-1'), async () => {
    const step = tempRoot()
    expect(existsSync(crashed)).toBe(false)
    expect(existsSync(join(folder, 'b-notdir'))).toBe(true)
    // While this step uses the task's folder, another step of the task leaves its folder alone.
    await withTaskStep('task-1', 'check', () => storage.taskTmp('task-1'), async () => {
      tempRoot()
      expect(existsSync(step)).toBe(true)
    })
  })
  await expect.poll(() => readdirSync(join(root, WORK_TMP)).filter(name => name.startsWith('perkos-task-cleanup-'))).toEqual([])
})

it('waits for the work disk when it goes in the middle of a step', async () => {
  const storage = new WorkFolder(data)
  const chosen = join(root, 'other disk')
  mkdirSync(chosen)
  storage.select(chosen)
  useWorkFolderTemp(storage)
  try {
    await withTaskStep('task-1', 'merge', () => storage.taskTmp('task-1'), async () => {
      expect(dirname(dirname(tempRoot()))).toBe(join(chosen, WORK_TMP))
      renameSync(chosen, join(root, 'disconnected'))
      expect(() => tempRoot()).toThrow(WorkFolderUnavailable)
      await expect(makeMergeTemp('perkos-merge-peer-')).rejects.toThrow(WorkFolderUnavailable)
      expect(stepTempEnvironment()).toBeUndefined()
    })
    expect(existsSync(chosen)).toBe(false)
  } finally { releaseWorkFolderTemp(storage) }
})

it('never removes an unmarked or linked folder as a task\'s, nor one on a disk that is not the chosen one', async () => {
  const storage = new WorkFolder(data)
  const unmarked = join(storage.workTmp(), 'abcdef012345')
  mkdirSync(unmarked)
  writeFileSync(join(unmarked, 'keep'), 'x')
  const target = storage.taskTmp('task-1')
  const linked = join(storage.workTmp(), 'abcdef012346')
  symlinkSync(target, linked)
  for (const path of [unmarked, linked]) {
    expect(isTaskTempFolder(path)).toBe(false)
    expect(await removeTaskTemp(path)).toBe(false)
  }
  expect(existsSync(join(unmarked, 'keep'))).toBe(true)
  expect(existsSync(target)).toBe(true)

  const chosen = join(root, 'other disk')
  mkdirSync(chosen)
  storage.select(chosen)
  const onDisk = storage.taskTmp('task-1')
  expect(storage.existingTaskTemps('task-1').sort()).toEqual([target, onDisk].sort())
  // Another disk at the chosen disk's mount path, with the same folders on it, is not the work disk.
  renameSync(chosen, join(root, 'disconnected'))
  mkdirSync(join(chosen, WORK_TMP, basename(onDisk)), { recursive: true })
  writeFileSync(join(chosen, WORK_TMP, basename(onDisk), '.perkos-task-temp'), 'task-1')
  expect(storage.existingTaskTemps('task-1')).toEqual([target])
})

it('needs no work disk for a step that never asks for a temporary folder, and waits for it in one that does', async () => {
  const storage = new WorkFolder(data)
  const chosen = join(root, 'other disk')
  mkdirSync(chosen)
  storage.select(chosen)
  renameSync(chosen, join(root, 'disconnected'))
  const answer = await withTaskStep('task-1', 'ask', () => storage.taskTmp('task-1'), async () => {
    expect(stepTempEnvironment()).toBeUndefined()
    expect(tempEnvironment()).toEqual({})
    expect(() => tempRoot()).toThrow(WorkFolderUnavailable)
    return 'answered'
  })
  expect(answer).toBe('answered')
  expect(existsSync(chosen)).toBe(false)
})

it('gives a step\'s programs its folder as TMPDIR only while a socket path under it fits', async () => {
  const short = realpathSync(mkdtempSync(join('/tmp', 'pk-')))
  try {
    const shortData = join(short, 'd')
    mkdirSync(shortData)
    const storage = new WorkFolder(shortData)
    await withTaskStep('task-1', 'build', () => storage.taskTmp('task-1'), async () => {
      const env = stepTempEnvironment()!
      expect(env).toEqual({ TMPDIR: tempRoot(), TMP: tempRoot(), TEMP: tempRoot() })
      expect(Buffer.byteLength(env['TMPDIR']!)).toBeLessThanOrEqual(STEP_TMPDIR_MAX)
      expect(tempEnvironment()).toEqual(env)
      // A program's socket under it, like tsx's, can be made.
      mkdirSync(join(env['TMPDIR']!, 'tsx-501'))
      const server = createServer()
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(join(env['TMPDIR']!, 'tsx-501', '99999.pipe'), resolve))
      await new Promise(resolve => server.close(resolve))
    })

    const long = join(root, 'a work folder whose path is long enough to overflow a socket name')
    mkdirSync(long)
    const storageOnLongPath = new WorkFolder(data)
    storageOnLongPath.select(long)
    await withTaskStep('task-1', 'build', () => storageOnLongPath.taskTmp('task-1'), async () => {
      // The step's own folders still go in its folder; its programs keep the temporary folder they had without one.
      expect(dirname(dirname(tempRoot()))).toBe(join(long, WORK_TMP))
      expect(Buffer.byteLength(tempRoot())).toBeGreaterThan(STEP_TMPDIR_MAX)
      expect(stepTempEnvironment()).toBeUndefined()
      expect(tempEnvironment()).toEqual({})
    })
  } finally { rmSync(short, { recursive: true, force: true }) }
})

it('reads the system\'s temporary folder only in the temporary folder helper', () => {
  const sources = join(__dirname, '..', 'src')
  const callers = readdirSync(sources, { recursive: true, encoding: 'utf8' })
    .filter(file => /\.[cm]?[jt]sx?$/.test(file) && !/\.test\.[cm]?[jt]sx?$/.test(file))
    .filter(file => /\btmpdir\s*\(|mkdtemp(?:Sync)?\s*\(\s*join\s*\(\s*tmpdir/.test(readFileSync(join(sources, file), 'utf8')))
    .map(file => relative(sources, join(sources, file)).split('\\').join('/'))
  expect(callers).toEqual(['main/core/run-temp.ts'])
})
