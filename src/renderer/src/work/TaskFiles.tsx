import { useEffect, useRef, useState } from 'react'
import { useOnDevice } from '../remote/device'
import { CodeView } from './CodeView'
import type { TaskFileRead, TaskFolderEntry } from '../../../shared/contract'

const readError = (failure: unknown): string =>
  (failure instanceof Error ? failure.message : String(failure)).replace(/^Error: /, '')

const unavailable: Record<string, string> = {
  protected: 'This file is protected and cannot be shown.',
  'size-limit': 'This file is too large to show.',
  binary: 'This file is not text and cannot be shown.',
  unsupported: 'This type of file cannot be shown.',
}

/** A line of a file to open at, from a click in a task's diff. A new object is a new jump. */
export interface FileJump { path: string; line: number }

export function TaskFiles({ taskId, editBlocked, jump }: { taskId: string; editBlocked?: string; jump?: FileJump }) {
  const [focusLine, setFocusLine] = useState<number>()
  const onDevice = useOnDevice()
  const [folders, setFolders] = useState<Record<string, TaskFolderEntry[]>>({})
  const [opened, setOpened] = useState<string[]>([''])
  const [file, setFile] = useState<TaskFileRead>()
  const [error, setError] = useState('')
  const [draft, setDraft] = useState<string>()
  const [saving, setSaving] = useState(false)
  const readVersion = useRef(0)
  const editing = draft !== undefined
  const save = async (): Promise<void> => {
    if (!file?.hash || draft === undefined || saving || editBlocked) return
    setError('')
    setSaving(true)
    try {
      setFile(await window.perkos.tasks.writeFile(taskId, file.path, file.hash, draft))
      setDraft(undefined)
      void load(file.path.slice(0, Math.max(0, file.path.lastIndexOf('/'))))
    } catch (failure) { setError(readError(failure)) }
    finally { setSaving(false) }
  }
  const finish = async (): Promise<void> => {
    setError('')
    setSaving(true)
    try { await window.perkos.tasks.finishEditing(taskId) }
    catch (failure) { setError(readError(failure)) }
    finally { setSaving(false) }
  }
  const load = async (path: string): Promise<void> => {
    try {
      const entries = await window.perkos.tasks.folder(taskId, path)
      setFolders(previous => ({ ...previous, [path]: entries }))
    } catch (failure) { setError(readError(failure)) }
  }
  const openFile = async (path: string, line?: number): Promise<void> => {
    setError('')
    const version = ++readVersion.current
    setFile(undefined)
    setFocusLine(line)
    try {
      const next = await window.perkos.tasks.file(taskId, path)
      if (version === readVersion.current) setFile(next)
    } catch (failure) {
      if (version === readVersion.current) setError(readError(failure))
    }
  }
  useEffect(() => { void load('') }, [taskId])
  // A jump from a line of a diff: open the folders above the file, then the file at that line.
  useEffect(() => {
    if (!jump) return
    const parts = jump.path.split('/')
    const parents = parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'))
    setOpened(previous => [...new Set([...previous, '', ...parents])])
    parents.forEach(parent => { void load(parent) })
    void openFile(jump.path, jump.line)
  }, [jump])
  const tree = (path: string) => <ul>{folders[path]?.map(entry => <li key={entry.path}>
    <button type="button" disabled={!!entry.reason || editing || saving} aria-expanded={entry.kind === 'folder' ? opened.includes(entry.path) : undefined}
      onClick={async () => {
        setError('')
        if (entry.kind === 'folder') {
          setOpened(previous => previous.includes(entry.path) ? previous.filter(each => each !== entry.path) : [...previous, entry.path])
          if (!folders[entry.path]) await load(entry.path)
        } else await openFile(entry.path)
      }}>{entry.kind === 'folder' ? (opened.includes(entry.path) ? '▾ ' : '▸ ') : ''}{entry.name} <small>{entry.kind === 'file' ? entry.size + ' bytes ' : ''}{entry.state} {entry.reason}</small></button>
    {entry.kind === 'folder' && opened.includes(entry.path) && tree(entry.path)}
  </li>)}</ul>
  return <div>
    {!onDevice && <button type="button" className="ghost" disabled={editing || saving || !!editBlocked} onClick={() => void finish()}>Finish editing</button>}
    {error && <p role="alert">{error}</p>}
    <div className="changes-browser">
      <nav aria-label="All files">{tree('')}</nav>
      {file && <div>
        <div className="task-file-actions">
          <strong>{file.path}{onDevice ? ' · Read only' : ''}</strong>
          {!onDevice && file.hash && (editing ? <>
            <button type="button" className="ghost" disabled={saving} onClick={() => {
              setDraft(undefined)
              setError('')
            }}>Cancel</button>
            <button type="button" className="primary" disabled={saving || !!editBlocked} onClick={() => void save()}>{saving ? 'Saving…' : 'Save'}</button>
          </> : <button type="button" className="ghost" disabled={saving || !!editBlocked} onClick={() => {
            setError('')
            setDraft(file.text ?? '')
          }}>Edit</button>)}
        </div>
        {!onDevice && file.hash && editBlocked && <p className="field-hint">{editBlocked}</p>}
        {file.reason ? <p role="status">{unavailable[file.reason] ?? 'This file cannot be shown.'}</p> : <div inert={saving}><CodeView
          text={file.text ?? ''} path={file.path} changedLines={file.changedLines} focusLine={focusLine} label={'Contents of ' + file.path}
          onChange={editing ? setDraft : undefined} /></div>}
      </div>}
    </div>
  </div>
}
