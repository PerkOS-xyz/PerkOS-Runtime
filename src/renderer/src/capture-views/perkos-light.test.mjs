import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it('applies PerkOS Light to the project board before writing the changed frame', async () => {
  let frame = 0
  const result = await runShot({
    view: 'board-perkos-light', chat: 'closed', density: 'full',
    captureBitmap: () => Buffer.from([frame++, 0, 0, 255]),
  })
  expect(result.query).toEqual({ shot: 'board', chat: 'closed', team: 'closed', density: 'full' })
  expect(result.scripts[1]).toContain('window.perkosTheme.choose("perkos-light")')
  expect(result.scripts[1]).toContain('document.documentElement.dataset.theme !== "perkos-light"')
  expect(result.captured).toBe(2)
  expect(result.writes).toHaveLength(1)
  expect(result.exitCode).toBe(0)
})
