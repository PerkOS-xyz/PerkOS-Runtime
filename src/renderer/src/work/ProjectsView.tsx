import { took } from '../../../shared/board-stats'
import { ArrowRight, MonitorSmartphone, Plus, SquareKanban } from 'lucide-react'
import type { Bot, Org, Project, ProjectProgress } from '../../../shared/contract'
import type { JoinedProject } from '../../../shared/projects-across-nodes'
import { bareComputerName } from './rail-projects'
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
function NeedsYouChip({ waiting, waitingSince }: { waiting: number; waitingSince?: number | undefined }) {
  return waiting > 0 ? <span className="needs-you">{waiting} need you{waitingSince !== undefined && <span className="needs-you-age"> · {took(Date.now() - waitingSince)}</span>}</span> : null
}

export function ProjectsView({ projects, progress, org, bots, elsewhere = [], states = {}, waitingElsewhere = [], sparkyUnread = {}, onOpen, onOpenIn, onOpenElsewhere, onNew }: {
  projects: Project[]
  progress: ProjectProgress[] | undefined
  org: Org | undefined
  bots: Bot[]
  /** Projects that live only on linked computers: this one has no board for them, only their chat there. */
  elsewhere?: JoinedProject[]
  /** What happens now in each project, on any computer it lives on: an agent waits for the person, or one works. */
  states?: Record<string, { waiting: number; waitingSince?: number | undefined; working: boolean }>
  /** Projects of the person's other businesses that wait for them. */
  waitingElsewhere?: Array<{ projectId: string; orgId: string; name: string; business: string }>
  /** Sparky's messages each project's own chat with him has that the person did not read. */
  sparkyUnread?: Record<string, number>
  onOpen: (projectId: string) => void
  /** Open a project of another business, switching to it. */
  onOpenIn?: (projectId: string, orgId: string) => void
  /** Open a project's chat on the computer it lives on. */
  onOpenElsewhere?: (project: JoinedProject) => void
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
        {waitingElsewhere.length > 0 && onOpenIn !== undefined && (
          <section className="overview-waiting" aria-label="Waiting for you in your other businesses">
            <span>Waiting for you in your other businesses</span>
            {waitingElsewhere.map(item => <button key={item.projectId} type="button" className="ghost" onClick={() => onOpenIn(item.projectId, item.orgId)}>{item.name}<small>{item.business}</small></button>)}
          </section>
        )}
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
                    <span>{total === 0 ? 'No tasks yet' : `${done} of ${total} done`}{(item?.doneToday ?? 0) > 0 && <span className="done-today"> +{item?.doneToday} today</span>}</span>
                    {(item?.working ?? 0) > 0 && <span data-stage="working">{item?.working} in progress</span>}
                    {(item?.review ?? 0) > 0 && <span data-stage="review">{item?.review} to review</span>}
                    {/* On any computer it lives on: an agent asks for something, or one is at work beyond the board here. */}
                    <NeedsYouChip waiting={states[project.id]?.waiting ?? 0} waitingSince={states[project.id]?.waitingSince} />
                    {states[project.id]?.working === true && (item?.working ?? 0) === 0 && <span data-stage="working">Working now</span>}
                    {(sparkyUnread[project.id] ?? 0) > 0 && <span data-stage="sparky">Sparky · {sparkyUnread[project.id]} new</span>}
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
        {elsewhere.length > 0 && onOpenElsewhere !== undefined && (
          <section className="overview-elsewhere" aria-labelledby="overview-elsewhere-title">
            <h2 id="overview-elsewhere-title">On your other computers</h2>
            <p>These projects live on a linked computer and not on this one. Opening one shows its chat there.</p>
            <ul className="overview-grid">
              {elsewhere.map(project => {
                const where = project.nodes.map(chip => bareComputerName(chip.name)).join(', ')
                const away = project.nodes.every(chip => chip.offline === true)
                return (
                  <li key={project.projectId}>
                    <button type="button" className="project-card" data-elsewhere="true" onClick={() => onOpenElsewhere(project)}>
                      <span className="project-card-head">
                        <span className="project-mark" aria-hidden="true" />
                        <span className="project-card-name">{project.name}</span>
                        <ArrowRight className="project-card-go" aria-hidden="true" />
                      </span>
                      <span className="project-card-where"><MonitorSmartphone aria-hidden="true" />{where}{away ? ' · offline' : ''}</span>
                      <span className="project-card-stats">
                        {project.working && <span data-stage="working">Working now</span>}
                        <NeedsYouChip waiting={project.waiting} waitingSince={project.waitingSince} />
                        {!project.working && !project.waiting && <span>Nothing running</span>}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </section>
        )}
      </div>
    </main>
  )
}
