// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
// @ts-expect-error The Node test tsconfig has no JSX setting. Vitest loads the renderer component.
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'
import { canReviewAgain, doneLine, reviewCardLine, taskSummary } from '../src/shared/review'
import { noticeLine, PERSON_ACTIONS, REVIEW_EXITS, reviewExit } from '../src/shared/review-exits'

it('offers a repair only while the project has tries left today', () => {
  const notice = 'Reviewer timed out.'
  expect(noticeLine(notice, true, undefined, undefined, 3)).toBe('The reviewer timed out. Sparky tries again by itself.')
  expect(noticeLine(notice, true, undefined, undefined, 20)).toBe('The reviewer timed out. Needs you: review it yourself or send it back.')
})
import type { NodeView, Project, Task } from '../src/shared/contract'

it.each([false, true])('marks a closed task in the existing Review column (compact: %s)', async compact => {
  const project = { id: 'p', name: 'Runtime', review: 'person' } as Project
  const closed = { id: 'closed', projectId: 'p', name: 'Closed task', status: 'Review', priority: 'Medium', createdAt: 1, updatedAt: 1,
    pr: 'https://github.com/a/b/pull/7', completion: { kind: 'closed-without-merge' } } as Task
  const waiter = { ...closed, id: 'waiting', name: 'Waiting task', status: 'Backlog', parents: [closed.id], pr: undefined, completion: undefined } as Task
  const key = 'perkos.projectBoard.compact.p'
  if (compact) localStorage.setItem(key, 'true')
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkos', { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = (parent: Task) => act(async () => root.render(createElement(ProjectBoard, {
    project, tasks: [parent, waiter], crews: [], agents: [], work: [], onEdit: () => {},
  })))
  try {
    await render(closed)
    expect([...host.querySelectorAll('.board-col')].map(column => column.getAttribute('data-status')))
      .toEqual(['Backlog', 'In progress', 'Review', 'Done'])
    const review = host.querySelector('.board-col[data-status="Review"]')
    expect(review?.querySelector('[title="Closed without merge"]')?.textContent).toBe('Closed without merge')
    expect(review?.textContent).not.toMatch(/\bmerged\b/i)
    expect(host.querySelector('.board-col[data-status="Backlog"]')?.textContent).toContain('Waiting: Closed task (Closed without merge)')
    await render({ ...closed, status: 'Done', completion: { kind: 'pull-request', pr: closed.pr! } })
    expect(host.querySelector('.board-col[data-status="Done"]')?.textContent).toContain('Merged · PR #7')
    expect(host.querySelector('.board-col[data-status="Backlog"]')?.textContent).not.toContain('Waiting: Closed task')
  } finally {
    act(() => root.unmount())
    host.remove()
    localStorage.removeItem(key)
    vi.unstubAllGlobals()
  }
})

