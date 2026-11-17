import { expect, it } from 'vitest'
import { noticeLine, reviewExit, REVIEW_EXIT_WAIT_MS } from '../src/shared/review-exits'
import { reviewCardLine, taskSummary } from '../src/shared/review'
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
  expect(noticeLine(task.reviewNotice!, false)).toContain('Needs you:')
})
