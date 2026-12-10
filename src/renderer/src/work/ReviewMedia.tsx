import { useEffect, useState } from 'react'
import type { TaskMedia } from '../../../shared/contract'

function mediaUrl(base64: string, mime: string): string {
  const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0))
  return URL.createObjectURL(new Blob([bytes], { type: mime }))
}

export function ReviewMedia({ taskId, media }: { taskId: string; media: TaskMedia }) {
  const [open, setOpen] = useState(false)
  const [asset, setAsset] = useState<{ source: string; recipe: string; captions?: string }>()
  const [error, setError] = useState('')
  const { path, hash, mime } = media
  useEffect(() => {
    if (!open) return
    setAsset(undefined)
    setError('')
    let active = true
    let source: string | undefined
    let captions: string | undefined
    let recipe: string | undefined
    void window.perkos.tasks.media(taskId, path, hash).then(result => {
      if (!active) return
      source = mediaUrl(result.base64, mime)
      if (result.captions) captions = URL.createObjectURL(new Blob([result.captions], { type: 'text/vtt' }))
      recipe = URL.createObjectURL(new Blob([result.recipe], { type: 'application/json' }))
      setAsset({ source, recipe, captions })
    }).catch((failure: unknown) => { if (active) setError(String(failure)) })
    return () => {
      active = false
      if (source) URL.revokeObjectURL(source)
      if (captions) URL.revokeObjectURL(captions)
      if (recipe) URL.revokeObjectURL(recipe)
    }
  }, [taskId, path, hash, mime, open])

  const name = path.split('/').at(-1)
  return <div className="proof-shot">
    {open ? (
      <>
        <button type="button" className="ghost" onClick={() => { setOpen(false); setAsset(undefined); setError('') }}>Close media preview</button>
        {error && <span role="status">{error}</span>}
        {!asset && !error && <span role="status">Opening {name}…</span>}
        {asset && <>
          {mime === 'image/png'
            ? <img className="proof-thumbnail" src={asset.source} alt={name} />
            : <video className="proof-thumbnail" aria-label={name} controls preload="metadata" src={asset.source}>
              {asset.captions && <track kind="captions" label="Captions" src={asset.captions} default />}
            </video>}
          <a href={asset.source} download={name}>Download {name}</a>
          <a href={asset.recipe} download="recipe.json">Download recipe</a>
        </>}
      </>
    ) : <button type="button" className="ghost" onClick={() => setOpen(true)}>Open {name}</button>}
    <span>{media.path} · Recipe {media.recipe}</span>
  </div>
}
