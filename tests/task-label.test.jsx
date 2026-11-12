// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { pullLabel, taskLabel } from '../src/shared/tasks'
import { MergeApproval } from '../src/renderer/src/work/MergeApproval'

it('names a task by its code and name, and a pull request by its number', () => {
  expect(taskLabel({ code: 'TASK-73', name: 'Show the app version' })).toBe('TASK-73 Show the app version')
  // A task from before codes existed still has a name.
  expect(taskLabel({ name: 'Show the app version' })).toBe('Show the app version')
  expect(pullLabel('https://github.com/a/b/pull/148')).toBe('PR #148')
  expect(pullLabel(undefined)).toBe('')
  expect(pullLabel('https://github.com/a/b')).toBe('')
})

it('shows which task a merge in the chat tray belongs to, and makes Merge the main action', () => {
  const project = { id: 'p', merger: { nodeId: 'n', agentId: 'a', name: 'Codex on Mac Studio' } }
  const task = { id: 't', code: 'TASK-73', name: 'Show the app version', dispatchState: 'awaiting_merge', mergeRequest: { id: 'r', head: 'h', pr: 'https://github.com/a/b/pull/148', summary: '', state: 'ready', reason: '' } }
  const tray = renderToStaticMarkup(<MergeApproval project={project} task={task} named />)
  expect(tray).toContain('TASK-73')
  expect(tray).toContain('Ready to merge PR #148')
  expect(tray).toMatch(/<button class="primary"[^>]*>Merge<\/button>/)
  // On its card the code is already in the title.
  expect(renderToStaticMarkup(<MergeApproval project={project} task={task} />)).not.toContain('TASK-73')
})
