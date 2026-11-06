import { ArrowRight, Plus, SquareKanban } from 'lucide-react'
import type { Bot, Org, Project, ProjectProgress } from '../../../shared/contract'
import { AgentOrb } from '../avatars/AgentOrb'

/** Short relative time: "now", "5 min", "3 h", "2 d". */
function ago(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`
}

/** The most faces a card shows before "+N". */
const FACES = 4

/**
 * The Projects tab: every project of the business with how far along it is
 * and who works on it. Opening one shows its chat beside its board.
 */
export function ProjectsView({ projects, progress, org, bots, onOpen, onNew }: {
  projects: Project[]
  progress: ProjectProgress[] | undefined
  org: Org | undefined
  bots: Bot[]
  onOpen: (projectId: string) => void
  onNew: () => void
}) {
  // The most recently active first; projects the summary has not seen yet go last.
  const ordered = [...projects].sort((a, b) => (progress?.find(item => item.projectId === b.id)?.at ?? b.updatedAt) - (progress?.find(item => item.projectId === a.id)?.at ?? a.updatedAt))
  return (
    <main className="stage overview">
      <header className="stage-head">
        <span className="head-tile"><SquareKanban aria-hidden="true" /></span>
        <div>
          <h1>Projects</h1>
          <div className="source">{projects.length} {projects.length === 1 ? 'project' : 'projects'} in {org?.name ?? 'this business'} · each with its chat beside its board</div>
        </div>
        <div className="head-actions">
          <button type="button" className="primary" onClick={onNew}>+ New project</button>
        </div>
      </header>
      <div className="overview-scroll">
        <ul className="overview-grid">
          {ordered.map((project, index) => {
            const item = progress?.find(entry => entry.projectId === project.id)
            const total = item?.total ?? 0
            const done = item?.done ?? 0
            const team = (item?.agentIds ?? []).flatMap(id => bots.filter(bot => bot.id === id))
            return (
              <li key={project.id} style={{ animationDelay: `${index * 45}ms` }}>
                <button type="button" className="project-card" onClick={() => onOpen(project.id)}>
                  <span className="project-card-head">
                    <span className="project-mark" aria-hidden="true" />
                    <span className="project-card-name">{project.name}</span>
                    <ArrowRight className="project-card-go" aria-hidden="true" />
                  </span>
                  <span className="project-card-goal">{project.goal === '' ? 'No goal yet' : project.goal}</span>
                  <span className="project-card-bar" aria-label={`${done} of ${total} done`}>
                    <i style={{ width: `${total === 0 ? 0 : Math.round((done / total) * 100)}%` }} />
                  </span>
                  <span className="project-card-stats">
                    <span>{total === 0 ? 'No tasks yet' : `${done} of ${total} done`}</span>
                    {(item?.working ?? 0) > 0 && <span data-stage="working">{item?.working} in progress</span>}
                    {(item?.review ?? 0) > 0 && <span data-stage="review">{item?.review} to review</span>}
                  </span>
                  <span className="project-card-foot">
                    <span className="project-card-team">
                      {team.slice(0, FACES).map(bot => <AgentOrb key={bot.id} name={bot.name} role={bot.role} {...(bot.avatar === undefined ? {} : { avatar: bot.avatar })} size={26} />)}
                      {team.length > FACES && <span className="project-card-more">+{team.length - FACES}</span>}
                      {team.length === 0 && <span className="project-card-nobody">No one assigned yet</span>}
                    </span>
                    <span className="project-card-when">{ago(item?.at ?? project.updatedAt)}</span>
                  </span>
                </button>
              </li>
            )
          })}
          <li style={{ animationDelay: `${projects.length * 45}ms` }}>
            <button type="button" className="overview-new" onClick={onNew}>
              <Plus aria-hidden="true" />
              <span>New project</span>
              <small>Name it and give it a goal; Sparky can plan the tasks.</small>
            </button>
          </li>
        </ul>
      </div>
    </main>
  )
}
