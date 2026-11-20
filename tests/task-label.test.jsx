// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { pullLabel, taskLabel } from '../src/shared/tasks'
import { MergeApproval } from '../src/renderer/src/work/MergeApproval'

it('retries the blocked merge when the task card action is pressed', async () => {
  const mergeDecision = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkos', { tasks: { mergeDecision } })
  const project = { merger: { nodeId: 'n', agentId: 'a', name: 'Merger' } }
  const request = { id: 'r', head: 'h', pr: 'https://github.com/a/b/pull/1', summary: '', state: 'blocked', reason: 'Checks fail without this change: Typecheck: missing types' }
  const task = { id: 't', dispatchState: 'awaiting_merge', mergeRequest: request }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(<MergeApproval project={project} task={task} />))
    const button = container.querySelector('button')
    expect(button?.textContent).toBe('Try the merge again')
    await act(async () => button.click())
    expect(mergeDecision).toHaveBeenCalledExactlyOnceWith('t', 'r', true)
    await act(async () => root.render(<MergeApproval project={project} task={{ ...task, mergeRequest: { ...request, reason: 'GitHub checks are pending' } }} />))
    expect(container.querySelector('button')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})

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
