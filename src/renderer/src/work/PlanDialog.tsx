import { useCallback, useEffect, useState } from 'react'
import type { Bot, PlannedTask, Project } from '../../../shared/contract'
import { sparkyOf } from '../../../shared/setup'
import { AgentOrb } from '../avatars/AgentOrb'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

/**
 * Sparky proposes tasks for the project's team. Nothing is added until the
 * person picks which proposals to keep.
 */
export function PlanDialog({ project, agents, onClose }: { project: Project; agents: Bot[]; onClose: () => void }) {
  const [plan, setPlan] = useState<PlannedTask[] | undefined>()
  const [keep, setKeep] = useState<boolean[]>([])
  const [error, setError] = useState<string | undefined>()
  const [adding, setAdding] = useState(false)
  const sparky = sparkyOf(agents)

  const ask = useCallback((): void => {
    setPlan(undefined)
    setError(undefined)
    window.perkos.projects.plan(project.id).then(
      proposals => {
        setPlan(proposals)
        setKeep(proposals.map(() => true))
      },
      (failure: unknown) => setError(reason(failure)),
    )
  }, [project.id])
  useEffect(ask, [ask])

  const add = (): void => {
    if (plan === undefined) return
    setAdding(true)
    setError(undefined)
    const chosen = plan.filter((_, index) => keep[index] === true)
    chosen.reduce<Promise<unknown>>((chain, task) => chain.then(() => window.perkos.tasks.create({ projectId: project.id, ...task })), Promise.resolve())
      .then(onClose, (failure: unknown) => setError(reason(failure)))
      .finally(() => setAdding(false))
  }
  const count = keep.filter(Boolean).length

  return (
    <div className="scrim" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }} onKeyDown={event => { if (event.key === 'Escape') onClose() }}>
      <div className="dialog plan-dialog" role="dialog" aria-modal="true" aria-labelledby="plan-title">
        <h2 id="plan-title">
          {sparky !== undefined && <AgentOrb name={sparky.name} role={sparky.role} {...(sparky.avatar === undefined ? {} : { avatar: sparky.avatar })} size={44} thinking={plan === undefined && error === undefined} />}
          Plan {project.name}
        </h2>
        {plan === undefined && error === undefined && <p className="dialog-lead" role="status">Sparky is reading the goal and the team, and planning the work…</p>}
        {error !== undefined && <p className="error-line" role="alert">{error}</p>}
        {plan !== undefined && (
          <>
            <p className="dialog-lead">{plan.length === 0 ? 'Sparky has nothing to add right now.' : 'Keep the tasks you want on the board. Nothing starts until you start it.'}</p>
            <ul className="plan-list">
              {plan.map((task, index) => {
                const agent = agents.find(item => item.id === task.agentId)
                return (
                  <li key={`${task.name}-${index}`}>
                    <label className="plan-item" data-keep={keep[index] === true}>
                      <input type="checkbox" checked={keep[index] === true} onChange={event => setKeep(current => current.map((value, at) => (at === index ? event.target.checked : value)))} />
                      <span className="plan-text">
                        <span className="plan-name">{task.name}</span>
                        {task.prompt !== '' && <span className="plan-prompt">{task.prompt}</span>}
                      </span>
                      <span className="plan-meta">
                        <span className="priority" data-priority={task.priority}>{task.priority}</span>
                        {agent === undefined
                          ? <span className="board-card-agent muted">Nobody yet</span>
                          : <span className="board-card-agent"><AgentOrb name={agent.name} role={agent.role} {...(agent.avatar === undefined ? {} : { avatar: agent.avatar })} size={22} />{agent.name}</span>}
                      </span>
                    </label>
                  </li>
                )
              })}
            </ul>
          </>
        )}
        <div className="dialog-actions">
          {(plan !== undefined || error !== undefined) && <button type="button" className="ghost" onClick={ask}>Ask again</button>}
          <span className="dialog-spacer" />
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="primary" disabled={plan === undefined || count === 0 || adding} onClick={add}>{adding ? 'Adding…' : `Add ${count} ${count === 1 ? 'task' : 'tasks'}`}</button>
        </div>
      </div>
    </div>
  )
}
