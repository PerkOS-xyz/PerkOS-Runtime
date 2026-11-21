import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each(['open', 'closed'])('checks the editor with chat %s', async chat => {
  const result = await runShot({ view: 'editor', chat, width: 1440, height: 960 })
  expect(result.query).toEqual({ shot: 'editor', chat, team: 'closed' })
  expect(result.scripts).toHaveLength(chat === 'open' ? 3 : 2)
  expect(result.scripts[0]).toContain('.cm-scroller')
  expect(result.scripts[1]).toContain('Long files must overflow inside the code editor')
  if (chat === 'open') expect(result.scripts[2]).toContain('getBoundingClientRect')
  expect(result.exitCode).toBe(0)
})
