import { useEffect, useState } from 'react'

export function SpeechSetting() {
  const api = window.runtimeSpeech
  const [status, setStatus] = useState<{ installed: boolean; bytes: number }>()
  const [error, setError] = useState('')
  useEffect(() => { void api?.status().then(setStatus).catch(failure => setError(String(failure))) }, [])
  if (!api) return null
  return <section className="settings-section" aria-label="Voice model">
    <h3>Voice model</h3>
    <p>Whisper tiny multilingual with Silero VAD. English and Spanish. Audio stays on this computer.</p>
    <p>{status ? `${(status.bytes / 1_000_000).toFixed(1)} MB · ${status.installed ? 'Ready' : 'Downloads on first dictation'}` : 'Checking model'}</p>
    {status?.installed && <button type="button" className="ghost" onClick={() => void api.remove().then(() => api.status()).then(setStatus).catch(failure => setError(String(failure)))}>Remove voice model</button>}
    {error && <p role="alert">{error}</p>}
  </section>
}
