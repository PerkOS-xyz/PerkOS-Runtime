import { expect, it } from 'vitest'
import { sparkyHeadline } from '../src/shared/sparky-headline'

it('shows a short answer whole', () => {
  expect(sparkyHeadline(' Hello back. Would you like to start a project? ')).toEqual({ line: 'Hello back. Would you like to start a project?', more: false })
  expect(sparkyHeadline('Two tasks wait.\nOpen the first?')).toEqual({ line: 'Two tasks wait.\nOpen the first?', more: false })
})

it('shows the opening of a long answer and says there is more', () => {
  const steps = 'I can\'t create tasks from a conversation, but you can add it in a minute:\n\n1. Press the button on Home.\n2. Press + Task.\n3. Name it.'
  expect(sparkyHeadline(steps)).toEqual({ line: 'I can\'t create tasks from a conversation, but you can add it in a minute:', more: true })
  const long = `PerkOS Runtime v0.0.539 is out. ${'It brings many changes to the board. '.repeat(8)}`
  expect(sparkyHeadline(long).line).toBe(`PerkOS Runtime v0.0.539 is out. ${'It brings many changes to the board. '.repeat(4)}`.trim())
  expect(sparkyHeadline(long).more).toBe(true)
})

it('cuts a first sentence that is itself too long at a word, with an ellipsis', () => {
  const { line, more } = sparkyHeadline('word '.repeat(80))
  expect(line.length).toBeLessThanOrEqual(181)
  expect(line.endsWith('word…')).toBe(true)
  expect(more).toBe(true)
})
