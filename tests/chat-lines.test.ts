import { expect, it } from 'vitest'
import { groupRepeats } from '../src/shared/chats'

it('shows a line the app repeats in a row once, with how many times and the time of the last', () => {
  const sparky = (content: string, at: number) => ({ role: 'assistant' as const, content, at, source: 'Sparky' })
  const lines = [
    sparky('TASK-7 Menu: Sparky reviews it again.', 1),
    sparky('TASK-7 Menu: Sparky reviews it again.', 2),
    sparky('TASK-7 Menu: Sparky reviews it again.', 3),
    { role: 'user' as const, content: 'ok', at: 4 },
    { role: 'user' as const, content: 'ok', at: 5 },
    sparky('TASK-7 Menu: Sparky reviews it again.', 6),
    sparky('TASK-8 Prices: Sparky reviews it again.', 7),
    { role: 'assistant' as const, content: 'Done.', at: 8, source: 'Codex' },
    { role: 'assistant' as const, content: 'Done.', at: 9, source: 'Codex' },
  ]
  expect(groupRepeats(lines).map(line => [line.content, line.at])).toEqual([
    ['TASK-7 Menu: Sparky reviews it again. (3 times)', 3],
    // What people and agents say is never put together, even when they repeat themselves.
    ['ok', 4], ['ok', 5],
    // The same line again later, after something else, is news again; another task's is its own line.
    ['TASK-7 Menu: Sparky reviews it again.', 6],
    ['TASK-8 Prices: Sparky reviews it again.', 7],
    ['Done.', 8], ['Done.', 9],
  ])
  expect(groupRepeats([])).toEqual([])
})
