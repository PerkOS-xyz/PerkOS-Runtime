import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it('captures logs when its fixture is ready', async () => {
  const result = await runShot({ view: 'logs' })
  expect(result.query.shot).toBe('logs')
  expect(result.scripts).toHaveLength(1)
  expect(result.scripts[0]).toContain('[data-shot-ready]')
  expect(result.exitCode).toBe(0)
})
