import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it('selects the Stellar tile and checks its notices before painting', async () => {
  const result = await runShot({ view: 'themes-stellar', chat: 'closed', width: 1440, height: 1050 })
  expect(result.query).toEqual({ shot: 'themes', chat: 'closed', team: 'closed' })
  expect(result.scripts).toHaveLength(3)
  expect(result.scripts[1]).toContain('[aria-label="Stellar theme"]')
  expect(result.scripts[1]).toContain('card.click()')
  expect(result.scripts[1]).toContain("card.querySelector('img').decode()")
  expect(result.scripts[1]).toContain('.theme-notices')
  expect(result.scripts[2]).toContain('requestAnimationFrame(() => requestAnimationFrame(resolve))')
  expect(result.painted).toBe(true)
  expect(result.captured).toBe(0)
  expect(result.exitCode).toBe(0)
})
