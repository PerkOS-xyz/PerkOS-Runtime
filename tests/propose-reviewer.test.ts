import { expect, it } from 'vitest'
import type { Bot, RuntimeStatus } from '../src/shared/contract'
import { proposeReviewer } from '../src/shared/propose-reviewer'

const runtime = (id: string, state: RuntimeStatus['state'] = 'ready'): RuntimeStatus => ({
  id, label: id, state, defaultModel: `${id}-default`, local: true, where: 'Here', detail: '', models: [], actions: [],
})
const reviewer: Bot = {
  id: 'reader', name: 'Reviewer', role: 'Reviewer', orgId: 'business', runtime: 'codex', model: '', instructions: '', createdAt: 0,
}

it('prefers a ready review runtime different from the author and uses an available name', () => {
  expect(proposeReviewer([{ ...reviewer, role: 'Builder' }], [
    runtime('builtin'), runtime('claude-code', 'needs-setup'), runtime('codex'), runtime('ollama'),
  ], 'builtin', 'business')).toEqual({
    name: 'Reviewer 2', role: 'Reviewer', orgId: 'business', runtime: 'ollama', model: 'ollama-default',
  })
})

it('changes the business reviewer that cannot review and never chooses the author for that change', () => {
  const runtimes = [runtime('builtin')]
  expect(proposeReviewer([reviewer], runtimes, 'builtin', 'business')).toEqual({
    id: reviewer.id, name: reviewer.name, role: 'Reviewer', orgId: 'business', runtime: 'builtin', model: 'builtin-default',
  })
  expect(proposeReviewer([reviewer], runtimes, 'codex', 'business', new Set([reviewer.id]))?.id).toBeUndefined()
  expect(proposeReviewer([reviewer], runtimes, 'codex', 'other')?.id).toBeUndefined()
})

it('returns nothing without a ready runtime that can review', () => {
  expect(proposeReviewer([reviewer], [runtime('codex'), runtime('ollama', 'busy')], 'builtin', 'business')).toBeUndefined()
})
