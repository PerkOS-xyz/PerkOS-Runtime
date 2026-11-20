import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each([
  ['settings', '[data-shot-ready]'],
  ['themes', '[data-shot-ready]'],
  ['voice', '.speech-models'],
  ['account', '#computer-name'],
  ['settings-models', '.models li'],
  ['settings-voice', '.speech-models'],
  ['settings-profile', '#computer-name'],
])('waits for the %s fixture', async (view, selector) => {
  const result = await runShot({ view, chat: 'closed' })
  expect(result.query.shot).toBe(view)
  expect(result.scripts).toHaveLength(1)
  expect(result.scripts[0]).toContain(selector)
  expect(result.exitCode).toBe(0)
})
