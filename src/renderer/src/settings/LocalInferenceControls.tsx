import { useEffect, useState } from 'react'
import type { LocalInferenceConnection, LocalInferenceProtocol } from '../../../shared/contract'

export function LocalInferenceControls({ model }: { model?: string }) {
  const api = window.runtimeInference
  const [connection, setConnection] = useState<LocalInferenceConnection | null>(null)
  const [protocol, setProtocol] = useState<LocalInferenceProtocol>('chat')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let present = true
    void api?.status().then(value => { if (present) setConnection(value) }, () => {})
    return () => { present = false }
  }, [api])

  if (api === undefined) return null
  const base = connection === null ? '' : connection.origin + (protocol === 'messages' ? '' : '/v1')
  const run = async (operation: () => Promise<string>) => {
    setBusy(true)
    setFeedback('')
    setFailed(false)
    try { setFeedback(await operation()) }
    catch (error) {
      setFailed(true)
      setFeedback(error instanceof Error ? error.message : String(error))
    } finally { setBusy(false) }
  }
  const copy = (value: string, label: string) => void run(async () => {
    await navigator.clipboard.writeText(value)
    return label
  })

  return (
    <div className="bm-row">
      <div className="bm-main">
        <strong>Local inference API</strong>
        <p className="hint">Connect clients on this computer to your selected local model. The address and key change when you restart the API.</p>
        {connection === null && model === undefined && <p className="hint">Choose an installed local model to start the API.</p>}
        {connection !== null && <>
          <label className="field">Client API
            <select value={protocol} onChange={event => setProtocol(event.target.value as LocalInferenceProtocol)}>
              <option value="chat">Chat Completions</option>
              <option value="responses">Responses</option>
              <option value="messages">Messages</option>
            </select>
          </label>
          <p><code>{base}</code></p>
          {model !== undefined && <p>Model <code>{model}</code></p>}
          <button type="button" className="ghost" disabled={busy} onClick={() => copy(base, 'Address copied.')}>Copy address</button>
          <button type="button" className="ghost" disabled={busy} onClick={() => copy(connection.key, 'API key copied.')}>Copy API key</button>
          <button type="button" className="ghost" disabled={busy} onClick={() => void run(async () => {
            const model = await api.test(protocol)
            return `Connection verified with ${model}.`
          })}>Test connection</button>
          <button type="button" className="ghost" disabled={busy} onClick={() => void run(async () => {
            await api.stop()
            setConnection(null)
            return 'Local API stopped.'
          })}>Stop API</button>
        </>}
        {feedback && <p className={failed ? 'error-line' : 'hint'} role={failed ? 'alert' : 'status'}>{feedback}</p>}
      </div>
      {connection === null && <button type="button" className="ghost" disabled={busy || model === undefined} onClick={() => void run(async () => {
        setConnection(await api.start())
        return 'Local API started.'
      })}>Start API</button>}
    </div>
  )
}
