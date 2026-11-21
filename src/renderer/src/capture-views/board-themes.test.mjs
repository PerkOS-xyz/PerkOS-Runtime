import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each(['ethereum', 'base', 'solana', 'robinhood-chain', 'stellar', 'stacks'])('applies the %s theme to the board before painting', async theme => {
  const result = await runShot({ view: 'board-' + theme, density: 'full', chat: 'closed' })
  expect(result.query).toEqual({ shot: 'board', chat: 'closed', team: 'closed', density: 'full' })
  expect(result.scripts).toHaveLength(3)
  expect(result.scripts[1]).toContain('window.perkosTheme.choose(' + JSON.stringify(theme) + ')')
  expect(result.scripts[2]).toContain('requestAnimationFrame(() => requestAnimationFrame(resolve))')
  expect(result.painted).toBe(true)
  expect(result.captured).toBe(0)
  expect(result.exitCode).toBe(0)
})
