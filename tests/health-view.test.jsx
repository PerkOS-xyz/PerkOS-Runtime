// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { dayLines, HealthView } from '../src/renderer/src/settings/HealthSection'

const laptop = { nodeId: 'laptop', name: 'PerkOS', local: true, online: true, version: '0.1.1234', agents: 3, reviewers: ['Reviewer'] }
const mini = { nodeId: 'mini', name: 'Mac mini', local: false, online: true, version: '0.1.1234', updatingTo: '42a595d', agents: 1, reviewers: [] }
const studio = { nodeId: 'studio', name: 'Mac Studio', local: false, online: false, agents: 0, reviewers: [], problem: 'It no longer knows this computer.' }
const problem = { id: 'a', nodeId: 'mini', computer: 'Mac mini', text: 'Mac mini kept finding no reviewer it could reach, so its tasks waited in Review.', fix: 'Link it to a computer that has a reviewer agent, add a reviewer agent on it, or change what a reviewer there runs on to something that can review.', version: '0.1.1234', at: Date.UTC(2026, 10, 12, 3, 0), times: 1, over: false, projects: ['PerkOS Runtime'] }

it('shows main-thread warnings under a heading for this computer', () => {
  const warning = { at: problem.at, op: 'task.read', callsPerMinute: 19_668, secondsPerMinute: 14.2 }
  const markup = renderToStaticMarkup(<HealthView report={{ computers: [laptop, mini], problems: [], mainThreadWarnings: [warning] }} />)
  const container = document.createElement('div')
  container.innerHTML = markup
  const section = container.querySelector('section[aria-labelledby="health-main-thread"]')
  expect(section.querySelector('h3').textContent).toBe('Main-thread warnings on this computer')
  expect(section.textContent).toContain('task.read kept the main thread busy for five minutes (19668 calls/min, 14.2 seconds/min).')
})

it('says nothing keeps failing when nothing does', () => {
  const markup = renderToStaticMarkup(<HealthView report={{ computers: [laptop], problems: [] }} />)
  expect(markup).toContain('Nothing keeps failing on your computers.')
  expect(markup).toContain('Nothing kept failing in your projects.')
  expect(markup).toContain('PerkOS<small>This computer</small>')
  expect(markup).toContain('v0.1.1234 · 3 agents · Reviews: Reviewer')
  expect(markup).toContain('>Fine</span>')
})

it.each([['warning', 'warn'], ['critical', 'off']])('shows a %s disk alert on the affected computer', (level, marker) => {
  const text = 'Mac mini is low on disk space. PerkOS files use 12.0 GB.'
  const container = document.createElement('div')
  container.innerHTML = renderToStaticMarkup(<HealthView report={{
    computers: [laptop, { ...mini, disk: { nodeId: mini.nodeId, level, text } }], problems: [],
  }} />)
  const row = container.querySelector(`.health-computers li[data-level="${marker}"]`)
  expect(row.textContent).toContain(text)
  expect(row.textContent).toContain('1 problem now')
})

it('shows each computer and what to do about what still fails', () => {
  const markup = renderToStaticMarkup(<HealthView report={{ computers: [laptop, mini, studio], problems: [problem, { ...problem, id: 'b', nodeId: 'laptop', computer: 'PerkOS', text: 'Reviews on PerkOS kept failing because Grok read as signed out.', over: true }] }} />)
  expect(markup).toContain('1 thing keeps failing. What to do is below.')
  // The computer with the problem is marked, with what it runs and that nobody reviews on it.
  expect(markup).toMatch(/<li data-level="warn">.*Mac mini.*v0.1.1234 · Updating · 1 agent · No reviewer agent.*1 problem now/)
  expect(markup).toMatch(/<li data-level="off">.*Mac Studio.*Offline · Version unknown · No agents announced · No reviewer agent.*It no longer knows this computer\./)
  // What still happens says what to do; what stopped only stays as a record.
  expect(markup).toContain('<li data-over="false"><b>Mac mini kept finding no reviewer it could reach, so its tasks waited in Review.</b><span>Link it to a computer that has a reviewer agent, add a reviewer agent on it, or change what a reviewer there runs on to something that can review.</span><small>Still happening')
  expect(markup).toContain('<li data-over="true"><b>Reviews on PerkOS kept failing because Grok read as signed out.</b><small>Has not come back')
  expect(markup).not.toContain('told in')
  expect(renderToStaticMarkup(<HealthView report={{ computers: [mini], problems: [{ ...problem, times: 3 }] }} />)).toContain('version 0.1.1234 · told in 3 versions · PerkOS Runtime')
})

it('tells the last day of this computer in sentences, with why things stopped', () => {
  const day = { finished: 12, approved: 9, sentBack: 1, reviewsFailed: 4, mergesStopped: 1, moved: 3, asked: 2, causes: [{ text: 'diff too large for grok (# characters)', count: 3, tasks: 2 }] }
  expect(dayLines(day)).toEqual([
    'Its agents finished 12 tasks; 9 were approved and 1 was sent back.',
    '4 reviews could not finish and 1 merge stopped.',
    'Sparky moved stuck work 3 times by itself and asked you 2 times.',
  ])
  expect(dayLines({ ...day, finished: 0, approved: 0, sentBack: 0, reviewsFailed: 0, mergesStopped: 0, moved: 0, asked: 0 })).toEqual(['Nothing ran on this computer in the last day.'])
  const markup = renderToStaticMarkup(<HealthView report={{ computers: [laptop], problems: [], day }} />)
  expect(markup).toContain('The last day on this computer')
  expect(dayLines({ ...day, reviewsNotStarted: 2, reviewsCancelled: 1 })).toContain('2 reviews did not start and 1 was cancelled.')
  expect(markup).toContain('<td>diff too large for grok (# characters)</td><td>3</td><td>2</td>')
  // A report from a computer that does not send its day shows no such section.
  expect(renderToStaticMarkup(<HealthView report={{ computers: [laptop], problems: [] }} />)).not.toContain('The last day on this computer')
})

it('lists each crash with its time, version and commit, and saves a report only from this computer', () => {
  const crash = { id: 'c', kind: 'window_gone', text: 'The window stopped (killed) and was reloaded.', at: Date.UTC(2026, 10, 17, 3, 0), version: '0.0.1-bbb2222', commit: 'bbb2222ffff', times: 2, versions: 2 }
  const markup = renderToStaticMarkup(<HealthView report={{ computers: [laptop], problems: [], crashes: [crash] }} onSave={async () => true} />)
  expect(markup).toContain('Crashes on this computer')
  expect(markup).toMatch(/<li data-kind="window_gone"><b>The window stopped \(killed\) and was reloaded\.<\/b><small>.* · version 0\.0\.1-bbb2222 · commit bbb2222 · 2 times in 2 versions<\/small>/)
  expect(markup).toContain('>Save a report</button>')
  // A phone or browser sees the list but cannot save the file.
  const remote = renderToStaticMarkup(<HealthView report={{ computers: [laptop], problems: [], crashes: [] }} />)
  expect(remote).toContain('Nothing crashed in the last 30 days.')
  expect(remote).not.toContain('Save a report')
})

it('shows the restart switch only in this computer’s window', () => {
  const report = { computers: [laptop], problems: [], crashes: [], watchdogEnabled: true }
  const local = renderToStaticMarkup(<HealthView report={report} onWatchdog={async () => {}} />)
  expect(local).toMatch(/<button[^>]*role="switch"[^>]*aria-checked="true"/)
  expect(local).toContain('Restart the app when it stops answering or ends by itself')
  expect(renderToStaticMarkup(<HealthView report={report} />)).not.toContain('role="switch"')
})

