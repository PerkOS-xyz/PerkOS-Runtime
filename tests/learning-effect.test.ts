import { expect, it } from 'vitest'
import { learningEffect } from '../src/shared/learning-effect'

const WEEK = 7 * 24 * 60 * 60 * 1000
const note = { text: 'Record test results.', at: 2 * WEEK }
const done = (at: number, reviewRounds?: number) => ({ status: 'Done' as const, updatedAt: at, reviewRounds })

it('counts finished tasks and send-backs once per task on either side of a note', () => {
  const { at } = note
  const tasks = [
    done(at - WEEK - 1, 1),
    { ...done(at + WEEK + 1, 2), statusAt: at - WEEK, sendBackNotes: ['Run the checks.'] },
    done(at - 4), done(at - 3), done(at - 2), done(at - 1),
    done(at, 1),
    done(at + 1, 3), done(at + 2), done(at + 3),
    { ...done(at + 4), reviews: [{ state: 'sent back' as const }] },
    done(at + WEEK),
    done(at + WEEK + 1, 1),
    { ...done(at + 1, 1), status: 'Review' as const },
  ]
  expect(learningEffect([note], tasks, at + 2 * WEEK)).toEqual([{
    ...note, before: { finished: 5, sentBack: 1 }, after: { finished: 5, sentBack: 2 }, enough: true,
  }])
})

it('requires five tasks on each side and excludes future completions', () => {
  const { at } = note
  const tasks = [...Array.from({ length: 5 }, () => done(at - 1)), done(at + 1), done(at + 2, 1)]
  expect(learningEffect([note], tasks, at + 1)).toEqual([{
    ...note, before: { finished: 5, sentBack: 0 }, after: { finished: 1, sentBack: 0 }, enough: false,
  }])
})

it('has no after window for a note written now', () => {
  expect(learningEffect([note], [done(note.at - 1, 1), done(note.at), done(note.at + 1)], note.at)).toEqual([{
    ...note, before: { finished: 1, sentBack: 1 }, after: { finished: 0, sentBack: 0 }, enough: false,
  }])
})
