import { expect, it } from 'vitest'
import { partSizeLine } from '../src/shared/size-limits'

it.each([
  [1000, 200000, '1,000', '200,000'],
  [600, 60000, '600', '60,000'],
] as const)('formats the task size limits (%s, %s)', (lines, chars, formattedLines, formattedChars) => {
  expect(partSizeLine(lines, chars)).toBe(`Each task must fit in ${formattedLines} changed lines and ${formattedChars} characters of diff, tests included. If a piece of work is larger, make it two or more tasks with an order between them.`)
})

it('omits the sentence when the line limit is zero', () => {
  expect(partSizeLine(0, 200000)).toBe('')
})
