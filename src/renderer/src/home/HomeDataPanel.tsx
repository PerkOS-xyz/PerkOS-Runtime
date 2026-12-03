import { type CSSProperties, useId, useState } from 'react'
import type { HomeSummary, HomeWorkload, ProjectProgress } from '../../../shared/contract'
import { duration } from '../../../shared/recap'
import { builderAllowance } from '../builder-allowance'
import { builderHoldLine } from '../../../shared/builderHoldLine'

type Waiting = HomeSummary['review'][number]
type Computer = HomeWorkload['computers'][number]
type CurrentTask = NonNullable<Computer['agents'][number]['task']>
type ComputerTask = { key: string; task: CurrentTask; item?: Waiting }
const day = 86_400_000
const percent = ({ done, total }: ProjectProgress) => total === 0 ? 0 : Math.round(done / total * 100)
const width = (value: number) => ({ '--progress': `${value}%` } as CSSProperties)
const plural = (value: number, noun: string) => `${value} ${noun}${value === 1 ? '' : 's'}`
const activeProjectLimit = 6
const waitingCount = ({ total, done, review, working }: ProjectProgress) => Math.max(0, total - done - review - working)

function RequestAction({ item, onOpen }: { item: Waiting; onOpen: (item: Waiting) => void }) {
  const pr = item.action === 'open-pull-request' ? item.pr : undefined
  const question = !item.mergeStall && item.questionId !== undefined
  return <button type="button" onClick={() => pr === undefined ? onOpen(item) : void window.perkos.openExternal(pr)}>
    {pr !== undefined ? 'Open PR' : question ? 'Open question' : item.taskId === undefined ? 'Open project' : 'Open task'}
  </button>
}

function taskCounts(project: ProjectProgress) {
  const { done, review, working } = project
  return [
    ['Done', done], ['Review', review], ['Building', working],
    ['Waiting', waitingCount(project)],
  ] as const
}

function ProjectDonut({ project, onOpen }: { project: ProjectProgress; onOpen: () => void }) {
  const nameId = useId()
  const chartId = useId()
  const counts = taskCounts(project)
  const donePercent = percent(project)
  let offset = 0

  return <button type="button" aria-labelledby={nameId} aria-describedby={chartId} onClick={onOpen}>
    <span className="home-donut">
      <svg viewBox="0 0 100 100" role="img" aria-labelledby={chartId}>
        <title id={chartId}>{`${donePercent}% done. ${counts.map(([label, count]) => `${label} ${count}`).join(', ')}.`}</title>
        {counts.filter(([, count]) => count > 0).map(([label, count]) => {
          const length = count / project.total * 100
          const segment = <circle key={label} data-step={label} cx="50" cy="50" r="44" pathLength={100}
            strokeDasharray={length === 100 ? undefined : `${length} 100`} strokeDashoffset={-offset}
            transform="rotate(-90 50 50)" />
          offset += length
          return segment
        })}
      </svg>
      <span className="home-donut-center" aria-hidden="true"><b>{donePercent}%</b><small>done</small></span>
    </span>
    <span className="home-donut-details">
      <strong id={nameId}>{project.name}</strong>
      <span className="home-donut-legend">{counts.map(([label, count]) =>
        <span key={label} data-step={label}><i aria-hidden="true" />{label} <b>{count}</b></span>)}</span>
    </span>
  </button>
}

