import { useEffect, useState } from 'react'
import { agentAccessLines, type AgentAccessResult } from '../../../shared/agent-access'
import type { Bot, Project } from '../../../shared/contract'

export function CheckAccess({ bot, computerId, projectId, disabled, card = false, onChecked }: {
  bot: Bot
  computerId?: string | undefined
  projectId?: string
  disabled?: boolean
  card?: boolean
  onChecked?: (result: AgentAccessResult) => void
}) {
  const [result, setResult] = useState<AgentAccessResult>()
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string>()
  const previous = projectId === undefined || bot.accessCheck?.projectId === projectId ? bot.accessCheck : undefined
  const saved = (result?.at ?? 0) > (previous?.at ?? 0) ? result : previous

  useEffect(() => {
    const off = window.perkos.onEvent(event => {
      const update = computerId === undefined ? event
        : event.type === 'node/event' && event.nodeId === computerId ? event.event : undefined
      if (update?.type !== 'bots') return
      const latest = update.bots.find(agent => agent.id === bot.id)?.accessCheck
      if (latest && latest.at > (saved?.at ?? 0) && (projectId === undefined || latest.projectId === projectId)) {
        setResult(latest)
        setChecking(false)
        setError(undefined)
        onChecked?.(latest)
      }
    })
    return off
  }, [bot.id, computerId, onChecked, projectId, saved?.at])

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
      const target = projectId ?? (computerId === undefined ? await api.projects.list() : await api.nodes.call<Project[]>(computerId, 'projects.list'))
        .find(item => item.folder !== undefined && (bot.orgId === undefined || bot.orgId === item.orgId))?.id
      if (computerId === undefined) await api.bots.checkAccess(bot.id, target)
      else await api.nodes.call(computerId, 'bots.checkAccess', [bot.id, target])
    } catch {
      setChecking(false)
      setError('Could not start the access check. Check this computer’s connection and agent permissions.')
    }
  }

  return (
    <div className="field">
      <button type="button" className="ghost" disabled={disabled || checking} onClick={() => void check()}>
        {checking ? 'Checking access…' : card && projectId === undefined ? 'Check again' : 'Check access'}
      </button>
      {error && <small className="error-line" role="alert">{error}</small>}
      {!card && saved && <div role="status" className="hint">
        <div>Last checked <time dateTime={new Date(saved.at).toISOString()}>{new Date(saved.at).toLocaleString()}</time></div>
        {agentAccessLines(saved).map(line => <div key={line}>{line}</div>)}
      </div>}
    </div>
  )
}
