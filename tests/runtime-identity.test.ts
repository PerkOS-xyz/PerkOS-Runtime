import { describe, expect, it } from 'vitest'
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
