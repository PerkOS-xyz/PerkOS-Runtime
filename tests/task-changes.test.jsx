// @vitest-environment jsdom
import { act } from 'react'
import { EditorView } from '@codemirror/view'
import { readFileSync } from 'node:fs'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OnDevice } from '../src/renderer/src/remote/device'
import { TaskChanges } from '../src/renderer/src/work/Dialogs'

vi.mock('../src/renderer/src/avatars/AgentOrb', () => ({ AgentOrb: () => null }))
let root, container, diff
const answer = {
  computer: { id: 'local', name: 'Studio' }, agent: { id: 'worker', name: 'Worker' },
  branch: 'task/one', base: 'base123', head: 'head456', readAt: 123, uncommitted: true,
  files: [{ path: 'one.txt', state: 'changed', diff: '+first\n-old' },
    { path: 'two.txt', oldPath: 'old.txt', state: 'renamed', diff: '+second' }], omitted: [],
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  diff = vi.fn().mockResolvedValue(answer)
  window.perkos = { tasks: { diff } }
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); delete window.perkos })
const click = text => act(async () => [...container.querySelectorAll('button')].find(button => button.textContent.includes(text)).click())

it('visibly styles the active Changes or All files side', async () => {
  window.perkos.tasks.folder = vi.fn().mockResolvedValue([])
  await act(async () => root.render(<TaskChanges taskId="task-one" />))
  const pressed = () => container.querySelector('.task-changes .ghost[aria-pressed="true"]').textContent
  expect(pressed()).toBe('Changes')
  await click('All files')
  expect(pressed()).toBe('All files')
  await click('Changes')
  expect(pressed()).toBe('Changes')
  const css = readFileSync('src/renderer/src/styles.css', 'utf8')
  expect(css).toMatch(/\.task-changes \.ghost\[aria-pressed='true'\]\s*\{[^}]*color: var\(--text\);[^}]*border-color: var\(--line-strong\);[^}]*background: var\(--surface\);/)
})

it('shows file sizes without directory metadata sizes', async () => {
  window.perkos.tasks.folder = vi.fn().mockResolvedValue([
    { name: 'src', path: 'src', kind: 'folder', size: 384 },
    { name: 'one.txt', path: 'one.txt', kind: 'file', size: 5 },
  ])
  await act(async () => root.render(<TaskChanges taskId="task-one" />))
  await click('All files')
  const buttons = [...container.querySelectorAll('nav button')]
  expect(buttons.find(button => button.textContent.includes('src')).textContent).not.toMatch(/384|bytes/)
  expect(buttons.find(button => button.textContent.includes('one.txt')).textContent).toContain('5 bytes')
})

