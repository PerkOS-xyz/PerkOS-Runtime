import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

it.each([
  { panelWidth: 420, state: 'empty', chat: 'open', width: 960 },
  { panelWidth: 420, state: 'draft', chat: 'open', width: 960 },
  { panelWidth: 900, state: 'empty', chat: 'open', width: 1440 },
  { panelWidth: 900, state: 'draft', chat: 'open', width: 1440 },
  { panelWidth: 560, state: 'knowledge', chat: 'closed', width: 1120 },
])('checks Home\'s message box at $panelWidth px with a $state field', async ({ panelWidth, state, chat, width }) => {
  const result = await runShot({ view: `home-composer-${panelWidth}-${state}`, chat, width, height: 950 })
  expect(result.query).toEqual({ shot: 'home', chat, team: 'closed', composerWidth: String(panelWidth) })
  expect(result.scripts).toHaveLength(2)
  expect(result.scripts[1]).toContain('const home = true\n')
  expect(result.scripts[1]).toContain(`const width = ${panelWidth}\n`)
  expect(result.scripts[1]).toContain('const validButtonCount = buttons.length === 3\n')
  expect(result.scripts[1]).toContain(`if (${state === 'knowledge'}) {`)
  expect(result.scripts[1]).toContain('const gap = rect(model).left - rect(onlineStatus).right')
  expect(result.scripts[1]).toContain('check(gap >= 14,')
  expect(result.scripts[1]).toMatch(state === 'empty' ? /await write\(''\)\n\s+return checkHomeClearance\(\)\n/ : /await write\(draft\(5\)\)\n\s+return checkHomeClearance\(\)\n/)
  expect(result.captured).toBe(1)
  expect(result.error).toBeUndefined()
  expect(result.exitCode).toBe(0)
})
