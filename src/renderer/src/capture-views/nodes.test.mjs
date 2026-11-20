import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it('captures the Nodes list directly', async () => {
  const result = await runShot({ view: 'nodes' })
  expect(result.query.shot).toBe('nodes')
  expect(result.scripts).toHaveLength(1)
  expect(result.captured).toBe(1)
  expect(result.exitCode).toBe(0)
})

it('paints the Nodes map after revealing the builder status', async () => {
  const result = await runShot({ view: 'nodes-map' })
  expect(result.query.shot).toBe('nodes-map')
  expect(result.scripts).toHaveLength(3)
  expect(result.scripts[1]).toContain('Cannot run commands')
  expect(result.painted).toBe(true)
  expect(result.captured).toBe(0)
  expect(result.exitCode).toBe(0)
})
