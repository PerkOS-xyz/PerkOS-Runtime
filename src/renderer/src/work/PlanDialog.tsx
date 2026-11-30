import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import type { AutoRunProblem } from '../../../shared/auto-run-check'
import type { Bot, CoreEvent, PlanTask, Project, ProjectPlan, Task } from '../../../shared/contract'
import { planStoppers } from '../../../shared/plan-auto-run'
import { planFileOverlaps } from '../../../shared/plans'
import { shortNodeName } from '../../../shared/projects-across-nodes'
import { sparkyOf } from '../../../shared/setup'
import { AgentOrb } from '../avatars/AgentOrb'
import { AutoRunCheck } from './AutoRunCheck'
import type { Crew } from './crews'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

/** One choice of the picker: a computer and one of its agents, or none for Sparky there to pick. */
const pick = (nodeId: string, agentId: string): string => `${nodeId}|${agentId}`

/**
 * The project's plan, shared by every computer on it. Sparky drafts it from
 * the goal and the agents on each computer; the person changes who does what,
 * drops tasks, and approves it. Nothing reaches the board until then, and
 * approving it adds each task once.
 * @param board - the tasks of the cycle the board shows, for the check before the plan turns the board on.
 */
export function PlanDialog({ project, agents, crews, board, onClose }: { project: Project; agents: Bot[]; crews: Crew[]; board: Task[]; onClose: () => void }) {
  const [plan, setPlan] = useState<ProjectPlan | undefined>()
  const [drafting, setDrafting] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [autoRun, setAutoRun] = useState(true)
  /** What would stop the board, shown before the plan turns it on; nothing when it is ready. */
  const [stoppers, setStoppers] = useState<AutoRunProblem[] | undefined>()
  const [adding, setAdding] = useState(false)
  // What the person asks Sparky to plan; empty plans from the project's goal.
  const [brief, setBrief] = useState('')
  const [asking, setAsking] = useState(false)
  const sparky = sparkyOf(agents)
  const asked = useRef(false)

  const draft = (): void => {
    setAsking(false)
    setDrafting(true)
    setError(undefined)
    window.perkos.plans.draft(project.id, brief).then(setPlan, (failure: unknown) => setError(reason(failure))).finally(() => setDrafting(false))
  }
  // The plan waiting, if there is one; otherwise the person says what to plan.
  useEffect(() => {
    if (asked.current) return
    asked.current = true
    window.perkos.plans.get(project.id).then(current => (current === undefined ? setAsking(true) : setPlan(current)), (failure: unknown) => setError(reason(failure)))
  }, [project.id])
  // Another computer changing or approving the plan shows here too.
  useEffect(() => window.perkos.onEvent((event: CoreEvent) => {
    if (event.type !== 'plan' || event.projectId !== project.id) return
    setPlan(current => (event.plan === undefined ? (current === undefined ? undefined : { ...current, state: 'materialized' }) : event.plan))
  }), [project.id])

  // The check is about one plan as it was. When another computer changes, replaces or drops that plan, the check
  // closes and the person looks again. By what the plan holds: the core says "changed" for anything in the project.
  const checked = plan === undefined ? '' : `${plan.id}|${plan.state}|${JSON.stringify(plan.tasks)}`
  useEffect(() => setStoppers(undefined), [checked])

  const change = (tasks: PlanTask[]): void => {
    if (plan === undefined) return
    setPlan({ ...plan, tasks })
    setError(undefined)
    window.perkos.plans.update(project.id, plan.id, tasks).then(setPlan, (failure: unknown) => setError(reason(failure)))
  }
  const remove = (id: string): void => change((plan?.tasks ?? []).filter(task => task.id !== id).map(task => ({ ...task, deps: task.deps.filter(dep => dep !== id) })))
  const assign = (id: string, choice: string): void => {
    const [ownerNode = '', agentId = ''] = choice === '' ? [] : choice.split('|')
    const crew = crews.find(each => each.nodeId === ownerNode)
    const agent = crew?.agents.find(each => each.id === agentId)
    change((plan?.tasks ?? []).map(task => {
      if (task.id !== id) return task
      const { ownerNode: _node, ownerName: _name, agentId: _agent, agentName: _agentName, ...rest } = task
      return {
        ...rest,
        ...(ownerNode === '' ? {} : { ownerNode, ownerName: crew?.name ?? task.ownerName ?? 'Another computer' }),
        ...(agentId === '' ? {} : { agentId, agentName: agent?.name ?? task.agentName ?? 'An agent' }),
      }
    }))
  }
  /** @param anyway - the person saw what would stop the board and turns it on all the same. */
  const approve = (anyway = false): void => {
    if (plan === undefined) return
    // Turning the board on from here goes through the same check as the board's own switch.
    const problems = autoRun && !anyway ? planStoppers(project, board, plan.tasks, crews) : []
    if (problems.length > 0) return setStoppers(problems)
    setAdding(true)
    setError(undefined)
    window.perkos.plans.approve(project.id, plan.id, autoRun).then(onClose, (failure: unknown) => setError(reason(failure))).finally(() => setAdding(false))
  }
  const discard = (): void => {
    if (plan === undefined) {
      onClose()
      return
    }
    window.perkos.plans.discard(project.id, plan.id).then(onClose, (failure: unknown) => setError(reason(failure)))
  }
  const tasks = plan?.state === 'plan_proposed' ? plan.tasks : []
  const overlaps = planFileOverlaps(tasks)
  const done = plan !== undefined && plan.state !== 'plan_proposed'

  return (
    <>
    <div className="scrim" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }} onKeyDown={event => { if (event.key === 'Escape') onClose() }}>
      <div className="dialog plan-dialog" role="dialog" aria-modal="true" aria-labelledby="plan-title">
        <h2 id="plan-title">
          {sparky !== undefined && <AgentOrb name={sparky.name} role={sparky.role} {...(sparky.avatar === undefined ? {} : { avatar: sparky.avatar })} size={44} thinking={drafting} />}
          Plan {project.name}
        </h2>
        {asking && (
          <form className="plan-ask" onSubmit={event => { event.preventDefault(); draft() }}>
            <label htmlFor="plan-brief">What should Sparky plan?</label>
            <textarea id="plan-brief" autoFocus value={brief} maxLength={4000} placeholder="Replace the old app name in every message people see, and keep the names the app stores data under." onChange={event => setBrief(event.target.value)} />
            <p className="field-hint">Sparky splits it into tasks for the agents on every computer of the project. Leave it empty to plan from the project's goal.</p>
          </form>
        )}
        {drafting && <p className="dialog-lead" role="status">Sparky is reading the goal, the board and every computer's agents, and planning the work…</p>}
        {error !== undefined && <p className="error-line" role="alert">{error}</p>}
        {done && <p className="dialog-lead" role="status">This plan is on the board now.</p>}
        {!drafting && !asking && plan !== undefined && !done && (
          <>
            <p className="dialog-lead">
              {tasks.length === 0 ? 'Sparky has nothing to add right now.' : `Drafted by Sparky on ${shortNodeName(plan.byName)}. Change who does what, drop what you do not want, then add it to the board. Every computer on the project sees this plan.`}
            </p>
            {(plan.notes?.length ?? 0) > 0 && (
              <ul className="plan-warning">{plan.notes?.map((note, index) => <li key={index}>{note}</li>)}</ul>
            )}
            {overlaps.length > 0 && (
              <div className="plan-warning" role="alert">
                <p>These tasks list the same files. Review their dependencies before starting overlapping work.</p>
                <ul>{overlaps.map(overlap => <li key={overlap.file}><code>{overlap.file}</code>: {overlap.tasks.map(task => task.name).join(', ')}</li>)}</ul>
              </div>
            )}
            <ol className="plan-list">
              {tasks.map((task, index) => {
                const crew = crews.find(each => each.nodeId === task.ownerNode)
                const agent = crew?.agents.find(each => each.id === task.agentId)
                const value = task.ownerNode === undefined ? '' : pick(task.ownerNode, task.agentId ?? '')
                const after = task.deps.flatMap(dep => tasks.filter(each => each.id === dep))
                return (
                  <li key={task.id} className="plan-item plan-step" style={{ animationDelay: `${index * 40}ms` }}>
                    <span className="plan-number" aria-hidden="true">{index + 1}</span>
                    <span className="plan-text">
                      <span className="plan-name">{task.name}</span>
                      {task.prompt !== '' && <span className="plan-prompt">{task.prompt}</span>}
                      {(task.files?.length ?? 0) > 0 && <span className="plan-prompt"><b>Files</b> {task.files?.join(', ')}</span>}
                      {task.acceptance !== '' && <span className="plan-done"><b>Done when</b> {task.acceptance}</span>}
                      {after.length > 0 && <span className="plan-after">{task.waitReasons === undefined
                        ? 'After ' + after.map(each => `${tasks.indexOf(each) + 1}. ${each.name}`).join(', ')
                        : after.map(each => task.waitReasons?.[each.id] ?? `After ${each.name}`).join(' ')}</span>}
                    </span>
                    <span className="plan-meta">
                      <span className="plan-assign">
                        <AgentOrb name={agent?.name ?? task.agentName ?? '?'} role={agent?.role ?? ''} {...(agent?.avatar === undefined ? {} : { avatar: agent.avatar })} size={22} />
                        <select aria-label={`Who does ${task.name}`} value={value} onChange={event => assign(task.id, event.target.value)}>
                          <option value="">Nobody yet</option>
                          {crews.map(each => (
                            <optgroup key={each.nodeId} label={each.local ? 'This computer' : each.short}>
                              <option value={pick(each.nodeId, '')}>Sparky picks{each.local ? '' : ` on ${each.short}`}</option>
                              {each.agents.map(item => <option key={item.id} value={pick(each.nodeId, item.id)}>{item.name}{item.role === '' ? '' : ` · ${item.role}`}</option>)}
                            </optgroup>
                          ))}
                          {/* A computer this one is not linked to, as Sparky chose it from what it announced. */}
                          {task.ownerNode !== undefined && crew === undefined && <option value={value}>{task.agentName ?? 'Sparky picks'} on {shortNodeName(task.ownerName ?? 'another computer')}</option>}
                        </select>
                      </span>
                      <span className="priority" data-priority={task.priority}>{task.priority}</span>
                    </span>
                    <button type="button" className="plan-remove" aria-label={`Drop ${task.name}`} title="Drop this task" onClick={() => remove(task.id)}><X aria-hidden="true" /></button>
                  </li>
                )
              })}
            </ol>
            {tasks.length > 0 && (
              <label className="plan-autorun">
                <input type="checkbox" checked={autoRun} onChange={event => setAutoRun(event.target.checked)} />
                Start each task on its own once what it waits for is done
              </label>
            )}
          </>
        )}
        <div className="dialog-actions">
          {!drafting && !done && !asking && plan !== undefined && <button type="button" className="ghost" onClick={() => setAsking(true)}>Ask Sparky again</button>}
          <span className="dialog-spacer" />
          {!done && <button type="button" className="ghost" onClick={discard}>{plan === undefined ? 'Cancel' : 'Drop the plan'}</button>}
          {done
            ? <button type="button" className="primary" onClick={onClose}>Close</button>
            : asking
            ? <button type="button" className="primary" onClick={draft}>Draft the plan</button>
            : <button type="button" className="primary" disabled={drafting || adding || tasks.length === 0} onClick={() => approve()}>{adding ? 'Adding…' : drafting || tasks.length === 0 ? 'Add to the board' : `Add ${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'} to the board`}</button>}
        </div>
      </div>
    </div>
    {/* Beside the plan, not inside it: Escape here answers the check and leaves the plan open. Not yet: the plan can still go on the board, without turning it on. */}
    {stoppers !== undefined && <AutoRunCheck problems={stoppers} onCancel={() => { setStoppers(undefined); setAutoRun(false) }} onConfirm={() => { setStoppers(undefined); approve(true) }} />}
    </>
  )
}
