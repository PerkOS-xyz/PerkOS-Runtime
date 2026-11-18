/**
 * The project's folder on this computer, read only: a tree that opens a folder when it is pressed, a box that
 * filters what was opened so far, and the editor in the middle that shows the file picked here. Only the
 * computer's own window reads the folder: a paired phone or browser is told so, and asks for nothing.
 */
import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, FileCode, Folder, Search } from 'lucide-react'
import type { TaskFileRead, TaskFolderEntry } from '../../../shared/contract'
import { useOnDevice } from '../remote/device'
import { CodeView } from './CodeView'

const readError = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure)).replace(/^Error: /, '')

/** The most matches the filter lists. */
const MOST_MATCHES = 200

export function ProjectFiles({ projectId, folder, picked, onPick }: {
  projectId: string
  /** The project's folder on this computer; none when its agents only talk. */
  folder: string | undefined
  picked: string | undefined
  onPick: (path: string) => void
}) {
  const [folders, setFolders] = useState<Record<string, TaskFolderEntry[]>>({})
  const [opened, setOpened] = useState<string[]>([])
  const [filter, setFilter] = useState('')
  const [error, setError] = useState('')
  // The computer answers these reads to its own window only, so a phone or a browser does not ask.
  const onDevice = useOnDevice()
  const load = async (path: string): Promise<void> => {
    try {
      const entries = await window.perkos.projects.folder(projectId, path)
      setFolders(previous => ({ ...previous, [path]: entries }))
    } catch (failure) { setError(readError(failure)) }
  }
  useEffect(() => {
    setFolders({})
    setOpened([])
    setError('')
    if (folder !== undefined && !onDevice) void load('')
  }, [projectId, folder, onDevice])
  const matches = useMemo(() => {
    const wanted = filter.trim().toLowerCase()
    if (wanted === '') return undefined
    return Object.values(folders).flat().filter(entry => entry.kind === 'file' && entry.reason === undefined && entry.path.toLowerCase().includes(wanted)).sort((a, b) => a.path.localeCompare(b.path)).slice(0, MOST_MATCHES)
  }, [filter, folders])

  if (onDevice) return <p className="desk-files-empty">Files show only on the computer itself.</p>
  if (folder === undefined) return <p className="desk-files-empty">This project has no folder on this computer yet. Choose one in the sidebar, under Folders, to see its files here.</p>
  const name = folder.split(/[\\/]/).filter(part => part !== '').pop() ?? folder
  const tree = (path: string) => (
    <ul role="group">
      {folders[path]?.map(entry => {
        const open = opened.includes(entry.path)
        return (
          <li key={entry.path}>
            <button type="button" className="desk-file" data-kind={entry.kind} aria-current={picked === entry.path ? 'true' : undefined} disabled={entry.reason !== undefined} title={entry.reason ?? entry.path}
              aria-expanded={entry.kind === 'folder' ? open : undefined}
              onClick={() => {
                setError('')
                if (entry.kind === 'file') return onPick(entry.path)
                setOpened(previous => (open ? previous.filter(each => each !== entry.path) : [...previous, entry.path]))
                if (folders[entry.path] === undefined) void load(entry.path)
              }}>
              {entry.kind === 'folder' ? (open ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />) : <FileCode aria-hidden="true" />}
              <span>{entry.name}</span>
              {entry.reason !== undefined && <small>{entry.reason}</small>}
            </button>
            {entry.kind === 'folder' && open && tree(entry.path)}
          </li>
        )
      })}
    </ul>
  )
  return (
    <div className="desk-files">
      <div className="desk-files-head" title={folder}><Folder aria-hidden="true" /><code>{name}</code><span>Read only</span></div>
      <label className="desk-files-filter">
        <Search aria-hidden="true" />
        <input type="search" value={filter} onChange={event => setFilter(event.target.value)} placeholder="Filter the open folders" aria-label="Filter files" />
      </label>
      {error !== '' && <p className="error-line" role="alert">{error}</p>}
      <nav className="desk-files-tree" aria-label={`Files of ${name}`}>
        {matches === undefined
          ? tree('')
          : matches.length === 0
            ? <p className="desk-files-empty">No file in the open folders matches. Open a folder to look in it too.</p>
            : <ul>{matches.map(entry => <li key={entry.path}><button type="button" className="desk-file" data-kind="file" aria-current={picked === entry.path ? 'true' : undefined} onClick={() => onPick(entry.path)} title={entry.path}><FileCode aria-hidden="true" /><span>{entry.path}</span></button></li>)}</ul>}
      </nav>
    </div>
  )
}

const UNAVAILABLE: Readonly<Record<NonNullable<TaskFileRead['reason']>, string>> = {
  protected: 'This file is protected and is not shown.',
  'size-limit': 'This file is too large to show.',
  binary: 'This file is not text.',
  unsupported: 'This kind of file cannot be shown.',
}

/** The file picked on the left, read only, with the app's code view. */
export function ProjectEditor({ projectId, path }: { projectId: string; path: string | undefined }) {
  const [file, setFile] = useState<TaskFileRead>()
  const [error, setError] = useState('')
  useEffect(() => {
    setFile(undefined)
    setError('')
    if (path === undefined) return
    let alive = true
    window.perkos.projects.file(projectId, path).then(read => { if (alive) setFile(read) }, failure => { if (alive) setError(readError(failure)) })
    return () => { alive = false }
  }, [projectId, path])
  if (path === undefined) return <div className="desk-editor desk-editor-empty"><FileCode aria-hidden="true" /><p>Pick a file on the left to read it here.</p></div>
  return (
    <div className="desk-editor">
      <div className="desk-editor-head"><code>{path}</code><span>Read only</span></div>
      {error !== '' && <p className="error-line" role="alert">{error}</p>}
      {file === undefined && error === '' && <p className="desk-files-empty" role="status">Opening…</p>}
      {file !== undefined && (file.reason !== undefined
        ? <p className="desk-files-empty" role="status">{UNAVAILABLE[file.reason]}</p>
        : <CodeView text={file.text ?? ''} path={file.path} label={`Contents of ${file.path}`} />)}
    </div>
  )
}
