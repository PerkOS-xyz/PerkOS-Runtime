import { type FormEvent, useState } from 'react'
import { FolderOpen, X } from 'lucide-react'
import type { FolderInfo } from '../../../shared/contract'

let asked: Promise<FolderInfo> | undefined

/**
 * How this device chooses folders on the computer: asked once, then kept.
 * @returns whether the native picker works here, and the home folder for the path field's example.
 */
export function folderInfo(): Promise<FolderInfo> {
  asked ??= window.perkos.folders.info().catch((error: unknown) => {
    asked = undefined
    throw error
  })
  return asked
}

/**
 * Choose a folder: the native picker on the computer itself, or the path
 * field from a linked computer, which has none here.
 * @param pick - opens the native picker.
 * @param typePath - shows the path field, with the computer's example path.
 */
export async function chooseFolder(pick: () => Promise<void>, typePath: (example: string) => void): Promise<void> {
  const info = await folderInfo()
  if (info.picker) await pick()
  else typePath(info.example)
}

/**
 * A small inline field for a folder's full path, where there is no folder
 * picker (another computer). The computer that owns the
 * folder checks it; its sentence shows under the field when it refuses.
 */
export function FolderPathField({ example, current, onChoose, onCancel }: {
  example: string
  current?: string | undefined
  onChoose: (path: string) => Promise<unknown>
  onCancel: () => void
}) {
  const [path, setPath] = useState(current ?? '')
  const [problem, setProblem] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    setBusy(true)
    setProblem(undefined)
    onChoose(path).catch((error: unknown) => setProblem(error instanceof Error ? error.message : String(error))).finally(() => setBusy(false))
  }
  return (
    <form className="folder-path" onSubmit={submit}>
      <div className="folder-chip" data-set="false">
        <FolderOpen size={14} aria-hidden="true" />
        <input
          type="text"
          value={path}
          placeholder={example}
          aria-label="The folder's full path on the computer"
          autoFocus
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={event => setPath(event.target.value)}
          onKeyDown={event => { if (event.key === 'Escape') onCancel() }}
        />
        <button type="submit" className="folder-link" disabled={busy || path.trim() === ''}>Work here</button>
        <button type="button" className="folder-clear" aria-label="Cancel" title="Cancel" onClick={onCancel}>
          <X size={13} aria-hidden="true" />
        </button>
      </div>
      {problem !== undefined && <p className="error-line folder-path-problem" role="alert">{problem}</p>}
    </form>
  )
}
