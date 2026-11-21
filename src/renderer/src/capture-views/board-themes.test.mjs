// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

beforeEach(async () => {
  vi.resetModules()
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }))
  await import('../../public/theme-start.js')
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete window.perkosTheme
  const root = document.documentElement
  root.removeAttribute('style')
  delete root.dataset.theme
  delete root.dataset.themeScheme
})

it.each(['ethereum', 'base', 'solana', 'robinhood-chain', 'stellar', 'stacks'])('captures the %s board with different colors from the unthemed board', async theme => {
  const frames = []
  const result = await runShot({
    view: 'board-' + theme, density: 'full', chat: 'closed',
    applyProjectTheme: script => window.eval(script),
    // JSDOM has no compositor. Sample the real theme engine's board color token
    // at each capture call in place of the bitmap Electron supplies.
    captureBitmap: () => {
      const frame = Buffer.from(document.documentElement.style.getPropertyValue('--ember-rgb'))
      frames.push(frame)
      return frame
    },
  })
  expect(result.query).toEqual({ shot: 'board', chat: 'closed', team: 'closed', density: 'full' })
  expect(result.captured).toBe(2)
  expect(frames[0]).toEqual(Buffer.alloc(0))
  expect(frames[1].length).toBeGreaterThan(0)
  expect(frames[1]).not.toEqual(frames[0])
  expect(document.documentElement.dataset.theme).toBe(theme)
  expect(window.perkosTheme.getPreference()).toBe('perkos')
  expect(result.error).toBeUndefined()
  expect(result.exitCode).toBe(0)
})

it('fails the capture check when both frames have identical pixels', async () => {
  const result = await runShot({
    view: 'board-ethereum', chat: 'closed',
    applyProjectTheme: script => window.eval(script),
    captureBitmap: () => Buffer.from([0, 0, 0, 255]),
  })
  expect(result.captured).toBe(2)
  expect(result.error).toBe('Capture check: Error: Theme "ethereum" matches the unthemed capture for view "board-ethereum"')
  expect(result.exitCode).toBe(1)
  expect(result.writes).toEqual([])
})
