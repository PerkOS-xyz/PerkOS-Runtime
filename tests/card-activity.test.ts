/// <reference lib="dom" />
// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { activityParts, fitActivityBudget, activityDisplay, boardActivityVisible, activityBudget, ActivityThrottle, cardActivity, cutMiddle, incomingActivity } from '../src/shared/activity'
import { describeActivity } from '../src/main/core/activity'
import { ActivityStore } from '../src/renderer/src/work/activity-store'
import type { CoreEvent, WorkState } from '../src/shared/contract'

afterEach(() => vi.useRealTimers())
const tool = (name: string, title: string, state: 'running' | 'done' | 'failed' = 'running') => describeActivity({ name, title, state })
for (const [name, title, expected] of [
  ['read', 'src/main/core/work.ts', 'Reading src/main/core/work.ts'],
  ['edit', 'ProjectBoard.tsx', 'Editing ProjectBoard.tsx'],
  ['bash', '$ npm test', 'Running npm test'],
  ['grep', 'hello', 'Searching for hello'],
  ['check', 'npm run typecheck', 'Checking: npm run typecheck'],
  ['webfetch', 'webfetch', 'Fetching web page'],
  ['websearch', 'websearch', 'Searching for the web'],
  ['apply_patch', 'apply_patch', 'Editing files'],
  ['other', 'agent prose', 'Thinking...'],
] as const) it(`maps ${name}`, () => expect(tool(name, title)).toBe(expected))
it('tool end returns to Thinking', () => { expect(tool('bash', 'npm test', 'done')).toBe('Thinking...'); expect(tool('bash', 'npm test', 'failed')).toBe('Thinking...') })
it('masks env assignments', () => expect(tool('bash', 'OPENAI_API_KEY="private value" npm run eval')).toBe('Running OPENAI_API_KEY=[hidden] npm run eval'))
it('masks bearer tokens', () => expect(tool('bash', 'curl -H "Authorization: Bearer private" url')).toBe('Running curl -H "Authorization: [hidden]" url'))
it('masks recognized secrets', () => expect(tool('bash', 'echo sk-' + 'a'.repeat(30))).toBe('Running [hidden]'))
it('hides home names', () => expect(tool('read', '/Users/alice/.aws/credentials')).toBe('Reading ~/.aws/credentials'))
it('caps long searches', () => expect(tool('grep', 'x'.repeat(521)).length).toBe(120))
it('cuts incoming data again', () => expect(incomingActivity(undefined, 'x'.repeat(521), 1)?.text.length).toBe(120))
it('preserves replay time and ignores older events', () => {
  const old = { text: 'Running npm test', at: 100 }
  expect(incomingActivity(old, 'Reading old', 99)).toBe(old)
  expect(incomingActivity(undefined, old.text, old.at)?.at).toBe(100)
})
const run: WorkState = { taskId: 't', projectId: 'p', agentId: 'a', state: 'working', text: 'secret agent prose', activity: 'Running npm test', activityAt: 1000 }
const base = { online: true, now: 1000, agent: 'Builder', computer: 'Studio' }
it('local card uses activity, never prose', () => expect(cardActivity({ ...base, run }).text).toBe('Running npm test'))
it('remote card uses incoming activity', () => expect(cardActivity({ ...base, away: 'working', remote: { text: 'Reading file', at: 1 } }).text).toBe('Reading file'))
it('offline card keeps static sentence', () => expect(cardActivity({ ...base, online: false, away: 'working', remote: { text: 'Reading file', at: 1 } })).toEqual({ text: 'Builder is working on Studio…', moving: false, quiet: false }))
it('quiet clock retains action and stops motion after 60 seconds', () => {
  vi.useFakeTimers(); vi.setSystemTime(1000)
  const show = () => cardActivity({ ...base, run, now: Date.now() })
  vi.advanceTimersByTime(59_999); expect(show().moving).toBe(true)
  vi.advanceTimersByTime(1); expect(show()).toEqual({ text: 'Quiet for 1 min · Running npm test', moving: false, quiet: true })
  vi.advanceTimersByTime(60_000); expect(show().text).toBe('Quiet for 2 min · Running npm test')
  vi.advanceTimersByTime(58 * 60_000); expect(show().text).toBe('Quiet for 1 hr · Running npm test')
})
it('queued and initial thinking states', () => {
  expect(cardActivity({ ...base, run: { ...run, activity: undefined } }).text).toBe('Thinking...')
  expect(cardActivity({ ...base, run: { ...run, state: 'queued' } }).moving).toBe(false)
})
it('throttles per task, delivers latest, forgets and disposes timers', () => {
  vi.useFakeTimers(); vi.setSystemTime(1000)
  const send = vi.fn(); const throttle = new ActivityThrottle(send)
  throttle.update('a', { text: 'first', at: Date.now() })
  throttle.update('a', { text: 'second', at: Date.now() })
  throttle.update('a', { text: 'latest', at: Date.now() })
  throttle.update('b', { text: 'independent', at: Date.now() })
  expect(send).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(500); throttle.update('a', { text: 'latest', at: 1000 }); expect(send).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(499); expect(send).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(1); expect(send).toHaveBeenLastCalledWith('a', { text: 'latest', at: 1000 })
  throttle.update('a', { text: 'pending', at: Date.now() }); throttle.forget('a')
  vi.advanceTimersByTime(1000); expect(send).toHaveBeenCalledTimes(4)
  throttle.update('b', { text: 'again', at: Date.now() }); throttle.update('b', { text: 'pending', at: Date.now() })
  throttle.dispose(); vi.advanceTimersByTime(1000); expect(send).toHaveBeenCalledTimes(5)
})
const remote = (text: string | undefined, at = 1): CoreEvent => ({ type: 'node/event', nodeId: 'node', event: { type: 'activity', taskId: 't', text, at } })
it('store notifies only the task, ignores same text but records movement, drops completed entries', () => {
  const store = new ActivityStore(); const changed = vi.fn(); const other = vi.fn()
  store.subscribe('t', changed); store.subscribe('other', other)
  store.handle(remote('Running npm test'))
  store.handle(remote('Running npm test', 2))
  expect(changed).toHaveBeenCalledTimes(1); expect(other).not.toHaveBeenCalled()
  expect(store.get('t')?.at).toBe(2)
  store.handle({ type: 'node/event', nodeId: 'node', event: { type: 'activity/link', online: false } })
  expect(store.online('node', true)).toBe(false); expect(changed).toHaveBeenCalledTimes(2)
  store.handle(remote(undefined, 3)); expect(store.get('t')).toBeUndefined()
})
it('wires polite status, measured middle cut and reduced motion in real card sources', () => {
  const card = readFileSync('src/renderer/src/work/CardActivity.tsx', 'utf8')
  const css = readFileSync('src/renderer/src/styles.css', 'utf8')
  const app = readFileSync('src/renderer/src/App.tsx', 'utf8')
  expect(card).toContain('role="status"'); expect(card).toContain('aria-live="polite"')
  expect(card).toContain('cardActivity('); expect(card).toContain('activityDisplay(state, budget)')
  expect(card).toContain('ResizeObserver'); expect(card).not.toContain('title=')
  expect(app).toContain('activityStore.handle(event)')
  expect(css).toMatch(/prefers-reduced-motion: reduce[^}]+board-card-current[^}]+animation: none; will-change: auto/s)
  expect(css).not.toMatch(/work-pulse|card-activity-shimmer|step-now/)
  const effect = css.match(/@keyframes card-working \{(.+)/)?.[1]
  expect(effect).toBeDefined()
  expect(effect?.match(/[a-z-]+(?=:)/g)).toEqual(['opacity', 'opacity'])
  for (const width of [144, 230]) {
    const text = cutMiddle('Reading src/renderer/src/work/ProjectBoard.tsx', Math.floor(width / 6.9) * 2 - 3)
    expect(text).toContain('ProjectBoard.tsx')
    expect(text.length * 6.9).toBeLessThan(width * 2)
  }
})

