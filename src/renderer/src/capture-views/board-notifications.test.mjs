import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each(['closed', 'open'])('captures the notifications panel %s', async state => {
  const result = await runShot({ view: `board-notifications-${state}` })
  expect(result.query).toEqual({ shot: 'board', chat: 'open', team: 'closed', notifications: 'true' })
  expect(result.scripts).toHaveLength(2)
  expect(result.scripts[0]).toContain('37 items need you')
  expect(result.scripts[1]).toContain(`if (${state === 'open'}) button.click()`)
  expect(result.captured).toBe(1)
  expect(result.exitCode).toBe(0)
})
