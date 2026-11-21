import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each([
  ['usage', '.usage-days'],
  ['health', '.health-computers'],
  ['logs', '.logs-table'],
])('captures the %s activity tab when ready', async (view, selector) => {
  const result = await runShot({ view })
  expect(result.query.shot).toBe(view)
  expect(result.scripts).toHaveLength(1)
  expect(result.scripts[0]).toContain('[data-shot-ready] ' + selector)
  expect(result.exitCode).toBe(0)
})