it('stops applying the dot animation when the card becomes quiet', () => {
  const css = readFileSync('src/renderer/src/styles.css', 'utf8')
  const selector = css.match(/^([^\n]+)::after\s*\{[^}]*\banimation:\s*card-working\b/m)?.[1]
  expect(selector).toBeDefined()
  const card = document.createElement('div')
  card.className = 'board-card'
  const activity = document.createElement('span')
  activity.className = 'board-card-current'
  card.append(activity)
  activity.dataset.moving = 'false'
  activity.dataset.quiet = 'false'
  expect(card.matches(selector!)).toBe(false)
  activity.dataset.moving = 'true'
  expect(card.matches(selector!)).toBe(true)
  // Keep moving set to prove the CSS gate independently stops the animation.
  activity.dataset.quiet = 'true'
  expect(card.matches(selector!)).toBe(false)
})

it('drops activity when a board reports the task stopped', () => {
  const store = new ActivityStore()
  store.handle(remote('Running npm test'))
  store.handle({ type: 'tasks', projectId: 'p', tasks: [{ id: 't', status: 'Review' } as import('../src/shared/contract').Task] })
  expect(store.get('t')).toBeUndefined()
})

it('measures two-row budgets and preserves the quiet prefix and filename', () => {
  expect(activityBudget(144, 6.9)).toBe(37)
  expect(activityBudget(230, 6.9)).toBe(63)
  expect(activityBudget(0, 6.9)).toBe(3)
  const text = cutMiddle('Quiet for 2 min · Reading src/renderer/src/work/ProjectBoard.tsx', activityBudget(144, 6.9))
  expect(text).toMatch(/^Quiet for 2 min · /)
  expect(text).toContain('ProjectBoard.tsx')
  expect(text.length).toBeLessThanOrEqual(37)
})

