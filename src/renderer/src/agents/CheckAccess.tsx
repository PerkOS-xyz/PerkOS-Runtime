import { useEffect, useState } from 'react'
import { agentAccessLines, type AgentAccessResult } from '../../../shared/agent-access'
import type { Bot, Project } from '../../../shared/contract'

export function CheckAccess({ bot, computerId, disabled, card = false }: {
  bot: Bot
  computerId?: string | undefined
  disabled?: boolean
  card?: boolean
}) {
  const [result, setResult] = useState<AgentAccessResult>()
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string>()
  const saved = (result?.at ?? 0) > (bot.accessCheck?.at ?? 0) ? result : bot.accessCheck

  useEffect(() => {
    const off = window.perkos.onEvent(event => {
      const update = computerId === undefined ? event
        : event.type === 'node/event' && event.nodeId === computerId ? event.event : undefined
      if (update?.type !== 'bots') return
      const latest = update.bots.find(agent => agent.id === bot.id)?.accessCheck
      if (latest && latest.at > (saved?.at ?? 0)) {
        setResult(latest)
        setChecking(false)
        setError(undefined)
      }
    })
    return off
  }, [bot.id, computerId, saved?.at])

  useEffect(() => {
    if (!checking) return
    const timer = setTimeout(() => {
      setChecking(false)
      setError('The access check did not report back. Check the computer connection and try again.')
    }, 4 * 60_000)
    return () => clearTimeout(timer)
  }, [checking])

  const check = async (): Promise<void> => {
    setChecking(true)
    setError(undefined)
    try {
      const api = window.perkos
      const projects = computerId === undefined ? await api.projects.list() : await api.nodes.call<Project[]>(computerId, 'projects.list')
      const project = projects.find(item => item.folder !== undefined && (bot.orgId === undefined || bot.orgId === item.orgId))
      if (computerId === undefined) await api.bots.checkAccess(bot.id, project?.id)
      else await api.nodes.call(computerId, 'bots.checkAccess', [bot.id, project?.id])
    } catch {
      setChecking(false)
      setError('Could not start the access check. Check this computer’s connection and agent permissions.')
    }
  }

  return (
    <div className="field">
      <button type="button" className="ghost" disabled={disabled || checking} onClick={() => void check()}>
        {checking ? 'Checking access…' : card ? 'Check again' : 'Check access'}
      </button>
      {error && <small className="error-line" role="alert">{error}</small>}
      {!card && saved && <div role="status" className="hint">
        <div>Last checked <time dateTime={new Date(saved.at).toISOString()}>{new Date(saved.at).toLocaleString()}</time></div>
        {agentAccessLines(saved).map(line => <div key={line}>{line}</div>)}
      </div>}
    </div>
  )
}
