import { expect, it } from 'vitest'
import { boardStatusLine } from '../src/shared/board-status-line'
import type { TaskStatus } from '../src/shared/contract'

it.each<[TaskStatus[], string]>([
  [[], 'No tasks yet.'],
  [['Done'], 'Every task is done.'],
  [['In progress'], '1 in progress.'],
  [['Review'], '1 in review.'],
  [['Backlog'], '1 in backlog.'],
  [['Backlog', 'Review', 'Done', 'In progress', 'Review'], '1 in progress, 2 in review, 1 in backlog.'],
])('summarizes %j as %s', (statuses, expected) => {
  expect(boardStatusLine(statuses.map(status => ({ status })))).toBe(expected)
})
