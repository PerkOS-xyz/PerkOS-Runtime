import { expect, it } from 'vitest'
import { runShot } from '../../../../tests/shot-fixture'

const cases = ['sparky', 'project'].flatMap(room =>
  [300, 360, 480].flatMap(panelWidth =>
    ['empty', 'draft'].map(state => ({ room, panelWidth, state })),
  ),
)

it.each(cases)('checks the $room composer at $panelWidth px with a $state field', async ({ room, panelWidth, state }) => {
  const view = `desk-composer-${room}-${panelWidth}-${state}`
  const width = panelWidth === 480 ? 1440 : 1024
  const height = panelWidth === 480 ? 900 : 700
  const result = await runShot({ view, chat: 'open', width, height })
  expect(result.query).toEqual({
    shot: room === 'sparky' ? 'desk-sparky' : 'desk-project-chat',
    chat: 'open',
    team: 'closed',
    composerWidth: String(panelWidth),
  })
  expect(result.scripts).toHaveLength(2)
  expect(result.scripts[1]).toContain('const home = false\n')
  expect(result.scripts[1]).toContain(`const width = ${panelWidth}\n`)
  expect(result.scripts[1]).toContain('near(rect(panel).width, width)')
  expect(result.scripts[1]).toContain(room === 'sparky'
    ? 'const validButtonCount = buttons.length === 2 || buttons.length === 1\n'
    : 'const validButtonCount = buttons.length === 2\n')
  expect(result.scripts[1]).toMatch(state === 'draft'
    ? /await write\(draft\(5\)\)\n\s+checkClearance\(\)\n\s+\}\)\(\)$/
    : /await write\(''\)\n\s+checkClearance\(\)\n\s+\}\)\(\)$/)
  expect(result.captured).toBe(1)
  expect(result.error).toBeUndefined()
  expect(result.exitCode).toBe(0)
})
