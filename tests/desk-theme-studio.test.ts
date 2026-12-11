import { expect, it } from 'vitest'
import descriptor from '../docs/desks/theme-studio.json'
import snapshot from '../src/main/plugins/desks/public-snapshot.json'
import { firstTaskSeat } from '../src/shared/desk-wizard'
import { readDesk } from '../src/shared/desks'

it('ships the documented Theme Studio desk with its seats and wizard steps', () => {
  const bundled = snapshot.desks.find(desk => desk.id === 'theme-studio')
  const desk = readDesk(bundled)

  expect(bundled).toEqual(descriptor)
  expect(desk).toEqual(descriptor)
  expect(desk.seats.map(({ id, role, optional }) => [id, role, optional === true])).toEqual([
    ['designer', 'builder', false],
    ['reviewer', 'reviewer', false],
    ['second-designer', 'builder', true],
  ])
  expect(desk.steps.map(({ id, questions }) => [id, questions.map(question => question.id)])).toEqual([
    ['project', ['folder', 'name']],
    ['brief', ['goal']],
    ['team', ['choose-designer', 'choose-reviewer', 'choose-second-designer', 'review']],
  ])
})

it('reserves the first Theme Studio task for its required designer', () => {
  const desk = readDesk(descriptor)
  const designer = firstTaskSeat(desk)
  expect(designer).toMatchObject({ id: 'designer', role: 'builder' })
  expect(designer).toBeDefined()
  expect(firstTaskSeat({ ...desk, seats: desk.seats.filter(seat => seat !== designer) })).toBeUndefined()
  for (const modified of [{ optional: true }, { role: 'reviewer' }]) {
    expect(firstTaskSeat({ ...desk, seats: desk.seats.map(seat => seat === designer ? { ...seat, ...modified } : seat) })).toBeUndefined()
  }
})
