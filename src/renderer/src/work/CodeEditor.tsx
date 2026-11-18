// The app's one code view. Everything CodeMirror lives here and is only imported by CodeView, on demand, so it builds as its own chunk.
import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { python } from '@codemirror/lang-python'
import { HighlightStyle, syntaxHighlighting, type LanguageSupport } from '@codemirror/language'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { EditorState, RangeSetBuilder, Text, type Extension } from '@codemirror/state'
import { Decoration, EditorView, drawSelection, keymap, lineNumbers } from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { useEffect, useMemo, useRef } from 'react'
import { LONG_LINE, lineMarks, type CodeMark } from './code-marks'

/** The language of a file by its extension, if the view knows it. */
export function languageFor(path: string): LanguageSupport | undefined {
  const extension = /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase()
  switch (extension) {
    case 'ts': case 'mts': case 'cts': return javascript({ typescript: true })
    case 'tsx': return javascript({ typescript: true, jsx: true })
    case 'js': case 'mjs': case 'cjs': return javascript()
    case 'jsx': return javascript({ jsx: true })
    case 'json': case 'jsonc': return json()
    case 'md': case 'markdown': return markdown()
    case 'css': return css()
    case 'html': case 'htm': return html()
    case 'py': return python()
    default: return undefined
  }
}

const colors = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword, tags.controlKeyword], color: 'var(--code-keyword)' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--code-string)' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--code-number)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--text-faint)', fontStyle: 'italic' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.propertyName, tags.attributeName], color: 'var(--code-name)' },
  { tag: [tags.typeName, tags.className, tags.tagName, tags.namespace], color: 'var(--code-type)' },
  { tag: [tags.heading, tags.strong], color: 'var(--text)', fontWeight: '600' },
  { tag: [tags.link, tags.url], color: 'var(--code-name)', textDecoration: 'underline' },
  { tag: tags.emphasis, fontStyle: 'italic' },
])

// The add, remove and hunk colors the diffs have always had.
const theme = EditorView.theme({
  '&': { color: 'var(--text-muted)', backgroundColor: 'var(--diff-bg)', fontSize: '11.5px', maxHeight: '100%' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.55', overflow: 'auto' },
  '.cm-gutters': { backgroundColor: 'var(--diff-bg)', color: 'var(--text-faint)', border: 'none' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--transparent)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--line-strong)' },
  '.cm-panels': { backgroundColor: 'var(--surface)', color: 'var(--text)', borderColor: 'var(--line)' },
  '.cm-panels input, .cm-panels button': { font: 'inherit', color: 'var(--text)' },
  '.cm-searchMatch': { backgroundColor: 'var(--code-search-match)' },
  '.cm-line[data-line="add"]': { color: 'var(--diff-add-text)', backgroundColor: 'var(--diff-add-bg)' },
  '.cm-line[data-line="remove"]': { color: 'var(--diff-remove-text)', backgroundColor: 'var(--diff-remove-bg)' },
  '.cm-line[data-line="hunk"]': { color: 'var(--lavender)' },
  '.cm-line.cm-focus-line': { backgroundColor: 'var(--code-search-match)', boxShadow: 'inset 3px 0 0 var(--code-name)' },
  '.cm-line[data-line="file"]': { color: 'var(--text)', fontWeight: '600' },
})

/** Line decorations built once for a content, not on every view update. */
function marked(marksByLine: CodeMark[], doc: Text): Extension {
  const builder = new RangeSetBuilder<Decoration>()
  const decorations: Partial<Record<CodeMark, Decoration>> = {}
  for (let number = 1; number <= doc.lines && number <= marksByLine.length; number++) {
    const mark = marksByLine[number - 1]
    if (!mark) continue
    const decoration = (decorations[mark] ??= Decoration.line({ attributes: { 'data-line': mark } }))
    const from = doc.line(number).from
    builder.add(from, from, decoration)
  }
  return EditorView.decorations.of(builder.finish())
}

/** One line shown as the one the person came for. */
function focused(line: number, doc: Text): Extension {
  const number = Math.min(Math.max(1, line), doc.lines)
  const from = doc.line(number).from
  const builder = new RangeSetBuilder<Decoration>()
  builder.add(from, from, Decoration.line({ attributes: { class: 'cm-focus-line', 'data-focus': 'true' } }))
  return EditorView.decorations.of(builder.finish())
}

export interface CodeEditorProps {
  /** A line of the file to scroll to and highlight, counted from 1. */
  focusLine?: number
  /** Called with the row (counted from 1) of the text that was clicked. */
  onLineClick?: (row: number) => void
  text: string
  /** The file name, for its language. */
  path: string
  /** Whether the text is a unified diff (lines marked by their first character) rather than a file. */
  diff?: boolean
  /** Lines of a file to mark as changed, counted from 1. */
  changedLines?: number[]
  label: string
  onChange?: (text: string) => void
}

export default function CodeEditor({ text, path, diff, changedLines, label, onChange, focusLine, onLineClick }: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null)
  const click = useRef(onLineClick)
  click.current = onLineClick
  const clickable = onLineClick !== undefined
  const changedKey = changedLines?.join(',')
  const marks = useMemo(() => lineMarks(text, diff ?? false, changedLines), [text, diff, changedKey]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!host.current) return
    // A very long line (a minified file) is shown plain, so the view stays smooth.
    const plain = text.split('\n').some(line => line.length > LONG_LINE)
    const language = plain || diff ? undefined : languageFor(path)
    const separator = onChange && text.includes('\r\n') && !/(?<!\r)\n/.test(text) ? '\r\n' : '\n'
    const doc = Text.of(text.split(separator))
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc,
        extensions: [
          ...(onChange ? [
            EditorState.lineSeparator.of(separator),
            EditorView.contentAttributes.of({ 'aria-label': label }),
            EditorView.updateListener.of(update => { if (update.docChanged) onChange(update.state.sliceDoc()) }),
          ] : [EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.contentAttributes.of({ tabindex: '0' }), marked(marks, doc)]),
          ...(focusLine ? [focused(focusLine, doc)] : []),
          ...(clickable ? [EditorView.domEventHandlers({ click(event, editor) {
            const at = editor.posAtCoords({ x: event.clientX, y: event.clientY })
            if (at !== null && editor.state.selection.main.empty) click.current?.(editor.state.doc.lineAt(at).number)
          } })] : []),
          lineNumbers(), drawSelection(), search({ top: true }), highlightSelectionMatches(), keymap.of(searchKeymap),
          theme, syntaxHighlighting(colors),
          ...(language ? [language] : []),
        ],
      }),
    })
    if (focusLine) view.dispatch({ effects: EditorView.scrollIntoView(doc.line(Math.min(Math.max(1, focusLine), doc.lines)).from, { y: 'center' }) })
    return () => view.destroy()
  }, [text, path, diff, marks, label, onChange, focusLine, clickable])
  return <div ref={host} className="code-view" role="region" aria-label={label} />
}