it('accepts distinct successive actions within the same millisecond', () => {
  expect(incomingActivity({ text: 'Thinking...', at: 1000 }, 'Reading file', 1000)).toEqual({ text: 'Reading file', at: 1000 })
})

it('cancels an overdue trailing timer before sending a new action', () => {
  vi.useFakeTimers(); vi.setSystemTime(1000)
  const send = vi.fn(); const throttle = new ActivityThrottle(send)
  throttle.update('t', { text: 'first', at: 1000 })
  throttle.update('t', { text: 'pending', at: 1000 })
  // A blocked event loop can receive a new action before its overdue timer runs.
  vi.setSystemTime(2100)
  throttle.update('t', { text: 'latest', at: 2100 })
  expect(send).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(1000)
  expect(send).toHaveBeenCalledTimes(2)
  throttle.dispose()
})

for (const [name, expected] of [['todo_write', 'Planning the next steps'], ['TodoWrite', 'Planning the next steps'], ['location_lookup', 'Thinking...'], ['mcp__github__read_file', 'Thinking...']]) it(`exact tool ${name}`, () => expect(tool(name!, 'Updated the to-do list')).toBe(expected))
for (const [title, expected] of [
  ['/home/alice/x', '~/x'], ['C:\\Users\\alice\\x', '~\\x'], ['/Users/John Smith/x', '~/x'],
]) it(`home masking ${title}`, () => expect(tool('read', title!)).toBe(`Reading ${expected}`))
for (const [title, expected] of [
  ['curl -H "Authorization: Basic private" url', 'curl -H "Authorization: [hidden]" url'],
  ['curl -u user:pass url', 'curl -u [hidden] url'], ['curl -psecret url', 'curl -p[hidden] url'],
  ['git log --format=%H', 'git log --format=%H'],
]) it(`safe command ${title}`, () => expect(tool('bash', title!)).toBe(`Running ${expected}`))
it('normalizes newlines in tool titles', () => expect(tool('bash', 'npm\ntest')).toBe('Running npm test'))
it('rejects NaN timestamps', () => expect(incomingActivity(undefined, 'Reading file', NaN)).toBeUndefined())
it('online fallback is respected', () => expect(new ActivityStore().online('unknown', true)).toBe(true))
it('whole waiting and working sentences', () => {
  expect(activityDisplay(cardActivity({ ...base, online: false }), 5)).toBe('Builder is working on Studio…')
  expect(activityDisplay(cardActivity({ ...base, away: 'queued' }), 5)).toBe('Waiting for Builder on Studio')
})
it('board wiring limits activity to In progress and passes link and quiet state', () => {
  expect(boardActivityVisible('Review', run, undefined)).toBe(false)
  expect(boardActivityVisible('Done', run, undefined)).toBe(false)
  expect(boardActivityVisible('In progress', run, undefined)).toBe(true)
  const board = readFileSync('src/renderer/src/work/ProjectBoard.tsx', 'utf8')
  const card = readFileSync('src/renderer/src/work/CardActivity.tsx', 'utf8')
  expect(board).toContain('boardActivityVisible(task.status, run, away)')
  expect(board).toContain("online={crewOf(crews, task)?.offline === false}")
  expect(card).toContain('data-quiet={state.quiet}')
  expect(readFileSync('src/renderer/src/styles.css', 'utf8')).not.toContain('word-break: break-all')
})

