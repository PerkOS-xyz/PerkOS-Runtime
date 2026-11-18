import { expect, it } from 'vitest'
import { projectHeaderLayout } from '../src/renderer/src/work/project-header'

const all = { chat: true, knowledge: true, repository: true, startReady: true }

it('reserves row one for the title, progress and primary actions', () => {
  expect(projectHeaderLayout(all).row1).toEqual(['title', 'progress', 'needsYou', 'task', 'plan', 'autoRun', 'startReady'])
})

it('keeps the one-line description, chat toggle and settings trigger in row two', () => {
  expect(projectHeaderLayout(all).row2).toEqual(['description', 'changes', 'terminal', 'knowledge', 'chat', 'settings'])
  expect(projectHeaderLayout({ ...all, chat: false }).row2).toEqual(['description', 'changes', 'terminal', 'knowledge', 'settings'])
})

it('keeps settings context separate from header tools', () => {
  expect(projectHeaderLayout(all).settings).toEqual(['edit', 'checkoutBranch', 'lead'])
  expect(projectHeaderLayout({ chat: false, knowledge: false, repository: false, startReady: false }).settings).toEqual(['edit', 'lead'])
})

it('shows Changes only for a repository, alongside the plain checkout branch', () => {
  expect(projectHeaderLayout(all).row2).toContain('changes')
  expect(projectHeaderLayout({ ...all, repository: false }).row2).not.toContain('changes')
})

it('shows Start ready in row one only when tasks are ready', () => {
  expect(projectHeaderLayout(all).row1.slice(-2)).toEqual(['autoRun', 'startReady'])
  expect(projectHeaderLayout({ ...all, startReady: false }).row1).not.toContain('startReady')
  expect(projectHeaderLayout(all).settings).not.toContain('startReady')
})

it('leaves the terminal out where the computer refuses one: a paired phone or browser', () => {
  expect(projectHeaderLayout({ ...all, terminal: false }).row2).toEqual(['description', 'changes', 'knowledge', 'chat', 'settings'])
  expect(projectHeaderLayout({ ...all, terminal: true }).row2).toContain('terminal')
})
