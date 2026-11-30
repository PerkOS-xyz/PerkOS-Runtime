import { expect, it } from 'vitest'
import { commitSecretNotice, mergeAgainAfter, mergeAgainTries, MERGE_BASE_MOVED_BLOCK, MERGE_BASE_MOVED_STOP, NETWORK_RETRY_MS, noticeLine, PERSON_ACTIONS, reviewExit, REVIEW_EXITS, REVIEW_EXIT_WAIT_MS, REPAIR_PER_TASK } from '../src/shared/review-exits'
import { manualMergeLine, reviewCardLine, taskSummary } from '../src/shared/review'
import type { Task } from '../src/shared/contract'

it('keeps the list of exits that wait indefinitely for the person from growing', () => {
  // Remove entries as they gain an automatic retry or are retired. Never add entries.
  // Compare matchers because different exits can have the same reason.
  const allowed = [
    /^Waiting for you: .*network still unavailable after hourly retries:/i,
    /^Waiting for you: the builder still declined after a size retry\./,
    /^Waiting for you: Commit secret check refused changes at\n/,
    /^Waiting for you: the latest main could not be brought in: /,
    /^Main conflicted with it again after 3 resolutions\./,
    /^Merge checks keep failing in tests this task did not change:/,
    /^(Waiting for you: )?task changed during checks$/,
    /^(Waiting for you: )?task branch changed during checks$/,
    /^Both reviewers ran out of time/,
    /^The reviewer ran out of time twice/,
    /^Waiting for you: (?:GitHub (?:could not |refused the merge)|(?:git|gh|fetch|push|merge):).*\b(?:HTTP(?: error)?[ :]+401|returned error: 401|gh auth login|bad credentials|gh (?:is )?not (?:logged|signed) in|authentication failed)\b/i,
    /^Multipart review failed\./,
    /^(Waiting for you: )?GitHub has not cleared this pull request for a merge train$/,
    /GitHub could not /,
    /diff too large for every reviewer/i,
    /Stopped after 3 reviewer rounds/,
    /Stopped after \d+ reviewer rounds/,
    /^The reviewer asks you to decide \((spending money|security|product direction|deleting data)\):/,
    /^The reviewer asks you to look:/,
    /\d+ changed lines, over the \d+-line limit/,
    /sensitive path/,
    /^Needs a manual merge on GitHub:/,
    /^(Stopped by the person|Review stopped|Merge stopped by the person)\./,
    /secret scan/,
    /over the \d+-character limit for automatic merge/,
    /no project checks configured|dependency setup needs permission/,
    /no GitHub destination|person review required|only the owner computer may merge|does not target the default branch|pull request identity changed/,
  ]
  const scheduled = [MERGE_BASE_MOVED_BLOCK, 'Waiting for you: fetch: Network retries exhausted: Could not resolve host']
    .flatMap(notice => mergeAgainAfter(notice, 0) === undefined ? [] : [REVIEW_EXITS.find(rule => rule.match.test(notice))])
  const waiting = REVIEW_EXITS.filter(rule => rule.kind === 'person' && !scheduled.includes(rule))
  expect(waiting.map(rule => String(rule.match)).sort()).toEqual(allowed.map(String).sort())

  // These notices are handled before the rule table is consulted.
  for (const [notice, reason] of [
    ['Merge checks take longer than the project allows on Studio.', 'merge checks take longer than the project allows'],
    ['The builder could not run: Tests.', 'the builder could not run the proof'],
  ] as const) {
    expect(reviewExit(notice)).toEqual({ kind: 'person', reason })
    expect(mergeAgainAfter(notice, 0)).toBeUndefined()
  }
})

it.each([
  ['Computer is draining for an app update.', 'the computer is updating', 'The computer is updating. The review retries after the update.'],
  ['Waiting for you: change size before review.', 'the change needs sizing before review', 'The change needs sizing before review. Sparky checks its size and retries it.'],
  ['Waiting for you: change size before review.\n{"note":"timed out during checks"}', 'the change needs sizing before review', 'The change needs sizing before review. Sparky checks its size and retries it.'],
])('routes %s to an automatic retry', (notice, reason, line) => {
  expect(reviewExit(notice)).toMatchObject({ kind: 'retry', reason })
  expect(noticeLine(notice)).toBe(line)
})

it.each([
  'Waiting for you: fetch: Network retries exhausted: Could not resolve host: github.com',
  'Waiting for you: GitHub could not read pull request: Network retries exhausted: The command timed out.',
])('retries %s hourly before asking the person', notice => {
  expect([0, 1, 2].map(tries => mergeAgainAfter(notice, tries))).toEqual([NETWORK_RETRY_MS, NETWORK_RETRY_MS, undefined])
  const publishing = { reviewedBy: 'Reviewer', reviewNotice: notice }
  expect(mergeAgainTries(publishing)).toBe(0)
  expect(noticeLine(notice, true, undefined, 0)).toBe('GitHub or git cannot connect. The app tries again in an hour.')
  expect(mergeAgainTries({ ...publishing, mergeAgain: { tries: 2, at: 1 } })).toBeUndefined()
  expect(noticeLine(notice, true, undefined, 2)).toContain('Check the connection to GitHub')
})

