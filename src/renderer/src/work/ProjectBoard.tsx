import { BoardMotion, BoardCardMotion } from './BoardMotion'
import { CloseCycleConfirm } from './CloseCycleConfirm'
import { TaskChip } from './TaskChip'
import { MergeApproval } from './MergeApproval'
import { cycleId, cycleTasks } from '../../../shared/cycles'
import { boardActivityVisible } from '../../../shared/activity'
import { CardActivity } from './CardActivity'
import { reviewCardLine } from '../../../shared/review'
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react'
import { BookOpen, FolderOpen, GitCompareArrows, GitPullRequest, MessageSquare, Zap, Play, Plus, ShieldAlert, ShieldCheck, Sparkles, SquareTerminal, X } from 'lucide-react'
import type { Bot, CoordinationMessage, CoreEvent, GitStatus, Project, ProjectLead, Task, TaskStatus, WorkState } from '../../../shared/contract'
import { shortNodeName } from '../../../shared/projects-across-nodes'
import { sparkyOf } from '../../../shared/setup'
import { AgentOrb } from '../avatars/AgentOrb'
import { chooseFolder, FolderPathField } from '../chat/FolderPath'
import { TerminalPanel } from '../chat/TerminalPanel'
import { KnowledgeView } from '../knowledge/KnowledgeView'
import { checksOf, pullNumber } from '../../../shared/proof'
import { waitingFor, waitingLabel } from '../../../shared/tasks'
import { agentOf, ComputerChip, type Crew, crewOf, ownerShort } from './crews'
import { projectHeaderLayout, type ProjectHeaderControl } from './project-header'
import { STATUSES, TaskDialog } from './Dialogs'
import { GitPanel } from './GitPanel'
import { PlanDialog } from './PlanDialog'

/** Whether the project chat is hidden, remembered on this computer. */
const CHAT_HIDDEN = 'perkos.projectChat.hidden'

/** @returns whether the person hid the chat beside the board. */
export function readChatHidden(): boolean {
  try {
    return window.localStorage.getItem(CHAT_HIDDEN) === 'true'
  } catch {
    return false
  }
}

/** @param hidden - whether the chat beside the board stays hidden next time. */
export function saveChatHidden(hidden: boolean): void {
  try {
    window.localStorage.setItem(CHAT_HIDDEN, String(hidden))
  } catch {
    // Not remembered; the choice still holds while the app is open.
  }
}

/**
 * A project's board: one column per status, as in PerkOS Cloud. Drag a card to
 * move it, or open it to change anything, its column included. Agents work
 * started tasks live on their cards; finished work waits in Review for the
 * person. Sparky proposes tasks for the team. The project's chat sits beside
 * the columns and can be hidden. Every computer that works on the project
 * shows the same board; each card says which computer's agent does it.
 */
