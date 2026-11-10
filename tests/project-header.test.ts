import { expect, it } from 'vitest'
import { projectHeaderLayout } from '../src/renderer/src/work/project-header'

const all = { chat: true, knowledge: true, repository: true, startReady: true }

it('reserves row one for the title, progress and primary actions', () => {
  expect(projectHeaderLayout(all).row1).toEqual(['title', 'progress', 'task', 'plan', 'autoRun', 'startReady'])
})

it('keeps the one-line description, chat toggle and settings trigger in row two', () => {
  expect(projectHeaderLayout(all).row2).toEqual(['description', 'chat', 'settings'])
  expect(projectHeaderLayout({ ...all, chat: false }).row2).toEqual(['description', 'settings'])
})

it('places secondary controls in settings and omits unavailable actions', () => {
  expect(projectHeaderLayout(all).settings).toEqual(['folderAndPermissions', 'checkoutBranch', 'changes', 'terminal', 'knowledge', 'edit', 'lead'])
  expect(projectHeaderLayout({ chat: false, knowledge: false, repository: false, startReady: false }).settings).toEqual(['folderAndPermissions', 'terminal', 'edit', 'lead'])
})

it('shows Changes only for a repository, alongside the plain checkout branch', () => {
  expect(projectHeaderLayout(all).settings).toContain('changes')
  expect(projectHeaderLayout({ ...all, repository: false }).settings).not.toContain('changes')
})

it('shows Start ready in row one only when tasks are ready', () => {
  expect(projectHeaderLayout(all).row1.slice(-2)).toEqual(['autoRun', 'startReady'])
  expect(projectHeaderLayout({ ...all, startReady: false }).row1).not.toContain('startReady')
  expect(projectHeaderLayout(all).settings).not.toContain('startReady')
})
