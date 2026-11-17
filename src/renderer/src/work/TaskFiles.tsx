import { useEffect, useState } from 'react'
import type { TaskFileRead, TaskFolderEntry } from '../../../shared/contract'

const readError = (failure: unknown): string =>
  (failure instanceof Error ? failure.message : String(failure)).replace(/^Error: /, '')

const unavailable: Record<string, string> = {
  protected: 'This file is protected and cannot be shown.',
  'size-limit': 'This file is too large to show.',
  binary: 'This file is not text and cannot be shown.',
  unsupported: 'This type of file cannot be shown.',
}

export function TaskFiles({ taskId }: { taskId: string }) {
  const [folders, setFolders] = useState<Record<string, TaskFolderEntry[]>>({})
  const [opened, setOpened] = useState<string[]>([''])
  const [file, setFile] = useState<TaskFileRead>()
  const [error, setError] = useState('')
  const load = async (path: string): Promise<void> => {
    try {
      const entries = await window.perkos.tasks.folder(taskId, path)
      setFolders(previous => ({ ...previous, [path]: entries }))
    } catch (failure) { setError(readError(failure)) }
  }
  useEffect(() => { void load('') }, [taskId])
  const tree = (path: string) => <ul>{folders[path]?.map(entry => <li key={entry.path}>
    <button type="button" disabled={!!entry.reason} aria-expanded={entry.kind === 'folder' ? opened.includes(entry.path) : undefined}
      onClick={async () => {
        setError('')
        if (entry.kind === 'folder') {
          setOpened(previous => previous.includes(entry.path) ? previous.filter(each => each !== entry.path) : [...previous, entry.path])
          if (!folders[entry.path]) await load(entry.path)
        } else {
          setFile(undefined)
          try { setFile(await window.perkos.tasks.file(taskId, entry.path)) }
          catch (failure) { setError(readError(failure)) }
        }
      }}>{entry.kind === 'folder' ? (opened.includes(entry.path) ? '▾ ' : '▸ ') : ''}{entry.name} <small>{entry.kind === 'file' ? entry.size + ' bytes ' : ''}{entry.state} {entry.reason}</small></button>
    {entry.kind === 'folder' && opened.includes(entry.path) && tree(entry.path)}
  </li>)}</ul>
  return <div>
    {error && <p role="alert">{error}</p>}
    <div className="changes-browser">
      <nav aria-label="All files">{tree('')}</nav>
      {file && <div><strong>{file.path} · Read only</strong>
        {file.reason ? <p role="status">{unavailable[file.reason] ?? 'This file cannot be shown.'}</p> : <pre className="git-diff task-diff" aria-label={'Contents of ' + file.path}>
          {file.text?.split('\n').map((line, index) => <span key={index} data-line={file.changedLines?.includes(index + 1) ? 'add' : ''}>{line}{'\n'}</span>)}
        </pre>}
      </div>}
    </div>
  </div>
}
