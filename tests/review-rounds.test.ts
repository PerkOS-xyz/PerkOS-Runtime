import { expect, it } from 'vitest'
import { countsAsRound } from '../src/shared/review-rounds'
import type { TaskProof } from '../src/shared/contract'

const tests: TaskProof = { label: 'Tests', status: 'failed', at: 1, ownFailedFiles: [], untouchedFailedFiles: ['tests/old.test.ts'] }
it.each([undefined, [], ['other'], ['defect', 'untouched-tests']].map(reasons => ({ reasons })))('counts substantive or unspecified reasons $reasons', ({ reasons }) => {
  expect(countsAsRound({ state: 'sent back', reasons }, [tests])).toBe(true)
})
it.each([['commit-pr'], ['untouched-tests'], ['commit-pr', 'untouched-tests']].map(reasons => ({ reasons })))('excludes supported reasons $reasons', ({ reasons }) => {
  expect(countsAsRound({ state: 'sent back', reasons }, [tests])).toBe(false)
})
it('requires complete untouched-only proof', () => {
  const review = { state: 'sent back' as const, reasons: ['untouched-tests'] }
  for (const proof of [[], [{ ...tests, ownFailedFiles: ['tests/own.test.ts'] }], [{ ...tests, ownFailedFiles: undefined }], [{ ...tests, untouchedFailedFiles: [] }], [tests, { label: 'Typecheck', status: 'failed' as const, at: 1 }]]) {
    expect(countsAsRound(review, proof)).toBe(true)
  }
})
