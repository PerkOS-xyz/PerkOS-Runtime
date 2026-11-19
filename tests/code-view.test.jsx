// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { CodeView } from '../src/renderer/src/work/CodeView'
import { languageFor } from '../src/renderer/src/work/CodeEditor'
import { LONG_LINE, lineMarks } from '../src/renderer/src/work/code-marks'

let root, container
afterEach(() => { if (root) act(() => root.unmount()); container?.remove(); root = container = undefined; vi.unstubAllGlobals() })
const show = async props => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  await act(async () => root.render(<CodeView label="Code" {...props} />))
  await act(async () => { await new Promise(done => setTimeout(done, 50)) })
}

it.each(['a.ts', 'a.tsx', 'a.json', 'a.md', 'a.css', 'a.py'])('knows the language of %s', name => {
  expect(languageFor(name)).toBeDefined()
})
it('has no language for unknown files', () => { expect(languageFor('a.xyz')).toBeUndefined() })

it('shows numbered, colored and marked lines read only', async () => {
  await show({ text: 'const a = 1\nconst b = "x"', path: 'a.ts', changedLines: [2] })
  expect(container.querySelector('.cm-lineNumbers')).not.toBeNull()
  expect(container.querySelector('.cm-content').getAttribute('contenteditable')).toBe('false')
  expect(container.querySelectorAll('.cm-line')[1].getAttribute('data-line')).toBe('add')
  expect(container.querySelectorAll('.cm-line')[0].innerHTML).toContain('<span')
})

it('shows very long lines without coloring', async () => {
  await show({ text: 'const a = "' + 'x'.repeat(LONG_LINE + 1) + '"', path: 'a.ts' })
  expect(container.querySelector('.cm-line').innerHTML).not.toContain('<span')
})

it('marks diff lines', () => {
  expect(lineMarks('diff --git\n@@ -1 +1 @@\n-a\n+b\n c', true)).toEqual(['file', 'hunk', 'remove', 'add', ''])
})

it('fills the Editor tab and scrolls inside itself', async () => {
  const { readFileSync } = await import('node:fs')
  const css = readFileSync('src/renderer/src/styles.css', 'utf8')
  const rule = selector => css.split('\n').find(line => line.startsWith(selector + ' {')) ?? ''
  // The frame takes the space under the head and lets its children fill it.
  expect(rule('.desk-editor > .code-frame')).toMatch(/flex: 1/)
  expect(rule('.desk-editor > .code-frame')).toMatch(/flex-direction: column/)
  expect(rule('.desk-editor > .code-frame')).not.toMatch(/overflow: auto/)
  // The 360px cap of the small views does not apply, so the editor grows with the window.
  expect(rule('.desk-editor .code-view')).toMatch(/max-height: none/)
  expect(rule('.desk-editor .code-view')).toMatch(/flex: 1/)
  expect(rule('.desk-editor .code-view .cm-editor')).toMatch(/max-height: none/)
  expect(rule('.desk-editor .code-view .cm-editor')).toMatch(/flex: 1/)
  expect(rule('.desk-editor .code-view .cm-scroller')).toMatch(/overflow: auto/)
})
