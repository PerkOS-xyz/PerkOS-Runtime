import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Bot } from '../src/shared/contract'
import { runCli } from '../src/main/core/cli'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { modelWindow } from '../src/main/core/context-budget'
import { Orgs } from '../src/main/core/orgs'
import { Runtimes } from '../src/main/core/runtimes'
import * as subscriptions from '../src/main/plugins/runtime-subscriptions'
import { CLAUDE_CODE, CODEX, DSH, GEMINI_CLI, GROK } from '../src/main/plugins/runtime-subscriptions/vendors'

vi.mock('../src/main/core/cli', async importOriginal => ({
  ...await importOriginal<typeof import('../src/main/core/cli')>(),
  findCli: () => '/test/codex',
  runCli: vi.fn(),
}))

const payload = JSON.stringify({ models: [
  { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', priority: 2, context_window: 510_000 },
  { slug: 'hidden', display_name: 'Hidden', visibility: 'hide', priority: 0, context_window: 300 },
  { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', visibility: 'list', priority: 1, context_window: 490_000 },
] })
const success = (stdout: string) => ({ code: 0, stdout, stderr: '' })
const cli = vi.mocked(runCli)

beforeEach(() => {
  cli.mockReset().mockImplementation(async (_binary, args) => success(args[0] === 'login' ? 'Logged in using ChatGPT' : payload))
})
afterEach(() => vi.useRealTimers())

it('keeps visible Codex models in priority order with display names and windows', async () => {
  const env = { CODEX_HOME: '/test/account' }
  await expect(CODEX.account('/test/codex', env)).resolves.toEqual({
    signedIn: true, detail: 'Signed in with ChatGPT.',
    models: ['gpt-6.1-sol', 'gpt-6.2-sol'], defaultModel: 'gpt-6.1-sol',
    modelCatalog: [
      { slug: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', contextWindow: 490_000 },
      { slug: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', contextWindow: 510_000 },
    ],
  })
  expect(cli.mock.calls).toEqual([
    ['/test/codex', ['login', 'status'], undefined, env],
    ['/test/codex', ['debug', 'models'], 10_000, env],
  ])
})

it.each([
  success('unstructured output'),
  success('{"models":[{"visibility":"list","slug":"invalid"}]}'),
  { ...success(payload), code: 1 },
])('keeps the sign-in result with an unavailable catalog (%j)', async result => {
  cli.mockResolvedValueOnce(success('Logged in using ChatGPT')).mockResolvedValueOnce(result)
  await expect(CODEX.account('/test/codex')).resolves.toEqual({
    signedIn: true, detail: 'Signed in with ChatGPT.', models: [], defaultModel: '',
  })
})

it('keeps the sign-in result after the 10-second CLI timeout', async () => {
  vi.useFakeTimers()
  cli.mockResolvedValueOnce(success('Logged in using ChatGPT')).mockImplementationOnce(async (_binary, _args, timeout) =>
    new Promise(resolve => setTimeout(() => resolve({ code: null, stdout: '', stderr: 'aborted' }), timeout)))
  const account = CODEX.account('/test/codex')
  await vi.advanceTimersByTimeAsync(10_000)
  expect(cli).toHaveBeenLastCalledWith('/test/codex', ['debug', 'models'], 10_000, undefined)
  await expect(account).resolves.toMatchObject({ signedIn: true, models: [], defaultModel: '' })
})

it('distinguishes CLI API billing from a subscription login', async () => {
  cli.mockResolvedValueOnce(success('Logged in using an API key'))
  await expect(CODEX.account('/test/codex', undefined, false)).resolves.toMatchObject({ signedIn: true, paidApi: true })
  cli.mockResolvedValueOnce(success('{"loggedIn":true,"authMethod":"console"}'))
  await expect(CLAUDE_CODE.account('/test/claude')).resolves.toMatchObject({ signedIn: true, paidApi: true })
  for (const [vendor, key] of [
    [CODEX, 'OPENAI_API_KEY'], [CLAUDE_CODE, 'ANTHROPIC_API_KEY'], [GROK, 'XAI_API_KEY'], [GEMINI_CLI, 'GEMINI_API_KEY'],
  ] as const) {
    expect(vendor.usesPaidApi?.({})).toBe(false)
    expect(vendor.usesPaidApi?.({ [key]: 'configured' })).toBe(true)
  }
  expect(DSH.usesPaidApi?.({})).toBe(true)
})

it('refreshes on startup, after six hours and on Check, separately from sign-in polling', async () => {
  vi.useFakeTimers()
  const dir = mkdtempSync(join(tmpdir(), 'perkos-codex-catalog-'))
  const ctx = new Context()
  const reads = () => cli.mock.calls.filter(([, args]) => args[0] === 'debug').length
  try {
    mkdirSync(join(dir, 'accounts'))
    writeFileSync(join(dir, 'subscriptions.json'), JSON.stringify({ connected: ['codex'], ownHome: ['codex'] }))
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir: dir })
    await ctx.plugin(Bots, { dataDir: dir })
    await ctx.plugin(Chats, { dataDir: dir })
    await ctx.plugin(subscriptions, { dataDir: dir, vendors: [CODEX] })
    const runtime = ctx.runtimes.get('codex')!
    const status = await runtime.status()
    expect(reads()).toBe(1)
    expect(status).toMatchObject({ state: 'ready', routeClass: 'own-vendor', defaultModel: 'gpt-6.1-sol', actions: expect.arrayContaining([{ id: 'check', label: 'Check again' }]) })
    expect(cli).toHaveBeenCalledWith('/test/codex', ['debug', 'models'], 10_000, { CODEX_HOME: join(dir, 'accounts', 'codex') })
    expect(await modelWindow(runtime, 'gpt-6.2-sol')).toBe(510_000)
    expect(await modelWindow(runtime, 'gpt-6.2-astra')).toBe(272_000)
    const pick = (model: string) => ctx.chats.pick({ runtime: 'codex', model } as Bot)
    expect(await pick('')).toMatchObject({ model: '', status: { routeClass: 'own-vendor' } })
    expect(await pick('gpt-6.2-sol')).toMatchObject({ model: 'gpt-6.2-sol' })
    expect(await pick('saved-model')).toMatchObject({ model: 'saved-model' })

    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000 - 1)
    await ctx.runtimes.statuses()
    expect(reads()).toBe(1)
    cli.mockImplementation(async (_binary, args) => success(args[0] === 'login' ? 'Logged in using ChatGPT' : payload.replace('490000', '480000')))
    await vi.advanceTimersByTimeAsync(1)
    expect(reads()).toBe(2)
    expect(ctx.runtimes.known().find(item => item.id === 'codex')?.modelCatalog?.[0]?.contextWindow).toBe(480_000)

    cli.mockImplementation(async (_binary, args) => success(args[0] === 'login' ? 'Logged in using an API key' : 'malformed'))
    await ctx.runtimes.act('codex', 'check')
    expect(reads()).toBe(3)
    expect((await runtime.status())).toMatchObject({ state: 'ready', routeClass: 'paid-api', models: [], defaultModel: '' })
    expect(await modelWindow(runtime, 'gpt-6.2-sol')).toBe(500_000)
  } finally {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
  await vi.advanceTimersByTimeAsync(6 * 60 * 60_000)
  expect(reads()).toBe(3)
})

it('reads each model’s own supported reasoning levels from debug models', async () => {
  cli.mockResolvedValue(success(JSON.stringify({ models: [
    { slug: 'thinking', display_name: 'Thinking', visibility: 'list', priority: 1, context_window: 1000,
      supported_reasoning_levels: [{ effort: 'low', description: 'Fast' }, { effort: 'high', description: 'Thorough' }] },
    { slug: 'plain', display_name: 'Plain', visibility: 'list', priority: 2, context_window: 1000 },
  ] })))
  expect(await CODEX.modelCatalog!('/test/codex')).toEqual([
    { slug: 'thinking', displayName: 'Thinking', contextWindow: 1000, effortLevels: ['low', 'high'] },
    { slug: 'plain', displayName: 'Plain', contextWindow: 1000 },
  ])
})
