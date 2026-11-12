import { expect, it } from 'vitest'
import { doneLine, reviewCardLine } from '../src/shared/review'
import { noticeLine, PERSON_ACTIONS, REVIEW_EXITS } from '../src/shared/review-exits'
import type { Task } from '../src/shared/contract'

it('says the cause in plain words and what the app does next', () => {
  expect(noticeLine('Reviewer timed out.')).toBe('The reviewer timed out. Sparky tries again by itself.')
  expect(noticeLine('Waiting for you: default branch changed during checks')).toBe('The work changed during the review. Sparky tries again by itself.')
  expect(noticeLine('Waiting for you: diff too large for grok')).toBe('The diff was too large for the reviewer. Sparky asks another reviewer.')
  expect(noticeLine('Waiting for you: The pull request has conflicts')).toBe('The pull request has conflicts. Sparky sends it back to its builder.')
  // Failed checks keep their names.
  expect(noticeLine('Waiting for you: checks: Tests, Typecheck')).toBe('Checks failed before the merge: Tests, Typecheck. Sparky sends it back to its builder.')
  expect(noticeLine('No reachable reviewer other than the author. The person needs to review this task.')).toBe('No reviewer can be reached. It looks again by itself; add a reviewer agent or link a computer that has one.')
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
