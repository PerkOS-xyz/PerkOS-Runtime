import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each([undefined, 'full', 'compact'])('passes board density %s and team options', async density => {
  const result = await runShot({ view: 'board', density, chat: 'closed', team: 'minimized' })
  expect(result.query).toEqual({ shot: 'board', chat: 'closed', team: 'minimized', ...(density ? { density } : {}) })
  expect(result.exitCode).toBe(0)
})

it('waits for checkout progress in the Folders rail', async () => {
  const result = await runShot({ view: 'board-folder-setup', chat: 'closed' })
  expect(result.query).toMatchObject({ shot: 'board', folderSetup: 'true' })
  expect(result.scripts[0]).toContain('.rail-folder-setup progress')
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

const pillPulse = { name: 'tool-pulse', target: 'i', pseudoElement: '', properties: ['opacity'] }
const cardPulse = { name: 'card-working', target: 'board-card', pseudoElement: '::after', properties: ['opacity'] }
const running = (...animations) => ({ foreground: true, animations })
const activeBoard = { view: 'board', density: 'full', chat: 'open' }

it('captures offscreen without the measuring tools', async () => {
  const result = await runShot({ view: 'board', chat: 'closed' })
  expect(result.window).toMatchObject({ show: false, webPreferences: { offscreen: true } })
  expect(result.devtools).toEqual({ attached: 0, commands: [] })
  expect(result.cpuReads).toBe(0)
  expect(result.captured).toBe(1)
})

it.each([false, true])('measures the CPU of the board with running cards (offscreen: %s)', async offscreen => {
  const result = await runShot({ ...activeBoard, measure: { offscreen, page: [true, running(pillPulse, cardPulse), running(pillPulse, cardPulse)] } })
  expect(result.window).toMatchObject({ show: !offscreen, webPreferences: { offscreen, backgroundThrottling: false } })
  expect(result.query).toEqual({ shot: 'board', chat: 'open', team: 'closed', density: 'full', active: 'true' })
  expect(result.focused).toBe(offscreen ? 0 : 1)
  expect(result.devtools).toEqual({ attached: 1, commands: [
    ['Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] }],
    ...(offscreen ? [['Emulation.setFocusEmulationEnabled', { enabled: true }]] : []),
  ] })
  expect(result.scripts).toHaveLength(4)
  expect(result.scripts[1]).toContain("[['working', 4], ['reviewing', 2], ['merging', 1]]")
  expect(result.scripts[2]).toContain('document.getAnimations()')
  expect(result.waits).toEqual([10_000])
  expect(result.cpuReads).toBe(2)
  expect(result.logs).toContainEqual(['CPU over 10.00s: renderer 85.00% of one core, GPU 5.00% of one core'])
  expect(result.logs).toContainEqual(['Running animations:', '["tool-pulse","card-working"]'])
  expect(result.logs).toContainEqual(['Animation targets and properties:', JSON.stringify([pillPulse, cardPulse])])
  expect(result.writes).toEqual([])
  expect(result.captured).toBe(0)
  expect(result.error).toBeUndefined()
  expect(result.exits).toEqual([0])
})

it('measures the maximized board with running cards too', async () => {
  const result = await runShot({ view: 'board-maximized', measure: { page: [true, running(pillPulse), running(pillPulse)] } })
  expect(result.query).toEqual({ shot: 'board', chat: 'open', team: 'closed', maximized: 'true', active: 'true' })
  expect(result.exits).toEqual([0])
})

it('measures a view that has no running fixture of its own', async () => {
  const result = await runShot({ view: 'desk-sparky', width: 1440, height: 960, measure: { page: [undefined, running(), running()] } })
  expect(result.query).toEqual({ shot: 'desk-sparky', chat: 'open', team: 'closed' })
  expect(result.scripts).toHaveLength(4)
  expect(result.scripts[1]).toContain('Project desk did not render')
  expect(result.logs).toContainEqual(['Running animations:', '[]'])
  expect(result.exits).toEqual([0])
})

it('pauses one animation before measuring', async () => {
  const result = await runShot({ ...activeBoard, measure: { pause: 'card-working', page: [true, 4, running(pillPulse), running(pillPulse)] } })
  expect(result.scripts[2]).toContain('animation.animationName === "card-working"')
  expect(result.scripts[3]).toContain('document.getAnimations()')
  expect(result.logs).toContainEqual(['Paused 4 instance(s) of card-working'])
  expect(result.logs).toContainEqual(['CPU over 10.00s: renderer 85.00% of one core, GPU 5.00% of one core'])
  expect(result.logs).toContainEqual(['Running animations:', '["tool-pulse"]'])
  expect(result.exits).toEqual([0])
})

it('refuses to measure when the animation to pause is not running', async () => {
  const result = await runShot({ ...activeBoard, measure: { pause: 'card-working', page: [true, 0] } })
  expect(result.error).toBe('Capture check: Error: No running animation named card-working')
  expect(result.waits).toEqual([])
  expect(result.exits).toEqual([1])
})

it('refuses to measure a board without its running cards', async () => {
  const result = await runShot({ ...activeBoard, measure: { page: [false] } })
  expect(result.error).toBe('Capture check: Error: CPU measurement requires the full board fixture with four working, two reviewing and one merging card.')
  expect(result.scripts).toHaveLength(2)
  expect(result.waits).toEqual([])
  expect(result.exits).toEqual([1])
})

it.each([
  ['before', [running()], 0],
  ['after', [running(pillPulse, cardPulse), running()], 1],
])('refuses a board with no running animations %s the wait', async (_when, animations, waits) => {
  const result = await runShot({ ...activeBoard, measure: { page: [true, ...animations] } })
  expect(result.error).toBe('Capture check: Error: Running animations: []; the active board must animate during CPU measurement. Check the shot document focus and motion settings.')
  expect(result.waits).toHaveLength(waits)
  expect(result.logs.flat().join('\n')).not.toContain('CPU over')
  expect(result.exits).toEqual([1])
})

it('refuses to measure a page that is hidden or out of focus', async () => {
  const result = await runShot({ ...activeBoard, measure: { page: [true, { foreground: false, animations: [pillPulse] }] } })
  expect(result.error).toBe('Capture check: Error: The shot document must be visible and focused for CPU measurement.')
  expect(result.waits).toEqual([])
  expect(result.exits).toEqual([1])
})
