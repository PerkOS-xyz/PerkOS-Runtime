// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { stepsLabel, taskSteps } from '../src/shared/task-steps'
import { TaskSteps } from '../src/renderer/src/work/TaskSteps'

const passed = { status: 'passed', label: 'Tests', command: 'npm test' }
const failed = { status: 'failed', label: 'Types', command: 'npm run typecheck' }
const states = steps => steps.map(step => `${step.id}:${step.state}`).join(' ')
const repo = { pushRepo: 'acme/app', worktree: '/work/1' }

it('shows no steps before a task starts or after it is Done', () => {
  expect(taskSteps('reviewer', { status: 'Backlog' })).toBeUndefined()
  expect(taskSteps('reviewer', { status: 'Done', pr: 'https://github.com/acme/app/pull/3' })).toBeUndefined()
})

it('follows a task from the work to the merge', () => {
  expect(states(taskSteps('reviewer', { status: 'In progress', ...repo }))).toBe('work:now checks:todo review:todo merge:todo')
  const review = { status: 'Review', result: 'Done', proof: [passed, passed], ...repo }
  expect(states(taskSteps('reviewer', review))).toBe('work:done checks:done review:now merge:todo')
  const reading = taskSteps('reviewer', review, { state: 'reviewing', agentName: 'Reviewer' })
  expect(reading[2]).toMatchObject({ state: 'now', note: 'Reviewer is reviewing it.' })
  const approved = taskSteps('reviewer', { ...review, reviewedBy: 'Reviewer', dispatchState: 'awaiting_merge', pr: 'https://github.com/acme/app/pull/3' })
  expect(states(approved)).toBe('work:done checks:done review:done merge:now')
  expect(approved[3].note).toBe('Approved. Waiting for its merge.')
  expect(stepsLabel(approved)).toBe('Work done, Checks done, Review done, Merge going on now')
})

it('says which step stopped', () => {
  const review = { status: 'Review', result: 'Done', proof: [passed], ...repo }
  // Before an approval the notice is about the review.
  expect(states(taskSteps('reviewer', { ...review, reviewNotice: 'Stopped after 3 reviewer rounds. The person needs to review this task.' }))).toBe('work:done checks:done review:stopped merge:todo')
  // Nobody to review is a wait, not a stop.
  expect(taskSteps('reviewer', { ...review, reviewNotice: 'No reachable reviewer other than the author.' })[2]).toMatchObject({ state: 'now', note: 'Waiting for a reviewer.' })
  // After an approval it is about the merge.
  expect(states(taskSteps('reviewer', { ...review, reviewedBy: 'Reviewer', reviewNotice: 'Waiting for you: checks failed' }))).toBe('work:done checks:done review:done merge:stopped')
  const manual = taskSteps('reviewer', { ...review, reviewNotice: 'Needs a manual merge on GitHub: the change is larger than the project allows.' })
  expect(states(manual)).toBe('work:done checks:done review:done merge:stopped')
  expect(manual[3].note).toBe('It needs a merge by hand on GitHub.')
  // The reviewer handed a look at the app to the person, under the old rules.
  expect(taskSteps('reviewer', { ...review, reviewNotice: 'The reviewer asks you to look: check the header at 800 px.' })[2]).toMatchObject({ state: 'stopped', note: 'The reviewer asks you to look at it.' })
  // The reviewer asks the person to decide.
  expect(taskSteps('reviewer', { ...review, reviewNotice: 'The reviewer asks you to decide (spending money): pay for the plan?' })[2]).toMatchObject({ state: 'stopped', note: 'The reviewer asks you to decide.' })
  // An approval with a look goes on to the merge, and says so.
  const looked = taskSteps('reviewer', { ...review, reviewedBy: 'Reviewer', lookAfterMerge: { note: 'Open the board.', reviewer: 'Reviewer', at: 1 }, dispatchState: 'awaiting_merge', pr: 'https://github.com/acme/app/pull/3' })
  expect(states(looked)).toBe('work:done checks:done review:done merge:now')
  expect(looked[2].note).toBe('Approved by Reviewer, with a look for after the merge.')
  // The person approved it: their decision stops nothing, the merge is next.
  expect(states(taskSteps('reviewer', { ...review, dispatchState: 'awaiting_merge', reviewNotice: 'Person decided.', pr: 'https://github.com/acme/app/pull/3' }))).toBe('work:done checks:done review:done merge:now')
  expect(states(taskSteps('reviewer', { status: 'Review', result: 'Done', proof: [passed, failed], ...repo }))).toBe('work:done checks:stopped review:now merge:todo')
  expect(states(taskSteps('reviewer', { status: 'In progress', dispatchState: 'failed', error: 'No model', ...repo }))).toBe('work:stopped checks:todo review:todo merge:todo')
})

it('leaves out the steps a task does not have', () => {
  // No repository: nothing to check or merge.
  expect(states(taskSteps('person', { status: 'In progress' }))).toBe('work:now review:todo')
  const mine = taskSteps('person', { status: 'Review', result: 'Done' })
  expect(states(mine)).toBe('work:done review:now')
  expect(mine[1].note).toBe('Waiting for your review.')
})

it('draws one mark per step, with what each is doing', () => {
  const markup = renderToStaticMarkup(<TaskSteps steps={taskSteps('reviewer', { status: 'Review', result: 'Done', proof: [passed], ...repo })} />)
  expect(markup).toContain('aria-label="Work done, Checks done, Review going on now, Merge to come"')
  expect(markup).toContain('<li data-state="now" title="Review: Waiting for its review.">Review</li>')
  expect(markup.match(/<li /g)).toHaveLength(4)
})
