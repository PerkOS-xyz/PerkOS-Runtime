import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SMALLEST_MODEL } from '../src/main/plugins/runtime-builtin/catalog'
import { BuiltinEngine } from '../src/main/plugins/runtime-builtin/engine'
import { serverProcesses, type ServerProcess } from '../src/main/plugins/runtime-builtin/server-processes'

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}))
vi.mock('node:net', () => ({
  createServer: () => ({
    once: vi.fn(),
    listen: (_port: number, _host: string, ready: () => void) => ready(),
    address: () => ({ port: 32100 }),
    close: (done: () => void) => done(),
  }),
}))

let root: string
let binary: string
let record: string
const processes = { list: vi.fn<() => ServerProcess[]>(), kill: vi.fn() }

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-engine-processes-')))
  const engine = join(root, 'engine', 'b11671')
  binary = join(engine, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server')
  record = join(engine, 'server.json')
  mkdirSync(engine, { recursive: true })
  writeFileSync(binary, '')
  mkdirSync(join(root, 'models'))
  writeFileSync(join(root, 'models', SMALLEST_MODEL.file), '')
  processes.list.mockReturnValue([])
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  rmSync(root, { recursive: true, force: true })
})

it.skipIf(process.platform !== 'darwin')('looks up executable paths only for orphans owned by this user', () => {
  vi.spyOn(process, 'getuid').mockReturnValue(501)
  vi.mocked(spawnSync)
    .mockReturnValueOnce({
      status: 0,
      stdout: '51 1 501 501 llama-server\n52 1 502 502 llama-server\n53 10 501 501 llama-server\n54 1 501 502 llama-server\n',
    } as ReturnType<typeof spawnSync>)
    .mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({ 51: binary }),
    } as ReturnType<typeof spawnSync>)
  expect(serverProcesses.list()).toEqual([{ pid: 51, binary, orphaned: true }])
  expect(vi.mocked(spawnSync).mock.calls[1]?.[1]?.slice(-1)).toEqual(['51'])
})

it('stops the recorded server first and sweeps only engine orphans', () => {
  writeFileSync(record, JSON.stringify({ pid: 52, port: 32100 }))
  processes.list.mockReturnValue([
    { pid: 51, binary, orphaned: true },
    { pid: 52, binary, orphaned: true },
    { pid: 53, binary: join(root, 'another-install', 'llama-server'), orphaned: true },
    { pid: 54, binary, orphaned: false },
  ])
  const engine = new BuiltinEngine(root, processes)
  processes.kill.mockClear()
  writeFileSync(record, JSON.stringify({ pid: 52, port: 32100 }))
  expect(engine.sweep()).toBe(2)
  expect(processes.kill.mock.calls).toEqual([[52], [51]])
  expect(existsSync(record)).toBe(false)
})

it('leaves a live parent alone even if the record points at its child', () => {
  writeFileSync(record, JSON.stringify({ pid: 54, port: 32100 }))
  processes.list.mockReturnValue([{ pid: 54, binary, orphaned: false }])
  new BuiltinEngine(root, processes)
  expect(processes.kill).not.toHaveBeenCalled()
  expect(existsSync(record)).toBe(false)
})

it('sweeps again before spawn, records the child, and kills it on process exit', async () => {
  const engine = new BuiltinEngine(root, processes)
  processes.list.mockReturnValue([{ pid: 52, binary, orphaned: true }])
  const child = Object.assign(new EventEmitter(), { pid: 55, exitCode: null, signalCode: null, killed: false, kill: vi.fn() })
  child.kill.mockImplementation(() => { child.killed = true; return true })
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>)
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }))
  const oldListeners = process.listeners('exit')
  try {
    await engine.start(SMALLEST_MODEL)
    expect(processes.kill).toHaveBeenCalledWith(52)
    expect(processes.kill).toHaveBeenCalledBefore(vi.mocked(spawn))
    processes.list.mockReturnValue([{ pid: 55, binary, orphaned: false }])
    expect(engine.sweep()).toBe(0)
    expect(processes.kill).not.toHaveBeenCalledWith(55)
    expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({ pid: 55, port: 32100 })
    const listener = process.listeners('exit').find(candidate => !oldListeners.includes(candidate))
    expect(listener).toBeDefined()
    listener?.(0)
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(existsSync(record)).toBe(true)
  } finally {
    child.emit('exit', null, 'SIGKILL')
    await engine.close()
  }
  expect(existsSync(record)).toBe(false)
})
