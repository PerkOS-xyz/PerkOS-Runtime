import { expect, it } from 'vitest'
import descriptor from '../docs/desks/theme-studio.json'
import snapshot from '../src/main/plugins/desks/public-snapshot.json'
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
