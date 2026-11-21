import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it('opens the pairing panel before capture', async () => {
  const result = await runShot({ view: 'devices' })
  expect(result.query.shot).toBe('devices')
  expect(result.scripts).toHaveLength(2)
  expect(result.scripts[1]).toContain('.devices-mcp')
  expect(result.exitCode).toBe(0)
})
