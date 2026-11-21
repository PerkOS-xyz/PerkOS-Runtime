import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it('searches the Sparky chat for a task code', async () => {
  const result = await runShot({ view: 'sparky-search', chat: 'open' })
  expect(result.query.shot).toBe('sparky-search')
  expect(result.scripts).toHaveLength(2)
  expect(result.scripts[0]).toContain('.sparky-conversation .msg.user')
  expect(result.scripts[1]).toContain('TASK-384')
  expect(result.exitCode).toBe(0)
})

it.each([[1440, 900], [520, 760]])('waits for the pinned proposal at %i x %i', async (width, height) => {
  const result = await runShot({ view: 'sparky-pinned-proposal', chat: 'open', width, height })
  expect(result.query.shot).toBe('sparky-pinned-proposal')
  expect(result.scripts).toHaveLength(1)
  expect(result.scripts[0]).toContain('.sparky-pinned-proposal .sparky-proposal-buttons')
  expect(result.exitCode).toBe(0)
})

it.each(['dark', 'light'])('waits for a reply in the %s Sparky chat', async scheme => {
  const result = await runShot({ view: 'sparky-chat-' + scheme })
  expect(result.query.shot).toBe('sparky-chat-' + scheme)
  expect(result.scripts).toHaveLength(1)
  expect(result.scripts[0]).toContain('.sparky-conversation .msg-reply')
  expect(result.exitCode).toBe(0)
})
