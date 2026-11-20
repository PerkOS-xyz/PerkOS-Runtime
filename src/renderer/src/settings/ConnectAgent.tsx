import { SettingRow, SettingSelect } from './SettingControls'
import { useEffect, useState } from 'react'
import { agentClients, agentSetup, type AgentClient, type AgentConnection, type AgentLaunch, type AgentPairing } from '../../../shared/agent-setup'

declare global {
  interface Window {
    runtimeAgentConnection?: AgentConnection
  }
}

export function ConnectAgent({ connection, enabled }: { connection: AgentConnection; enabled: boolean }) {
  const [launch, setLaunch] = useState<AgentLaunch>()
  const [pairing, setPairing] = useState<AgentPairing>()
  const [client, setClient] = useState<AgentClient>('claude')
  const [now, setNow] = useState(Date.now)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [connected, setConnected] = useState(false)

  useEffect(() => {
    if (!pairing || connected) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [pairing, connected])

  const setup = launch && agentSetup(launch, client)
  const code = enabled && !connected && pairing && pairing.expiresAt > now ? pairing.code : undefined
  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setFeedback('')
    try {
      await action()
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="devices-mcp" aria-labelledby="devices-mcp-title">
      <div className="devices-switch">
        <div>
          <b id="devices-mcp-title">Connect your agent</b>
          <span>{enabled ? 'Use an MCP client on this computer to coordinate the board.' : 'Turn on access above to pair an MCP client on this computer.'}</span>
        </div>
        <button type="button" className="ghost" disabled={!enabled || busy} onClick={() => void run(async () => {
          const command = launch ?? await connection.launch()
          const opened = command && await connection.pair()
          if (!opened) throw new Error('The desktop app could not open an agent pairing code.')
          setLaunch(command)
          setPairing(opened)
          setNow(Date.now())
          setConnected(false)
        })}>{pairing ? 'Open a new code' : 'Open pairing code'}</button>
      </div>
      {setup && <>
        <SettingRow label="MCP client" help="Choose the client to configure.">
          <SettingSelect label="MCP client" value={client} disabled={busy}
            onChange={value => { setClient(value as AgentClient); setFeedback('') }}
            options={Object.entries(agentClients).map(([value, label]) => ({ value, label }))} />
        </SettingRow>
        <p>{setup.file ? <>Add this entry to <code>{setup.file}</code>, keeping existing settings, then reload the client.</> : 'Use these values for a local stdio server named perkos.'}</p>
        <pre aria-label={agentClients[client] + ' configuration'}>{setup.config}</pre>
        <div className="devices-mcp-actions">
          <button type="button" className="ghost" disabled={busy} onClick={() => void run(async () => {
            await navigator.clipboard.writeText(setup.config)
            setFeedback('Configuration copied.')
          })}>Copy configuration</button>
          <button type="button" className="ghost" disabled={busy || !enabled} onClick={() => void run(async () => {
            if (pairing && await connection.test(pairing.id)) {
              setConnected(true)
              setFeedback('Connected. PerkOS received your agent’s pairing call.')
            } else {
              setFeedback('No pairing call received yet. Ask your agent to call pair with the current code.')
            }
          })}>Test</button>
        </div>
        {code && <p>Ask your agent to call the <code>pair</code> tool on <code>perkos</code> with code <strong>{code}</strong>, then click Test.</p>}
        {enabled && !connected && !code && <p>Open a new pairing code if your agent has not paired yet.</p>}
      </>}
      {feedback && <p role="status">{feedback}</p>}
    </section>
  )
}
