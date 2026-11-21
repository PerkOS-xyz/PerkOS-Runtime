import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each([
  { shot: 'home', chat: 'open' },
  { shot: 'board', chat: 'closed', density: 'full' },
  { shot: 'themes' },
])('applies Retro Pop to the $shot capture before painting', async ({ shot, ...options }) => {
  const result = await runShot({ view: shot + '-retro-pop', ...options })
  expect(result.query).toEqual({ shot, chat: 'open', team: 'closed', ...options })
  expect(result.scripts).toHaveLength(3)
  expect(result.scripts[0]).toContain('[data-shot-ready]')
  expect(result.scripts[1]).toContain('window.perkosTheme.setUseProjectThemes(false)')
  expect(result.scripts[1]).toContain('window.perkosTheme.choose("retro-pop")')
  expect(result.scripts[1]).toContain('document.documentElement.dataset.theme !== "retro-pop"')
  expect(result.scripts[2]).toContain('requestAnimationFrame(() => requestAnimationFrame(resolve))')
  expect(result.painted).toBe(true)
  expect(result.captured).toBe(0)
  expect(result.exitCode).toBe(0)
})
