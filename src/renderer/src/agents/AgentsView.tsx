import { agentAccessBlock } from '../../../shared/agent-access'
import { CheckAccess } from './CheckAccess'
import { agentModel, modelEffort } from '../../../shared/model'
import { modelRouteClass, ROUTE_CLASS_LABELS } from '../../../shared/model-choice'
import { useState } from 'react'
import { MessageSquare, Plus, Users } from 'lucide-react'
import type { Bot, NodeView, Org, RuntimeStatus } from '../../../shared/contract'
import { SPARKY_AVATAR } from '../../../shared/avatars'
import { AgentOrb } from '../avatars/AgentOrb'
import { useOnDevice } from '../remote/device'
import { useEntry } from '../snapshots'
import { workStore } from '../work/work-store'
import type { NodeTeam } from '../nodes/useNodes'
import { agentActivity, type AgentActivity } from './agentActivity'
import { AgentTaskCounts, AgentWeekLine } from './AgentTaskCounts'
import { useActivityStats } from './useActivityStats'

interface AgentSection {
  node?: NodeView
  agents: Bot[]
  runtimes: RuntimeStatus[]
  activity: AgentActivity | undefined
}

export function AgentsView({ local, nodes, teams, activity, org, onChat, onEdit, onNew }: {
  local: AgentSection
  nodes: NodeView[]
  teams: Record<string, NodeTeam>
  activity: Record<string, AgentActivity>
  org: Org | undefined
  onChat: (botId: string, node?: NodeView) => void
  onEdit: (bot: Bot, node?: NodeView) => void
  onNew: () => void
}) {
  const onDevice = useOnDevice()
  const statsFor = useActivityStats(nodes)
  const [filter, setFilter] = useState<string>()
  const sections: AgentSection[] = [local, ...nodes.map(node => ({
    node,
    agents: teams[node.id]?.bots ?? [],
    runtimes: teams[node.id]?.runtimes ?? [],
    activity: activity[node.id],
  }))]
  const groups = sections.map(({ node, agents, runtimes, activity }) => {
    const cards = agents.map(agent => {
      const runtime = runtimes.find(item => item.id === agent.runtime)
      const taskId = node === undefined ? activity?.work.find(run => run.agentId === agent.id && run.state === 'working')?.taskId : undefined
      return { agent, runtime, taskId, ...agentActivity(agent.id, activity, runtime, node) }
    })
    return { key: node === undefined ? 'local' : `node:${node.id}`, node, cards, working: cards.filter(card => card.busy).length }
  })
  const total = groups.reduce((sum, group) => sum + group.cards.length, 0)
  const working = groups.reduce((sum, group) => sum + group.working, 0)
  const selected = groups.find(group => group.key === filter)
  return (
    <main className="stage overview">
      <header className="stage-head">
        <span className="head-tile"><Users aria-hidden="true" /></span>
        <div>
          <h1>Agents</h1>
          <div className="source">{total} {total === 1 ? 'agent' : 'agents'} on {groups.length} {groups.length === 1 ? 'computer' : 'computers'} · {working} working now</div>
        </div>
        <div className="head-actions">
          {!onDevice && <button type="button" className="primary" onClick={onNew}>+ New agent</button>}
        </div>
      </header>
      <div className="overview-scroll">
        <div className="agents-filters" role="group" aria-label="Filter by computer">
          <button type="button" className="ghost" aria-pressed={selected === undefined} onClick={() => setFilter(undefined)}>All <span>{working} working</span></button>
          {groups.map(group => (
            <button key={group.key} type="button" className="ghost" aria-pressed={group === selected} onClick={() => setFilter(group.key)}>{group.node?.name ?? 'This computer'} <span>{group.working} working</span></button>
          ))}
        </div>
        {(selected === undefined ? groups : [selected]).map(({ key, node, cards }) => {
          const name = node?.name ?? 'This computer'
          const offline = node?.state === 'offline'
          const stats = statsFor(node)
          return (
            <section key={key} className="agents-section" aria-label={name}>
              <h2>{name}{node !== undefined && <small>{offline ? 'Offline' : 'Online'}</small>}</h2>
              {node !== undefined && cards.length === 0 && <p className="hint">{offline ? 'No saved agents' : teams[node.id] === undefined ? 'Loading agents…' : 'No agents'}</p>}
              <ul className="overview-grid">
                {cards.map(({ agent, runtime, load, busy, doing, taskId }, index) => {
                  const blocked = agentAccessBlock(agent.accessCheck)
                  const week = stats?.week[agent.id]
                  const routeClass = runtime === undefined ? agent.routeClass : modelRouteClass(runtime, agent.model)
                  const model = agentModel(agent) + (agent.effort && !offline && runtime?.state === 'ready' && (runtime.modelCatalog !== undefined || runtime.effortLevels !== undefined) && !agent.observedRuntime?.effort && !modelEffort(runtime, agent.model, agent.effort) && !agent.observedRuntime?.effortUnavailable ? ' · Effort unavailable on this computer' : '')
                  return (
                    <li key={agent.id} style={{ animationDelay: `${index * 45}ms` }}>
                      <article className="agent-card" data-busy={busy} data-offline={offline} data-sparky={agent.avatar === SPARKY_AVATAR}>
                        <button type="button" className="agent-card-main" onClick={() => onChat(agent.id, node)} aria-label={`Chat with ${agent.name}${node === undefined ? '' : ` on ${node.name}`}`}>
                          <AgentOrb name={agent.name} role={agent.role} {...(agent.avatar === undefined ? {} : { avatar: agent.avatar })} size={68} status={!offline && runtime?.state === 'ready' ? 'available' : null} thinking={busy} />
                          <span className="agent-card-text">
                            <span className="agent-card-name">{agent.name}</span>
                            <span className="agent-card-role">{agent.avatar === SPARKY_AVATAR ? 'Coordinator' : agent.role === '' ? 'Generalist' : agent.role}</span>
                            <span className="agent-card-model" title={`${runtime?.label ?? agent.runtime}${model === '' ? '' : ` · ${model}`}`}><i className="dot" data-state={offline ? 'unavailable' : runtime?.state ?? 'unavailable'} /><span>{runtime?.label ?? agent.runtime}{model === '' ? '' : ` · ${model}`}</span></span>
                            <span className="agent-card-model">{routeClass === undefined ? 'Unknown route class' : ROUTE_CLASS_LABELS[routeClass]}</span>
                          </span>
                        </button>
                        <AgentDoing taskId={taskId} busy={busy} fallback={doing} />
                        {blocked && <p className="agent-card-doing">{blocked}</p>}
                        {blocked && !onDevice && <CheckAccess bot={agent} computerId={node?.id} disabled={offline} card />}
                        {!offline && (node === undefined || activity[node.id] !== undefined) && <AgentTaskCounts load={load} done={stats === undefined ? undefined : week?.done ?? 0} />}
                        <AgentWeekLine week={week} role={agent.role} />
                        <footer className="agent-card-foot">
                          <button type="button" className="ghost icon-label" onClick={() => onChat(agent.id, node)}><MessageSquare aria-hidden="true" />Chat</button>
                          {!onDevice && <button type="button" className="ghost" disabled={offline} onClick={() => onEdit(agent, node)}>Edit</button>}
                        </footer>
                      </article>
                    </li>
                  )
                })}
                {!onDevice && node === undefined && <li style={{ animationDelay: `${cards.length * 45}ms` }}>
                  <button type="button" className="overview-new" onClick={onNew}>
                    <Plus aria-hidden="true" />
                    <span>New agent</span>
                    <small>Give it a role and a model; it joins {org?.name ?? 'this business'}.</small>
                  </button>
                </li>}
              </ul>
            </section>
          )
        })}
      </div>
    </main>
  )
}

function AgentDoing({ taskId, busy, fallback }: { taskId?: string; busy: boolean; fallback: string }) {
  const activity = useEntry(workStore, taskId)?.activity
  return <p className="agent-card-doing" data-busy={busy}>{activity?.startsWith('Reviewing ') ? activity : fallback}</p>
}