export function ProjectBoard({ project, tasks, agents, crews, work, chat, chatHidden = false, knowledge = false, onToggleChat, onToggleKnowledge, onEdit }: {
  project: Project
  tasks: Task[]
  /** This computer's agents who can take the project's tasks. */
  agents: Bot[]
  /** The agents on this computer and on each linked one that works on the project, this one first. */
  crews: Crew[]
  work: WorkState[]
  chat?: ReactNode
  chatHidden?: boolean
  onToggleChat?: () => void
  /** Show the project's knowledge instead of its columns. */
  knowledge?: boolean
  onToggleKnowledge?: () => void
  onEdit: () => void
}) {
  const [dialog, setDialog] = useState<{ task?: Task; status?: TaskStatus } | undefined>()
  const showChat = chat !== undefined && !chatHidden
  const chatRef = useRef<HTMLDivElement>(null)
  const chatToggleRef = useRef<HTMLButtonElement>(null)
  const toggleChatRef = useRef(onToggleChat)
  toggleChatRef.current = onToggleChat
  useEffect(() => {
    if (!showChat) return
    const narrow = window.matchMedia('(min-width: 721px) and (max-width: 1279px)')
    const focusDrawer = (): void => {
      if (narrow.matches) chatRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || !narrow.matches || event.defaultPrevented) return
      event.preventDefault()
      toggleChatRef.current?.()
      chatToggleRef.current?.focus()
    }
    focusDrawer()
    narrow.addEventListener('change', focusDrawer)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      narrow.removeEventListener('change', focusDrawer)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [showChat])
  const [closingCycle, setClosingCycle] = useState(false)
  const [planning, setPlanning] = useState(false)
  const [over, setOver] = useState<TaskStatus | undefined>()
  const [error, setError] = useState<string | undefined>()
  const settingsId = useId()
  const settingsAnchor = `--project-settings-${settingsId.replace(/[^a-zA-Z0-9-]/g, '')}`
  const settingsRef = useRef<HTMLElement>(null)
  const closeSettings = (): void => settingsRef.current?.hidePopover()
  // Who leads the project, and what Sparky needs from the person.
  const [coordination, setCoordination] = useState<{ lead?: ProjectLead; messages: CoordinationMessage[] }>({ messages: [] })
  useEffect(() => {
    window.perkos.coordination.get(project.id).then(setCoordination, () => undefined)
    return window.perkos.onEvent((event: CoreEvent) => {
      if (event.type === 'coordination' && event.projectId === project.id) setCoordination({ ...(event.lead === undefined ? {} : { lead: event.lead }), messages: event.messages })
    })
  }, [project.id])
  const questions = coordination.messages.filter(message => message.to === 'person' && message.ok !== true)
  // What the lead decided lately, said once on the board for half a day.
  const decided = coordination.messages.filter(message => message.kind === 'escalation' && message.to === 'lead' && message.answer?.startsWith('Sparky gave ') === true && Date.now() - message.ts < 12 * 60 * 60_000).slice(0, 3)
  const sparky = sparkyOf(agents)
  const [git, setGit] = useState<GitStatus | undefined>()
  const [gitOpen, setGitOpen] = useState(false)
  const [terminal, setTerminal] = useState(false)
  // Another project's board starts without a terminal.
  useEffect(() => setTerminal(false), [project.id])
  // This computer's checkout branch, shown as context in Project settings.
  const readGit = useCallback((): void => {
    if (project.folder === undefined) {
      setGit(undefined)
      return
    }
    window.perkos.projects.git.status(project.id).then(setGit, () => setGit(undefined))
  }, [project.id, project.folder])
  useEffect(() => {
    readGit()
    window.addEventListener('focus', readGit)
    return () => window.removeEventListener('focus', readGit)
  }, [readGit])
  // Work finished on a task changes files: the count follows.
  useEffect(() => {
    if (work.length === 0) readGit()
  }, [work.length, readGit])
  const [selected, setSelected] = useState<string>()
  useEffect(() => { setSelected(undefined); setDialog(undefined) }, [project.id])
  const current = project.currentCycleId ?? cycleId(project.id, 1)
  const shown = selected ?? current
  const readOnly = shown !== current
  const visible = cycleTasks(project, tasks, shown)
  const archivedTask = dialog?.task && (dialog.task.cycleId ?? cycleId(project.id, 1)) !== current ? tasks.find(t => t.id === dialog.task?.id) ?? dialog.task : undefined
  const cycle = project.cycles?.find(c => c.id === shown)
  const done = visible.filter(task => task.status === 'Done').length
  // Ready: assigned, not running anywhere, and on a computer that is reachable now.
  const waiting = waitingFor(tasks)
  // Ready: given to an agent or a computer, not running anywhere, waiting for nothing, and on a computer that is reachable now.
  const ready = tasks.filter(task => task.status === 'Backlog' && (task.agentId !== undefined || task.ownerNode !== undefined)
    && (task.dispatchState === undefined || task.dispatchState === 'held' || task.dispatchState === 'failed')
    && (waiting.get(task.id)?.length ?? 0) === 0 && crewOf(crews, task)?.offline !== true && !work.some(item => item.taskId === task.id))
  const autoRun = project.autoRun === true
  const toggleAutoRun = (): void => {
    setError(undefined)
    window.perkos.projects.setAutoRun(project.id, !autoRun).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
  }
  const startReady = (): void => {
    setError(undefined)
    for (const task of ready) window.perkos.tasks.start(task.id).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
  }

  const move = (taskId: string, status: TaskStatus): void => {
    setOver(undefined)
    const task = tasks.find(item => item.id === taskId)
    if (readOnly || task === undefined || task.status === status) return
    setError(undefined)
    window.perkos.tasks.update(taskId, { status }).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
  }

  const layout = projectHeaderLayout({ chat: chat !== undefined, knowledge: onToggleKnowledge !== undefined, repository: git?.repo === true, startReady: ready.length > 0 })
  const controls: Record<ProjectHeaderControl, ReactNode> = {
    title: <h1 className="board-name" title={project.name}>{project.name}</h1>,
    progress: <span className="board-progress"><select aria-label="Cycle" value={shown} onChange={event => { setSelected(event.target.value === current ? undefined : event.target.value); setDialog(undefined) }}>{(project.cycles ?? [{ id: current, number: 1, startedAt: 0 }]).map(c => <option key={c.id} value={c.id}>Cycle {c.number}{c.closedAt === undefined ? '' : ` · closed ${new Date(c.closedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} · ${cycleTasks(project, tasks, c.id).filter(t => t.status === 'Done').length} done`}</option>)}</select> · {done} of {visible.length} done{readOnly && ' · Read only'}</span>,
    task: <button type="button" className="primary" disabled={readOnly} onClick={() => setDialog({})}>+ Task</button>,
    plan: <button type="button" className="ghost icon-label" disabled={readOnly} onClick={() => setPlanning(true)}><Sparkles aria-hidden="true" />Plan with Sparky</button>,
    autoRun: <button type="button" className="ghost icon-label auto-run" aria-pressed={autoRun} disabled={readOnly} onClick={toggleAutoRun} title={autoRun ? 'Each computer starts its ready tasks on its own: in Backlog, with what they wait for Done, one at a time per agent. Click to start them yourself instead.' : 'Let each computer start its ready tasks on its own, one at a time per agent, once what they wait for is Done'}><Zap aria-hidden="true" />{autoRun ? 'Runs on its own' : 'Run on its own'}</button>,
    description: <div className="source board-goal" title={project.goal}>{project.goal === '' ? 'No goal yet' : project.goal}</div>,
    chat: <button ref={chatToggleRef} type="button" className="ghost icon-label" aria-pressed={showChat} onClick={onToggleChat}><MessageSquare aria-hidden="true" />{showChat ? 'Hide chat' : 'Chat'}</button>,
    settings: <button type="button" className="ghost" style={{ anchorName: settingsAnchor }} popoverTarget={settingsId}>Project settings</button>,
    folderAndPermissions: <ProjectFolder crews={crews} project={project} onError={setError} />,
    changes: <button type="button" className="ghost icon-label git-toggle" aria-pressed={gitOpen} onClick={() => { closeSettings(); if (knowledge) onToggleKnowledge?.(); setGitOpen(open => !open) }} title={gitOpen ? 'Back to the board' : 'Changes, commit, push and pull request'}><GitCompareArrows aria-hidden="true" />Changes{git !== undefined && git.files.length > 0 && <b className="git-count">{git.files.length}</b>}</button>,
    checkoutBranch: <p className="source project-checkout">This computer’s checkout: <code>{git?.branch ?? 'Detached HEAD'}</code></p>,
    terminal: <button type="button" className="ghost icon-label" aria-pressed={terminal} onClick={() => { closeSettings(); setTerminal(open => !open) }} title="A terminal on this computer, in the project's folder, to build, run and look at what agents changed"><SquareTerminal aria-hidden="true" />Terminal</button>,
    knowledge: <button type="button" className="ghost icon-label" aria-pressed={knowledge} onClick={() => { closeSettings(); setGitOpen(false); onToggleKnowledge?.() }} title={knowledge ? 'Back to the board' : 'What the team knows and decided in this project'}><BookOpen aria-hidden="true" />{knowledge ? 'Board' : 'Knowledge'}</button>,
    edit: <button type="button" className="ghost" onClick={() => { closeSettings(); onEdit() }}>Edit</button>,
    startReady: <button type="button" className="ghost icon-label" disabled={readOnly} onClick={startReady}><Play aria-hidden="true" />Start {ready.length} ready</button>,
    lead: coordination.lead !== undefined && crews.length > 1 ? <p className="source" title={`Sparky on ${coordination.lead.holderName} plans this project and decides about tasks that keep failing`}>Led from {shortNodeName(coordination.lead.holderName)}</p> : null,
  }
  const renderControls = (items: readonly ProjectHeaderControl[]): ReactNode => items.map(control => <div key={control} className={`project-control project-control-${control}`}>{controls[control]}</div>)

  return (
    <main className="stage board">
      <header className="stage-head project-head">
        <div className="project-head-row project-head-primary">{renderControls(layout.row1)}</div>
        <div className="project-head-row project-head-secondary">{renderControls(layout.row2)}</div>
        <section ref={settingsRef} style={{ positionAnchor: settingsAnchor }} id={settingsId} popover="auto" className="project-settings" aria-label="Project settings">
          <div className="project-settings-heading"><strong>Project settings</strong><button type="button" className="ghost" popoverTarget={settingsId} popoverTargetAction="hide" aria-label="Close project settings"><X size={14} aria-hidden="true" /></button></div>
          {renderControls(layout.settings)}
          <button type="button" disabled={readOnly} onClick={() => { closeSettings(); setClosingCycle(true) }}>Close cycle</button>
          <label>Task code prefix <input aria-label="Task code prefix" key={project.key} defaultValue={project.key} maxLength={4} onBlur={event => { if (event.target.value !== project.key) void window.perkos.projects.update(project.id, { key: event.target.value }).catch(failure => setError(String(failure))) }} /><small>Cards show {project.key ?? 'TASK'}-12</small></label>
        </section>
      </header>
      <div className="workspace" data-chat={showChat}>
        {showChat && <div className="project-chat-panel" ref={chatRef}>
          <button type="button" className="ghost project-chat-close" aria-label="Close project chat" onClick={() => { onToggleChat?.(); chatToggleRef.current?.focus() }}><X size={16} aria-hidden="true" /></button>
          {chat}
        </div>}
        <div className="board-area">
          {error !== undefined && <p className="error-line board-error" role="alert">{error}</p>}
          {(questions.length > 0 || decided.length > 0) && !gitOpen && !knowledge && (
            <section className="lead-notes" aria-label="Sparky needs you">
              <header>
                {sparky !== undefined && <AgentOrb name={sparky.name} role={sparky.role} {...(sparky.avatar === undefined ? {} : { avatar: sparky.avatar })} size={22} />}
                {questions.length > 0 ? 'Sparky needs you' : 'Sparky handled it'}
              </header>
              <ul>
                {questions.map(message => {
                  const task = tasks.find(item => item.id === message.taskId)
                  return (
                    <li key={message.id}>
                      <span className="lead-note-text">{message.text}</span>
                      {message.action !== undefined && <button type="button" onClick={() => void window.perkos.coordination.act(project.id, message.id).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))}>{message.action.label}</button>}
                      {task !== undefined && <button type="button" className="ghost" onClick={() => setDialog({ task })}>Open the task</button>}
                      <button type="button" className="ghost" onClick={() => void window.perkos.coordination.done(project.id, message.id).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))}>Done</button>
                    </li>
                  )
                })}
                {decided.map(message => <li key={message.id} data-decided="true"><span className="lead-note-text">{message.answer}</span></li>)}
              </ul>
            </section>
          )}
          {gitOpen && project.folder !== undefined
            ? <GitPanel project={project} onChanged={setGit} />
            : knowledge
            ? <KnowledgeView scope={{ id: `project:${project.id}`, kind: 'project', label: project.name }} />
            : (
          <BoardMotion key={`${project.id}:${shown}`} readOnly={readOnly}>
          <div className="board-columns">
            {STATUSES.map(status => {
              const column = visible.filter(task => task.status === status)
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
                      const pendingReview = task.reviews?.find(review => review.id === task.reviewAttempt && (review.state === 'queued' || review.state === 'reviewing'))
                      const shownReview = pendingReview ?? (task.reviewedBy === undefined ? undefined : task.reviews?.findLast(review => review.state === 'approved'))
                      const reviewer = crews.flatMap(crew => crew.agents).find(agent => agent.id === shownReview?.agentId)
                      const agent = agentOf(crews, task)
                      const agentName = agent?.name ?? task.agentName
                      const run = work.find(item => item.taskId === task.id)
                      // Run on a linked computer: its state arrives with the board, its words stay there.
                      const away = run === undefined && (task.dispatchState === 'queued' || task.dispatchState === 'working') ? task.dispatchState : undefined
                      const linkedPr = run === undefined ? task.pr : undefined
                      const checks = checksOf(task.proof).filter(line => line.status !== 'skipped')
                      const blockers = task.status === 'Backlog' ? waiting.get(task.id) ?? [] : []
                      const failed = checks.filter(line => line.status === 'failed').length
                      return (
                        <BoardCardMotion key={task.id} id={task.id} status={status} index={index}>
                          <div
                            role="button"
                            tabIndex={0}
                            onKeyDown={event => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); setDialog({ task }) } }}
                            className="board-card"
                            data-reviewing={pendingReview !== undefined}
                            data-working={run?.state === 'working' || away === 'working'}
                            data-conflict={task.conflicts !== undefined}
                            draggable={!readOnly}
                            onDragStart={event => { event.dataTransfer.setData('text/plain', task.id); event.dataTransfer.effectAllowed = 'move' }}
                            onClick={() => setDialog({ task })}
                          >
                            <span className="board-card-name">{task.code ? `${task.code} ${task.name}` : task.name}</span>
                            {run === undefined && away === undefined && task.prompt !== '' && <span className="board-card-prompt">{task.prompt}</span>}
                            {boardActivityVisible(task.status, run, away) && <CardActivity taskId={task.id} nodeId={task.ownerNode ?? ''} run={run} away={away} online={crewOf(crews, task)?.offline === false} agent={agentName ?? 'The agent'} computer={ownerShort(crews, task) ?? 'its computer'} />}
                            {task.status !== 'In progress' && away !== undefined && (
                              <span className="board-card-live" role="status">
                                {away === 'queued' ? `Waiting for ${agentName ?? 'the agent'} on ${ownerShort(crews, task) ?? 'its computer'}` : `${agentName ?? 'The agent'} is working on ${ownerShort(crews, task) ?? 'its computer'}…`}
                              </span>
                            )}
                            {task.status !== 'In progress' && run !== undefined && (
                              <span className="board-card-live" role="status">
                                {run.state === 'queued' ? `Waiting for ${agent?.name ?? 'the agent'} to finish another task` : run.text === '' ? run.activity ?? `${agent?.name ?? 'The agent'} is working…` : run.text.slice(-160)}
                                {run.state === 'working' && run.text !== '' && run.activity !== undefined && <span className="board-card-activity">{run.activity}</span>}
                              </span>
                            )}
                            {!(task.dispatchState === 'awaiting_merge' && task.mergeRequest !== undefined) && run === undefined && away === undefined && (task.status === 'Review' || task.reviewNotice?.startsWith('Merged by PerkOS Runtime')) && (project.review !== 'person' || task.result !== undefined) && <span className="board-card-review">{reviewCardLine(project.review, task, pendingReview)}{task.reviewDiffSize && ` · ${task.reviewDiffSize}`}</span>}
                            {linkedPr !== undefined && !task.reviewNotice?.startsWith('Merged by PerkOS Runtime') && <span className="board-card-pr"><GitPullRequest aria-hidden="true" />PR #{pullNumber(linkedPr)} · {task.dispatchState === 'awaiting_merge' ? 'waiting for merge' : task.status === 'Done' ? 'merged' : 'open'}</span>}
                            <MergeApproval project={project} task={task} />
                            {run === undefined && away === undefined && checks.length > 0 && (task.status === 'Review' || task.status === 'Done') && (
                              <span className="board-card-checks" data-failed={failed > 0}>{failed > 0 ? `${failed} of ${checks.length} ${checks.length === 1 ? 'check' : 'checks'} failed` : `${checks.length === 1 ? 'Check' : `All ${checks.length} checks`} passed`}</span>
                            )}
                            {task.repair !== undefined && task.repair.note !== '' && task.status !== 'Done' && <span className="board-card-repair" title={task.repair.note}>{task.repair.note}</span>}
                            {task.conflicts !== undefined && <span className="board-card-conflict"><GitCompareArrows aria-hidden="true" />Changed on two computers</span>}
                            {run === undefined && away === undefined && blockers.length > 0 && <span className="board-card-waits" title={blockers.map(each => each.name).join(', ')}>{waitingLabel(blockers)}</span>}
                            {run === undefined && away === undefined && task.error !== undefined && <span className="board-card-error">{task.dispatchState === 'failed' ? `Stopped trying: ${task.error}` : task.error}</span>}
                            <span className="board-card-foot">
                              <span className="priority" data-priority={task.priority}>{task.priority}</span>
                              {/* With other computers on the project, or a task one of them does, the card says which computer. */}
                              {(crews.length > 1 || (task.ownerNode !== undefined && crewOf(crews, task)?.local !== true)) && <ComputerChip crews={crews} task={task} />}
                              {agentName === undefined
                                ? <span className="board-card-agent muted">{task.ownerNode === undefined ? 'Nobody yet' : 'Sparky picks'}</span>
                                : (
                                  <span className="board-card-agent">
                                    <AgentOrb name={agentName} role={agent?.role ?? ''} {...(agent?.avatar === undefined ? {} : { avatar: agent.avatar })} size={24} thinking={run?.state === 'working' || away === 'working'} />
                                    {shownReview !== undefined && <AgentOrb name={shownReview.agentName} role="reviewer" {...(reviewer?.avatar === undefined ? {} : { avatar: reviewer.avatar })} size={24} thinking={shownReview.state === 'reviewing'} />}
                                    {agentName}
                                  </span>
                                )}
                            </span>
                          </div>
                        </BoardCardMotion>
                      )
                    })}
                  </ul>
                  <button type="button" className="board-add" onClick={() => setDialog({ status })}><Plus aria-hidden="true" />Add a task</button>
                </section>
              )
            })}
          </div>
          </BoardMotion>
            )}
          {terminal && <TerminalPanel key={project.folder ?? ''} target={{ projectId: project.id }} place={project.folder ?? 'Home folder'} onClose={() => setTerminal(false)} />}
        </div>
      </div>
      {archivedTask !== undefined && <dialog open aria-label="Past cycle task" className="modal">
        <h2>{archivedTask.code} {archivedTask.name}</h2>
        <p>Read only · {archivedTask.status}</p><p>{archivedTask.prompt}</p>
        <p>{archivedTask.result}</p>
        {(['Predecessors', 'Successors'] as const).map(label => <section key={label}><h3>{label}</h3><div className="task-parents">{tasks.filter(t => label === 'Predecessors' ? archivedTask.parents?.includes(t.id) : t.parents?.includes(archivedTask.id)).map(t => <TaskChip key={t.id} task={t} onOpen={() => setDialog({ task: t })} />)}</div></section>)}
        <button type="button" className="ghost" onClick={() => setDialog(undefined)}>Close</button>
      </dialog>}
      {dialog !== undefined && archivedTask === undefined && (
        <TaskDialog key={dialog.task?.id ?? 'new'}
          {...(dialog.task === undefined ? {} : { task: tasks.find(item => item.id === dialog.task?.id) ?? dialog.task })}
          {...(dialog.status === undefined ? {} : { status: dialog.status })}
          tasks={tasks}
          projectId={project.id}
          crews={crews}
          {...(dialog.task === undefined ? {} : { run: work.find(item => item.taskId === dialog.task?.id) })}
          onOpen={task => setDialog({ task })}
          onClose={() => setDialog(undefined)}
        />
      )}
      {closingCycle && <CloseCycleConfirm number={cycle?.number ?? 1}
        onCancel={() => setClosingCycle(false)}
        onConfirm={() => {
          setClosingCycle(false)
          void window.perkos.projects.closeCycle(project.id, current).catch(failure => setError(String(failure)))
        }} />}
      {planning && <PlanDialog project={project} agents={agents} crews={crews} onClose={() => setPlanning(false)} />}
    </main>
  )
}

