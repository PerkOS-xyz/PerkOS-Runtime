import { useState } from 'react'
import { SquareKanban, Plus } from 'lucide-react'
import type { Bot, Project, Task, TaskStatus } from '../../../shared/contract'
import { AgentOrb } from '../avatars/AgentOrb'
import { STATUSES, TaskDialog } from './Dialogs'

/**
 * A project's board: one column per status, as in PerkOS Cloud. Drag a card to
 * move it, or open it to change anything, its column included.
 */
export function ProjectBoard({ project, tasks, agents, onEdit }: { project: Project; tasks: Task[]; agents: Bot[]; onEdit: () => void }) {
  const [dialog, setDialog] = useState<{ task?: Task; status?: TaskStatus } | undefined>()
  const [over, setOver] = useState<TaskStatus | undefined>()
  const [error, setError] = useState<string | undefined>()
  const done = tasks.filter(task => task.status === 'Done').length

  const move = (taskId: string, status: TaskStatus): void => {
    setOver(undefined)
    const task = tasks.find(item => item.id === taskId)
    if (task === undefined || task.status === status) return
    setError(undefined)
    window.perkos.tasks.update(taskId, { status }).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
  }

  return (
    <main className="stage board">
      <header className="stage-head">
        <span className="head-tile"><SquareKanban aria-hidden="true" /></span>
        <div>
          <h1>{project.name}</h1>
          <div className="source">{project.goal === '' ? 'No goal yet' : project.goal} · {tasks.length === 0 ? 'no tasks' : `${done} of ${tasks.length} done`}</div>
        </div>
        <div className="head-actions">
          <button type="button" className="ghost" onClick={onEdit}>Edit</button>
          <button type="button" className="primary" onClick={() => setDialog({})}>+ Task</button>
        </div>
      </header>
      {error !== undefined && <p className="error-line board-error" role="alert">{error}</p>}
      <div className="board-columns">
        {STATUSES.map(status => {
          const column = tasks.filter(task => task.status === status)
          return (
            <section
              key={status}
              className="board-col"
              data-status={status}
              data-over={over === status}
              aria-label={`${status}, ${column.length} ${column.length === 1 ? 'task' : 'tasks'}`}
              onDragOver={event => { event.preventDefault(); setOver(status) }}
              onDragLeave={() => setOver(current => (current === status ? undefined : current))}
              onDrop={event => { event.preventDefault(); move(event.dataTransfer.getData('text/plain'), status) }}
            >
              <header className="board-col-head">
                <i aria-hidden="true" />
                <span>{status}</span>
                <span className="board-count">{column.length}</span>
              </header>
              <ul className="board-cards">
                {column.map((task, index) => {
                  const agent = agents.find(item => item.id === task.agentId)
                  return (
                    <li key={task.id} style={{ animationDelay: `${index * 30}ms` }}>
                      <button
                        type="button"
                        className="board-card"
                        draggable
                        onDragStart={event => { event.dataTransfer.setData('text/plain', task.id); event.dataTransfer.effectAllowed = 'move' }}
                        onClick={() => setDialog({ task })}
                      >
                        <span className="board-card-name">{task.name}</span>
                        {task.prompt !== '' && <span className="board-card-prompt">{task.prompt}</span>}
                        <span className="board-card-foot">
                          <span className="priority" data-priority={task.priority}>{task.priority}</span>
                          {agent === undefined
                            ? <span className="board-card-agent muted">Nobody yet</span>
                            : (
                              <span className="board-card-agent">
                                <AgentOrb name={agent.name} role={agent.role} {...(agent.avatar === undefined ? {} : { avatar: agent.avatar })} size={24} />
                                {agent.name}
                              </span>
                            )}
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
              <button type="button" className="board-add" onClick={() => setDialog({ status })}><Plus aria-hidden="true" />Add a task</button>
            </section>
          )
        })}
      </div>
      {dialog !== undefined && (
        <TaskDialog
          {...(dialog.task === undefined ? {} : { task: dialog.task })}
          {...(dialog.status === undefined ? {} : { status: dialog.status })}
          projectId={project.id}
          agents={agents}
          onClose={() => setDialog(undefined)}
        />
      )}
    </main>
  )
}