it('loads folders on demand and opens files read only with changed lines marked', async () => {
  const folder = vi.fn().mockResolvedValueOnce([
    { name: 'src', path: 'src', kind: 'folder', size: 0 },
    { name: '.env', path: '.env', kind: 'file', size: 6, reason: 'Protected' },
  ]).mockResolvedValueOnce([{ name: 'one.txt', path: 'src/one.txt', kind: 'file', size: 5 }])
  const file = vi.fn().mockResolvedValue({ path: 'src/one.txt', text: 'hello', changedLines: [1] })
  window.perkos.tasks = { diff, folder, file }
  await act(async () => root.render(<TaskChanges taskId="task-one" />))
  expect(folder).not.toHaveBeenCalled()
  await click('All files')
  expect(folder).toHaveBeenCalledTimes(1)
  const folderButton = () => [...container.querySelectorAll('nav button')].find(button => button.textContent.includes('src'))
  expect(folderButton().textContent).toContain('▸')
  expect([...container.querySelectorAll('button')].find(button => button.textContent.includes('.env')).disabled).toBe(true)
  await click('src')
  expect(folderButton().textContent).toContain('▾')
  expect(folder).toHaveBeenLastCalledWith('task-one', 'src')
  await click('one.txt')
  expect(file).toHaveBeenCalledWith('task-one', 'src/one.txt')
  expect(container.querySelector('.code-frame [data-line="add"]').textContent).toContain('hello')
  expect(container.querySelector('textarea')).toBeNull()
  await click('src')
  expect(folderButton().textContent).toContain('▸')
  const css = readFileSync('src/renderer/src/styles.css', 'utf8')
  expect(css).toMatch(/\.changes-browser nav ul \{ list-style: none; margin: 0; padding-left: 0;/)
  expect(css).toMatch(/\.changes-browser nav ul ul \{ padding-left: 12px;/)
})

it('keeps the draft after refusal and sends the hash with the edited text', async () => {
  const file = { path: 'one.txt', text: 'first\r\nsecond\r\n', hash: 'original' }
  window.perkos.tasks.folder = vi.fn().mockResolvedValue([{ name: file.path, path: file.path, kind: 'file', size: 15 }])
  window.perkos.tasks.file = vi.fn().mockResolvedValue(file)
  const writeFile = vi.fn().mockRejectedValueOnce(new Error('This file changed on disk. Reopen it before saving.'))
  window.perkos.tasks.writeFile = writeFile
  window.perkos.tasks.finishEditing = vi.fn().mockResolvedValue(undefined)
  await act(async () => root.render(<TaskChanges taskId="task-one" />))
  await click('All files')
  await click('one.txt')
  await click('Edit')
  await act(async () => { await import('../src/renderer/src/work/CodeEditor') })
  expect(container.querySelector('.cm-editor')).not.toBeNull()
  const editor = EditorView.findFromDOM(container.querySelector('.cm-editor'))
  await act(async () => editor.dispatch({ changes: { from: 0, to: 5, insert: 'updated' } }))
  await click('Save')
  expect(writeFile).toHaveBeenCalledWith('task-one', file.path, file.hash, 'updated\r\nsecond\r\n')
  expect(container.querySelector('[role="alert"]').textContent).toContain('changed on disk')
  expect(editor.state.sliceDoc()).toBe('updated\r\nsecond\r\n')
  await click('Cancel')
  expect(container.querySelector('.cm-content').textContent).toContain('first')

  await click('Edit')
  const reopened = EditorView.findFromDOM(container.querySelector('.cm-editor'))
  await act(async () => reopened.dispatch({ changes: { from: 0, to: 5, insert: 'saved' } }))
  writeFile.mockResolvedValueOnce({ ...file, text: 'saved\r\nsecond\r\n', hash: 'saved' })
  await click('Save')
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(container.querySelector('.cm-content').textContent).toContain('saved')
  expect(container.querySelector('.cm-content').getAttribute('contenteditable')).toBe('false')
  await click('Finish editing')
  expect(window.perkos.tasks.finishEditing).toHaveBeenCalledWith('task-one')
})

it('shows task files without editing controls on a paired device', async () => {
  window.perkos.tasks.folder = vi.fn().mockResolvedValue([{ name: 'one.txt', path: 'one.txt', kind: 'file', size: 5 }])
  window.perkos.tasks.file = vi.fn().mockResolvedValue({ path: 'one.txt', text: 'hello', hash: 'original' })
  await act(async () => root.render(<OnDevice.Provider value={true}><TaskChanges taskId="task-one" /></OnDevice.Provider>))
  await click('All files')
  await click('one.txt')
  expect(container.textContent).toContain('Read only')
  expect([...container.querySelectorAll('button')].some(button => button.textContent === 'Edit')).toBe(false)
})

it.each([
  ['size-limit', 'This file is too large to show.'],
  ['binary', 'This file is not text and cannot be shown.'],
  ['protected', 'This file is protected and cannot be shown.'],
  ['unsupported', 'This type of file cannot be shown.'],
])('explains %s in plain words', async (reason, message) => {
  window.perkos.tasks.folder = vi.fn().mockResolvedValue([{ name: 'one.txt', path: 'one.txt', kind: 'file', size: 5 }])
  window.perkos.tasks.file = vi.fn().mockResolvedValue({ path: 'one.txt', reason })
  await act(async () => root.render(<TaskChanges taskId="task-one" />))
  await click('All files')
  await click('one.txt')
  expect(container.querySelector('[role="status"]').textContent).toBe(message)
})

it('shows folder and file errors without the Error prefix', async () => {
  window.perkos.tasks.folder = vi.fn().mockRejectedValueOnce(new Error('That path cannot be read.'))
  await act(async () => root.render(<TaskChanges taskId="task-one" />))
  await click('All files')
  expect(container.querySelector('[role="alert"]').textContent).toBe('That path cannot be read.')
  await click('Changes')
  window.perkos.tasks.folder.mockResolvedValue([{ name: 'one.txt', path: 'one.txt', kind: 'file', size: 5 }])
  window.perkos.tasks.file = vi.fn().mockRejectedValue(new Error('That path does not exist.'))
  await click('All files')
  await click('one.txt')
  expect(container.querySelector('[role="alert"]').textContent).toBe('That path does not exist.')
})

it('shows live context, selects individual colored diffs and refreshes', async () => {
  await act(async () => root.render(<TaskChanges taskId="task-one" working />))
  expect(container.textContent).toContain('Work in progress')
  await click('Show the changes')
  expect(diff).toHaveBeenCalledWith('task-one')
  for (const text of ['Studio', 'Worker', 'task/one', 'base123', 'head456', 'Uncommitted work']) expect(container.textContent).toContain(text)
  expect(container.querySelector('.code-frame').textContent).toContain('+first')
  expect(container.querySelector('.code-frame [data-line="add"]').textContent).toContain('+first')
  await click('two.txt')
  expect(container.querySelector('.code-frame').textContent).toContain('+second')
  diff.mockResolvedValueOnce({ ...answer, files: [], reason: 'missing-folder', message: 'The task’s folder no longer exists.' })
  await click('Refresh')
  expect(container.querySelector('.code-frame')).toBeNull()
  expect(container.textContent).toContain('The task’s folder no longer exists.')
  expect(diff).toHaveBeenCalledTimes(2)
})

it('allows retrying a failed transport read', async () => {
  diff.mockRejectedValueOnce(new Error('connection lost'))
  await act(async () => root.render(<TaskChanges taskId="task-one" />))
  await click('Show the changes')
  expect(container.querySelector('[role="alert"]').textContent).toContain('connection lost')
  await click('Show the changes')
  expect(container.querySelector('.code-frame')).not.toBeNull()
})


it('offers saved versions in the existing file browser and compares reviewed with merged', async () => {
  diff.mockResolvedValueOnce({ ...answer, reviewedAndMerged: 'different', versions: [
    { name: 'What the reviewer saw', comparedWith: 'Task base abc', files: [], omitted: [], reason: 'The recorded tree is no longer available.' },
    { name: 'What was approved', comparedWith: 'Task base abc', files: [], omitted: [] },
    { name: 'What was merged', comparedWith: 'Task base abc', files: answer.files, omitted: [] },
    { name: 'Compare reviewed with merged', comparedWith: 'What the reviewer saw', files: [{ path: 'menu.txt', state: 'changed', diff: '-Soup\n+Bread' }], omitted: [] },
    { name: 'Now in the folder', comparedWith: 'Task base abc', files: [], omitted: [], reason: 'The task’s folder no longer exists.' },
  ] })
  await act(async () => root.render(<TaskChanges taskId="done-task" />))
  await click('Show the changes')
  expect(container.textContent).toContain('are different.')
  expect(container.textContent).toContain('What the reviewer saw: The recorded tree is no longer available.')
  expect(container.textContent).toContain('Compared with: Task base abc')
  expect([...container.querySelectorAll('option')].map(option => option.textContent)).toContain('What was approved')
  await act(async () => {
    const select = container.querySelector('select')
    select.value = '3'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(container.querySelector('nav').textContent).toContain('menu.txt')
  expect(container.querySelector('.code-frame').textContent).toContain('+Bread')
  expect(container.textContent).toContain('Compared with: What the reviewer saw')
})

it('names each unavailable version on an offline computer', async () => {
  const message = 'Kitchen is offline.'
  diff.mockResolvedValueOnce({ ...answer, files: [], reason: 'unreachable', versions:
    ['What the reviewer saw', 'What was approved', 'What was merged', 'Now in the folder'].map(name => ({
      name, comparedWith: 'Unavailable while the computer cannot be reached', files: [], omitted: [], reason: message,
    })),
  })
  await act(async () => root.render(<TaskChanges taskId="done-task" />))
  await click('Show the changes')
  const select = container.querySelector('select')
  for (let index = 0; index < 4; index++) {
    await act(async () => { select.value = String(index); select.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(container.textContent).toContain(select.options[index].textContent + ': ' + message)
  }
})

it('starts with the current files while work is in progress', async () => {
  diff.mockResolvedValueOnce({ ...answer, versions: [
    { name: 'What the reviewer saw', comparedWith: 'Task base abc', files: [], omitted: [], reason: 'This version was not recorded.' },
    { name: 'Now in the folder', comparedWith: 'Task base abc', files: answer.files, omitted: [] },
  ] })
  await act(async () => root.render(<TaskChanges taskId="working-task" working />))
  await click('Show the changes')
  expect(container.querySelector('select').selectedOptions[0].textContent).toBe('Now in the folder')
  expect(container.querySelector('.code-frame').textContent).toContain('+first')
})

it('shows the no-folder sentence even when saved versions are offered', async () => {
  diff.mockResolvedValueOnce({ ...answer, files: [], reason: 'no-folder', message: 'This task has no folder yet.',
    versions: [
      { name: 'What the reviewer saw', comparedWith: 'Unavailable', files: [], omitted: [], reason: 'The repository folder is unavailable on this computer.' },
      { name: 'Now in the folder', comparedWith: 'Unavailable', files: [], omitted: [], reason: 'This task has no folder yet.' },
    ] })
  await act(async () => root.render(<TaskChanges taskId="new-task" />))
  await click('Show the changes')
  expect([...container.querySelectorAll('[role="status"]')].some(node => node.textContent === 'This task has no folder yet.')).toBe(true)
})