function ComputerGauge({ computer, isLocal, tasks, onOpen, onOpenItem }: {
  computer: Computer
  isLocal: boolean
  tasks: ComputerTask[]
  onOpen: ((id: string) => void) | undefined
  onOpenItem: (item: Waiting) => void
}) {
  const load = computer.loadPerCorePercent?.[0]
  const level = load == null ? 'unknown' : load < 70 ? 'healthy' : load < 100 ? 'high' : 'full'
  const { used, allowed, setting } = computer.builderSlots
  const allowance = builderAllowance(allowed, setting)
  const hold = builderHoldLine(computer.builderHold, allowed)
  return <li className="home-computer" data-load={level}>
    {onOpen === undefined ? <strong>{computer.name}</strong> :
      <button type="button" onClick={() => onOpen(computer.id)}>{computer.name}</button>}
    {isLocal && <small>This computer</small>}
    <strong>{tasks.length ? `Working on ${plural(tasks.length, 'task')}` : 'Idle'}</strong>
    {tasks.length === 0 && computer.idleReason !== undefined && <small>{computer.idleReason}</small>}
    {tasks.length > 0 && <ul className="home-computer-tasks">
      {tasks.slice(0, 3).map(({ key, task, item }) => {
        const label = <>{task.code && <><code>{task.code}</code>{' '}</>}{task.name ?? (task.code ? '' : 'Task details unavailable')}</>
        return <li key={key}>
          {item === undefined ? label : <button type="button" onClick={() => onOpenItem(item)}>{label}</button>}
        </li>
      })}
      {tasks.length > 3 && <li><small>+ {tasks.length - 3} more</small></li>}
    </ul>}
    {used != null && allowed != null && <div className="home-slots">
      <span aria-hidden="true">{Array.from({ length: Math.max(used, allowed) }, (_, index) => <i key={index} data-used={index < used} />)}</span>
      <small>{used} of {allowed} builders busy{allowance && ` · ${allowance}`}</small>
    </div>}
    {hold !== undefined && <small>{hold}</small>}
    <div className="home-gauge">
      <svg viewBox="0 0 108 57" aria-hidden="true">
        <path className="home-gauge-track" d="M 5 52 A 49 49 0 0 1 103 52" />
        {load != null && <path className="home-gauge-fill" d="M 5 52 A 49 49 0 0 1 103 52"
          pathLength={100} strokeDasharray={`${Math.min(100, Math.max(0, load))} 100`} />}
      </svg>
      {load != null && <b>{load}%</b>}
    </div>
    <small>{load == null ? computer.reason ?? computer.errors?.['nodes.load'] ?? 'No load sample yet.' : 'Load per core'}</small>
  </li>
}

