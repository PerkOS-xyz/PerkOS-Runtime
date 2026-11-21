import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

const views = [
  { shot: 'home', chat: 'open' },
  { shot: 'board', chat: 'closed', density: 'full' },
  { shot: 'themes' },
]

it.each(views)('applies Retro Pop to the $shot capture between frames', async ({ shot, ...options }) => {
  let frame = 0
  const result = await runShot({
    view: shot + '-retro-pop', ...options,
    captureBitmap: () => Buffer.from([frame++, 0, 0, 255]),
  })
  expect(result.query).toEqual({ shot, chat: 'open', team: 'closed', ...options })
  expect(result.scripts).toHaveLength(2)
  expect(result.scripts[0]).toContain('[data-shot-ready]')
  expect(result.scripts[1]).toContain('window.perkosTheme.choose("retro-pop")')
  expect(result.scripts[1]).toContain('document.documentElement.dataset.theme !== "retro-pop"')
  expect(result.scripts[1]).toContain('requestAnimationFrame(() => requestAnimationFrame(resolve))')
  expect(result.captured).toBe(2)
  expect(result.exitCode).toBe(0)
})

it.each(views)('fails the $shot capture check when both frames have identical pixels', async ({ shot, ...options }) => {
  const view = shot + '-retro-pop'
  const result = await runShot({ view, ...options, captureBitmap: () => Buffer.from([0, 0, 0, 255]) })
  expect(result.captured).toBe(2)
  expect(result.error).toBe(`Capture check: Error: Theme "retro-pop" matches the unthemed capture for view "${view}"`)
  expect(result.exitCode).toBe(1)
  expect(result.writes).toEqual([])
})
