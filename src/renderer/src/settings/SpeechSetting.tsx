import { useEffect, useState, useSyncExternalStore } from 'react'
import { DOWNLOAD_PAUSED, type SpeechStatus } from '../../../shared/speech'
import { setVoiceLive, voiceLive, watchVoiceLive } from '../chat/voice-settings'
import { SettingRow, SettingSwitch } from './SettingControls'

/** Whether this window can hear: the app's own window can, a paired phone or browser cannot, and has no Voice section. */
export const hasVoice = (): boolean => typeof window !== 'undefined' && window.runtimeSpeech !== undefined

const megabytes = (bytes: number): string => `${Math.round(bytes / 1_000_000)} MB`
const LIVE_LABEL = 'Start chats in live conversation'

/** The model that turns speech into text: which one this computer uses, what it costs, and the way to change it. */
export function SpeechSetting() {
  const api = window.runtimeSpeech
  const live = useSyncExternalStore(watchVoiceLive, voiceLive, () => true)
  const [status, setStatus] = useState<SpeechStatus>()
  const [error, setError] = useState('')
  /** A download asked for from this page that has not ended. */
  const [asked, setAsked] = useState(false)
  const read = (): Promise<void> => api === undefined ? Promise.resolve() : api.status().then(setStatus)
  const run = (work: () => Promise<void>): void => { setError(''); void work().then(read).catch(failure => setError(failure instanceof Error ? failure.message : String(failure))) }
  // Read again while the page is open: a download started from the microphone changes what is true here.
  useEffect(() => {
    run(async () => {})
    const timer = window.setInterval(() => { void read().catch(() => {}) }, 2000)
    return () => window.clearInterval(timer)
  }, [])
  const downloading = asked || status?.progress !== undefined
  // A download is read more often, so its number moves.
  useEffect(() => {
    if (!downloading) return
    const timer = window.setInterval(() => { void read().catch(() => {}) }, 400)
    return () => window.clearInterval(timer)
  }, [downloading])
  if (!api) return null
  const download = (): void => {
    setError('')
    setAsked(true)
    void api.ready()
      // Paused by the person: the download ending early is what they asked for, not an error.
      .catch(failure => { const why = failure instanceof Error ? failure.message : String(failure); if (!why.includes(DOWNLOAD_PAUSED)) setError(why) })
      .then(() => { setAsked(false); return read() })
      .catch(() => {})
  }
  const pause = (): void => run(() => api.pause())
  const using = status?.models.find(model => model.id === status.model)
  const better = status === undefined || status.chosen || status.fits === status.model ? undefined : status.models.find(model => model.id === status.fits)
  const here = status === undefined ? 0 : status.models.filter(model => model.installed).length
  /** How much of the model in use arrived before a download stopped, in whole percent. */
  const part = using === undefined || using.installed || using.kept === 0 ? undefined : Math.min(99, Math.floor(100 * using.kept / using.bytes))
  /** A download that stopped half-way left something behind, of the model in use or of the other one. */
  const leftovers = status !== undefined && status.models.some(model => !model.installed && model.kept > 0)
  return <section className="settings-section speech-setting" aria-label="Voice model">
    <h3>Voice model</h3>
    <p>Turns what you say into text. Audio stays on this computer.</p>
    <SettingRow label={LIVE_LABEL} help="Starts listening when microphone access is already allowed.">
      <SettingSwitch label={LIVE_LABEL} checked={live} onChange={setVoiceLive} />
    </SettingRow>
    {status === undefined || using === undefined ? <p>Checking model</p> : <>
      <div className="segmented speech-models" role="radiogroup" aria-label="Voice model">
        {status.models.map(model => (
          <button key={model.id} type="button" role="radio" aria-checked={model.id === status.model} onClick={() => model.id !== status.model && run(() => api.choose(model.id))}>{model.label}, {megabytes(model.bytes)}</button>
        ))}
      </div>
      <p>{using.about}</p>
      <p className="hint">{status.progress !== undefined ? `Downloading, ${status.progress}%.`
        : using.installed ? 'Ready.'
          : asked ? 'Starting the download.'
            : part !== undefined ? `${part < 1 ? 'Less than 1%' : `${part}%`} downloaded. The rest downloads the next time you use the microphone.`
              : 'Downloads the first time you use the microphone.'} {using.credit}, with the Silero voice detector.</p>
      {better !== undefined
        ? <p className="hint">This computer has the memory for the {better.label.toLowerCase()} one, which understands much better. Press {better.label} to use it: it downloads {megabytes(better.bytes)} the first time you use the microphone.</p>
        : !status.chosen && <p className="hint">Picked for this computer by its memory. Press the other one to change it.</p>}
      <div className="speech-actions">
        {!using.installed && (downloading
          ? <button type="button" className="ghost" onClick={pause}>Pause download</button>
          : <button type="button" className="ghost" onClick={download}>{part !== undefined ? 'Continue download' : 'Download now'}</button>)}
        {/* Nothing is removed under a download: the way to stop it is to pause it. */}
        {!downloading && (here > 0 || leftovers) && <button type="button" className="ghost" onClick={() => run(() => api.remove())}>{here > 1 ? 'Remove both voice models' : here === 1 ? 'Remove voice model' : 'Remove what was downloaded'}</button>}
      </div>
    </>}
    {error && <p role="alert">{error}</p>}
  </section>
}
