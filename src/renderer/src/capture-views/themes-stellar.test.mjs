import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it('selects Stellar between frames and checks its notices', async () => {
  let frame = 0
  const result = await runShot({
    view: 'themes-stellar', chat: 'closed', width: 1440, height: 1050,
    captureBitmap: () => Buffer.from([frame++, 0, 0, 255]),
  })
  expect(result.query).toEqual({ shot: 'themes', chat: 'closed', team: 'closed' })
  expect(result.scripts).toHaveLength(4)
  expect(result.scripts[1]).toContain('[aria-label="Stellar theme"]')
  expect(result.scripts[1]).toContain("card.querySelector('img').decode()")
  expect(result.scripts[1]).toContain('scrollIntoView')
  expect(result.scripts[2]).toContain('window.perkosTheme.choose("stellar")')
  expect(result.scripts[3]).toContain('.theme-notices')
  expect(result.captured).toBe(2)
  expect(result.exitCode).toBe(0)
})

it('fails the Stellar settings capture check when both frames have identical pixels', async () => {
  const result = await runShot({ view: 'themes-stellar', captureBitmap: () => Buffer.from([0, 0, 0, 255]) })
  expect(result.captured).toBe(2)
  expect(result.error).toBe('Capture check: Error: Theme "stellar" matches the unthemed capture for view "themes-stellar"')
  expect(result.exitCode).toBe(1)
  expect(result.writes).toEqual([])
})