it.each([false, true])('keeps the last build from looking live when its owner loses access (compact: %s)', async compact => {
  const project = { id: 'p', name: 'Runtime', review: 'person' } as Project
  const active = { id: 'active', projectId: 'p', name: 'Remote build', status: 'In progress', dispatchState: 'working',
    ownerNode: 'owner', ownerName: 'Build Mac', agentName: 'Builder', priority: 'Medium', createdAt: 1, updatedAt: 1 } as Task
  const local = { ...active, id: 'local', name: 'Local build', ownerNode: 'here', ownerName: undefined }
  const owner: NodeView = {
    id: 'owner', name: 'Build Mac', url: 'https://127.0.0.1:3171', linkedAt: 1, state: 'online', queued: [],
  }
  const localCrew = { nodeId: 'here', name: 'Here', short: 'Here', local: true, offline: false, agents: [] }
  const ownerCrew = { nodeId: owner.id, name: owner.name, short: owner.name, local: false, offline: false, agents: [] }
  const key = 'perkos.projectBoard.compact.p'
  if (compact) localStorage.setItem(key, 'true')
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const fonts = Object.getOwnPropertyDescriptor(document, 'fonts')
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } })
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.stubGlobal('perkos', { coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = (nodes: NodeView[], crews = [localCrew, ownerCrew]) => act(async () => root.render(createElement(ProjectBoard, {
    project, tasks: [active, local], crews, linkedNodes: nodes, localId: 'here', agents: [], work: [], onEdit: () => {},
  })))
  const card = (name: string) => [...host.querySelectorAll('.board-card')]
    .find(element => element.querySelector('.board-card-name')?.textContent?.includes(name))!
  const remote = () => card('Remote build')
  const dot = (element: Element) => element.querySelector('.board-working-dot')
  const pill = () => remote().querySelector('.board-state-pill')?.textContent

  try {
    await render([])
    expect(dot(remote())).not.toBeNull()
    await render([], [localCrew, { ...ownerCrew, offline: true }])
    expect(dot(remote())).toBeNull()
    expect(remote().textContent).toContain('Waiting for Build Mac to come online.')

    await render([owner, { ...owner, id: 'other', state: 'offline', permissionEnded: 2 }])
    expect(dot(remote())).not.toBeNull()
    expect(dot(card('Local build'))).not.toBeNull()

    const expired = { ...owner, permissionEnded: 2 }
    // The sharing reset removes the owner's project overview. The replicated task stays in the local Desk.
    await render([expired], [localCrew])
    expect(dot(remote())).toBeNull()
    expect(remote().textContent).toContain('This link’s permission ended.')
    if (!compact) expect(pill()).toBe('Link permission ended')

    await render([expired])
    expect(dot(remote())).toBeNull()
    expect(remote().textContent).toContain('This link’s permission ended.')

    await render([{ ...expired, state: 'offline', lastSeenAt: 3 }], [localCrew])
    expect(dot(remote())).toBeNull()
    expect(remote().textContent).toContain('Waiting for Build Mac to come online.')
    expect(remote().querySelector('time')?.dateTime).toBe(new Date(3).toISOString())
    if (!compact) expect(pill()).toBe('Computer offline')
    expect(dot(card('Local build'))).not.toBeNull()

    await render([owner])
    expect(dot(remote())).not.toBeNull()
    if (!compact) expect(pill()).toBe('Working')
  } finally {
    act(() => root.unmount())
    host.remove()
    localStorage.removeItem(key)
    if (fonts === undefined) Reflect.deleteProperty(document, 'fonts')
    else Object.defineProperty(document, 'fonts', fonts)
    canvas.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('says the cause in plain words and what the app does next', () => {
  expect(noticeLine('Reviewer timed out.')).toBe('The reviewer timed out. Sparky tries again by itself.')
  expect(noticeLine('Waiting for you: default branch changed during checks')).toBe('The work changed during the review. Sparky tries again by itself.')
  expect(noticeLine('Waiting for you: diff too large for grok')).toBe('The diff was too large for the reviewer. Sparky asks another reviewer.')
  expect(noticeLine('Waiting for you: The pull request has conflicts')).toBe('Its pull request conflicts with main. Sparky brings the latest main next.')
  // Failed checks keep their names.
  expect(noticeLine('Waiting for you: checks: Tests, Typecheck')).toBe('Checks failed before the merge: Tests, Typecheck. Sparky sends it back to its builder.')
  expect(noticeLine('No reachable reviewer other than the author. The person needs to review this task.')).toBe('No reviewer can be reached. It looks again by itself; add a reviewer agent or link a computer that has one.')
  // Reviewers that are there and cannot review where they run: the line says that, not that one is missing.
  expect(noticeLine('Available reviewers cannot guarantee a review without commands or writes. The person needs to review this task.')).toBe('No reviewer it can reach runs on something that can review. It looks again by itself; change what a reviewer runs on, turn on or link a computer that has one, or open the task and review it yourself.')
})

it('says what the person does when only they can settle it', () => {
  expect(noticeLine('Stopped after 3 reviewer rounds. The person needs to review this task.')).toBe('The reviewer sent it back three times. Read the reviewer notes, then approve it, send it back with your note, or split it.')
  expect(noticeLine('Waiting for you: sensitive path: package.json')).toBe('It changes a sensitive path. Look at that change and merge it yourself.')
  // A notice the table does not know keeps its own words, without the app's prefix.
  expect(noticeLine('Waiting for you: something nobody planned for. The person needs to review this task.')).toBe('Something nobody planned for. Needs you: review it yourself or send it back.')
  // Where Sparky does not act, a passing cause is the person's too.
  expect(noticeLine('Reviewer timed out.', false)).toBe('The reviewer timed out. Needs you: review it yourself or send it back.')
  // Nothing is stuck: the notice is news, shown as it is.
  expect(noticeLine("Merged by PerkOS Runtime after Reviewer's review")).toBe("Merged by PerkOS Runtime after Reviewer's review")
})

it('tells the person what to do when tests the task did not change keep failing', () => {
  const notice = 'Merge checks keep failing in tests this task did not change: tests/a.test.ts'
  expect(reviewExit(notice)).toMatchObject({ kind: 'person', reason: 'tests it did not change keep failing' })
  expect(noticeLine(notice)).toBe('Tests it did not change keep failing. Run those tests on main. If they pass there, send it back with what you saw.')
})

it('has an action for every cause that goes to the person', () => {
  const reasons = [...new Set(REVIEW_EXITS.filter(rule => rule.kind === 'person').map(rule => rule.reason))]
  expect(reasons.length).toBeGreaterThan(5)
  for (const reason of reasons) expect(PERSON_ACTIONS[reason], reason).toMatch(/\.$/)
})

it('never shows a raw notice on the review line of a card', () => {
  const task = { id: 't', projectId: 'p', name: 'Change', prompt: '', status: 'Review', priority: 'Medium', createdAt: 1, updatedAt: 1, reviewNotice: 'Waiting for you: task or project changed during checks' } as Task
  expect(reviewCardLine('reviewer', task)).toBe('The work changed during the review. Sparky tries again by itself.')
  // Sparky already used its two tries on this task.
  expect(reviewCardLine('reviewer', { ...task, repair: { version: 'v', count: 2, done: [], times: [], note: '' } })).toBe('The work changed during the review. Needs you: review it yourself or send it back.')
  expect(reviewCardLine('reviewer', task, undefined, false)).toContain('Needs you')
})

it('gives a finished card one line: merged, its pull request and who merged it', () => {
  const pr = 'https://github.com/a/b/pull/148'
  expect(doneLine({ pr, mergeRequest: { id: 'r', head: 'h', pr, summary: '', state: 'merged', reason: '', mergedBy: 'Merged by Codex on Mac Studio after you clicked Merge' } })).toBe('Merged · PR #148 · by Codex on Mac Studio after you clicked Merge')
  expect(doneLine({ pr, reviewNotice: "Merged by PerkOS Runtime after Claude Reviewer's review" })).toBe("Merged · PR #148 · by PerkOS Runtime after Claude Reviewer's review")
  // A stale notice from before the merge is not news.
  expect(doneLine({ pr, reviewNotice: 'Waiting for you: task or project changed during checks' })).toBe('Merged · PR #148')
  // Done by hand or through its parts: the column already says it.
  expect(doneLine({})).toBeUndefined()
})

it('opens a task in Review or Done on where it stands and how its checks went', () => {
  const pr = 'https://github.com/a/b/pull/148'
  const checks = [{ status: 'passed' as const, label: 'Typecheck', command: 'npm run typecheck', at: 1 }, { status: 'passed' as const, label: 'Tests', command: 'npm test', at: 2 }, { status: 'passed' as const, label: 'Pull request #148', note: pr, at: 3 }]
  expect(taskSummary({ status: 'Done', pr, reviewNotice: "Merged by PerkOS Runtime after Reviewer's review", proof: checks }))
    .toEqual({ line: "Merged · PR #148 · by PerkOS Runtime after Reviewer's review", checks: 'All 2 checks passed', failed: false })
  // Done by hand: no merge to report.
  expect(taskSummary({ status: 'Done' })).toEqual({ line: 'Done.', failed: false })
  expect(taskSummary({ status: 'Review', reviewNotice: 'Waiting for you: checks: Tests', proof: [{ ...checks[1]!, status: 'failed' }] }))
    .toEqual({ line: 'Checks failed before the merge: Tests. Sparky sends it back to its builder.', checks: '1 of 1 check failed', failed: true })
  expect(taskSummary({ status: 'Review', dispatchState: 'awaiting_merge', pr })?.line).toBe('Approved. Waiting for its merge.')
  // The person's own approval is not a stop.
  expect(taskSummary({ status: 'Review', dispatchState: 'awaiting_merge', pr, reviewNotice: 'Person decided.' })?.line).toBe('You approved it. Waiting for its merge turn.')
  expect(taskSummary({ status: 'Review', reviewedBy: 'Reviewer', reviewedOn: 'PerkOS' })?.line).toBe('Approved by Reviewer on PerkOS.')
  expect(taskSummary({ status: 'Review' })?.line).toBe('Waiting for its review.')
  // Nothing to report before the work is in.
  expect(taskSummary({ status: 'Backlog' })).toBeUndefined()
  expect(taskSummary({ status: 'In progress' })).toBeUndefined()
})

it('offers Review again only for a task stuck in Review that nobody is reviewing', () => {
  expect(canReviewAgain({ status: 'Review', reviewNotice: 'Reviewer timed out.' })).toBe(true)
  expect(canReviewAgain({ status: 'Review', reviewNotice: 'Stopped after 3 reviewer rounds. The person needs to review this task.' })).toBe(true)
  // Being reviewed now, not stuck, merged, or a merge only the person can do on GitHub.
  expect(canReviewAgain({ status: 'Review', reviewNotice: 'Reviewer timed out.', reviewAttempt: 'r1' })).toBe(false)
  expect(canReviewAgain({ status: 'Review' })).toBe(false)
  expect(canReviewAgain({ status: 'Review', reviewNotice: "Merged by PerkOS Runtime after Reviewer's review" })).toBe(false)
  expect(canReviewAgain({ status: 'Review', reviewNotice: 'Needs a manual merge on GitHub: changes package.json (a sensitive path)' })).toBe(false)
  expect(canReviewAgain({ status: 'Done', reviewNotice: 'Reviewer timed out.' })).toBe(false)
})


it('offers Review again for an ended attached attempt unless another review is active', () => {
  const attempt = { id: 'r1', taskId: 't1', projectId: 'p1', round: 1, agentId: 'a1', agentName: 'Reviewer', nodeId: 'n1', nodeName: 'Here', note: '', source: 'source', createdAt: 1 }
  const task = { status: 'Review', reviewAttempt: 'r1' } as const
  expect(canReviewAgain({ ...task, reviews: [{ ...attempt, state: 'failed' }] })).toBe(true)
  expect(canReviewAgain({ ...task, reviews: [{ ...attempt, state: 'approved', finishedAt: 2 }] })).toBe(true)
  expect(canReviewAgain({ ...task, reviews: [{ ...attempt, state: 'failed' }, { ...attempt, id: 'r2', state: 'queued' }] })).toBe(false)
})

it('offers Review again after five minutes idle in Review, except when awaiting a merge', () => {
  const task = { status: 'Review', statusAt: 1_000 } as const
  expect(canReviewAgain(task, 300_999)).toBe(false)
  expect(canReviewAgain(task, 301_000)).toBe(true)
  expect(canReviewAgain({ ...task, dispatchState: 'awaiting_merge' }, 301_000)).toBe(false)
  expect(canReviewAgain({ ...task, mergeRequest: { id: 'm1', state: 'merged', head: 'head', pr: 'pr', reason: '', summary: '' } }, 301_000)).toBe(false)
})

it('shows the person what to do after a fourth reviewer round', () => {
  const reviewNotice = 'Stopped after 4 reviewer rounds. The person needs to review this task.'
  expect(noticeLine(reviewNotice)).toBe('The reviewer round limit was reached. Read the reviewer notes, then approve it, send it back with your note, or split it.')
  expect(canReviewAgain({ status: 'Review', reviewNotice })).toBe(true)
})
