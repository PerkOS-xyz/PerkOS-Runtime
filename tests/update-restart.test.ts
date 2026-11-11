import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { restartAfterUpdate } from '../src/main/update-restart'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))
vi.mock('node:fs', () => ({ openSync: vi.fn(() => 42), closeSync: vi.fn() }))
afterEach(() => vi.clearAllMocks())

it('restarts dev detached with the same PATH and log output, without app.relaunch', async () => {
  const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>)
  const app = { relaunch: vi.fn(), quit: vi.fn() }
  const restarting = restartAfterUpdate(app, '/checkout', '/data', {
    ELECTRON_RENDERER_URL: 'http://localhost:5173', PATH: '/custom/bin', ELECTRON_RUN_AS_NODE: '1',
  })
  expect(app.quit).not.toHaveBeenCalled()
  child.emit('spawn')
  await restarting
  expect(spawn).toHaveBeenCalledWith('npm', ['run', 'dev'], {
    cwd: '/checkout', detached: true, stdio: ['ignore', 42, 42],
    env: { PATH: '/custom/bin', ELECTRON_RENDERER_URL: undefined, ELECTRON_RUN_AS_NODE: undefined },
  })
  expect(openSync).toHaveBeenCalledWith('/data/update-restart.log', 'a')
  expect(closeSync).toHaveBeenCalledWith(42)
  expect(child.unref).toHaveBeenCalledOnce()
  expect(app.relaunch).not.toHaveBeenCalled()
  expect(app.quit).toHaveBeenCalledOnce()
})

it('keeps the app running when the dev launcher fails', async () => {
  const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>)
  const app = { relaunch: vi.fn(), quit: vi.fn() }
  const restarting = restartAfterUpdate(app, '/checkout', '/data', { ELECTRON_RENDERER_URL: 'http://localhost:5173' })
  child.emit('error', new Error('npm missing'))
  await expect(restarting).rejects.toThrow('npm missing')
  expect(app.quit).not.toHaveBeenCalled()
  expect(closeSync).toHaveBeenCalledWith(42)
})

it('relaunches built runs once', async () => {
  const app = { relaunch: vi.fn(), quit: vi.fn() }
  await restartAfterUpdate(app, '/checkout', '/data', {})
  expect(spawn).not.toHaveBeenCalled()
  expect(app.relaunch).toHaveBeenCalledOnce()
  expect(app.quit).toHaveBeenCalledOnce()
})
