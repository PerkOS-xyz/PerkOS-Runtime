import type { RunAssignment } from '../../../shared/work-assignments'
import { agentModel } from '../../../shared/model'
import { MessageSquare, Plus, Users } from 'lucide-react'
import type { AgentLoad, Bot, Org, RuntimeStatus } from '../../../shared/contract'
import { SPARKY_AVATAR } from '../../../shared/avatars'
import { AgentOrb } from '../avatars/AgentOrb'
import { useOnDevice } from '../remote/device'
import { useEntry } from '../snapshots'
import { workStore } from '../work/work-store'

const STAGES: Array<{ key: keyof Omit<AgentLoad, 'botId' | 'current'>; label: string }> = [
  { key: 'backlog', label: 'Backlog' },
  { key: 'working', label: 'Working' },
  { key: 'review', label: 'Review' },
  { key: 'done', label: 'Done' },
]

/**
 * The Agents tab: the business's team at a glance. Each agent with the model
 * it thinks with, what it is doing now and its share of the work in every
 * project. Sparky works for every business, so it is always here.
 */
export function AgentsView({ agents, org, runtimes, loads, work, live, onChat, onEdit, onNew }: {
  agents: Bot[]
  org: Org | undefined
  runtimes: RuntimeStatus[]
  loads: AgentLoad[] | undefined
  work: RunAssignment[]
  /** Agents answering in a chat now. */
  live: Set<string>
  onChat: (botId: string) => void
  onEdit: (bot: Bot) => void
  onNew: () => void
}) {
  // Agents are made and changed at a computer: a paired phone or browser sees them and talks to them.
  const onDevice = useOnDevice()
  return (
    <main className="stage overview">
      <header className="stage-head">
        <span className="head-tile"><Users aria-hidden="true" /></span>
        <div>
          <h1>Agents</h1>
          <div className="source">{agents.length} {agents.length === 1 ? 'agent' : 'agents'} in {org?.name ?? 'this business'} · Sparky works for every business</div>
        </div>
        <div className="head-actions">
          {!onDevice && <button type="button" className="primary" onClick={onNew}>+ New agent</button>}
        </div>
      </header>
      <div className="overview-scroll">
        <ul className="overview-grid">
          {agents.map((agent, index) => {
            const runtime = runtimes.find(item => item.id === agent.runtime)
            const load = loads?.find(item => item.botId === agent.id)
            const run = work.find(item => item.agentId === agent.id && item.state === 'working')
            const busy = run !== undefined || live.has(agent.id)
            const model = agentModel(agent)
            const doing = run !== undefined ? `Working on ${load?.current ?? 'a task'}`
              : live.has(agent.id) ? 'Answering in a chat'
              : load?.current !== undefined ? `In progress: ${load.current}`
              : (load?.review ?? 0) > 0 ? `${load?.review} waiting for your review`
              : runtime?.state === 'ready' ? 'Free for the next task' : runtime?.detail ?? 'Its model is not available.'
            return (
              <li key={agent.id} style={{ animationDelay: `${index * 45}ms` }}>
                <article className="agent-card" data-busy={busy} data-sparky={agent.avatar === SPARKY_AVATAR}>
                  <button type="button" className="agent-card-main" onClick={() => onChat(agent.id)} aria-label={`Chat with ${agent.name}`}>
                    <AgentOrb name={agent.name} role={agent.role} {...(agent.avatar === undefined ? {} : { avatar: agent.avatar })} size={68} status={runtime?.state === 'ready' ? 'available' : null} thinking={busy} />
                    <span className="agent-card-text">
                      <span className="agent-card-name">{agent.name}</span>
                      <span className="agent-card-role">{agent.avatar === SPARKY_AVATAR ? 'Coordinator' : agent.role === '' ? 'Generalist' : agent.role}</span>
                      <span className="agent-card-model" title={`${runtime?.label ?? agent.runtime}${model === '' ? '' : ` · ${model}`}`}><i className="dot" data-state={runtime?.state ?? 'unavailable'} /><span>{runtime?.label ?? agent.runtime}{model === '' ? '' : ` · ${model}`}</span></span>
                    </span>
                  </button>
                  <AgentDoing taskId={run?.taskId} busy={busy} fallback={doing} />
                  <dl className="agent-card-load">
                    {STAGES.map(stage => (
                      <div key={stage.key} data-stage={stage.key}>
                        <dt>{stage.label}</dt>
                        <dd>{load?.[stage.key] ?? 0}</dd>
                      </div>
                    ))}
                  </dl>
                  <footer className="agent-card-foot">
                    <button type="button" className="ghost icon-label" onClick={() => onChat(agent.id)}><MessageSquare aria-hidden="true" />Chat</button>
                    {!onDevice && <button type="button" className="ghost" onClick={() => onEdit(agent)}>Edit</button>}
                  </footer>
                </article>
              </li>
            )
          })}
          {!onDevice && <li style={{ animationDelay: `${agents.length * 45}ms` }}>
            <button type="button" className="overview-new" onClick={onNew}>
              <Plus aria-hidden="true" />
              <span>New agent</span>
              <small>Give it a role and a model; it joins {org?.name ?? 'this business'}.</small>
            </button>
          </li>}
        </ul>
      </div>
    </main>
  )
}

function AgentDoing({ taskId, busy, fallback }: { taskId?: string; busy: boolean; fallback: string }) {
  const activity = useEntry(workStore, taskId)?.activity
  return <p className="agent-card-doing" data-busy={busy}>{activity?.startsWith('Reviewing ') ? activity : fallback}</p>
}
