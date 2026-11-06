import { type ReactNode, useState } from 'react'
import type { Bot, Project, Task, TaskPriority, TaskStatus } from '../../../shared/contract'
import { AgentOrb } from '../avatars/AgentOrb'

export const STATUSES: readonly TaskStatus[] = ['Backlog', 'In progress', 'Review', 'Done']
export const PRIORITIES: readonly TaskPriority[] = ['High', 'Medium', 'Low']

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

/** The shared frame: a scrim that closes on a click outside or Escape. */
function Frame({ title, onClose, children }: { title: ReactNode; onClose: () => void; children: ReactNode }) {
  return (
    <div className="scrim" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }} onKeyDown={event => { if (event.key === 'Escape') onClose() }}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="work-dialog-title">
        <h2 id="work-dialog-title">{title}</h2>
        {children}
      </div>
    </div>
  )
}

/** A delete button that asks once more before it acts. */
function DeleteButton({ label, onDelete }: { label: string; onDelete: () => void }) {
  const [sure, setSure] = useState(false)
  return (
    <button type="button" className={sure ? 'danger' : 'ghost'} onClick={() => (sure ? onDelete() : setSure(true))} onBlur={() => setSure(false)}>
      {sure ? `Yes, delete ${label}` : `Delete ${label}`}
    </button>
  )
}

/** Name a new business or rename one. */
export function BusinessDialog({ name, onSubmit, onClose }: { name?: string; onSubmit: (name: string) => Promise<unknown>; onClose: () => void }) {
  const [value, setValue] = useState(name ?? '')
  const [error, setError] = useState<string | undefined>()
  const save = (): void => {
    setError(undefined)
    onSubmit(value).then(onClose, (failure: unknown) => setError(reason(failure)))
  }
  return (
    <Frame title={name === undefined ? 'New business' : `Rename ${name}`} onClose={onClose}>
      <p className="dialog-lead">A business has its own agents and projects. Sparky works for all of them.</p>
      {error !== undefined && <p className="error-line" role="alert">{error}</p>}
      <form onSubmit={event => { event.preventDefault(); save() }}>
        <div className="field">
          <label htmlFor="business-name">Name</label>
          <input id="business-name" autoFocus value={value} maxLength={60} placeholder="Two-Table Cafe" onChange={event => setValue(event.target.value)} />
        </div>
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={value.trim() === ''}>{name === undefined ? 'Create business' : 'Save'}</button>
        </div>
      </form>
    </Frame>
  )
}

/** Create or edit a project: a name and what it is for. */
export function ProjectDialog({ project, orgId, onSaved, onClose }: { project?: Project; orgId: string; onSaved: (project: Project | undefined) => void; onClose: () => void }) {
  const [name, setName] = useState(project?.name ?? '')
  const [goal, setGoal] = useState(project?.goal ?? '')
  const [error, setError] = useState<string | undefined>()
  const save = (): void => {
    setError(undefined)
    const task = project === undefined ? window.perkos.projects.create({ orgId, name, goal }) : window.perkos.projects.update(project.id, { name, goal })
    task.then(onSaved, (failure: unknown) => setError(reason(failure)))
  }
  return (
    <Frame title={project === undefined ? 'New project' : `Edit ${project.name}`} onClose={onClose}>
      {error !== undefined && <p className="error-line" role="alert">{error}</p>}
      <form onSubmit={event => { event.preventDefault(); save() }}>
        <div className="field">
          <label htmlFor="project-name">Name</label>
          <input id="project-name" autoFocus value={name} maxLength={120} placeholder="Launch day" onChange={event => setName(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="project-goal">Goal</label>
          <textarea id="project-goal" value={goal} maxLength={1000} placeholder="What should be true when this project is done?" onChange={event => setGoal(event.target.value)} />
        </div>
        <div className="dialog-actions">
          {project !== undefined && <DeleteButton label="project" onDelete={() => void window.perkos.projects.remove(project.id).then(() => onSaved(undefined), (failure: unknown) => setError(reason(failure)))} />}
          <span className="dialog-spacer" />
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={name.trim() === ''}>{project === undefined ? 'Create project' : 'Save'}</button>
        </div>
      </form>
    </Frame>
  )
}

/** Create or edit a task on a project's board. */
export function TaskDialog({ task, projectId, status, agents, onClose }: {
  task?: Task
  projectId: string
  /** The column a new task starts in. */
  status?: TaskStatus
  /** The agents who can take it: the business's, and Sparky. */
  agents: Bot[]
  onClose: () => void
}) {
  const [name, setName] = useState(task?.name ?? '')
  const [prompt, setPrompt] = useState(task?.prompt ?? '')
  const [agentId, setAgentId] = useState(task?.agentId ?? '')
  const [priority, setPriority] = useState<TaskPriority>(task?.priority ?? 'Medium')
  const [column, setColumn] = useState<TaskStatus>(task?.status ?? status ?? 'Backlog')
  const [error, setError] = useState<string | undefined>()
  const agent = agents.find(item => item.id === agentId)
  const save = (): void => {
    setError(undefined)
    const fields = { name, prompt, agentId, priority, status: column }
    const saving = task === undefined ? window.perkos.tasks.create({ projectId, ...fields }) : window.perkos.tasks.update(task.id, fields)
    saving.then(onClose, (failure: unknown) => setError(reason(failure)))
  }
  return (
    <Frame title={task === undefined ? 'New task' : 'Edit task'} onClose={onClose}>
      {error !== undefined && <p className="error-line" role="alert">{error}</p>}
      <form onSubmit={event => { event.preventDefault(); save() }}>
        <div className="field">
          <label htmlFor="task-name">Task</label>
          <input id="task-name" autoFocus value={name} maxLength={120} placeholder="Write the opening-day menu" onChange={event => setName(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="task-prompt">What to do</label>
          <textarea id="task-prompt" value={prompt} maxLength={8000} placeholder="Details the agent needs: what good looks like, where to look, what to hand back." onChange={event => setPrompt(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="task-agent">Agent</label>
          <div className="task-agent">
            {agent === undefined
              ? <span className="task-agent-empty" aria-hidden="true">?</span>
              : <AgentOrb name={agent.name} role={agent.role} {...(agent.avatar === undefined ? {} : { avatar: agent.avatar })} size={34} />}
            <select id="task-agent" value={agentId} onChange={event => setAgentId(event.target.value)}>
              <option value="">Nobody yet</option>
              {agents.map(item => <option key={item.id} value={item.id}>{item.name}{item.role === '' ? '' : ` · ${item.role}`}</option>)}
            </select>
          </div>
        </div>
        <div className="task-row">
          <div className="field">
            <label id="task-priority-label">Priority</label>
            <div className="segmented" role="radiogroup" aria-labelledby="task-priority-label">
              {PRIORITIES.map(item => (
                <button key={item} type="button" role="radio" aria-checked={priority === item} data-priority={item} onClick={() => setPriority(item)}>{item}</button>
              ))}
            </div>
          </div>
          <div className="field">
            <label htmlFor="task-status">Column</label>
            <select id="task-status" value={column} onChange={event => setColumn(event.target.value as TaskStatus)}>
              {STATUSES.map(item => <option key={item} value={item}>{item}</option>)}
            </select>
          </div>
        </div>
        <div className="dialog-actions">
          {task !== undefined && <DeleteButton label="task" onDelete={() => void window.perkos.tasks.remove(task.id).then(onClose, (failure: unknown) => setError(reason(failure)))} />}
          <span className="dialog-spacer" />
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={name.trim() === ''}>{task === undefined ? 'Add task' : 'Save'}</button>
        </div>
      </form>
    </Frame>
  )
}
