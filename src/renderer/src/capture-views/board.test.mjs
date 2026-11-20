import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each([undefined, 'full', 'compact'])('passes board density %s and team options', async density => {
  const result = await runShot({ view: 'board', density, chat: 'closed', team: 'minimized' })
  expect(result.query).toEqual({ shot: 'board', chat: 'closed', team: 'minimized', ...(density ? { density } : {}) })
  expect(result.exitCode).toBe(0)
})

it('writes the board chat layout proof', async () => {
  const result = await runShot({ view: 'board' })
  expect(result.scripts[1]).toContain('Only transcript may scroll')
  expect(result.writes.map(([path]) => path)).toEqual(['fixture.png.layout.json', 'fixture.png'])
  expect(result.exitCode).toBe(0)
})

it('opens the maximized board', async () => {
  const result = await runShot({ view: 'board-maximized', density: 'compact' })
  expect(result.query).toEqual({ shot: 'board', chat: 'open', team: 'closed', density: 'compact', maximized: 'true' })
  expect(result.scripts).toHaveLength(1)
  expect(result.exitCode).toBe(0)
})

it.each(['desk-sparky', 'knowledge'])('checks the desk layout for %s', async view => {
  const result = await runShot({ view, width: 1440, height: 960 })
  expect(result.query.shot).toBe(view)
  expect(result.scripts).toHaveLength(2)
  expect(result.scripts[1]).toContain('getBoundingClientRect')
  if (view === 'knowledge') expect(result.scripts[0]).toContain('.brain canvas')
  expect(result.exitCode).toBe(0)
})

it('refuses to capture the desk with a stale Files panel', async () => {
  const result = await runShot({ view: 'desk-sparky', width: 1440, height: 900, staleFiles: true })
  expect(result.error).toBe('Capture check: Error: desk-sparky at 1440x900: Files must appear only on Editor')
  expect(result.captured).toBe(0)
  expect(result.exitCode).toBe(1)
})

it.each([
  ['desk-project-chat', '[data-shot-ready]'],
  ['sparky-task-stop', '.sparky-proposal-buttons'],
  ['sparky-workload', '.sparky-workload'],
  ['sparky-workload-light', '.sparky-workload'],
])('waits for the %s desk fixture', async (view, selector) => {
  const result = await runShot({ view, chat: 'open' })
  expect(result.query.shot).toBe(view)
  expect(result.scripts).toHaveLength(1)
  expect(result.scripts[0]).toContain(selector)
  expect(result.exitCode).toBe(0)
})
