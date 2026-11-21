import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each(['board', 'home'])('waits for the idle builders notice on %s', async place => {
  const result = await runShot({ view: place + '-idle-builders', chat: 'closed' })
  expect(result.query).toEqual({ shot: place, chat: 'closed', team: 'closed', idleBuilders: 'true' })
  expect(result.scripts).toHaveLength(1)
  expect(result.scripts[0]).toContain('.builder-idle-notice')
  expect(result.captured).toBe(1)
  expect(result.exitCode).toBe(0)
})
