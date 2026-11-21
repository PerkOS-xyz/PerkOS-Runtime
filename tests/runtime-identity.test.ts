import { describe, expect, it, vi } from 'vitest'
import { CLAUDE_CODE, CODEX, GROK, reportedModel } from '../src/main/plugins/runtime-subscriptions/vendors'
import { agentModel, identityLabel, modelFamily } from '../src/shared/model'

describe('runtime-reported identity', () => {
  it.each([
    [CLAUDE_CODE, { type: 'system', subtype: 'init', model: 'claude-sonnet-4-5' }, 'claude-sonnet-4-5'],
    [CLAUDE_CODE, { type: 'result', modelUsage: { 'claude-sonnet-4-5': { inputTokens: 20 } } }, 'claude-sonnet-4-5'],
    [CODEX, { type: 'session_config', model: 'gpt-5.1-codex' }, 'gpt-5.1-codex'],
    [CODEX, { type: 'session_meta', payload: { model: 'gpt-5.1-codex' } }, 'gpt-5.1-codex'],
    [GROK, { type: 'assistant', message: { model: 'grok-4.7', content: [] } }, 'grok-4.7'],
  ])('reads %s output', (vendor, sample, model) => {
    expect(vendor.read(sample, { streamed: false })).toContainEqual({ type: 'identity', identity: { model, modelSource: 'reported' } })
  })

  it('does not infer a model from a thread id or ambiguous model usage', () => {
    expect(reportedModel({ type: 'thread.started', thread_id: 'abc' })).toBeUndefined()
    expect(reportedModel({ modelUsage: { sonnet: {}, haiku: {} } })).toBeUndefined()
    expect(agentModel()).toBe('Unknown model')
    expect(identityLabel({ model: '', cliVersion: 'Codex 1.2.3' })).toBe('Unknown model · Codex 1.2.3')
  })

  it('keeps versioned model ids and CLI versions verbatim', () => {
    expect(identityLabel({ model: 'claude-sonnet-4-5-20250929', cliVersion: '2.1.126 (Claude Code)' }))
      .toBe('claude-sonnet-4-5-20250929 · 2.1.126 (Claude Code)')
  })
})

it('retains the runtime identity on a task read from the shared log', async () => {
  const { readTask } = await import('../src/main/core/board')
  expect(readTask('p', 't', { name: 'Build', observedRuntime: { model: 'gpt-5.1-codex', cliVersion: 'codex-cli 1.2.3' } })?.observedRuntime)
    .toEqual({ model: 'gpt-5.1-codex', cliVersion: 'codex-cli 1.2.3' })
  expect(readTask('p', 't', { name: 'Build', observedRuntime: { model: 'default model', cliVersion: 'codex-cli 1.2.3' } })?.observedRuntime)
    .toEqual({ model: '', cliVersion: 'codex-cli 1.2.3' })
})

it('groups listed model variants without changing other names', () => {
  expect(modelFamily('grok-4.7-build')).toBe('grok-4.7')
  expect(modelFamily('grok-4.7')).toBe('grok-4.7')
  expect(modelFamily('grok-4.7-something-else')).toBe('grok-4.7-something-else')
  expect(modelFamily('gpt-6.1-sol')).toBe('gpt-6.1-sol')
})

it('keeps the applied effort beside the reported model on task records', async () => {
  const { resolveRuntimeIdentity } = await import('../src/main/core/runtime')
  const { modelEffort } = await import('../src/shared/model')
  const { readTask } = await import('../src/main/core/board')
  const status = { defaultModel: 'thinking', modelCatalog: [{ slug: 'thinking', effortLevels: ['low', 'high'] }] } as import('../src/shared/contract').RuntimeStatus
  expect(modelEffort(status, '', 'medium')).toBe('low')
  expect(modelEffort(status, '', 'ultra')).toBe('high')
  expect(modelEffort(status, 'plain', 'high')).toBeUndefined()
  const selection = { model: 'thinking', status, effort: 'high' }
  const identity = resolveRuntimeIdentity(selection, resolveRuntimeIdentity(selection), { model: 'reported-model' })
  expect(identity).toMatchObject({ model: 'reported-model', effort: 'high' })
  expect(readTask('p', 't', { name: 'Build', observedRuntime: identity })?.observedRuntime).toEqual(identity)
  expect(resolveRuntimeIdentity({ model: 'plain', status, effort: 'high' })).toMatchObject({ effortUnavailable: true })
  expect(identityLabel({ model: 'plain', effortUnavailable: true })).toContain('Effort unavailable')
})

it.each(['actual-model', undefined])('journals the provider model from a text stream (%s)', async reported => {
  const { textChat } = await import('../src/main/core/text-chat')
  const response = { model: reported, choices: [{ delta: { content: 'Answer' } }] }
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(`data: ${JSON.stringify(response)}\n\n`))
  const bot = { id: 'agent', name: 'Agent', role: '', runtime: 'free', model: '', instructions: '', createdAt: 0 }
  try {
    const chunks = []
    for await (const chunk of textChat({ bot, model: 'requested-model', messages: [], signal: new AbortController().signal },
      { id: 'provider', label: 'Provider', baseUrl: 'https://example.test' })) chunks.push(chunk)
    expect(chunks).toEqual([
      { type: 'identity', identity: { model: reported ?? 'requested-model', modelSource: reported ? 'reported' : 'flag' } },
      { type: 'text', delta: 'Answer' },
    ])
  } finally { fetch.mockRestore() }
})

it('reads native Codex and Claude run counts, including cached input', () => {
  expect(CODEX.read({ type: 'turn.completed', usage: { input_tokens: 1200, output_tokens: 30, cached_input_tokens: 100 } }, { streamed: true }))
    .toContainEqual({ type: 'usage', prompt: 1200, output: 30, cached: 100, turns: 1 })
  expect(CLAUDE_CODE.read({ type: 'result', num_turns: 3, usage: { input_tokens: 1000, output_tokens: 30, cache_read_input_tokens: 100, cache_creation_input_tokens: 200 } }, { streamed: true }))
    .toContainEqual({ type: 'usage', prompt: 1300, output: 30, cached: 100, turns: 3 })
})
