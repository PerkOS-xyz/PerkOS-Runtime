import { SettingRow, SettingSelect } from './SettingControls'
import { useEffect, useState } from 'react'
import {
  agentClients, agentInvitationPrompt, agentPermissions,
  type AgentClient, type AgentConnection, type AgentPermission, type ConnectedAgent,
} from '../../../shared/agent-setup'
import type { Project } from '../../../shared/contract'
import { BOARD_POLL_MS } from '../work/activity-store'

declare global {
  interface Window {
    runtimeAgentConnection?: AgentConnection
  }
}

export function ConnectAgent({ connection, enabled }: { connection: AgentConnection; enabled: boolean }) {
  const [client, setClient] = useState<AgentClient>('claude')
  const [permission, setPermission] = useState<AgentPermission>('view')
  const [projects, setProjects] = useState<Project[]>([])
  const [projectId, setProjectId] = useState('')
  const [agents, setAgents] = useState<ConnectedAgent[]>([])
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')

  useEffect(() => {
    let active = true
    const refresh = () => void connection.list?.().then(value => {
      if (active) setAgents(value)
    }, failure => { if (active) setFeedback(String(failure)) })
    const off = window.perkos.onEvent(event => { if (event.type === 'remote') refresh() })
    refresh()
    const timer = setInterval(refresh, BOARD_POLL_MS)
    return () => { active = false; off(); clearInterval(timer) }
  }, [connection])

  const needsProjects = permission === 'work' || agents.some(agent => agent.projectId !== undefined)
  useEffect(() => {
    if (!needsProjects) return
    let active = true
    void window.perkos.projects.list().then(value => { if (active) setProjects(value) },
      failure => { if (active) setFeedback(String(failure)) })
    return () => { active = false }
  }, [needsProjects])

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
          <b id="devices-mcp-title">Connect local agents</b>
          <span>{enabled ? 'Paste the invitation prompt into your agent session within 15 minutes.' : 'Turn on remote access above to issue invitations.'}</span>
        </div>
        <button type="button" className="primary" disabled={!enabled || busy || (permission === 'work' && !projects.some(project => project.id === projectId))}
          onClick={() => void run(async () => {
            const launch = await connection.launch()
            const invitation = launch && await connection.pair(permission, permission === 'work' ? projectId : undefined)
            if (!launch || !invitation) throw new Error('The desktop app could not create an invitation.')
            await navigator.clipboard.writeText(agentInvitationPrompt(launch, client, invitation, permission))
            setFeedback('Invitation copied. Paste it into your agent session.')
          })}>Copy invitation prompt</button>
      </div>
      <SettingRow label="MCP client" help={null}>
        <SettingSelect label="MCP client" value={client} disabled={busy}
          onChange={value => setClient(value as AgentClient)}
          options={Object.entries(agentClients).map(([value, label]) => ({ value, label }))} />
      </SettingRow>
      <SettingRow label="Agent permission" help={null}>
        <SettingSelect label="Agent permission" value={permission} disabled={busy}
          onChange={value => setPermission(value as AgentPermission)}
          options={Object.entries(agentPermissions).map(([value, label]) => ({ value, label }))} />
      </SettingRow>
      {permission === 'coordinate' && <p className="hint">A coordinator paired while you are signed in can send and read your Support reports from this computer.</p>}
      {permission === 'work' && <SettingRow label="Project or board" help={null}>
        <SettingSelect label="Project or board" value={projectId} disabled={busy}
          onChange={setProjectId} options={[{ value: '', label: 'Choose a project or board' },
            ...projects.map(project => ({ value: project.id, label: project.name }))]} />
      </SettingRow>}
      {agents.length > 0 && <ul className="devices-list" aria-label="Connected local agents">
        {agents.map(agent => <li key={agent.id}>
          <div>
            <b>{agent.name}</b>
            <span>{agentPermissions[agent.permission]}{agent.projectId && ' · ' + (projects.find(project => project.id === agent.projectId)?.name ?? agent.projectId)}</span>
            {agent.manageAgents && <span>May create and edit agents</span>}
            {agent.removeProjects && <span>May delete projects</span>}
            <span>{agent.lastCallAt === undefined ? 'No call recorded' : 'Last call ' + new Date(agent.lastCallAt).toLocaleString()}</span>
          </div>
          <button type="button" className="ghost" disabled={busy} aria-label={'Revoke ' + agent.name}
            onClick={() => void run(async () => {
              await window.perkos.remote.revoke(agent.id)
              setAgents(current => current.filter(each => each.id !== agent.id))
            })}>Revoke</button>
        </li>)}
      </ul>}
      {feedback && <p role="status">{feedback}</p>}
    </section>
  )
}
