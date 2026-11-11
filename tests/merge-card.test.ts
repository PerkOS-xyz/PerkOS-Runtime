import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('renders merge states, plain-language refusal and styled actions', () => {
  const component = readFileSync(new URL('../src/renderer/src/work/MergeApproval.tsx', import.meta.url), 'utf8')
  for (const text of ['Already merged', 'Ready to merge', 'Merge blocked', 'Merging', 'is getting', 'PerkOS could not read this pull request on GitHub', 'className="review-actions"', '>Merge</button>', '>Not now</button>', 'merge-reason']) {
    expect(component).toContain(text)
  }
})
it('places merge approval below the PR inside the card and suppresses the review line', () => {
  const board = readFileSync(new URL('../src/renderer/src/work/ProjectBoard.tsx', import.meta.url), 'utf8')
  const card = board.slice(board.indexOf('className="board-card"'), board.indexOf('</li>', board.indexOf('className="board-card"')))
  expect(card.indexOf('<MergeApproval')).toBeGreaterThan(card.indexOf('className="board-card-pr"'))
  expect(card.indexOf('<MergeApproval')).toBeLessThan(card.indexOf('className="board-card-foot"'))
  expect(card).toContain("!(task.dispatchState === 'awaiting_merge' && task.mergeRequest !== undefined)")
})
