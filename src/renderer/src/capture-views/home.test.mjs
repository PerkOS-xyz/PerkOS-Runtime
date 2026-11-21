import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each(['home', 'home-knowledge', 'home-knowledge-maximized'])('captures %s from Home', async view => {
  const result = await runShot({ view, chat: 'closed' })
  expect(result.query.shot).toBe('home')
  if (view === 'home') expect(result.scripts).toHaveLength(1)
  else {
    expect(result.scripts).toHaveLength(2)
    expect(result.scripts[1]).toContain('.home-card .home-knowledge .brain canvas')
    expect(result.scripts[1]).toContain(`if (${view === 'home-knowledge-maximized'})`)
    expect(result.scripts[1]).toContain('dialog[open] .brain canvas')
  }
  expect(result.exitCode).toBe(0)
})
