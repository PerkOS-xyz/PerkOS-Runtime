import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each(['waiting', 'current'])('waits for the update status when it is %s', async state => {
  const view = 'settings-updates-' + state
  const result = await runShot({ view, chat: 'closed', height: 1000 })
  expect(result.query.shot).toBe(view)
  expect(result.scripts).toHaveLength(1)
  expect(result.scripts[0]).toContain('.settings-update-status')
  expect(result.exitCode).toBe(0)
})