it.each([
  'Waiting for you: fetch: The requested URL returned error: 401',
  'Waiting for you: GitHub could not read pull request: Run gh auth login.',
  'Waiting for you: gh: gh is not signed in.',
])('stops scheduling automatic merges after %s', notice => {
  expect(reviewExit(notice).kind).toBe('person')
  expect(mergeAgainAfter(notice, 0)).toBeUndefined()
})

it('keeps the checks exit when a check reports an authentication error', () => {
  expect(reviewExit('Waiting for you: checks: Package registry returned HTTP 401')).toMatchObject({
    kind: 'send back', reason: 'checks failed',
  })
})

it('hands exhausted multipart review to the person even when the part timed out', () => {
  const notice = 'Multipart review failed. The person needs to review this task.\nReviewer timed out.'
  expect(reviewExit(notice)).toEqual({ kind: 'person', reason: 'a review part could not be completed' })
})

it('gives the wait before an approved task is merged again by itself', () => {
  const minute = 60_000
  for (const notice of ['Waiting for you: default branch changed during checks', 'Waiting for you: task or project changed during checks', 'GitHub is still checking whether the pull request can merge',
    'Waiting for you: GitHub is still checking whether the pull request can merge', 'Waiting for you: GitHub refused the merge: HTTP 405', 'Waiting for you: fetch: fatal: unable to access', 'Waiting for you: rev-parse: bad', 'Waiting for you: push: rejected']) {
    expect(mergeAgainAfter(notice, 0), notice).toBe(2 * minute)
    expect(mergeAgainAfter(notice, 3), notice).toBe(2 * minute)
    expect(mergeAgainAfter(notice, 4), notice).toBeUndefined()
  }
  const untouched = 'Merge checks failed in tests this task did not change: tests/a.test.ts'
  expect([0, 1, 2, 3, 4].map(tries => mergeAgainAfter(untouched, tries))).toEqual([15 * minute, 30 * minute, 60 * minute, undefined, undefined])
  const timeout = 'Merge checks without this change: Stopped after 20 minutes (Tests)'
  expect([0, 1, 2, 3].map(tries => mergeAgainAfter(timeout, tries))).toEqual([15, 30, 60, 60].map(wait => wait * minute))
  expect(reviewExit(timeout).kind).toBe('none')
  expect(noticeLine(timeout, true, undefined, 0)).toBe(`${timeout}. The merge runs again by itself.`)
  expect(taskSummary({ status: 'Review', proof: [{ command: 'npm test', label: 'Tests', status: 'skipped', timedOut: true, note: 'Stopped after 20 minutes', at: 1 }] })).toMatchObject({ checks: 'Stopped after 20 minutes', failed: false })
  expect(mergeAgainAfter('Running merge checks', 0)).toBe(0)
  const combined = 'Running merge checks together with TASK-12 and TASK-13'
  expect(mergeAgainAfter(combined, 0)).toBe(0)
  expect(reviewExit(combined)).toMatchObject({ kind: 'none', reason: 'checks in progress' })
  expect(mergeAgainAfter('Waiting for checks on TASK-4', 1)).toBe(0)
  expect(mergeAgainAfter('Running merge checks', 4)).toBeUndefined()
  expect(mergeAgainAfter('Waiting for the project merge turn', 4)).toBe(0)
  expect(reviewExit('Waiting for the project merge turn').kind).toBe('none')
  // No notice: approved and never shipped.
  expect(mergeAgainAfter(undefined, 0)).toBe(2 * minute)
  for (const notice of ['Waiting for you: sensitive path: package.json', 'Merged by Someone', 'Merge checks keep failing in tests this task did not change: a', 'Merge stopped by the person.']) expect(mergeAgainAfter(notice, 0), notice).toBeUndefined()
  // The card says so, only for the owner's own merge.
  expect(noticeLine('Waiting for you: fetch: fatal', true, undefined, 0)).toBe('The merge runs again by itself.')
  expect(noticeLine('Waiting for you: fetch: fatal', true, undefined, 4)).toBe('GitHub or git failed for a moment. Sparky tries again by itself.')
  expect(mergeAgainTries({ approvalBy: 'person', dispatchState: 'awaiting_merge', reviewNotice: 'Waiting for you: fetch: fatal' })).toBeUndefined()
  expect(mergeAgainTries({ approvalBy: 'reviewer', dispatchState: 'awaiting_merge', reviewNotice: 'Waiting for you: fetch: fatal', mergeAgain: { tries: 2, at: 1 } })).toBe(2)
})

it.each([MERGE_BASE_MOVED_STOP, MERGE_BASE_MOVED_BLOCK])('waits 15, 30 and 60 minutes before trying the merge again after %s', notice => {
  expect([0, 1, 2, 3].map(tries => mergeAgainAfter(notice, tries))).toEqual([900_000, 1_800_000, 3_600_000, undefined])
  expect(noticeLine(notice, true, undefined, 2)).toBe('Main moved during five merge attempts. The merge runs again by itself.')
  expect(noticeLine(MERGE_BASE_MOVED_BLOCK, true, undefined, 3)).toBe('Main moved during five merge attempts. Try the merge again.')
})

