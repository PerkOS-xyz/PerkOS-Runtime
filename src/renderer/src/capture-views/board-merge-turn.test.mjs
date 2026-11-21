import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each(['full', 'compact'])('opens the board with a stopped merge, density %s', async density => {
  const result = await runShot({ view: 'board-merge-overrun', density, chat: 'closed' })
  expect(result.query).toEqual({ shot: 'board', chat: 'closed', team: 'closed', density, mergeOverrun: 'true' })
  expect(result.captured).toBe(1)
  expect(result.exitCode).toBe(0)
})

it.each(['full', 'compact'])('opens the board with a merge waiting for its turn, density %s', async density => {
  const result = await runShot({ view: 'board-merge-turn', density, chat: 'closed' })
  expect(result.query).toEqual({ shot: 'board', chat: 'closed', team: 'closed', density, mergeTurn: 'true' })
  expect(result.scripts).toHaveLength(1)
  expect(result.captured).toBe(1)
  expect(result.exitCode).toBe(0)
})
