import { useEffect, useState } from 'react'
import type { MediaSettings } from '../../../shared/contract'

export function MediaControls() {
  const [settings, setSettings] = useState<MediaSettings>()
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState('')
  useEffect(() => {
    void window.perkos.media.settings().then(setSettings, (error: unknown) => setNotice(String(error)))
  }, [])

  if (!settings) return notice ? <p className="hint" role="status">{notice}</p> : null
  const update = (changes: Partial<MediaSettings>) => {
    setNotice('')
    setSettings({ ...settings, ...changes })
  }
  const save = async () => {
    setPending(true)
    setNotice('')
    try {
      setSettings(await window.perkos.media.save(settings))
      setNotice('Saved on this computer.')
    } catch (error) { setNotice(String(error)) }
    finally { setPending(false) }
  }
  return <section className="settings-section" aria-labelledby="task-media-title">
    <div className="bm-main">
      <h3 id="task-media-title">Task media</h3>
      <p className="hint">Choose the engines PerkOS agents can use in task worktrees on this computer.</p>
      <label className="field">Image generation
        <select value={settings.image} disabled={pending} onChange={event => update({ image: event.target.value === 'local' ? 'local' : 'off' })}>
          <option value="off">Off</option><option value="local">Local image service</option>
        </select>
      </label>
      {settings.image === 'local' && <>
        <label className="field">Service address
          <input value={settings.origin} disabled={pending} placeholder="http://127.0.0.1:8080" onChange={event => update({ origin: event.target.value })} />
        </label>
        <label className="field">Image model
          <input value={settings.model} disabled={pending} onChange={event => update({ model: event.target.value })} />
        </label>
        <p className="hint">Use a service on this computer that returns a PNG from /v1/images/generations.</p>
      </>}
      <label className="field">Video render
        <select value={settings.render} disabled={pending} onChange={event => update({ render: event.target.value === 'ffmpeg' ? 'ffmpeg' : 'off' })}>
          <option value="off">Off</option><option value="ffmpeg">FFmpeg</option>
        </select>
      </label>
      <button type="button" className="ghost" disabled={pending} onClick={() => void save()}>Save media engines</button>
      {notice && <p className="hint" role="status">{notice}</p>}
    </div>
  </section>
}
