import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { Connections } from '../src/main/core/connections'
import { Runtimes } from '../src/main/core/runtimes'
import { Secrets } from '../src/main/core/secrets'
import * as free from '../src/main/plugins/runtime-free'
import { FREE_PROVIDERS } from '../src/main/plugins/runtime-free/catalog'

const google = FREE_PROVIDERS.find(provider => provider.id === 'google')!
const key = 'AIza-test'

// Fixed /models response fixtures, using the OpenAI-compatible response shape.
it.each([
  {
    name: 'the newest versioned Flash before Pro',
    response: { data: [
      { id: 'models/gemini-2.5-flash' },
      { id: 'gemini-3.3-flash' },
      { id: 'models/gemini-3.10-flash-preview' },
      { id: 'gemini-4-pro-preview' },
      { id: 'gemini-5-flash-image' },
      { id: 'other-chat' },
    ] },
    models: ['gemini-2.5-flash', 'gemini-3.3-flash', 'gemini-3.10-flash-preview', 'gemini-4-pro-preview'],
    expected: 'gemini-3.10-flash-preview',
  },
  {
    name: 'the newest versioned Pro when Flash is absent',
    response: { data: [
      { id: 'gemini-2.5-pro' },
      { id: 'models/gemini-3.1-pro-preview' },
      { id: 'gemini-3-pro-preview' },
    ] },
    models: ['gemini-2.5-pro', 'gemini-3.1-pro-preview', 'gemini-3-pro-preview'],
    expected: 'gemini-3.1-pro-preview',
  },
  {
    name: 'the existing Flash alias preference when versions are absent',
    response: { data: [{ id: 'gemma-3-27b-it' }, { id: 'models/gemini-flash-latest' }] },
    models: ['gemma-3-27b-it', 'gemini-flash-latest'],
    expected: 'gemini-flash-latest',
  },
  {
    name: 'the first eligible model when neither family matches',
    response: { data: [{ id: 'models/gemma-3-27b-it' }, { id: 'gemma-3-12b-it' }] },
    models: ['gemma-3-27b-it', 'gemma-3-12b-it'],
    expected: 'gemma-3-27b-it',
  },
])('chooses $name from the key’s model list', async ({ response, models, expected }) => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-google-models-'))
  const ctx = new Context()
  const fetchModels = vi.fn(async () => Response.json(response))
  vi.stubGlobal('fetch', fetchModels)
  try {
    await ctx.plugin(Runtimes)
    await ctx.plugin(Secrets, { dataDir: dir, box: {
      available: async () => true,
      encrypt: async plain => Buffer.from(plain),
      decrypt: async sealed => sealed.toString(),
    } })
    await ctx.plugin(Connections, { dataDir: dir })
    await ctx.plugin(free, { providers: [google] })

    expect(await ctx.connections.connect('google', key)).toMatchObject({ state: 'on', models })
    expect(fetchModels).toHaveBeenCalledWith('https://generativelanguage.googleapis.com/v1beta/openai/models', expect.objectContaining({
      headers: { authorization: `Bearer ${key}` },
    }))
    const runtime = ctx.runtimes.get('free')!
    expect((await runtime.status()).defaultModel).toBe(`google/${expected}`)
    expect(await runtime.route!('')).toMatchObject({ id: 'free-google', model: expected })
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
    rmSync(dir, { recursive: true, force: true })
  }
})
