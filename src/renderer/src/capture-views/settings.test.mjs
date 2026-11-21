import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each([
  ['settings', '[data-shot-ready] button[aria-label="Global theme"]'],
  ['themes', '[data-shot-ready]'],
  ['voice', '.speech-models'],
  ['account', '#profile-name'],
  ['settings-computer', '.computer-load-card[data-measured="true"]'],
  ['settings-computer-held', '.computer-pressure-notice'],
  ['settings-models', '.models li'],
  ['settings-voice', '.speech-models'],
  ['settings-profile', '#profile-name'],
])('waits for the %s fixture', async (view, selector) => {
  const result = await runShot({ view, chat: 'closed' })
  expect(result.query.shot).toBe(view)
  expect(result.scripts).toHaveLength(1)
  expect(result.scripts[0]).toContain(JSON.stringify(selector).slice(1, -1))
  expect(result.exitCode).toBe(0)
})
