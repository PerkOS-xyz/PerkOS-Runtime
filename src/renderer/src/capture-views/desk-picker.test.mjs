import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it('waits for the desk picker status before capturing', async () => {
  const result = await runShot({ view: 'desk-picker' })
  expect(result.query.shot).toBe('desk-picker')
  expect(result.scripts).toHaveLength(1)
  expect(result.scripts[0]).toContain(JSON.stringify('.desk-picker [role="status"]'))
  expect(result.captured).toBe(1)
  expect(result.exitCode).toBe(0)
})