export function HomeDataPanel({ projects, waiting, rulesToReview = [], approvalCount, approvalStatus, onOpenInbox, showApprovals = true, onOpenProject, onOpenItem, onOpenNodes, computers, openTaskGroups, graph, now }: {
  computers: Computer[] | 'failed' | undefined
  openTaskGroups: HomeWorkload['openTaskGroups'] | undefined
  graph: HomeSummary['graph'] | undefined
  now: number
  projects: readonly ProjectProgress[]
  waiting: readonly Waiting[]
  rulesToReview?: HomeSummary['rulesToReview']
  approvalCount?: number | undefined
  showApprovals?: boolean
  approvalStatus?: string | undefined
  onOpenInbox?: (() => void) | undefined
  onOpenProject: (id: string, orgId: string) => void
  onOpenItem: (item: Waiting) => void
  onOpenNodes: ((id: string) => void) | undefined
}) {
  const [ruleBusy, setRuleBusy] = useState(false)
  const [ruleError, setRuleError] = useState('')
  const hasRules = rulesToReview.length > 0
  const visibleWaiting = 3 - Number(hasRules)
  const decideRule = async ({ projectId, id }: NonNullable<HomeSummary['rulesToReview']>[number], accept: boolean) => {
    setRuleBusy(true)
    setRuleError('')
    try {
      if (accept) await window.perkos.coordination.act(projectId, id)
      else await window.perkos.coordination.done(projectId, id)
    } catch (error) {
      setRuleError(error instanceof Error ? error.message : String(error))
    } finally {
      setRuleBusy(false)
    }
  }
  const [selected, setSelected] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [showAllProjects, setShowAllProjects] = useState(false)
  const active = projects.filter(project => project.total > 0)
  const empty = projects.length - active.length
  const focus = projects.find(project => project.projectId === selected) ?? active[0] ?? projects[0]
  const ordered = [...waiting].sort((a, b) => a.since - b.since)
  // The workload lists the local computer before linked computers.
  const readings = Array.isArray(computers) ? computers : []
  const names = new Map(readings.map(computer => [computer.id, computer.name]))
  const projectNames = new Map(projects.map(project => [project.projectId, project.name]))
  const projectsByNode = new Map(projects.map(project => [`project:${project.projectId}`, project]))
  const taskProjects = new Map<string, ProjectProgress>()
  for (const link of graph?.links ?? []) {
    const project = projectsByNode.get(link.target)
    if (project && link.kind === 'on' && link.source.startsWith('task:')) taskProjects.set(link.source.slice(5), project)
  }
  for (const project of projects) {
    for (const task of project.building ?? []) taskProjects.set(task.id, project)
    for (const column of Object.values(project.home?.flow ?? {})) {
      for (const task of column) taskProjects.set(task.id, project)
    }
  }
  const tasksByComputer = new Map(openTaskGroups?.map(group => [group.computerId, group.tasks]))
  const tasksFor = (computer: Computer) => {
    const active = new Map<string, ComputerTask>()
    const cards = tasksByComputer.get(computer.id) ?? []
    for (const { id, task } of computer.agents ?? []) {
      if (task == null) continue
      const matches = cards.filter(card => (task.code == null || card.code === task.code)
        && (task.name == null || card.name === task.name)
        && (task.column == null || card.status === task.column))
      const card = (task.name != null || task.code != null) && matches.length === 1 ? matches[0] : undefined
      const project = card && taskProjects.get(card.id)
      const key = card ? `task:${card.id}` : `agent:${id}`
      active.set(key, card && project ? { key, task, item: {
        projectId: project.projectId, orgId: project.orgId, taskId: card.id, name: card.name,
        reason: 'Working', since: project.at, action: 'open',
      } } : { key, task })
    }
    return [...active.values()]
  }
  const age = (item: Waiting) => Math.max(0, now - item.since)
  const total = (count: (project: ProjectProgress) => number) => projects.reduce((sum, project) => sum + count(project), 0)
  const builders = new Set(projects.flatMap(project => (project.building ?? []).map(task => task.ownerNode ?? readings[0]?.id ?? '')))
  const headlines = [
    ['Building', total(project => project.working), `On ${plural(builders.size, 'computer')}`],
    ['In review', total(project => project.review), `${plural(total(project => project.home?.pullRequests ?? 0), 'pull request')} open`],
    ['Merged today', total(project => project.home?.mergedToday ?? 0), ''],
  ] as const
  const building = focus?.building?.[0]
  const queued = focus === undefined ? 0 : waitingCount(focus)
  const requests = ordered.filter(item => item.projectId === focus?.projectId && item.orgId === focus?.orgId)
  const oldestRequest = requests[0]
  const problems = focus?.home?.problems
  const issues = problems === undefined ? [] : ([
    [problems.failed, 'failed'], [problems.sentBack, 'sent back'], [problems.mergeBlocked, 'merge blocked'],
  ] as const).filter(([count]) => count > 0)

  return <section className="home-data" aria-label="Work at a glance">
    <dl className="home-headlines" aria-label="Work totals">
      {showApprovals && <div data-approvals={approvalCount !== undefined && approvalCount > 0}>
        <dt>Approvals</dt>
        <dd>
          <b>{approvalCount ?? '—'}</b>
          {approvalStatus && <small role="status">{approvalStatus}</small>}
          {onOpenInbox && <button type="button" onClick={() => onOpenInbox()}>Open Inbox</button>}
        </dd>
      </div>}
      {headlines.map(([label, count, note]) => <div key={label}>
        <dt>{label}</dt><dd><b>{count}</b>{note && <small>{note}</small>}</dd>
      </div>)}
    </dl>
    <section aria-label="Project alerts">
      <h2>Project alerts</h2>
      {ordered.length === 0 && !hasRules ? <p>No project alerts.</p> : <ul className="home-attention">
        {hasRules && <li className="home-rules">
          <details>
            <summary>Rules to review ({rulesToReview.length})</summary>
            {rulesToReview.map(rule => <div key={rule.id}>
              <p>{rule.rule}</p>
              <small>{projectNames.get(rule.projectId) ?? rule.projectId} · {rule.tasks.join(', ')}</small>
              <div>
                <button type="button" disabled={ruleBusy} onClick={() => void decideRule(rule, true)}>Accept</button>
                <button type="button" disabled={ruleBusy} onClick={() => void decideRule(rule, false)}>Reject</button>
              </div>
            </div>)}
            {ruleError && <p role="alert">{ruleError}</p>}
          </details>
        </li>}
        {ordered.slice(0, expanded ? undefined : visibleWaiting).map(item => {
          const project = projectNames.get(item.projectId) ?? item.projectId
          const computer = item.ownerNode === undefined ? 'Computer unknown' : names.get(item.ownerNode) ?? item.ownerNode
          const type = item.mergeStall ? 'Merge' : item.questionId !== undefined ? 'Question' : 'Alert'
          const subject = [item.code, item.taskId === undefined ? project : item.name].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
          const sentence = item.mergeStall ? item.reason : `${subject} · ${item.reason}`
          const elapsed = age(item)
          return <li key={JSON.stringify([item.orgId, item.projectId, item.taskId, item.questionId])}>
            <span className="home-chip" data-kind={type}>{type}</span>
            <div><p>{sentence}</p><small>{project}{!item.mergeStall && ` · ${computer}`}</small></div>
            <div className="home-age" data-overdue={elapsed >= day}>
              <time>{duration(elapsed)}</time><i aria-hidden="true" style={width(Math.max(4, Math.min(100, elapsed / day * 100)))} />
            </div>
            <RequestAction item={item} onOpen={onOpenItem} />
          </li>
        })}
      </ul>}
      {ordered.length > visibleWaiting && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? 'Show fewer' : `${ordered.length - visibleWaiting} more`}
      </button>}
    </section>
    <section className="home-project-focus" aria-label="Project focus">
      <header><h2>Project focus</h2>
        {focus !== undefined && <select aria-label="Focus project" value={focus.projectId} onChange={event => setSelected(event.target.value)}>
          {projects.map(project => <option key={project.projectId} value={project.projectId}>{project.name}</option>)}
        </select>}
      </header>
      {focus === undefined ? <p>No projects yet.</p> : <>
        <section className="home-focus-summary" aria-label="Needs attention">
          <h3>Needs attention</h3>
          {oldestRequest === undefined ? <p>No project alerts.</p> : <>
            <p>{plural(requests.length, 'alert')}</p>
            <p><strong>{[oldestRequest.code, oldestRequest.name].filter(Boolean).join(' ')}</strong></p>
            <p className="home-focus-secondary">{oldestRequest.reason} · Waiting <time>{duration(age(oldestRequest))}</time></p>
            <RequestAction item={oldestRequest} onOpen={onOpenItem} />
          </>}
          {issues.length > 0 && <>
            <ul className="home-focus-issues" aria-label="Project issues">
              {issues.map(([count, label]) => <li key={label}>{count} {label}</li>)}
            </ul>
            <button type="button" onClick={() => onOpenProject(focus.projectId, focus.orgId)}>Open project</button>
          </>}
        </section>
        <div className="home-focus-summary">
          <h3>Happening now</h3>
          <p>{focus.working > 0
            ? `${plural(focus.working, 'task')} building · ${focus.review > 0 ? plural(focus.review, 'task') : 'none'} in review`
            : focus.review > 0 ? `${plural(focus.review, 'task')} in review. No tasks building.` : 'No work in progress.'}</p>
          {focus.working === 0 && queued > 0 && <p className="home-focus-secondary">{plural(queued, 'task')} queued.</p>}
          {building !== undefined && <div className="home-building">
            <button type="button" onClick={() => onOpenItem({ projectId: focus.projectId, orgId: focus.orgId, taskId: building.id,
              name: building.name, reason: 'Building', since: focus.at, action: 'open' })}>
              {building.code && <><code>{building.code}</code>{' '}</>}{building.name}
            </button>
            <small>{building.agentName ?? 'Unassigned'} · {names.get(building.ownerNode ?? '') ?? building.ownerName ?? building.ownerNode ?? 'Computer unknown'}</small>
          </div>}
        </div>
        <div className="home-focus-summary">
          <h3>Finished</h3>
          <p>{focus.doneToday > 0 ? plural(focus.doneToday, 'task') : 'No tasks'} finished today</p>
          <p className="home-focus-secondary">{focus.done} of {focus.total} finished overall</p>
          <button type="button" onClick={() => onOpenProject(focus.projectId, focus.orgId)}>See project tasks</button>
        </div>
      </>}
    </section>
    <section aria-label="Computers">
      <h2>Computers</h2>
      {readings.length > 0 ? <ul className="home-computers">{readings.map((computer, index) =>
        <ComputerGauge key={computer.id} computer={computer} isLocal={index === 0} tasks={tasksFor(computer)}
          onOpen={onOpenNodes} onOpenItem={onOpenItem} />)}</ul> :
        <p>{computers === 'failed' ? 'Could not read computer load.' : computers === undefined ? 'Reading computer load…' : 'No computers found.'}</p>}
    </section>
    <section aria-label="Active projects">
      <h2>Active projects</h2>
      {active.length > 0 && <ul className="home-active">{active.slice(0, showAllProjects ? undefined : activeProjectLimit).map(project => <li key={project.projectId}>
        <ProjectDonut project={project} onOpen={() => onOpenProject(project.projectId, project.orgId)} />
      </li>)}</ul>}
      {active.length > activeProjectLimit && <button type="button" aria-expanded={showAllProjects} onClick={() => setShowAllProjects(!showAllProjects)}>
        {showAllProjects ? 'Show fewer' : `More (${active.length - activeProjectLimit})`}
      </button>}
      {empty > 0 ? <p>{plural(empty, 'project')} with no tasks</p> : active.length === 0 && <p>No active projects.</p>}
    </section>
  </section>
}
