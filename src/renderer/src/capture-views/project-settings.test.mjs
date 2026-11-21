import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each(['project-settings', 'project-settings-bottom', 'project-settings-limits', 'project-settings-routing'])('paints %s after opening settings', async view => {
  const result = await runShot({ view, chat: 'closed' })
  expect(result.query.shot).toBe('board')
  expect(result.scripts).toHaveLength(3)
  expect(result.scripts[1]).toContain('main[aria-label="Project settings"]')
  expect(result.painted).toBe(true)
  expect(result.captured).toBe(0)
  expect(result.exitCode).toBe(0)
})