/**
 * Where the project's agents work: a folder on this computer, and how far they
 * may reach there. Without one, they only talk.
 */
function ProjectFolder({ project, onError, crews }: { crews: Crew[]; project: Project; onError: (text: string) => void }) {
  const name = project.folder?.split(/[\\/]/).filter(part => part !== '').pop()
  const access = project.access ?? 'ask'
  const fail = (failure: unknown): void => onError(failure instanceof Error ? failure.message : String(failure))
  // The path field's example, while the person types a folder on a device with no picker.
  const [typing, setTyping] = useState<string | undefined>()
  useEffect(() => setTyping(undefined), [project.id])
  const pick = (): void => void chooseFolder(async () => { await window.perkos.projects.pickFolder(project.id) }, setTyping).catch(fail)
  const typeFolder = async (path: string): Promise<void> => {
    await window.perkos.projects.setFolderPath(project.id, path)
    setTyping(undefined)
  }
  if (typing !== undefined) {
    return (
      <div className="project-folder">
        <FolderPathField example={typing} current={project.folder} onChoose={typeFolder} onCancel={() => setTyping(undefined)} />
      </div>
    )
  }
  return (
    <div className="project-folder">
      <div className="folder-chip" data-set={project.folder !== undefined} title={project.folder ?? 'The project\'s agents only talk until it has a folder'}>
        <FolderOpen size={14} aria-hidden="true" />
        {project.folder === undefined
          ? <button type="button" className="folder-link" onClick={pick}>Work in a folder</button>
          : (
            <>
              <code>{name}</code>
              <button type="button" className="folder-link" onClick={pick}>Change</button>
              <button type="button" className="folder-clear" aria-label="Stop working in this folder" title="Stop working in this folder" onClick={() => void window.perkos.projects.clearFolder(project.id).catch(fail)}>
                <X size={13} aria-hidden="true" />
              </button>
            </>
          )}
      </div>
      {project.folder !== undefined && (
        <div className="access-switch" role="group" aria-label="How far the project's agents may reach" data-access={access}>
          <button type="button" aria-pressed={access === 'ask'} onClick={() => void window.perkos.projects.setAccess(project.id, 'ask').catch(fail)} title={`Agents edit files in ${name ?? 'the folder'} and run build and test commands; anything else is refused`}>
            <ShieldCheck size={13} aria-hidden="true" /> Ask first
          </button>
          <button type="button" aria-pressed={access === 'full'} onClick={() => void window.perkos.projects.setAccess(project.id, 'full').catch(fail)} title="Agents may run any command on this computer without asking">
            <ShieldAlert size={13} aria-hidden="true" /> Full access
          </button>
        </div>
      )}
      <label className="review-select">Who merges <select aria-label="Who merges" value={project.merger ? project.merger.nodeId + ':' + project.merger.agentId : ''} onChange={event => {
        const picked = crews.flatMap(crew => crew.agents.map(agent => ({ nodeId: crew.nodeId, agentId: agent.id, name: agent.name + ' on ' + crew.short }))).find(item => item.nodeId + ':' + item.agentId === event.target.value)
        void window.perkos.projects.setMerger(project.id, picked).catch(fail)
      }}><option value="">You, on GitHub</option>{crews.flatMap(crew => crew.agents.map(agent => <option key={crew.nodeId + ':' + agent.id} value={crew.nodeId + ':' + agent.id}>{agent.name} on {crew.short}</option>))}</select></label>
      <label className="review-select">After you approve <select aria-label="After you approve" value={project.mergeAfterApproval ? 'auto' : 'ask'} onChange={event => void window.perkos.projects.setMergeAfterApproval(project.id, event.target.value === 'auto').catch(fail)}><option value="ask">Ask me to merge</option><option value="auto">Merge on its own</option></select></label>
      <label className="review-select">Stuck work <select aria-label="Stuck work" value={project.selfRepair === false ? 'ask' : 'sparky'} onChange={event => void window.perkos.projects.setSelfRepair(project.id, event.target.value === 'sparky').catch(fail)}><option value="sparky">Sparky moves it</option><option value="ask">Ask me</option></select></label>
      <label className="review-select">Review <select aria-label="Who reviews tasks" value={project.review ?? 'person'} onChange={event => void window.perkos.projects.setReview(project.id, event.target.value as 'person' | 'reviewer').catch(fail)}>
        <option value="person">Person</option><option value="reviewer">Reviewer agent</option>
      </select></label>
      <label>Sensitive paths (one glob per line)<textarea key={(project.mergeSensitivePaths ?? []).join('\n')} defaultValue={(project.mergeSensitivePaths ?? ['.github/**']).join('\n')} onBlur={event => void window.perkos.projects.setMergePolicy(project.id, event.target.value.split('\n'), project.mergeMaxLines ?? 600).catch(fail)} /></label>
      <label>Maximum changed lines<input type="number" min="0" key={project.mergeMaxLines} defaultValue={project.mergeMaxLines ?? 600} onBlur={event => void window.perkos.projects.setMergePolicy(project.id, project.mergeSensitivePaths ?? ['.github/**'], Number(event.target.value)).catch(fail)} /></label>
      {project.folder !== undefined && access === 'ask' && <AllowedCommands project={project} onError={onError} />}
    </div>
  )
}

