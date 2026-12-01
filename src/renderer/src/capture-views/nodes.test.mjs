import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it('captures the Nodes list directly', async () => {
  const result = await runShot({ view: 'nodes' })
  expect(result.query.shot).toBe('nodes')
  expect(result.scripts).toHaveLength(1)
  expect(result.captured).toBe(1)
  expect(result.exitCode).toBe(0)
})

it('waits for the disk cleanup status before capturing Nodes', async () => {
  const result = await runShot({ view: 'nodes-disk-use' })
  expect(result.query).toMatchObject({ shot: 'nodes', diskUse: 'true' })
  expect(result.scripts[0]).toContain('.computer-disk')
  expect(result.exitCode).toBe(0)
})

it('submits the join form and waits for the check number before capture', async () => {
  const result = await runShot({ view: 'node-link-waiting' })
  expect(result.query).toMatchObject({ shot: 'nodes', linkWaiting: 'true' })
  expect(result.scripts[1]).toContain('form.requestSubmit()')
  expect(result.scripts[1]).toContain('.link-waiting')
  expect(result.painted).toBe(true)
  expect(result.exitCode).toBe(0)
})

it('captures the update report after clicking Update all computers', async () => {
  const result = await runShot({ view: 'nodes-update-all' })
  expect(result.query.shot).toBe('nodes')
  expect(result.scripts[1]).toContain('Update all computers')
  expect(result.scripts[1]).toContain('Unsupported on this version')
  expect(result.painted).toBe(true)
  expect(result.exitCode).toBe(0)
})

it.each([
  { chat: 'open', width: 1440 },
  { chat: 'closed', width: 2000 },
])('paints the Nodes map after checking it is centered with the panel $chat', async ({ chat, width }) => {
  const result = await runShot({ view: 'nodes-map', chat, width, height: 960 })
  expect(result.query.shot).toBe('nodes-map')
  expect(result.scripts).toHaveLength(3)
  expect(result.scripts[1]).toContain('Cannot run commands')
  expect(result.scripts[1]).toContain('Math.abs(left - expectedGap)')
  expect(result.scripts[1]).toContain(`const panelOpen = ${chat !== 'closed'}`)
  expect(result.scripts[1]).toContain(`innerWidth !== ${width}`)
  expect(result.scripts[1]).toContain('of [4, 1, 3, 4]')
  expect(result.painted).toBe(true)
  expect(result.captured).toBe(0)
  expect(result.exitCode).toBe(0)
})