it('makes pull request conflicts immediate and delays failed checks', () => {
  expect(reviewExit('Needs a manual merge on GitHub: the pull request has conflicts with the default branch').waitMs).toBe(0)
  expect(reviewExit('Waiting for you: checks: Tests').waitMs ?? REVIEW_EXIT_WAIT_MS).toBe(15 * 60_000)
  expect(reviewExit('Needs a manual merge on GitHub: changes package.json').kind).toBe('person')
})
it.each(['task', 'task branch'])('leaves a merge to the person when the %s changed during checks', changed => {
  const notice = `Waiting for you: ${changed} changed during checks`
  expect(reviewExit(notice)).toMatchObject({ kind: 'person', waitMs: 0 })
  expect(mergeAgainAfter(notice, 0)).toBeUndefined()
})
it.each([
  ['1315 changed lines, over the 1000-line limit', 'person', 'it is larger than the merge limit', 0],
  ['diff too large for sonnet', 'another reviewer', 'the diff was too large for the reviewer', 0],
  ['the reviewer did not confirm reading the whole diff (0 of 89000 characters)', 'another reviewer', 'the reviewer did not confirm it read the whole diff', 0],
  ['the change is larger than what the reviewer read (89000 of 86999 characters)', 'retry', 'the change grew after the review', 0],
  ['reviewer approval missing', 'retry', 'the review must run again before merging', REVIEW_EXIT_WAIT_MS],
  ['multipart review approval incomplete', 'retry', 'the review must run again before merging', 0],
  ['diff too large for the reviewer', 'retry', 'the review must run again to record what the reviewer read', 0],
  ['the diff has 89000 characters, over the 60000-character limit for automatic merge', 'person', 'it is larger than the merge limit', 0],
])('routes merge notice %s', (notice, kind, reason, waitMs) => {
  const exit = reviewExit(`Waiting for you: ${notice}`)
  expect(exit).toMatchObject({ kind, reason })
  expect(exit.waitMs ?? REVIEW_EXIT_WAIT_MS).toBe(waitMs)
})

it('routes the line limit before manual merge and drops the unused size rule', () => {
  expect(reviewExit('Needs a manual merge on GitHub: 1315 changed lines, over the 1000-line limit'))
    .toMatchObject({ kind: 'person', reason: 'it is larger than the merge limit', waitMs: 0 })
  expect(reviewExit('Waiting for you: size: 900 changed lines exceeds 600').reason).toBe('unknown')
  expect(reviewExit('Needs a manual merge on GitHub: the pull request has conflicts with the default branch').kind).toBe('send back')
  expect(reviewExit('Waiting for you: sensitive path: package.json')).toMatchObject({ kind: 'person', reason: 'it changes a sensitive path' })
  const manual = 'Needs a manual merge on GitHub: changes src/a.ts (a sensitive path)'
  expect(reviewExit(manual)).toMatchObject({ kind: 'person', reason: 'it changes a sensitive path' })
  expect(noticeLine(manual)).toBe('It changes a sensitive path. Look at that change and merge it yourself.')
})

it('shows the action for a diff over the automatic merge limit', () => {
  expect(noticeLine('Waiting for you: the diff has 89000 characters, over the 60000-character limit for automatic merge'))
    .toBe('It is larger than the merge limit. Raise the limit in Project settings and it merges by itself, or merge it yourself.')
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

it('treats the catch-up notices as the owner at work or as the person’s to settle', () => {
  expect(reviewExit('Bringing the latest main into it: it conflicts with main.').kind).toBe('none')
  const failed = 'Waiting for you: the latest main could not be brought in: Git could not fetch the latest main.'
  expect(reviewExit(failed).kind).toBe('person')
  expect(noticeLine(failed)).toBe('The latest main could not be brought in. Bring the latest main into it yourself, or send it back with your note.')
  const again = 'Main conflicted with it again after 3 resolutions. The person needs to look.'
  expect(reviewExit(again).kind).toBe('person')
  expect(noticeLine(again)).toBe('Main conflicted with it again after 3 resolutions. Split the change, or hold other merges in these files until it merges.')
  // The old line keeps its rule for older tasks.
  expect(reviewExit('Needs a manual merge on GitHub: the pull request has conflicts with the default branch').kind).toBe('send back')
})

it.each(['diff is larger than 64 KB.', 'diff is larger than 64 KB. Tried 3 reviewers on 2 computers; none can receive it.', 'prompt is larger than 2048 KB.'])('routes a storage notice to a reviewer on this computer: %s', notice => {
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

it('sends repeated untouched test failures back with their files and first error when main passes', () => {
  const notice = 'This change breaks tests it did not edit\n\nFailing files: tests/a.test.ts, tests/b.test.ts\nFirst error: AssertionError: expected 1 to equal 2'
  expect(reviewExit(notice)).toEqual({
    kind: 'send back', reason: 'this change breaks tests it did not edit', waitMs: 0, note: notice,
  })
  expect(mergeAgainAfter(notice, 0)).toBeUndefined()
})
