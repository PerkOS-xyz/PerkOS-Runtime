import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each(['home', 'project'])('waits for the %s recovery notice', async place => {
  const view = place + '-sparky-recovery'
  const result = await runShot({ view, chat: 'open' })
  expect(result.query).toEqual({ shot: view, chat: 'open', team: 'closed' })
  expect(result.scripts).toHaveLength(1)
  expect(result.scripts[0]).toContain('.sparky-waiting')
  expect(result.exitCode).toBe(0)
})

it('waits for the Continue action in the timeout view', async () => {
  const result = await runShot({ view: 'home-sparky-timeout', chat: 'open' })
  expect(result.query).toEqual({ shot: 'home-sparky-timeout', chat: 'open', team: 'closed' })
  expect(result.scripts[0]).toContain('.msg.assistant .link-button')
  expect(result.exitCode).toBe(0)
})
