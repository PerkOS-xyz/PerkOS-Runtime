import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each(['closed', 'open'])('captures the Cycle dropdown %s', async state => {
  const result = await runShot({ view: `board-cycle-${state}`, density: 'full', chat: 'closed' })
  expect(result.query).toEqual({ shot: 'board', chat: 'closed', team: 'closed', density: 'full', cycles: 'true' })
  expect(result.scripts).toHaveLength(2)
  expect(result.scripts[1]).toContain(`const open = ${state === 'open'}`)
  expect(result.captured).toBe(1)
  expect(result.exitCode).toBe(0)
})