/**
 * The commands the person also lets the project's agents run in Ask first,
 * on every computer of the project: each one with any arguments.
 */
function AllowedCommands({ project, onError }: { project: Project; onError: (text: string) => void }) {
  const allow = project.allow ?? []
  const [adding, setAdding] = useState<string | undefined>()
  const save = (commands: string[]): void => {
    window.perkos.projects.setAllowed(project.id, commands).then(() => setAdding(undefined), (failure: unknown) => onError(failure instanceof Error ? failure.message : String(failure)))
  }
  return (
    <div className="allowed" role="group" aria-label="Also allowed in Ask first">
      {allow.map(command => (
        <span key={command} className="allowed-chip" title={`Agents may run ${command} with any arguments, without asking`}>
          <code>{command}</code>
          <button type="button" aria-label={`Stop allowing ${command}`} onClick={() => save(allow.filter(each => each !== command))}><X size={11} aria-hidden="true" /></button>
        </span>
      ))}
      {adding === undefined
        ? <button type="button" className="folder-link allowed-add" onClick={() => setAdding('')} title="Let the agents run one more command in Ask first, such as npm run e2e">+ Allow a command</button>
        : (
          <form className="allowed-form" onSubmit={event => { event.preventDefault(); if (adding.trim() !== '') save([...allow, adding]) }}>
            <input autoFocus value={adding} placeholder="npm run e2e" aria-label="Command to allow" onChange={event => setAdding(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') setAdding(undefined) }} />
            <button type="submit" className="folder-link">Allow</button>
          </form>
        )}
    </div>
  )
}
