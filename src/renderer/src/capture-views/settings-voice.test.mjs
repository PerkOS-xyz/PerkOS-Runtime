import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each([
  ['settings-voice-listening', '.voice-listening meter'],
  ['settings-voice-silent', '.voice-silence'],
])('waits for the %s fixture', async (view, selector) => {
  const result = await runShot({ view, chat: 'closed', width: 1440, height: 960 })
  expect(result.query.shot).toBe(view)
  expect(result.scripts).toHaveLength(1)
  expect(result.scripts[0]).toContain(selector)
  expect(result.exitCode).toBe(0)
})
