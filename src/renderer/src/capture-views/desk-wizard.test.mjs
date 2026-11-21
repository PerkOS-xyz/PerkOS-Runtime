import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it('captures desk-wizard when its fixture is ready', async () => {
  const result = await runShot({ view: 'desk-wizard' })
  expect(result.query.shot).toBe('desk-wizard')
  expect(result.scripts).toHaveLength(1)
  expect(result.scripts[0]).toContain('.desk-theme .theme-preview')
  expect(result.exitCode).toBe(0)
})
