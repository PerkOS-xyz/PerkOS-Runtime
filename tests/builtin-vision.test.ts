import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Runtimes } from '../src/main/core/runtimes'
import * as builtin from '../src/main/plugins/runtime-builtin'
import { SMALLEST_MODEL } from '../src/main/plugins/runtime-builtin/catalog'
import { BuiltinEngine } from '../src/main/plugins/runtime-builtin/engine'

describe('PerkOS Local image inspection', () => {
  it.each([false, true])('uses local image input only on a vision server (loaded: %s)', async vision => {
    const dir = await mkdtemp(join(tmpdir(), 'perkos-local-vision-'))
    const ctx = new Context()
    vi.spyOn(BuiltinEngine.prototype, 'installed').mockReturnValue(true)
    vi.spyOn(BuiltinEngine.prototype, 'visionInstalled').mockReturnValue(true)
    vi.spyOn(BuiltinEngine.prototype, 'start').mockResolvedValue({
      baseURL: 'http://127.0.0.1:4021/v1', apiKey: 'test', model: SMALLEST_MODEL, context: 32768, profile: 'balanced', vision,
    })
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ choices: [{ message: { content: 'Blue' } }] }))
    try {
      await ctx.plugin(Runtimes)
      await ctx.plugin(builtin, {
        dataDir: dir, models: [SMALLEST_MODEL],
        computer: () => ({ platform: 'darwin', arch: 'arm64', memory: 32 * 1024 ** 3 }),
      })
      const runtime = ctx.runtimes.get('builtin')!
      const result = runtime.inspectImage!('', Uint8Array.from([1, 2, 3]), 'Which color?', AbortSignal.timeout(500))
      if (vision) {
        await expect(result).resolves.toBe('Blue')
        const [endpoint, options] = fetcher.mock.lastCall!
        expect(endpoint).toBe('http://127.0.0.1:4021/v1/chat/completions')
        expect(JSON.parse(String(options?.body)).messages).toEqual([{ role: 'user', content: [
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
          { type: 'text', text: 'Which color?' },
        ] }])
      } else {
        await expect(result).rejects.toThrow('next start')
        expect(fetcher).not.toHaveBeenCalled()
      }
    } finally {
      await ctx.fiber.dispose()
      vi.restoreAllMocks()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
