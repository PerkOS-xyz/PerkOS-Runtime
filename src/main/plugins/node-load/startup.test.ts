import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { BrowserWindow } from 'electron'
import { connectBridge } from '../../bridge'
import { startCore } from '../../core/app'
import { Checks } from '../../core/checks'
import { fileBox } from '../../core/file-box'
import { setHostFolder } from '../../core/git'
import { journalPerformance, MINUTE_MS } from '../../core/perf'

const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>())
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, handler: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(name, handler),
    removeHandler: (name: string) => handlers.delete(name),
  },
}))

it('starts the core and serves the Nodes API without the load plugin', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-no-load-'))
  const temporary = join(dataDir, 'tmp')
  const leftover = join(temporary, 'perkos-merge-ABC123')
  mkdirSync(leftover, { recursive: true })
  writeFileSync(join(leftover, 'scratch'), 'leftover')
  vi.stubEnv('TMPDIR', temporary)
  vi.stubEnv('TMP', temporary)
  vi.stubEnv('TEMP', temporary)
  const checks = vi.spyOn(Checks.prototype, 'run').mockResolvedValue(undefined)
  try {
    const { ctx, remote } = await startCore({
      dataDir, nodeLoad: false, box: fileBox(dataDir), defaultName: 'Test',
      remote: { webRoot: join(dataDir, 'web') },
    })
    try {
      expect(existsSync(leftover)).toBe(false)
      const { entries } = await ctx.log.query({ eventPrefix: 'merge.temp_removed' })
      expect(entries).toMatchObject([{ data: { path: leftover, bytes: 8 } }])
      const window = { isDestroyed: () => false, webContents: { send: vi.fn() } } as unknown as BrowserWindow
      const disconnect = connectBridge(ctx, window)
      try {
        expect(ctx.get('nodeLoad')).toBeUndefined()
        await expect(handlers.get('perkos:nodes.self')!(null)).resolves.toMatchObject({ id: expect.any(String) })
        await expect(handlers.get('perkos:nodes.list')!(null)).resolves.toEqual([])
        await expect(handlers.get('perkos:nodes.load')!(null)).resolves.toEqual({ latest: null, series: [] })
        await expect(handlers.get('perkos:nodes.watchLoad')!(null, true)).resolves.toBe(false)
      } finally {
        disconnect()
      }
    } finally {
      await remote.dispose()
      await ctx.fiber.dispose()
    }
  } finally {
    checks.mockRestore()
    vi.unstubAllEnvs()
    setHostFolder(undefined)
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('times window calls and counts only forwarded events, per type and minute', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
  const write = vi.fn()
  const stop = journalPerformance({ write })
  const ctx = new Context()
  const send = vi.fn()
  const isDestroyed = vi.fn().mockReturnValue(false)
  const window = { isDestroyed, webContents: { send } } as unknown as BrowserWindow
  const disconnect = connectBridge(ctx, window)
  try {
    await expect(handlers.get('perkos:nodes.watchLoad')!(null, true)).resolves.toBe(false)
    ctx.emit('nodes/renamed', 'é')
    ctx.emit('nodes/renamed', '✦')
    ctx.emit('account/waiting', false)
    isDestroyed.mockReturnValue(true)
    ctx.emit('nodes/renamed', 'closed')
    expect(send).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(MINUTE_MS)
    expect(write).toHaveBeenCalledExactlyOnceWith('info', 'perf.counters', { data: {
      'window.call.nodes.watchLoad': { count: 1, failures: 0, timeouts: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, mainThreadMs: 0 },
      'window.event.computer-name': { count: 2, bytes: 73 },
      'window.event.account/waiting': { count: 1, bytes: 44 },
    } })
    isDestroyed.mockReturnValue(false)
    ctx.emit('nodes/renamed', 'é')
    vi.advanceTimersByTime(MINUTE_MS)
    expect(write).toHaveBeenLastCalledWith('info', 'perf.counters', { data: {
      'window.event.computer-name': { count: 1, bytes: 36 },
    } })
    vi.advanceTimersByTime(MINUTE_MS)
    expect(write).toHaveBeenCalledTimes(2)
  } finally {
    disconnect()
    stop()
    vi.useRealTimers()
    await ctx.fiber.dispose()
  }
})
