import { expect, it } from 'vitest'
import { commitSecretNotice, noticeLine, PERSON_ACTIONS, reviewExit, REVIEW_EXIT_WAIT_MS, REPAIR_PER_TASK } from '../src/shared/review-exits'
import { manualMergeLine, reviewCardLine, taskSummary } from '../src/shared/review'
import type { Task } from '../src/shared/contract'

it('makes only pull request conflicts immediate', () => {
  expect(reviewExit('Needs a manual merge on GitHub: the pull request has conflicts with the default branch').waitMs).toBe(0)
  expect(reviewExit('Waiting for you: checks: Tests').waitMs ?? REVIEW_EXIT_WAIT_MS).toBe(15 * 60_000)
  expect(reviewExit('Needs a manual merge on GitHub: changes package.json').kind).toBe('person')
})
it('shows what happens next before the conflict repair acts', () => {
  const task = { status: 'Review', reviewNotice: 'Needs a manual merge on GitHub: the pull request has conflicts with the default branch' } as Task
  const line = 'Its pull request conflicts with main. Sparky brings the latest main next.'
  expect(noticeLine(task.reviewNotice!)).toBe(line)
  expect(reviewCardLine('reviewer', task)).toBe(line)
  expect(taskSummary(task)?.line).toBe(line)
  expect(noticeLine(task.reviewNotice!, false)).toBe(task.reviewNotice)
})

it.each([[0, true], [1, true], [REPAIR_PER_TASK, true], [0, false], [1, false], [REPAIR_PER_TASK, false]])('keeps the manual merge line honest at count %s with Sparky %s', (count, sparky) => {
  const original = 'Needs a manual merge on GitHub: the pull request has conflicts with the default branch'
  const task = { status: 'Review', reviewNotice: original, repair: { count } } as Task
  const expected = sparky && count < REPAIR_PER_TASK
    ? 'Its pull request conflicts with main. Sparky brings the latest main next.' : original
  expect(noticeLine(original, sparky, task.repair)).toBe(expected)
  expect(reviewCardLine('reviewer', task, undefined, sparky)).toBe(expected)
  expect(taskSummary(task, sparky)?.line).toBe(expected)
  expect(manualMergeLine(task, sparky)).toBe(expected)
  expect(manualMergeLine({ ...task, mergeRequest: { state: 'blocked', reason: original } } as Task, sparky)).toBe(manualMergeLine(task, sparky))
})

it.each(['diff is larger than 64 KB.', 'prompt is larger than 2048 KB.'])('routes a storage notice to a reviewer on this computer: %s', notice => {
  expect(reviewExit(notice)).toEqual({ kind: 'local reviewer', reason: 'the review was too large to share with another computer' })
  expect(noticeLine(notice)).toBe('The review was too large to share with another computer. Sparky asks a reviewer on this computer.')
})


it('leaves a stopped fourth reviewer round to the person', () => {
  expect(reviewExit('Stopped after 4 reviewer rounds. The person needs to review this task.').kind).toBe('person')
})

it('shows the secret refusal locations and the action for the person', () => {
  const notice = commitSecretNotice(['tests/fixture.test.ts:4', 'tests/fixture.test.ts:8'], false)
  expect(noticeLine(notice)).toBe('The commit secret check refused changes at tests/fixture.test.ts:4, tests/fixture.test.ts:8. Take the secret out, then start it again.')
})

it('keeps the full reason when there is no specific action for the person', () => {
  const notice = commitSecretNotice(['tests/fixture.test.ts:4'], false)
  const { reason } = reviewExit(notice)
  const action = Object.getOwnPropertyDescriptor(PERSON_ACTIONS, reason)!
  Reflect.deleteProperty(PERSON_ACTIONS, reason)
  try {
    expect(noticeLine(notice)).toBe(
      'The commit secret check refused changes at tests/fixture.test.ts:4. Needs you: review it yourself or send it back.',
    )
  } finally {
    Object.defineProperty(PERSON_ACTIONS, reason, action)
  }
})

it('leaves checks that fail on the base with the approved task', () => {
  expect(reviewExit('Checks fail without this change: Typecheck: error during checks')).toEqual({
    kind: 'none', reason: 'its checks fail without this change',
  })
})