for (const [name, expected] of [['MultiEdit', 'Editing'], ['NotebookEdit', 'Editing'], ['NotebookRead', 'Reading'], ['LS', 'Searching for'], ['list', 'Searching for']]) {
  it(`regression alias ${name}`, () => expect(tool(name!, 'file')).toBe(`${expected} file`))
}
it('regression WebFetch hides URL and query', () => expect(tool('WebFetch', 'https://example.com/private?q=hello')).toBe('Fetching web page'))
for (const url of ['https://user:pass@host/path', 'postgres://user:pass@host/db', 'psql://user:pass@host/db', '//user:pass@host/path']) {
  it(`regression credentials ${url}`, () => expect(tool('bash', url)).toBe(`Running ${url.replace('user:pass', '[hidden]')}`))
}
for (const key of ['token', 'key', 'secret', 'password', 'sig']) {
  it(`regression query ${key}`, () => expect(tool('bash', `curl https://host/?${key}=private&ok=yes`)).toBe(`Running curl https://host/?${key}=[hidden]&ok=yes`))
}
it('regression long user flag', () => expect(tool('bash', 'curl --user user:pass host')).toBe('Running curl --user [hidden] host'))
it('regression git upstream flag', () => expect(tool('bash', 'git push -u origin main')).toBe('Running git push -u origin main'))
for (const separator of ['&&', ';', '|']) {
  it(`regression home shell boundary ${separator}`, () => expect(tool('bash', `/Users/osx ${separator} echo done`)).toBe(`Running ~ ${separator} echo done`))
}
it('regression online uses either fallback', () => {
  const store = new ActivityStore()
  expect(store.online('unknown', false)).toBe(false)
  expect(store.online('unknown', true)).toBe(true)
})
it('regression filename tail cannot wrap', () => {
  expect(activityParts('Reading src/re…/work/ProjectBoard.tsx')).toEqual(['Reading src/re…/work/', 'ProjectBoard.tsx'])
  expect(readFileSync('src/renderer/src/styles.css', 'utf8')).toContain('.board-card-activity-tail { white-space: nowrap; }')
})
it('regression layout shrinks until two rows fit', () => {
  expect(fitActivityBudget(37, budget => budget <= 28)).toBe(28)
  expect(fitActivityBudget(37, () => false)).toBe(3)
  expect(readFileSync('src/renderer/src/work/CardActivity.tsx', 'utf8')).toContain('el.scrollHeight <= lineHeight * 2 + 1')
})
