// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { HealthView } from '../src/renderer/src/settings/HealthSection'

const laptop = { nodeId: 'laptop', name: 'PerkOS', local: true, online: true, version: 'd73248b', agents: 3, reviewers: ['Reviewer'] }
const mini = { nodeId: 'mini', name: 'Mac mini', local: false, online: true, version: 'd73248b', updatingTo: '42a595d', agents: 1, reviewers: [] }
const studio = { nodeId: 'studio', name: 'Mac Studio', local: false, online: false, agents: 0, reviewers: [], problem: 'It no longer knows this computer.' }
const problem = { id: 'a', nodeId: 'mini', computer: 'Mac mini', text: 'Mac mini kept finding no reviewer it could reach, so its tasks waited in Review.', fix: 'Link it to a computer that has a reviewer agent, or add a reviewer agent on it.', version: 'd73248b', at: Date.UTC(2026, 10, 12, 3, 0), times: 1, over: false, projects: ['PerkOS Runtime'] }

it('says nothing keeps failing when nothing does', () => {
  const markup = renderToStaticMarkup(<HealthView report={{ computers: [laptop], problems: [] }} />)
  expect(markup).toContain('Nothing keeps failing on your computers.')
  expect(markup).toContain('Nothing kept failing in your projects.')
  expect(markup).toContain('PerkOS<small>This computer</small>')
  expect(markup).toContain('Version d73248b · 3 agents · Reviews: Reviewer')
  expect(markup).toContain('>Fine</span>')
})

it('shows each computer and what to do about what still fails', () => {
  const markup = renderToStaticMarkup(<HealthView report={{ computers: [laptop, mini, studio], problems: [problem, { ...problem, id: 'b', nodeId: 'laptop', computer: 'PerkOS', text: 'Reviews on PerkOS kept failing because Grok read as signed out.', over: true }] }} />)
  expect(markup).toContain('1 thing keeps failing. What to do is below.')
  // The computer with the problem is marked, with what it runs and that nobody reviews on it.
  expect(markup).toMatch(/<li data-level="warn">.*Mac mini.*Version d73248b · Updating to 42a595d · 1 agent · No reviewer agent.*1 problem now/)
  expect(markup).toMatch(/<li data-level="off">.*Mac Studio.*Offline · No agents announced · No reviewer agent.*It no longer knows this computer\./)
  // What still happens says what to do; what stopped only stays as a record.
  expect(markup).toContain('<li data-over="false"><b>Mac mini kept finding no reviewer it could reach, so its tasks waited in Review.</b><span>Link it to a computer that has a reviewer agent, or add a reviewer agent on it.</span><small>Still happening')
  expect(markup).toContain('<li data-over="true"><b>Reviews on PerkOS kept failing because Grok read as signed out.</b><small>Has not come back')
  expect(markup).not.toContain('told in')
  expect(renderToStaticMarkup(<HealthView report={{ computers: [mini], problems: [{ ...problem, times: 3 }] }} />)).toContain('version d73248b · told in 3 versions · PerkOS Runtime')
})
