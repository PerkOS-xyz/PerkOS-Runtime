import { expect, it } from 'vitest'
import type { Bot, RuntimeStatus } from '../src/shared/contract'
import { proposeReviewer } from '../src/shared/propose-reviewer'

const runtime = (id: string, state: RuntimeStatus['state'] = 'ready'): RuntimeStatus => ({
  id, label: id, state, defaultModel: `${id}-default`, local: true, where: 'Here', detail: '', models: [], actions: [],
})
const reviewer: Bot = {
  id: 'reader', name: 'Reviewer', role: 'Reviewer', orgId: 'business', runtime: 'hermes', model: '', instructions: '', createdAt: 0,
}

const orgs = [{ id: 'business', name: 'Business' }, { id: 'other', name: 'Other' }]
const project = { orgId: 'business' }

it('prefers a ready review runtime different from the author and uses an available name', () => {
  expect(proposeReviewer([{ ...reviewer, role: 'Builder' }], [
    runtime('builtin'), runtime('claude-code', 'needs-setup'), runtime('codex'), runtime('ollama'),
  ], 'builtin', project, orgs)).toEqual({
    name: 'Reviewer 2', role: 'Reviewer', orgId: 'business', runtime: 'codex', model: 'codex-default',
  })
})

it('changes the business reviewer that cannot review and never chooses the author for that change', () => {
  const runtimes = [runtime('builtin')]
  expect(proposeReviewer([reviewer], runtimes, 'builtin', project, orgs)).toEqual({
    id: reviewer.id, name: reviewer.name, role: 'Reviewer', orgId: 'business', runtime: 'builtin', model: 'builtin-default',
  })
  expect(proposeReviewer([reviewer], runtimes, 'codex', project, orgs, new Set([reviewer.id]))?.id).toBeUndefined()
  expect(proposeReviewer([reviewer], runtimes, 'codex', { ...project, sharedBusiness: 'Other' }, orgs)?.id).toBeUndefined()
})

it('returns nothing without a ready runtime that can review', () => {
  expect(proposeReviewer([reviewer], [runtime('hermes'), runtime('ollama', 'busy')], 'builtin', project, orgs)).toBeUndefined()
})

it('uses the shared business name to find a reviewer or proposes an unscoped agent', () => {
  const runtimes = [runtime('builtin')]
  expect(proposeReviewer([reviewer], runtimes, 'codex', { orgId: 'other', sharedBusiness: ' BUSINESS ' }, orgs))
    .toMatchObject({ id: reviewer.id, orgId: 'business' })
  const proposal = proposeReviewer([reviewer], runtimes, 'codex', { ...project, sharedBusiness: 'Missing' }, orgs)
  expect(proposal).toEqual({ name: 'Reviewer 2', role: 'Reviewer', runtime: 'builtin', model: 'builtin-default' })
})
