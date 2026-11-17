import { lazy, Suspense } from 'react'
import { lineMarks } from './code-marks'
import type { CodeEditorProps } from './CodeEditor'

// Imported on demand: the editor builds as its own chunk and loads the first time a file or a diff opens.
const CodeEditor = lazy(() => import('./CodeEditor'))

/** The app's one code view: colors by file extension, line numbers, changed-line marks and find; read only. */
export function CodeView(props: CodeEditorProps) {
  const lines = props.text.split('\n')
  const marks = lineMarks(props.text, props.diff ?? false, props.changedLines)
  // Until the editor has loaded, the text shows as plain marked lines.
  const plain = <pre className="git-diff task-diff" aria-label={props.label}>
    {lines.map((line, index) => <span key={index} data-line={marks[index]}>{line}{'\n'}</span>)}
  </pre>
  return <div className="code-frame"><Suspense fallback={plain}><CodeEditor {...props} /></Suspense></div>
}
