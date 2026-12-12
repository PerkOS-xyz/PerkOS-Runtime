import { useEffect, useState } from 'react'
import { FOLDER_DELIVERY_FILE, type FolderDeliveryFile } from '../../../shared/folder-delivery'

function previewText(bytes: Uint8Array): string | undefined {
  if (bytes.length > 200_000) return undefined
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return /[\x00-\x08\x0e-\x1f]/.test(text) ? undefined : text
  } catch { return undefined }
}

export function FolderDeliveryCopy({ taskId, runId, file, origin, load, onRequestChanges, onComment }: {
  taskId: string; runId: string; file: FolderDeliveryFile; origin?: string; load?: () => Promise<string>;
  onRequestChanges?: () => void; onComment?: () => void
}) {
  const [open, setOpen] = useState(false)
  const [copy, setCopy] = useState<{ text?: string; url: string }>()
  const [error, setError] = useState<string>()
  const { path, sha256 } = file
  useEffect(() => {
    if (!open) return
    setCopy(undefined)
    setError(undefined)
    let active = true
    let url: string | undefined
    const request = load ? load() : origin === undefined ? window.perkos.tasks.folderDeliveryFile(taskId, runId, path)
      : window.perkos.nodes.call<string>(origin, FOLDER_DELIVERY_FILE, [taskId, runId, path])
    void request.then(base64 => {
      if (!active) return
      const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0))
      url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
      setCopy({ text: previewText(bytes), url })
    }).catch((failure: unknown) => {
      if (active) setError(failure instanceof Error ? failure.message : String(failure))
    })
    return () => {
      active = false
      if (url !== undefined) URL.revokeObjectURL(url)
    }
  }, [open, taskId, runId, path, sha256, origin, load])
  const name = path.split('/').at(-1)
  if (!open) return <button type="button" className="ghost" onClick={() => setOpen(true)}>Open saved copy of {name}</button>
  return <div>
    <button type="button" className="ghost" onClick={() => { setOpen(false); setCopy(undefined); setError(undefined) }}>Close saved copy of {name}</button>
    {error !== undefined ? <p role="alert">{error}</p> : copy === undefined ? <p role="status">Opening saved copy…</p> : <>
      {copy.text !== undefined && <pre className="work-text">{copy.text}</pre>}
      <a href={copy.url} download={name}>Download saved copy of {name}</a>
      {onRequestChanges && <button type="button" className="ghost" onClick={onRequestChanges}>Request changes to {name}</button>}
      {onComment && <button type="button" className="ghost" onClick={onComment}>Comment on {name}</button>}
    </>}
  </div>
}
