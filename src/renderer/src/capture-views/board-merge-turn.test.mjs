import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each([
  ['board-merge-turn', 'mergeTurn', 'full'],
  ['board-merge-turn', 'mergeTurn', 'compact'],
  ['board-merge-overrun', 'mergeOverrun', 'full'],
  ['board-merge-overrun', 'mergeOverrun', 'compact'],
  ['board-merge-sensitive', 'mergeSensitive', 'full'],
  ['board-merge-send-back', 'mergeSendBack', 'full'],
  ['board-merge-send-back', 'mergeSendBack', 'compact'],
])('opens %s with %s and density %s', async (view, flag, density) => {
  const result = await runShot({ view, density, chat: 'closed' })
  expect(result.query).toEqual({ shot: 'board', chat: 'closed', team: 'closed', density, [flag]: 'true' })
  expect(result.scripts).toHaveLength(1)
  expect(result.captured).toBe(1)
  expect(result.exitCode).toBe(0)
})
