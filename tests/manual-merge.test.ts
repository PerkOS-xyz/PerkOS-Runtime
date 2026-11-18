import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { manualMergeLine } from '../src/shared/review'
import type { Task } from '../src/shared/contract'

it.each(['changes package.json (a sensitive path)', '812 changed lines, over the 600-line limit'])('shares the manual merge reason: %s', reason => {
  const line = `Needs a manual merge on GitHub: ${reason}`
  expect(manualMergeLine({ reviewNotice: line } as Task)).toBe(line)
  expect(manualMergeLine({ mergeRequest: { state: 'blocked', reason: line } } as Task)).toBe(line)
})
it('opens the task pull request from the shared card and dialog message', () => {
  const component = readFileSync(new URL('../src/renderer/src/work/ManualMerge.tsx', import.meta.url), 'utf8')
  expect(component).toContain('window.perkos.openExternal(task.pr!)')
  for (const file of ['ProjectBoard', 'Dialogs']) {
    expect(readFileSync(new URL(`../src/renderer/src/work/${file}.tsx`, import.meta.url), 'utf8')).toMatch(/<ManualMerge task=\{task\} sparky=\{[^}]+\} today=\{today\} \/>/)
  }
})

it('shows the automatic next step for a blocked conflicting pull request', () => {
  const line = 'Needs a manual merge on GitHub: the pull request has conflicts with the default branch'
  expect(manualMergeLine({ reviewNotice: line })).toBe('Its pull request conflicts with main. Sparky brings the latest main next.')
  expect(manualMergeLine({ mergeRequest: { state: 'blocked', reason: line } } as Task)).toBe('Its pull request conflicts with main. Sparky brings the latest main next.')
  expect(manualMergeLine({ reviewNotice: line }, true, 20)).toBe(line)
})
