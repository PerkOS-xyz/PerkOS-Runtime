import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { connectBridge } from '../../bridge'
import { startCore } from '../../core/app'
import { Checks } from '../../core/checks'
import { fileBox } from '../../core/file-box'
import { setHostFolder } from '../../core/git'

const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>())
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, handler: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(name, handler),
    removeHandler: (name: string) => handlers.delete(name),
  },
}))

it('starts the core and serves the Nodes API without the load plugin', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-no-load-'))
  const checks = vi.spyOn(Checks.prototype, 'run').mockResolvedValue(undefined)
  try {
    const { ctx, remote } = await startCore({
      dataDir, nodeLoad: false, box: fileBox(dataDir), defaultName: 'Test',
      remote: { webRoot: join(dataDir, 'web') },
    })
    try {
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
    setHostFolder(undefined)
    rmSync(dataDir, { recursive: true, force: true })
  }
})
