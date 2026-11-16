import { useEffect, useState } from 'react'
import type { SpeechStatus } from '../../../shared/speech'

/** Whether this window can hear: the app's own window can, a paired phone or browser cannot, and has no Voice tab. */
export const hasVoice = (): boolean => typeof window !== 'undefined' && window.runtimeSpeech !== undefined

const megabytes = (bytes: number): string => `${Math.round(bytes / 1_000_000)} MB`

/** The model that turns speech into text: which one this computer uses, what it costs, and the way to change it. */
export function SpeechSetting() {
  const api = window.runtimeSpeech
  const [status, setStatus] = useState<SpeechStatus>()
  const [error, setError] = useState('')
  const read = (): Promise<void> => api === undefined ? Promise.resolve() : api.status().then(setStatus)
  const run = (work: () => Promise<void>): void => { setError(''); void work().then(read).catch(failure => setError(failure instanceof Error ? failure.message : String(failure))) }
  // Read again while the page is open: a download started from the microphone changes what is true here.
  useEffect(() => {
    run(async () => {})
    const timer = window.setInterval(() => { void read().catch(() => {}) }, 2000)
    return () => window.clearInterval(timer)
  }, [])
  if (!api) return null
  const using = status?.models.find(model => model.id === status.model)
  const better = status === undefined || status.chosen || status.fits === status.model ? undefined : status.models.find(model => model.id === status.fits)
  return <section className="settings-section speech-setting" aria-label="Voice model">
    <h3>Voice model</h3>
    <p>Turns what you say into text. Audio stays on this computer.</p>
    {status === undefined || using === undefined ? <p>Checking model</p> : <>
      <div className="segmented speech-models" role="radiogroup" aria-label="Voice model">
        {status.models.map(model => (
          <button key={model.id} type="button" role="radio" aria-checked={model.id === status.model} onClick={() => model.id !== status.model && run(() => api.choose(model.id))}>{model.label}, {megabytes(model.bytes)}</button>
        ))}
      </div>
      <p>{using.about}</p>
      <p className="hint">{status.progress !== undefined ? `Downloading, ${status.progress}%.` : using.installed ? 'Ready.' : 'Downloads the first time you use the microphone.'} {using.credit}, with the Silero voice detector.</p>
      {better !== undefined
        ? <p className="hint">This computer has the memory for the {better.label.toLowerCase()} one, which understands much better. Press {better.label} to use it: it downloads {megabytes(better.bytes)} the first time you use the microphone.</p>
        : !status.chosen && <p className="hint">Picked for this computer by its memory. Press the other one to change it.</p>}
      {status.models.some(model => model.installed) && <button type="button" className="ghost" onClick={() => run(() => api.remove())}>{status.models.filter(model => model.installed).length > 1 ? 'Remove both voice models' : 'Remove voice model'}</button>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>
}
