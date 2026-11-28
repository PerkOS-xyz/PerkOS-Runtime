import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startWatchdog, watch, type WatchdogEvent } from '../src/main/watchdog'

vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ once: vi.fn(), unref: vi.fn(), kill: vi.fn() })) }))

const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

it.each(signals)('writes a stopping heartbeat before quitting on %s', signal => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-watchdog-'))
  const existing = new Map(signals.map(name => [name, process.rawListeners(name)]))
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
  const heartbeatPath = join(dataDir, 'watchdog', 'heartbeat.json')
  const readHeartbeat = () => JSON.parse(readFileSync(heartbeatPath, 'utf8'))
  const failed = vi.fn()
  const quit = vi.fn(() => expect(readHeartbeat()).toMatchObject({ pid: process.pid, stopping: true }))
  vi.mocked(spawn).mockClear()
  const watchdog = startWatchdog({ dataDir, root: dataDir, port: 3170, hidden: () => false, quit, failed })
  try {
    expect(failed).not.toHaveBeenCalled()
    expect(spawn).toHaveBeenCalledOnce()
    expect(spawn).toHaveBeenCalledWith('node', expect.any(Array), expect.objectContaining({ windowsHide: true }))
    expect(readHeartbeat().stopping).toBeUndefined()
    const listener = process.rawListeners(signal).find(candidate => !existing.get(signal)?.includes(candidate))
    expect(listener).toBeDefined()
    listener?.call(process, signal)
    expect(quit).toHaveBeenCalledOnce()
    expect(kill).not.toHaveBeenCalled()
    if (process.platform === 'win32') expect(vi.mocked(spawn).mock.results[0]?.value.kill).toHaveBeenCalledOnce()
  } finally {
    watchdog.stop()
    for (const name of signals) {
      for (const listener of process.rawListeners(name)) {
        if (!existing.get(name)?.includes(listener)) process.removeListener(name, listener as () => void)
      }
    }
    kill.mockRestore()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

function fixture() {
  const parent = 123
  let now = 0
  let alive = true
  const heartbeat = { pid: parent, port: 3170, at: 0, stopping: false, hidden: true }
  const events: WatchdogEvent[] = []
  const io = {
    now: () => now,
    read: vi.fn(() => ({ ...heartbeat })),
    enabled: vi.fn(() => true),
    alive: () => alive,
    probe: vi.fn(async (_port: number) => false),
    wait: vi.fn(async (ms: number) => { now += ms }),
    signal: vi.fn((_signal: string) => { alive = false }),
    events: () => events,
    append: vi.fn((event: WatchdogEvent) => { events.push(event) }),
    launch: vi.fn(async (_hidden: boolean) => {}),
  }
  return { parent, heartbeat, io, events, advance: (ms: number) => { now += ms }, end: () => { alive = false } }
}

it('leaves a fresh heartbeat alone', async () => {
  const { parent, heartbeat, io } = fixture()
  io.read.mockReturnValueOnce({ ...heartbeat, at: 29_000 }).mockReturnValue({ ...heartbeat, stopping: true })
  await watch(parent, io)
  expect(io.probe).not.toHaveBeenCalled()
  expect(io.signal).not.toHaveBeenCalled()
  expect(io.launch).not.toHaveBeenCalled()
})

it('leaves a stale heartbeat alone when its port responds', async () => {
  const { parent, heartbeat, io } = fixture()
  io.probe.mockImplementationOnce(async () => { heartbeat.stopping = true; return true })
  await watch(parent, io)
  expect(io.probe).toHaveBeenCalledExactlyOnceWith(3170)
  expect(io.signal).not.toHaveBeenCalled()
  expect(io.launch).not.toHaveBeenCalled()
})

it('asks the starter to stop after two silent probes and relaunches it hidden', async () => {
  const { parent, io, events } = fixture()
  const probeTimes: number[] = []
  io.probe.mockImplementation(async () => { probeTimes.push(io.now()); return false })
  await watch(parent, io)
  expect(probeTimes).toEqual([180_000, 190_000])
  expect(io.signal).toHaveBeenCalledExactlyOnceWith('SIGTERM')
  expect(io.launch).toHaveBeenCalledExactlyOnceWith(true)
  expect(events).toEqual([{ at: 190_000, kind: 'hung', silentMs: 190_000 }])
})

it('forces the starter to stop after 20 seconds if it is still alive', async () => {
  const { parent, io, end } = fixture()
  io.signal.mockImplementation(signal => {
    if (signal === 'SIGKILL') {
      expect(io.now()).toBe(210_000)
      end()
    }
  })
  await watch(parent, io)
  expect(io.signal.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']])
  expect(io.launch).toHaveBeenCalledOnce()
})

it('never signals the pid from a different heartbeat', async () => {
  const { parent, heartbeat, io } = fixture()
  heartbeat.pid++
  await watch(parent, io)
  expect(io.signal).not.toHaveBeenCalled()
  expect(io.launch).not.toHaveBeenCalled()
})

it('restarts a process that ended without stopping', async () => {
  const { parent, io, events, end } = fixture()
  end()
  await watch(parent, io)
  expect(io.signal).not.toHaveBeenCalled()
  expect(io.launch).toHaveBeenCalledExactlyOnceWith(true)
  expect(events).toEqual([{ at: 30_000, kind: 'ended' }])
})

it.each([false, true])('stands down on a stopping heartbeat (dead: %s)', async dead => {
  const { parent, heartbeat, io, end } = fixture()
  if (dead) end()
  heartbeat.stopping = true
  await watch(parent, io)
  expect(io.signal).not.toHaveBeenCalled()
  expect(io.launch).not.toHaveBeenCalled()
  expect(io.append).not.toHaveBeenCalled()
})

it('stands down if a quit begins during the second probe', async () => {
  const { parent, heartbeat, io } = fixture()
  io.probe.mockResolvedValueOnce(false).mockImplementationOnce(async () => { heartbeat.stopping = true; return false })
  await watch(parent, io)
  expect(io.signal).not.toHaveBeenCalled()
  expect(io.launch).not.toHaveBeenCalled()
})

it('starts the wait again after sleep between probes', async () => {
  const { parent, io, advance } = fixture()
  const probeTimes: number[] = []
  io.probe.mockImplementation(async () => {
    probeTimes.push(io.now())
    return false
  })
  io.wait.mockImplementation(async ms => {
    advance(ms + (io.now() === 180_000 ? 120_000 : 0))
  })
  await watch(parent, io)
  expect(probeTimes).toEqual([180_000, 490_000, 500_000])
})

it('gives up on the third restart in an hour, counting both reasons', async () => {
  const { parent, io, events } = fixture()
  events.push({ at: -100, kind: 'hung', silentMs: 200_000 }, { at: -50, kind: 'ended' })
  await watch(parent, io)
  expect(io.append).toHaveBeenCalledExactlyOnceWith({ at: 190_000, kind: 'gave_up' })
  expect(io.signal).not.toHaveBeenCalled()
  expect(io.launch).not.toHaveBeenCalled()
})

it('leaves an ended app alone when recovery is disabled', async () => {
  const { parent, io, end } = fixture()
  io.enabled.mockReturnValue(false)
  end()
  await watch(parent, io)
  expect(io.append).not.toHaveBeenCalled()
  expect(io.launch).not.toHaveBeenCalled()
})
