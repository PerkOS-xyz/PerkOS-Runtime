import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Runtimes } from '../src/main/core/runtimes'
import * as builtin from '../src/main/plugins/runtime-builtin'
import { SMALLEST_MODEL } from '../src/main/plugins/runtime-builtin/catalog'
import { contextPlan } from '../src/main/plugins/runtime-builtin/engine'

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), memory: vi.fn() }))
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), spawn: mocks.spawn }))
vi.mock('node:os', async importOriginal => ({ ...await importOriginal<typeof import('node:os')>(), totalmem: mocks.memory }))
vi.mock('node:net', () => ({
  createServer: () => ({
    once: vi.fn(),
    listen: (_port: number, _host: string, ready: () => void) => ready(),
    address: () => ({ port: 12345 }),
    close: (done: () => void) => done(),
  }),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const cases = [
  { gb: 8, slots: 1, context: 32768 },
  { gb: 16, slots: 1, context: 65536 },
  { gb: 32, slots: 2, context: 65536 },
  { gb: 64, slots: 4, context: 65536 },
  { gb: 96, slots: 4, context: 65536 },
]

describe('built-in context allocation', () => {
  it.each(cases)('reserves full windows at $gb GiB', ({ gb, slots, context }) => {
    expect(contextPlan(gb * 1024 ** 3)).toEqual({ slots, context })
  })

  it('caps the Low memory plan on a high-memory computer', () => {
    expect(contextPlan(96 * 1024 ** 3, 'low-memory')).toEqual({ slots: 1, context: 32768 })
  })

  it.each([...cases, { gb: 96, slots: 1, context: 32768, profile: 'low-memory' }])('launches a pool for every slot and reports one window at $gb GiB', async (scenario) => {
    const { gb, slots, context } = scenario
    const dir = mkdtempSync(join(tmpdir(), 'perkos-context-'))
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: vi.fn(() => child.emit('exit')) })
    mocks.spawn.mockReturnValue(child)
    mocks.memory.mockReturnValue(gb * 1024 ** 3)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }))
    const engineDir = join(dir, 'local', 'engine', 'b11671')
    mkdirSync(engineDir, { recursive: true })
    writeFileSync(join(engineDir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'), '')
    mkdirSync(join(dir, 'local', 'models'), { recursive: true })
    writeFileSync(join(dir, 'local', 'models', SMALLEST_MODEL.file), '')
    const ctx = new Context()
    try {
      await ctx.plugin(Runtimes)
      await ctx.plugin(builtin, {
        dataDir: dir,
        models: [SMALLEST_MODEL],
        computer: () => ({ platform: 'darwin', arch: 'arm64', memory: gb * 1024 ** 3 }),
      })
      const runtime = ctx.runtimes.get('builtin')!
      if ('profile' in scenario) await runtime.act?.(`profile:${scenario.profile}`)
      const route = await runtime.route?.(SMALLEST_MODEL.id)
      if ('profile' in scenario) {
        await runtime.act?.('profile:balanced')
        expect(mocks.spawn.mock.lastCall?.[1]).toContain('32768')
        expect((await runtime.status()).builtin?.execution).toMatchObject({ profile: 'balanced', pending: true })
      }
      expect(route?.contextWindow).toBe(context)
      const args = mocks.spawn.mock.lastCall?.[1] as string[]
      expect(args).toEqual(expect.arrayContaining([
        '-c', String(slots * context), '--parallel', String(slots),
        '--kv-unified', '--kv-unified-per-slot', String(context),
      ]))
      expect(args[args.indexOf('-c') + 1]).toBe(String(slots * context))
      expect(args[args.indexOf('--parallel') + 1]).toBe(String(slots))
      expect(args[args.indexOf('--kv-unified-per-slot') + 1]).toBe(String(context))
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
