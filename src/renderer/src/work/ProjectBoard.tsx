import { ThemeLogo, ThemeNetworkHeader, useActiveTemplate } from '../ThemeBranding'
import { resolveBoardColumn, type BoardColumn } from '../../../shared/board-columns'
import { buildAgentExclusion, ROUTER_STATUS_MAX_AGE_MS, type RouterOverview } from '../../../shared/routing'
import { boardPace, slowCardLine, stillCardLine } from '../../../shared/board-pace'
import { boardStatusLine } from '../../../shared/board-status-line'
import { waitingGroupText } from '../../../shared/builder-idle'
import { inProgressLine, MoveLog, reviewLine } from '../../../shared/column-progress'
import { ColumnCount, useProgressClock } from './ColumnProgress'
import { InProgressPanel, ReviewPanel } from './ColumnProgressDetails'
import type { StatFacts } from '../../../shared/stats'
import { sameSnapshot, useEntry } from '../snapshots'
import { workStore } from './work-store'
import { setBoardOnScreen } from './board-on-screen'
import type { RunAssignment } from '../../../shared/work-assignments'
import { doneToday, took } from '../../../shared/board-stats'
import { needsYou } from '../../../shared/needs-you'
import { wasMerged } from '../../../shared/leftover'
import { type BoardOwnerLink, BUILDER_WAIT_STATE, buildConnectionWait, CompactTask, compactTaskState, TaskStatePill, WorkingDot } from './CompactTask'
import { SPARKY_PM } from '../../../shared/sparky-roles'
import { taskModelLabel } from '../../../shared/model'
import { ManualMerge } from './ManualMerge'
import { BoardMotion, BoardCardMotion } from './BoardMotion'
import { CloseCycleConfirm } from './CloseCycleConfirm'
import { AutoRunCheck } from './AutoRunCheck'
import { type AutoRunProblem, autoRunProblems } from '../../../shared/auto-run-check'
import { TaskChip } from './TaskChip'
import { TaskSteps } from './TaskSteps'
import { taskSteps } from '../../../shared/task-steps'
import { MergeApproval, useMergeTurnClock } from './MergeApproval'
import { BulkMergeApproval } from './BulkMergeApproval'
import { BOARD_POLL_MS, type BoardStore } from './activity-store'
import { SparkyNotes } from './SparkyNotes'
import { ProjectNotifications } from './ProjectNotifications'
import { SettingSelect } from '../settings/SettingControls'
import { cycleId, cycleTasks } from '../../../shared/cycles'
import { boardActivityVisible } from '../../../shared/activity'
import { CardActivity } from './CardActivity'
import { doneLine, manualMergeLine, reviewCardLine, savedFolderDelivery } from '../../../shared/review'
import { BLOCKED_PROOF_NOTICE, isMergeTurnWaiting, isReviewAfterMain, PERSON_STOPPED, personApprovalLine, repairsToday, REVIEW_AGAIN, REVIEW_UPDATE_DRAINING } from '../../../shared/review-exits'
import { formatMergeTurnWait, mergeCardState, mergeFailureOutput, mergeTurnLine, ownerMergeLine } from '../../../shared/merges'
import { reviewHoldNotice } from '../../../shared/review-limit'
import { repairLine } from '../../../shared/sparky-notes'
import { type CSSProperties, type ComponentProps, type ReactNode, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { Check, LoaderCircle, BookOpen, CalendarClock, FileCode, Maximize, Minimize, GitCompareArrows, GitPullRequest, MessageSquare, PanelLeftClose, PanelLeftOpen, PanelRightClose, SquareKanban, Webhook, Zap, Play, Plus, Sparkles, SquareTerminal, X } from 'lucide-react'
import type { Bot, BuildWait, CoordinationMessage, CoreEvent, GitStatus, LendingGrantView, MergeStall, NodeView, Project, ProjectLead, Task, TaskStatus, WorkState } from '../../../shared/contract'
import { linkedQueued } from '../../../shared/linked-timeout'
import { shortNodeName } from '../../../shared/projects-across-nodes'
import { sparkyOf } from '../../../shared/setup'
import { AgentOrb } from '../avatars/AgentOrb'
import { ProjectPlugins } from './ProjectPlugins'
import { ProjectSettings, type ProjectSettingsHandle } from './ProjectSettings'
import { TerminalPanel } from '../chat/TerminalPanel'
import { KnowledgeView } from '../knowledge/KnowledgeView'
import { ProjectRoutines } from './ProjectRoutines'
import { ProjectListeners } from './ProjectListeners'
import { checksOf, missingCaptureSummary, pullNumber } from '../../../shared/proof'
import { CLOSED_WITHOUT_MERGE, waitingFor, waitingLabel, type TaskBlocker } from '../../../shared/tasks'
import { forcedStartLine } from '../../../shared/build-version'
import { agentOf, ComputerChip, type Crew, crewOf, ownerShort } from './crews'
import { projectHeaderLayout, type ProjectHeaderControl } from './project-header'
import { useOnDevice } from '../remote/device'
import { useBuilderIdle } from '../nodes/useBuilderIdle'
import { STATUSES, TaskDialog } from './Dialogs'
import { GitPanel } from './GitPanel'
import { PlanDialog } from './PlanDialog'
import { ProjectEditor, ProjectFiles } from './ProjectFiles'
import { clampWidth, SPARKY_WIDTH, useDeskLayout } from './useDeskLayout'

/** A request to open the team's chat or Sparky beside a project's board. Each one is a new object. */
export interface DeskAsk { projectId: string; open: 'chat' | 'sparky' }
/** The asks already answered, so a board opened again does not answer one twice. */
const ANSWERED = new WeakSet<DeskAsk>()
const NO_LINKED_NODES: readonly BoardOwnerLink[] = []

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

type CardRow = Omit<TaskCardProps, 'index'>

function BorrowedBuilders({ projectId, tasks, localId, now, onError }: {
  projectId: string; tasks: Task[]; localId: string; now: number; onError: (error: string) => void
}) {
  const [grants, setGrants] = useState<LendingGrantView[]>([])
  const [returns, setReturns] = useState<Record<string, string>>({})
  const [selection, setSelection] = useState<{ grant: string; task: string }>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let current = true
    let received = false
    const off = window.perkos.onEvent(event => {
      if (event.type !== 'remote') return
      received = true
      setGrants(event.remote.lendingGrants ?? [])
    })
    // Silent: the next remote status event can still populate the list.
    void window.perkos.remote?.status().then(status => {
      if (current && !received) setGrants(status.lendingGrants ?? [])
    }, () => undefined)
    return () => { current = false; off() }
  }, [])
  useEffect(() => {
    setReturns({})
    const hasReturned = tasks.some(task => task.status === 'Backlog' && task.ownerNode === localId
      && task.agentId === undefined && task.branch !== undefined && task.worktree !== undefined)
    if (!hasReturned || !grants.some(record => record.direction === 'borrowed' && record.endedAt === undefined)) return
    let current = true
    // Silent: on a failed lookup, the normal unstarted choices remain available.
    void window.perkos.tasks.returnedLendingChoices(projectId).then(choices => {
      if (current) setReturns(choices)
    }, () => undefined)
    return () => { current = false }
  }, [grants, localId, projectId, tasks])
  const borrowed = grants.flatMap(({ grant, direction, peerName, endedAt, usage }) => {
    if (direction !== 'borrowed' || !grant.may.includes('submit')) return []
    const assigned = tasks.filter(task => task.agentId === 'lending:' + grant.id && task.ownerNode === localId)
    const running = assigned.find(task => task.status === 'In progress')
    if (running === undefined && (endedAt !== undefined || grant.limits.until <= now || usage.tasks >= grant.limits.taskLimit
      || usage.minutes >= grant.limits.minuteBudget || usage.tokens >= grant.limits.tokenBudget)) return []
    const hours = Math.ceil((grant.limits.until - grant.issuedAt) / 3_600_000)
    const duration = hours < 24 ? hours : Math.ceil(hours / 24)
    const unit = hours < 24 ? 'hour' : 'day'
    const { taskLimit } = grant.limits
    const retries = assigned.filter(task => task.status === 'Backlog' && task.branch !== undefined && task.worktree !== undefined)
    return [{ id: grant.id, running, retries, label: `${assigned[0]?.agentName ?? grant.seat.modelRoute}, lent by ${peerName}, ${duration} ${unit}${duration === 1 ? '' : 's'} or ${taskLimit} task${taskLimit === 1 ? '' : 's'}` }]
  })
  if (borrowed.length === 0) return null
  const backlog = tasks.filter(task => task.status === 'Backlog' && task.ownerNode === localId)
  const act = (operation: Promise<unknown>, done?: () => void) => {
    setBusy(true)
    void operation.then(done, error => onError(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false))
  }
  return <ul className="board-builder-idle" aria-label="Borrowed builder seats">
    {borrowed.map(({ id, label, running, retries }) => {
      const eligible = backlog.filter(task => (task.branch === undefined && task.worktree === undefined)
        || (task.agentId === undefined && returns[task.id] === id))
      return <li key={id}>
        {label}
        {running !== undefined
          ? <> <button type="button" className="link-button" disabled={busy}
            onClick={() => act(window.perkos.tasks.stop(running.id))}>Stop using this seat</button></>
          : eligible.length > 0 && <> <select aria-label={`Choose a task for ${label}`}
            value={selection?.grant === id ? selection.task : ''} disabled={busy}
            onChange={event => setSelection({ grant: id, task: event.target.value })}>
            <option value="">Choose a task</option>
            {eligible.map(task => <option key={task.id} value={task.id}>{[task.code, task.name].filter(Boolean).join(' · ')}</option>)}
          </select> <button type="button" className="link-button"
            disabled={busy || selection?.grant !== id || !eligible.some(task => task.id === selection.task)}
            onClick={() => {
              if (selection?.grant === id) act(window.perkos.tasks.update(selection.task, {
                agentId: 'lending:' + id, ownerNode: localId,
              }), () => setSelection(undefined))
            }}>Assign</button></>}
        {running === undefined && retries.map(task => <button key={task.id} type="button" className="link-button"
          disabled={busy} onClick={() => act(window.perkos.tasks.start(task.id))}>Start {task.code ?? task.name}</button>)}
      </li>
    })}
  </ul>
}

const BatchedCards = memo(function BatchedCards({ rows, batchSize, showAll }: {
  rows: CardRow[]
  batchSize: number
  showAll: boolean
}) {
  const [limit, setLimit] = useState(batchSize)
  const list = useRef<HTMLUListElement>(null)
  const end = useRef<HTMLLIElement>(null)
  const hasMore = typeof IntersectionObserver !== 'undefined' && rows.length > limit

  useEffect(() => {
    const target = end.current
    if (!hasMore || !target) return
    let active = true
    const observer = new IntersectionObserver(entries => {
      if (!active || !entries.some(entry => entry.isIntersecting)) return
      active = false
      observer.disconnect()
      setLimit(current => current + batchSize)
    }, { root: list.current, rootMargin: '0px 0px 120px 0px' })
    observer.observe(target)
    return () => {
      active = false
      observer.disconnect()
    }
  }, [batchSize, hasMore, limit])

  return <>
    <ul className="board-cards" ref={list}>
      {(hasMore ? rows.slice(0, limit) : rows).map((row, index) => <TaskCard key={row.task.id} {...row} index={index} />)}
      {hasMore && <li ref={end} aria-hidden="true" data-static="true" style={{ flex: '0 0 1px' }} />}
    </ul>
    {showAll && hasMore && <button type="button" className="board-add" onClick={() => setLimit(Infinity)}>Show all {rows.length}</button>}
  </>
}, (before, after) => before.batchSize === after.batchSize && before.showAll === after.showAll
  && before.rows.length === after.rows.length && before.rows.every((row, index) => sameCard(row, after.rows[index]!)))

const ColumnHeading = memo(function ColumnHeading({ label, owner, count, typicalMs, breakdown }: {
  label: string; owner?: string; count: number; typicalMs?: number; breakdown: string
}) {
  return <header className="board-col-head">
    <i aria-hidden="true" />
    <span>{label}</span>{' '}
    {owner && <small>{owner}</small>}
    <ColumnCount count={count} />
    {typicalMs !== undefined && <span className="board-typical"> · typical {took(typicalMs)}</span>}
    {breakdown && <span className="compact-breakdown">· {breakdown}</span>}
  </header>
})

function needsBuilderAssignment(task: Task): boolean {
  return task.status === 'Backlog' && task.agentId === undefined
    && (task.ownerNode === undefined || task.placement !== undefined)
}

function builderAssignmentLine(project: Project, overview: RouterOverview | undefined, now: number): string {
  const router = project.router
  const routing = 'Project settings → Routing'
  if (router === undefined) return `No router is set for this project. Choose a builder on this card or set up routing in ${routing}.`
  if (router.moves !== true) return `Routing only watches. In ${routing}, use “Who routes” to choose a computer that moves tasks.`

  const unknown = 'The reason this task has no builder is unknown. Check Nodes or choose a builder on this card.'
  const report = overview?.projects.find(entry => entry.id === project.id && entry.moves)
  if (overview?.computer?.id !== router.nodeId || report === undefined || !Object.hasOwn(report.whyNot, router.nodeId)) return unknown
  const reasons = Object.entries(report.whyNot)
  if (reasons.some(([id, reason]) => {
    const status = overview.statuses[id]
    if (status?.nodeId !== id || now - status.at > ROUTER_STATUS_MAX_AGE_MS) return true
    if (reason === 'merger never builds') return id !== project.merger?.nodeId || router.settings?.mergerBuilds !== 'never'
    return reason !== 'other version' && reason !== 'no builder' && reason !== 'no free builder' && reason !== 'no free slot'
  })) return unknown

  const version = reasons.find(([, reason]) => reason === 'other version')
  const merger = reasons.find(([, reason]) => reason === 'merger never builds')
  const lines = []
  if (version !== undefined) lines.push(`${overview.statuses[version[0]]!.name} is running an incompatible version. Update it in Nodes.`)
  if (merger !== undefined) lines.push(`${overview.statuses[merger[0]]!.name} is reserved for merges. Choose a builder on another computer or change “The merging computer builds” in ${routing}.`)
  if (lines.length > 0) return lines.join(' ')
  return reasons.every(([, reason]) => reason === 'no builder')
    ? `No builder meets this project’s requirements. Check allowed builders in ${routing} and the project’s access level.`
    : 'No eligible builder is free. Wait for a builder to free up or choose one on this card.'
}

function useBuilderRouting(projectId: string, routerNode: string | undefined, localNode: string | undefined) {
  const [snapshot, setSnapshot] = useState<{ projectId: string; overview: RouterOverview }>()
  useEffect(() => {
    if (routerNode === undefined) { setSnapshot(undefined); return }
    let active = true
    let reading = false
    const refresh = async () => {
      if (reading) return
      reading = true
      try {
        const overview = localNode === undefined || routerNode === localNode
          ? await window.perkos?.router?.overview?.()
          : await window.perkos?.nodes?.call?.<RouterOverview>(routerNode, 'router.overview')
        if (active) setSnapshot(overview?.computer?.id === routerNode ? { projectId, overview } : undefined)
      } catch {
        if (active) setSnapshot(undefined)
      } finally { reading = false }
    }
    void refresh()
    const timer = setInterval(() => void refresh(), 15_000)
    return () => { active = false; clearInterval(timer) }
  }, [projectId, routerNode, localNode])
  return snapshot?.projectId === projectId && snapshot.overview.computer?.id === routerNode ? snapshot.overview : undefined
}

/**
 * A project's board: one column per status, as in PerkOS Cloud. Drag a card to
 * move it, or open it to change anything, its column included. Agents work
 * started tasks live on their cards; finished work waits in Review for the
 * person. Sparky proposes tasks for the team. The project's chat sits beside
 * the columns and can be hidden. Every computer that works on the project
 * shows the same board; each card says which computer's agent does it.
 */
export function ProjectBoard({ project, open, onOpened, focusSetting, onFocused, leaveSettings, tasks, boards, mergeStall, notificationsHost, updateNotice, agents, crews, localId = '', linkedNodes = NO_LINKED_NODES, work, liveWork = false, chat, chatHidden = false, maximized = false, onMaximized, knowledge = false, onToggleChat, onToggleKnowledge, onEdit, onOpenNodes, desk }: {
  project: Project & { boardColumns?: readonly BoardColumn[] }
  mergeStall?: MergeStall | undefined
  notificationsHost?: HTMLDivElement | null
  updateNotice?: ReactNode
  /** A clicked system notice: one task opens its dialog, several are marked on the board. */
  open?: { taskIds: string[]; questionId?: string; notifications?: true; version: number }
  /** Told once the board acted on the request, so it is not acted on again. */
  focusSetting?: 'reviewLimit' | 'workspace'
  leaveSettings?: React.RefObject<((after?: () => void) => void) | undefined>
  onFocused?: () => void
  onOpened?: (version: number) => void
  tasks: Task[]
  boards?: BoardStore
  /** This computer's agents who can take the project's tasks. */
  agents: Bot[]
  /** The agents on this computer and on each linked one that works on the project, this one first. */
  crews: Crew[]
  localId?: string
  linkedNodes?: readonly BoardOwnerLink[]
  work: Array<RunAssignment | WorkState>
  liveWork?: boolean
  chat?: ReactNode
  chatHidden?: boolean
  maximized?: boolean
  onMaximized?: (maximized: boolean) => void
  onToggleChat?: () => void
  /** Show the project's knowledge. */
  knowledge?: boolean
  onToggleKnowledge?: () => void
  onEdit: () => void
  onOpenNodes?: () => void
  /**
   * The project's desk around the board: its files on the left, the board,
   * the code editor or the project's knowledge in the middle, and its chats on the right. Each side folds away and the
   * desk remembers how it was left, per project. Without it the board shows as it always did.
   */
  desk?: {
    sparky: ReactNode
    /** Unread messages on each side of the chat switch. */
    unread?: number
    chatUnread?: number
    /** Something asked for the team's chat or for Sparky beside this project: each ask opens its panel once. */
    ask?: DeskAsk
  }
}) {
  const template = useActiveTemplate()
  const [viewChoice, setViewChoice] = useState<{ project: string; compact: boolean }>()
  let savedCompact = false
  try { savedCompact = localStorage.getItem(`perkos.projectBoard.compact.${project.id}`) === 'true' } catch { /* Optional persistence. */ }
  const compact = viewChoice?.project === project.id ? viewChoice.compact : savedCompact
  const approving = useRef(new Set<string>())
  const [approvalBusy, setApprovalBusy] = useState<Record<string, boolean>>({})
  const [approvalErrors, setApprovalErrors] = useState<Record<string, string | undefined>>({})
  const approve = useCallback(async (task: Task): Promise<void> => {
    if (approving.current.has(task.id)) return
    approving.current.add(task.id)
    setApprovalBusy(previous => ({ ...previous, [task.id]: true }))
    setApprovalErrors(previous => ({ ...previous, [task.id]: undefined }))
    try { await window.perkos.tasks.approve(task.id) }
    catch (failure) { setApprovalErrors(previous => ({ ...previous, [task.id]: failure instanceof Error ? failure.message : String(failure) })) }
    finally {
      approving.current.delete(task.id)
      setApprovalBusy(previous => ({ ...previous, [task.id]: false }))
    }
  }, [])
  // Keep the settings draft controller mounted after the first visit to retain confirmed writes.
  const [settingsOpen, setSettingsOpen] = useState<boolean>()
  const [dialog, setDialog] = useState<{ task?: Task; status?: TaskStatus; terminal?: boolean } | undefined>()
  const openTask = useCallback((task: Task, terminal = false) => setDialog({ task, terminal }), [])
  const hasWaitingBuilds = useRef(false)
  hasWaitingBuilds.current = tasks.some(task => task.ownerNode !== undefined
    && (task.status === 'Backlog' || task.dispatchState === 'queued' || task.dispatchState === 'after_update'))
  const [buildWaits, setBuildWaits] = useState<{ projectId: string; waits: Record<string, BuildWait> }>()
  useEffect(() => {
    const read = window.perkos?.tasks?.buildWaits
    if (read === undefined) return
    let active = true
    let reading = false
    const refresh = async () => {
      if (reading || !hasWaitingBuilds.current) return
      reading = true
      try {
        const waits = await read(project.id)
        if (active) setBuildWaits(current => current?.projectId === project.id && sameSnapshot(current.waits, waits)
          ? current : { projectId: project.id, waits })
      } catch { // Silent: a wait that could not be confirmed should not offer a move.
        if (active) setBuildWaits(undefined)
      } finally { reading = false }
    }
    void refresh()
    const timer = setInterval(() => void refresh(), BOARD_POLL_MS)
    return () => { active = false; clearInterval(timer) }
  }, [project.id])
  const runs = new Map(work.map(run => [run.taskId, run]))
  const suppliedRun = (taskId: string): WorkState | undefined => {
    const run = runs.get(taskId)
    return !liveWork && run !== undefined && 'text' in run ? run : undefined
  }
  const [layout, setLayout] = useDeskLayout(project.id)
  // Asked from elsewhere (a thread in the sidebar, Sparky on top): that panel opens, once per ask, also when the
  // ask is what opened this project.
  const ask = desk?.ask
  useEffect(() => {
    if (ask === undefined || ask.projectId !== project.id || ANSWERED.has(ask)) return
    ANSWERED.add(ask)
    if (maximized) onMaximized?.(false)
    setLayout({ sparky: true, conversation: ask.open })
  }, [ask, maximized, onMaximized, project.id, setLayout])
  const showChat = chat !== undefined && !maximized && (desk === undefined ? !chatHidden : layout.sparky && layout.conversation === 'chat')
  const legacyChat = desk === undefined && showChat
  const chatView = chat === undefined ? 'sparky' : layout.conversation
  const chatChoices = [
    { view: 'sparky', label: SPARKY_PM, unread: desk?.unread ?? 0 },
    { view: 'chat', label: 'Project chat', unread: desk?.chatUnread ?? 0 },
  ] as const
  const unread = (desk?.unread ?? 0) + (desk?.chatUnread ?? 0)
  const maximizeRef = useRef<HTMLButtonElement>(null)
  const toggleMaximized = useCallback((): void => {
    onMaximized?.(!maximized)
    maximizeRef.current?.focus()
  }, [maximized, onMaximized])
  const mac = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac')
  useEffect(() => {
    if (onMaximized === undefined || settingsOpen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      const shortcut = event.key.toLowerCase() === 'm' && event.shiftKey && !event.altKey &&
        (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
      if (event.defaultPrevented || event.repeat || event.isComposing ||
        (!shortcut && !(maximized && event.key === 'Escape'))) return
      if (document.querySelector('dialog[open], [role="dialog"], [role="menu"], .scrim') ||
        (window.CSS?.supports?.('selector(:popover-open)') && document.querySelector(':popover-open'))) return
      event.preventDefault()
      toggleMaximized()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [mac, maximized, onMaximized, settingsOpen, toggleMaximized])
  const chatRef = useRef<HTMLDivElement>(null)
  const chatToggleRef = useRef<HTMLButtonElement>(null)
  const toggleChatRef = useRef(onToggleChat)
  toggleChatRef.current = onToggleChat
  useEffect(() => {
    if (!legacyChat || settingsOpen) return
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
    if (document.activeElement !== maximizeRef.current) focusDrawer()
    narrow.addEventListener('change', focusDrawer)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      narrow.removeEventListener('change', focusDrawer)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [legacyChat, settingsOpen])
  const [closingCycle, setClosingCycle] = useState(false)
  const [planning, setPlanning] = useState(false)
  const [over, setOver] = useState<TaskStatus | undefined>()
  const [error, setError] = useState<string | undefined>()
  const moreId = useId()
  const moreRef = useRef<HTMLElement>(null)
  const moreAnchor = `--project-more-${moreId.replace(/[^a-zA-Z0-9-]/g, '')}`
  const settingsId = useId()
  const settings = useRef<ProjectSettingsHandle>(null)
  const settingsBack = useRef<HTMLButtonElement>(null)
  const settingsTrigger = useRef<HTMLElement | null>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const [focusLimit, setFocusLimit] = useState(false)
  const [discardSettings, setDiscardSettings] = useState<{ after?: () => void }>()
  const showSettings = (trigger?: HTMLElement | null): void => {
    settingsTrigger.current = trigger ?? null
    moreRef.current?.hidePopover?.()
    setSettingsOpen(true)
  }
  const openReviewLimit = (): void => {
    showSettings()
    setFocusLimit(true)
  }
  useEffect(() => {
    if (focusSetting === undefined) return
    if (focusSetting === 'reviewLimit') openReviewLimit()
    else if (!settingsOpen) showSettings(document.activeElement instanceof HTMLElement ? document.activeElement : null)
    onFocused?.()
  }, [focusSetting, onFocused])
  useEffect(() => {
    if (settingsOpen) settingsBack.current?.focus()
    else {
      settingsTrigger.current?.focus({ preventScroll: true })
      settingsTrigger.current = null
    }
  }, [settingsOpen])
  useEffect(() => {
    if (!settingsOpen || !focusLimit) return
    settings.current?.focusReviewLimit()
    setFocusLimit(false)
  }, [settingsOpen, focusLimit])

  const finishSettings = useCallback((after?: () => void): void => {
    settings.current?.reset()
    if (after) settingsTrigger.current = null
    if (leaveSettings) leaveSettings.current = undefined
    setSettingsOpen(false)
    after?.()
  }, [leaveSettings])

  const closeSettings = useCallback((after?: () => void): void => {
    if (settings.current?.busy) return
    if (settings.current?.dirty) {
      setDiscardSettings(previous => previous ?? (after ? { after } : {}))
      return
    }
    finishSettings(after)
  }, [finishSettings])
  useEffect(() => {
    if (!settingsOpen || leaveSettings === undefined) return
    leaveSettings.current = closeSettings
    return () => { leaveSettings.current = undefined }
  }, [settingsOpen, leaveSettings, closeSettings])
  useEffect(() => {
    if (!settingsOpen || discardSettings) return
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat) return
      event.preventDefault()
      closeSettings()
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [settingsOpen, discardSettings, closeSettings])

  // Who leads the project, and what Sparky needs from the person.
  const [coordination, setCoordination] = useState<{ lead?: ProjectLead; messages: CoordinationMessage[] }>({ messages: [] })
  const [linkedChanges, setLinkedChanges] = useState(new Map<string, { text: string; refused: boolean }>())
  useEffect(() => {
    let received = false
    const take = (nodes: NodeView[]): void => {
      const changes = new Map<string, { text: string; refused: boolean }>()
      for (const node of nodes) {
        for (const { taskId, error } of node.taskChanges ?? []) {
          if (error !== undefined && changes.get(taskId)?.refused === false) continue
          changes.set(taskId, error === undefined
            ? { text: linkedQueued(node.name), refused: false }
            : { text: `Send-back refused by ${node.name}. ${error}`, refused: true })
        }
      }
      setLinkedChanges(changes)
    }
    const unsubscribe = window.perkos.onEvent(event => {
      if (event.type !== 'nodes') return
      received = true
      take(event.nodes)
    })
    // Silent: the Nodes event subscription can still supply the queued changes if the initial read fails.
    void window.perkos.nodes?.list?.().then(nodes => { if (!received) take(nodes) }, () => undefined)
    return () => { received = true; unsubscribe() }
  }, [])
  const moves = useMemo(() => {
    const log = new MoveLog(project.id)
    log.seed(tasks, Date.now())
    return log
  }, [project.id])
  const [, refreshMoves] = useState(0)
  useEffect(() => {
    window.perkos.coordination.get(project.id).then(setCoordination, () => undefined)
    const unsubscribe = window.perkos.onEvent((event: CoreEvent) => {
      moves.add(event)
      if (event.type === 'coordination' && event.projectId === project.id) setCoordination({ ...(event.lead === undefined ? {} : { lead: event.lead }), messages: event.messages })
    })
    const timer = setInterval(() => refreshMoves(value => value + 1), 60_000)
    return () => { clearInterval(timer); unsubscribe() }
  }, [project.id, moves])
  const [openQuestion, setOpenQuestion] = useState<{ projectId: string; id: string }>()
  const boardRef = useRef<HTMLElement>(null)
  const questionElement = useRef<HTMLDialogElement>(null)
  const questionDialog = useCallback((element: HTMLDialogElement | null) => {
    if (element === null) return
    questionElement.current = element
    element.showModal()
    element.querySelector<HTMLButtonElement>('.dialog-actions button')?.focus()
    return () => {
      if (element.open) element.close()
      questionElement.current = null
    }
  }, [])
  const dismissQuestion = (): void => {
    const element = questionElement.current
    if (element === null) return
    element.close()
    setOpenQuestion(undefined)
    if (document.activeElement === document.body || element.contains(document.activeElement)) {
      const host = notificationsHost ?? boardRef.current
      host?.querySelector<HTMLButtonElement>('.project-notifications-button')?.focus()
    }
  }
  const questions = coordination.messages.filter(message => message.to === 'person' && message.ok !== true && message.action?.kind !== 'accept-rule')
  const askedTasks = new Set(questions.map(question => question.taskId))
  const cardProject = { excludedBuildAgents: project.excludedBuildAgents, id: project.id, review: project.review, selfRepair: project.selfRepair, merger: project.merger, mergeTrain: project.mergeTrain }
  const question = openQuestion?.projectId === project.id ? questions.find(message => message.id === openQuestion.id) : undefined
  // What the lead decided lately, shown for half a day.
  const decided = coordination.messages.filter(message => message.ok === true && message.answer?.startsWith('Sparky ') === true && Date.now() - message.ts < 12 * 60 * 60_000).slice(0, 5)
  const sparky = sparkyOf(agents)
  const [git, setGit] = useState<GitStatus | undefined>()
  const [gitOpen, setGitOpen] = useState(false)
  const [deskTab, setDeskTab] = useState<{ projectId: string; tab: 'routines' | 'listeners' }>()
  const activeDeskTab = deskTab?.projectId === project.id && !knowledge && !gitOpen ? deskTab.tab : undefined
  const routinesOpen = activeDeskTab === 'routines'
  useEffect(() => setDeskTab(undefined), [project.id])
  const showBoard = () => {
    if (knowledge) onToggleKnowledge?.()
    setDeskTab(undefined)
    setGitOpen(false)
    setLayout({ center: 'board' })
  }
  // A terminal and the project's files are the computer's own: a paired phone or browser is not offered them.
  const onDevice = useOnDevice()
  // A maximized board is the board: the editor waits until it is restored. A device has no editor.
  const editing = desk !== undefined && layout.center === 'editor' && !knowledge && !gitOpen && activeDeskTab === undefined && !maximized && !onDevice
  const showGit = !editing && activeDeskTab === undefined && gitOpen && project.folder !== undefined
  const drawColumns = !editing && activeDeskTab === undefined && !showGit && (!knowledge || maximized)
  const showSparkyPanel = desk !== undefined && !maximized && layout.sparky
  const onScreen = (drawColumns && !knowledge) || showSparkyPanel ? project.id : undefined
  useLayoutEffect(() => {
    setBoardOnScreen(onScreen)
    return () => setBoardOnScreen(undefined)
  }, [onScreen])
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
  // A clicked notice, once, when its tasks are on the board.
  const [marked, setMarked] = useState<ReadonlySet<string>>(new Set())
  const opened = useRef(0)
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const toggleNotifications = useCallback((show: boolean): void => {
    if (show && settingsOpen) closeSettings(() => setNotificationsOpen(true))
    else setNotificationsOpen(show)
  }, [settingsOpen, closeSettings])
  const hasDesk = desk !== undefined
  useEffect(() => {
    if (open === undefined || opened.current === open.version) return
    if (open.notifications) {
      opened.current = open.version
      onOpened?.(open.version)
      setNotificationsOpen(true)
      return
    }
    if (open.questionId !== undefined) {
      opened.current = open.version
      onOpened?.(open.version)
      setDialog(undefined)
      setOpenQuestion({ projectId: project.id, id: open.questionId })
      return
    }
    const own = tasks.filter(task => task.projectId === project.id)
    const found = open.taskIds.flatMap(id => own.find(task => task.id === id) ?? [])
    if (open.taskIds.length === 1 ? found.length === 0 : own.length === 0) return
    opened.current = open.version
    onOpened?.(open.version)
    setSelected(undefined)
    if (open.taskIds.length === 1 && found[0] !== undefined) { setMarked(new Set()); setDialog({ task: found[0] }) }
    else {
      setDialog(undefined)
      setMarked(new Set(open.taskIds))
      // The marked cards show: the desk's middle goes back to the board, from the editor or the changes.
      if (hasDesk) { setLayout({ center: 'board' }); setGitOpen(false); setDeskTab(undefined) }
    }
  }, [open, tasks, project.id, onOpened, hasDesk, setLayout])
  const previousStatuses = useRef<{ projectId: string; statuses: Map<string, TaskStatus> }>(undefined)
  const [doneRevision, setDoneRevision] = useState(0)
  useEffect(() => {
    const own = tasks.filter(task => task.projectId === project.id)
    const previous = previousStatuses.current
    previousStatuses.current = { projectId: project.id, statuses: new Map(own.map(task => [task.id, task.status])) }
    if (previous?.projectId === project.id && own.some(task => {
      const before = previous.statuses.get(task.id)
      return task.status === 'Done' && before !== undefined && before !== 'Done'
    })) setDoneRevision(revision => revision + 1)
  }, [project.id, tasks])
  const statsPeers = useRef(crews)
  statsPeers.current = crews
  const [pace, setPace] = useState<{ projectId: string; typical: ReturnType<typeof boardPace> }>()
  useEffect(() => {
    const api = window.perkos
    if (api?.stats?.get === undefined) return
    let active = true
    const to = Date.now()
    const range = { projectId: project.id, from: to - 7 * 86_400_000, to }
    const peers = api.nodes?.call === undefined ? [] : statsPeers.current.filter(crew => !crew.local && !crew.offline)
    const reads = [(async () => api.stats.get(range))(), ...peers.map(async crew =>
      api.nodes.call<StatFacts>(crew.nodeId, 'stats.get', [range]))]
    void Promise.allSettled(reads).then(results => {
      if (active) setPace({ projectId: project.id, typical: boardPace(results.flatMap(result => result.status === 'fulfilled' && result.value != null ? [result.value] : []), project.id) })
    })
    return () => { active = false }
  }, [project.id, doneRevision])
  const typical = pace?.projectId === project.id ? pace.typical : undefined
  const now = Date.now()
  const holder = tasks.reduce<Task | undefined>((current, task) => {
    const turn = task.mergeTurn
    if (task.status !== 'Review' || task.dispatchState !== 'awaiting_merge' || !turn || turn.expiresAt <= now) return current
    return !current?.mergeTurn || turn.startedAt > current.mergeTurn.startedAt ? task : current
  }, undefined)
  const held = holder?.mergeTurn
  const turnStatus = held && holder
    ? `Merge turn held by ${holder.code ?? holder.name} for ${now - held.startedAt < 60_000 ? 'less than a minute' : took(now - held.startedAt)}`
    : undefined
  const current = project.currentCycleId ?? cycleId(project.id, 1)
  const shown = selected ?? current
  const readOnly = shown !== current
  const columns = project.boardColumns
  const cardStage = (task: Task) => resolveBoardColumn(task, columns)
  const visible = cycleTasks(project, tasks, shown)
  const showBuilderAssignments = !readOnly && columns === undefined && visible.some(needsBuilderAssignment)
  const routerNode = drawColumns && showBuilderAssignments && project.router?.moves === true ? project.router.nodeId : undefined
  const routing = useBuilderRouting(project.id, routerNode, localId || crews.find(crew => crew.local)?.nodeId)
  const builderAssignment = showBuilderAssignments ? builderAssignmentLine(project, routing, now) : undefined
  const projectTasks = tasks.filter(task => task.projectId === project.id)
  const workload = useBuilderIdle(project.id)
  const [waitingFilter, setWaitingFilter] = useState<{ projectId: string; taskId: string }>()
  const idleNotice = workload?.idleNotice
  const waitingGroups = workload?.waitingGroups
  const selectedGroup = waitingFilter?.projectId === project.id
    ? waitingGroups?.find(group => group.taskIds.includes(waitingFilter.taskId)) : undefined
  const idleReason = workload?.idleReason
  const idleGroups = idleReason === undefined ? undefined : waitingGroups?.map(group => ({ group, label: waitingGroupText(group) }))
  const statusLine = idleGroups === undefined ? boardStatusLine(visible)
    : idleReason + (idleGroups.length === 0 ? '' : ` ${idleGroups.map(({ label }) => label).join(', ')}.`)
  const resetFilterLabel = 'Show all cards'
  const cards = selectedGroup === undefined ? visible : projectTasks.filter(task => selectedGroup.taskIds.includes(task.id))
  const archivedTask = dialog?.task && (dialog.task.cycleId ?? cycleId(project.id, 1)) !== current ? tasks.find(t => t.id === dialog.task?.id) ?? dialog.task : undefined
  const cycle = project.cycles?.find(c => c.id === shown)
  const done = visible.filter(task => task.status === 'Done').length
  const waiting = waitingFor(tasks)
  // Ready: given to an agent or a computer, not running anywhere, waiting for nothing, and on a computer that is reachable now.
  const ready = tasks.filter(task => task.status === 'Backlog' && (task.agentId !== undefined || task.ownerNode !== undefined)
    && (task.dispatchState === undefined || task.dispatchState === 'held' || task.dispatchState === 'failed')
    && (waiting.get(task.id)?.length ?? 0) === 0 && crewOf(crews, task)?.offline !== true && !work.some(item => item.taskId === task.id))
  const autoRun = project.autoRun === true
  const holdNotice = reviewHoldNotice(project, tasks)
  const today = repairsToday(projectTasks, now)
  const activeIds = new Set(work.filter(run => run.state === 'working').map(run => run.taskId))
  const attention = needsYou(project, tasks, questions, { repairsToday: today, activeIds })
  if (mergeStall !== undefined) {
    attention.push({ name: 'Merge turn stalled', projectId: project.id, reason: mergeStall.text, since: mergeStall.since, action: 'open' })
    attention.sort((a, b) => a.since - b.since)
  }
  const attentionTasks = new Set(attention.map(item => item.taskId))
  const ownerLinks = useMemo(() => new Map(linkedNodes.map(node => [node.id, node])), [linkedNodes])
  const states = new Map((selectedGroup === undefined ? visible : [...new Set([...visible, ...cards])]).map(task => [task.id,
    compactTaskState(project, task, crews, runs.get(task.id), waiting.get(task.id), attentionTasks.has(task.id) || marked.has(task.id), today,
      task.ownerNode === undefined ? undefined : ownerLinks.get(task.ownerNode))]))
  const progressInput = { project, tasks: visible, states, needsYou: attention }
  const workProgressInput = { ...progressInput, runs: work,
    computers: [...crews.filter(crew => crew.local), ...crews.filter(crew => !crew.local)] }
  const progressGroups = inProgressLine(workProgressInput)
  const reviewProgress = reviewLine(progressInput)
  const scope = `${project.id}:${shown}`
  const progressClock = useProgressClock(scope, visible, progressGroups, reviewProgress)
  const [details, setDetails] = useState<{ scope: string; column: string }>()
  const detailsOpen = (column: string) => details?.scope === scope && details.column === column
  const toggleDetails = (column: string, open: boolean) => {
    setDetails(current => open ? { scope, column } : current?.column === column ? undefined : current)
  }
  const [pointed, setPointed] = useState<string>()
  useEffect(() => {
    setPointed(undefined)
    setDetails(current => current?.scope === scope ? current : undefined)
  }, [scope])
  const oldest = attention[0]
  const holding = holdNotice === undefined ? 0 : tasks.filter(task => task.status === 'Backlog').length
  const finishedToday = doneToday(visible)
  const openOldest = (): void => {
    if (oldest === undefined) return
    const task = tasks.find(item => item.id === oldest.taskId)
    if (task !== undefined) {
      setSelected(undefined)
      setDialog({ task })
    } else if (oldest.questionId !== undefined) {
      setDialog(undefined)
      setOpenQuestion({ projectId: project.id, id: oldest.questionId })
    } else setNotificationsOpen(true)
  }
  const setAutoRun = (value: boolean): void => {
    setError(undefined)
    window.perkos.projects.setAutoRun(project.id, value).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
  }
  /** What would stop the board, shown before it is turned on; nothing when it is ready. */
  const [stoppers, setStoppers] = useState<AutoRunProblem[] | undefined>()
  const toggleAutoRun = (): void => {
    if (autoRun) return setAutoRun(false)
    const readyToCheck = cycleTasks(project, tasks).map(task => {
      const stage = cardStage(task)
      const column = columns?.find(entry => entry.id === stage.columnId)
      const seat = column && 'seat' in column ? project.team?.find(owner => owner.seat === column.seat) : undefined
      return seat ? { ...task, agentId: seat.agentId, ownerNode: seat.nodeId } : task
    })
    const problems = autoRunProblems(project, readyToCheck, crews)
    if (problems.length === 0) setAutoRun(true)
    else setStoppers(problems)
  }
  const startReady = (): void => {
    setError(undefined)
    for (const task of ready) window.perkos.tasks.start(task.id).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
  }

  const openWindow = (): void => {
    setError(undefined)
    window.perkos.windows.open(project.id).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
  }

  const move = (taskId: string, status: TaskStatus): void => {
    setOver(undefined)
    const task = tasks.find(item => item.id === taskId)
    if (columns || readOnly || task === undefined || task.projectId !== project.id || !visible.includes(task) || task.status === status) return
    setError(undefined)
    window.perkos.tasks.update(taskId, { status }).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
  }

  // On the desk, the middle has its own switch between the board, the editor and the knowledge.
  const header = projectHeaderLayout({ chat: chat !== undefined, maximize: onMaximized !== undefined, knowledge: onToggleKnowledge !== undefined && desk === undefined, repository: git?.repo === true, startReady: !columns && ready.length > 0 && !autoRun, terminal: !onDevice })
  const panelControls = header.row2.filter(control => control === 'knowledge' || control === 'terminal' || control === 'changes')
  const maximizeLabel = maximized ? 'Restore' : 'Maximize'
  const shortcut = mac ? 'Cmd+Shift+M' : 'Ctrl+Shift+M'
  type HeaderControl = ProjectHeaderControl | 'newWindow'
  const secondaryControls: HeaderControl[] = maximized
    ? ['maximize', 'newWindow']
    : header.row2.flatMap<HeaderControl>(control => control === 'settings' ? ['newWindow', control] : [control])
  const notifications = <ProjectNotifications key={project.id} count={attention.length} open={notificationsOpen} onToggle={toggleNotifications}
    onOpenComputers={onOpenNodes} update={updateNotice}
    projectId={project.id} mergeStall={mergeStall} cleanupOffer={project.cleanupOffer} sparky={sparky} questions={questions} handled={decided} tasks={tasks} onOpen={task => setDialog({ task })} onError={setError} />
  const controls: Record<HeaderControl, ReactNode> = {
    title: <h1 className="board-name" title={project.name}>{project.name}</h1>,
    progress: <div className="board-progress">
      <SettingSelect label="Cycle" value={shown} onChange={value => {
        setSelected(value === current ? undefined : value)
        setDialog(undefined)
      }} options={(project.cycles ?? [{ id: current, number: 1, startedAt: 0 }]).map(c => ({
        value: c.id,
        label: `Cycle ${c.number}${c.closedAt === undefined ? '' : ` · closed ${new Date(c.closedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} · ${cycleTasks(project, tasks, c.id).filter(t => t.status === 'Done').length} done`}`,
      }))} />
      {!maximized && <>· {done} of {visible.length} done{readOnly && ' · Read only'}</>}
      {finishedToday > 0 && <span className="done-today">+{finishedToday} today</span>}
    </div>,
    needsYou: oldest === undefined && notificationsHost !== undefined ? undefined : <>{oldest && <button type="button" className="ghost needs-you" onClick={openOldest} title={oldest.reason}>{attention.length} need you <span className="needs-you-age">· oldest {took(Date.now() - oldest.since)}</span>{holding > 0 && <span> · holding {holding}</span>}</button>}
      {notificationsHost === undefined && notifications}
    </>,
    task: <><button type="button" className="primary" disabled={readOnly} onClick={() => setDialog({})}>+ Task</button><button type="button" className="ghost board-view-toggle" aria-label="Compact view" aria-pressed={compact} onClick={() => {
      setViewChoice({ project: project.id, compact: !compact })
      try { localStorage.setItem(`perkos.projectBoard.compact.${project.id}`, String(!compact)) } catch { /* Optional persistence. */ }
    }}>{compact ? 'Full' : 'Compact'}</button></>,
    plan: columns ? undefined : <button type="button" className="ghost icon-label" disabled={readOnly} onClick={() => setPlanning(true)}><Sparkles aria-hidden="true" />Plan with Sparky</button>,
    autoRun: <button type="button" className="ghost icon-label auto-run" aria-label="Runs on its own" aria-pressed={autoRun} disabled={readOnly} onClick={toggleAutoRun} title={columns ? 'Assigned seats start ready workflow steps automatically.' : autoRun ? 'On. Each computer starts its ready tasks on its own: in Backlog, with what they wait for Done, one at a time per agent. Click to start them yourself instead.' : 'Off. Click to let each computer start its ready tasks on its own, one at a time per agent, once what they wait for is Done.'}><Zap aria-hidden="true" /><span className="auto-run-label">Runs on its own</span><span className="auto-run-state">{autoRun ? 'On' : 'Off'}</span></button>,
    description: <div className="source board-goal" title={project.goal}>{project.goal === '' ? 'No goal yet' : project.goal}</div>,
    chat: <button ref={chatToggleRef} type="button" className="ghost icon-label" aria-pressed={desk === undefined ? showChat : undefined} onClick={desk === undefined ? onToggleChat : () => { if (maximized) onMaximized?.(false); setLayout({ sparky: true, conversation: 'chat' }) }}><MessageSquare aria-hidden="true" />{legacyChat ? 'Hide chat' : 'Chat'}</button>,
    maximize: <button ref={maximizeRef} type="button" className="ghost icon-label" aria-pressed={maximized} aria-keyshortcuts={mac ? 'Meta+Shift+M' : 'Control+Shift+M'} title={`${maximizeLabel} board (${shortcut})`} onClick={toggleMaximized}>{maximized ? <Minimize aria-hidden="true" /> : <Maximize aria-hidden="true" />}{maximizeLabel}</button>,
    settings: <button type="button" className="ghost" onClick={event => showSettings(event.currentTarget)}>Project settings</button>,
    newWindow: onDevice ? undefined : <button type="button" className="ghost icon-label" onClick={openWindow}>New window</button>,
    changes: <button type="button" className="ghost icon-label git-toggle" aria-pressed={gitOpen} onClick={() => { if (knowledge) onToggleKnowledge?.(); setGitOpen(open => !open) }} title={gitOpen ? 'Back to the board' : 'Changes, commit, push and pull request'}><GitCompareArrows aria-hidden="true" />Changes{git !== undefined && git.files.length > 0 && <b className="git-count">{git.files.length}</b>}</button>,
    checkoutBranch: <p className="source project-checkout">This computer’s checkout: <code>{git?.branch ?? 'Detached HEAD'}</code></p>,
    terminal: <button type="button" className="ghost icon-label" aria-pressed={terminal} onClick={() => setTerminal(open => !open)} title="A terminal on this computer, in the project's folder, to build, run and look at what agents changed"><SquareTerminal aria-hidden="true" />Terminal</button>,
    knowledge: <button type="button" className="ghost icon-label" aria-pressed={knowledge} onClick={() => { setGitOpen(false); onToggleKnowledge?.() }} title={knowledge ? 'Back to the board' : 'What the team knows and decided in this project'}><BookOpen aria-hidden="true" />{knowledge ? 'Board' : 'Knowledge'}</button>,
    edit: <button type="button" className="ghost" onClick={() => closeSettings(onEdit)}>Edit name and goal</button>,
    startReady: <button type="button" className="ghost icon-label" disabled={readOnly} onClick={startReady}><Play aria-hidden="true" />Start {ready.length} ready</button>,
    lead: coordination.lead !== undefined && crews.length > 1 ? <p className="source" title={`Sparky on ${coordination.lead.holderName} plans this project and decides about tasks that keep failing`}>Led from {shortNodeName(coordination.lead.holderName)}</p> : null,
  }
  // These wrappers supply project-control-plan/settings for the responsive More menu.
  const renderControls = (items: readonly HeaderControl[]): ReactNode => items.filter(control => controls[control] !== undefined).map(control => <div key={control} className={`project-control project-control-${control}`}>{controls[control]}</div>)

  const pluginLock = project.desk?.descriptor?.pluginsLock
  const pluginNodes = [...new Set(project.team?.map(seat => seat.nodeId) ?? [])]

  const board = (
    <main ref={boardRef} className="stage board" data-maximized={maximized || undefined} inert={settingsOpen}>
      <ThemeNetworkHeader network={template?.networkHeader} />
      <header className="stage-head project-head" style={{ '--project-more-anchor': moreAnchor } as React.CSSProperties}>
        <div className="project-head-row project-head-primary"><ThemeLogo image={template?.logo} />{renderControls(maximized ? ['title', 'progress', 'needsYou', 'task', 'plan'] : header.row1)}</div>
        <div className="project-head-row project-head-secondary">{renderControls(secondaryControls)}
          <div className="project-control project-control-more"><button ref={moreButton} type="button" className="ghost" style={{ anchorName: moreAnchor }} popoverTarget={moreId} aria-label={maximized ? 'More project actions' : undefined}>More</button></div>
        </div>
        {held && turnStatus && <p className="source" role="status" title={`Since ${new Date(held.startedAt).toLocaleString()} on ${held.computer}`}>{turnStatus}</p>}
        <section ref={moreRef} id={moreId} popover="auto" className="project-more" style={{ positionAnchor: moreAnchor }} aria-label="More project actions">
          {maximized ? renderControls(panelControls) :
            !columns && <button type="button" className="ghost icon-label" disabled={readOnly} onClick={() => { moreRef.current?.hidePopover(); setPlanning(true) }}><Sparkles aria-hidden="true" />Plan with Sparky</button>
          }
          <button type="button" className="ghost" onClick={() => showSettings(moreButton.current)}>Project settings</button>
        </section>
      </header>
      <div className={desk === undefined ? 'workspace' : 'workspace desk-workspace'} data-chat={legacyChat} {...(desk === undefined ? {} : { 'data-files': editing && layout.files, 'data-sparky': !maximized && layout.sparky, style: { '--sparky-width': `${layout.width}px` } as React.CSSProperties })}>
        {legacyChat && <div className="project-chat-panel" ref={chatRef}>
          <button type="button" className="ghost project-chat-close" aria-label="Close project chat" onClick={() => { onToggleChat?.(); chatToggleRef.current?.focus() }}><X size={16} aria-hidden="true" /></button>
          {chat}
        </div>}
        {editing && (
          <aside className="desk-side desk-left" data-open={layout.files} aria-label="Project files">
            {layout.files
              ? <>
                <div className="desk-side-tabs">
                  <span className="desk-side-title">Files</span>
                  <button type="button" className="ghost desk-side-close" aria-label="Hide the left panel" title="Hide the left panel" onClick={() => setLayout({ files: false })}><PanelLeftClose aria-hidden="true" /></button>
                </div>
                <div className="desk-side-body"><ProjectFiles projectId={project.id} folder={project.folder} picked={layout.picked} onPick={path => setLayout({ picked: path })} /></div>
              </>
              : <button type="button" className="desk-rail" aria-label="Show the project's files" title="Files" onClick={() => setLayout({ files: true })}><PanelLeftOpen aria-hidden="true" /><span>Files</span></button>}
          </aside>
        )}
        <div className="board-area">
          {desk !== undefined && (
            <div className="desk-center-tabs" role="tablist" aria-label="What the middle shows">
              <button type="button" role="tab" aria-selected={!knowledge && !editing && activeDeskTab === undefined} onClick={showBoard}><SquareKanban aria-hidden="true" />Board</button>
              {!maximized && !onDevice && <button type="button" role="tab" aria-selected={editing} onClick={() => { if (knowledge) onToggleKnowledge?.(); setDeskTab(undefined); setGitOpen(false); setLayout({ center: 'editor' }) }}><FileCode aria-hidden="true" />Editor</button>}
              {onToggleKnowledge !== undefined && <button type="button" role="tab" aria-selected={knowledge} onClick={() => { if (!knowledge) onToggleKnowledge(); setDeskTab(undefined); setGitOpen(false) }}><BookOpen aria-hidden="true" />Knowledge</button>}
              <button type="button" role="tab" aria-selected={routinesOpen} onClick={() => { showBoard(); setDeskTab({ projectId: project.id, tab: 'routines' }) }}><CalendarClock aria-hidden="true" />Routines</button>
              {!onDevice && <button type="button" role="tab" aria-selected={activeDeskTab === 'listeners'} onClick={() => { showBoard(); setDeskTab({ projectId: project.id, tab: 'listeners' }) }}><Webhook aria-hidden="true" />Listeners</button>}
            </div>
          )}
          {error !== undefined && <p className="error-line board-error" role="alert">{error}</p>}
          {!onDevice && pluginLock && (pluginNodes.length ? pluginNodes : [localId]).filter(Boolean).map(nodeId =>
            <ProjectPlugins key={JSON.stringify([project.id, pluginLock, nodeId, project.team])}
              projectId={project.id} lock={pluginLock} nodeId={nodeId} localId={localId}
              nodeName={crews.find(crew => crew.nodeId === nodeId)?.name} />)}
          {editing && <ProjectEditor projectId={project.id} path={layout.picked} />}
          {routinesOpen && <ProjectRoutines key={project.id} projectId={project.id} crews={crews} tasks={tasks}
            onOpenTask={task => { showBoard(); openTask(task) }} />}
          {activeDeskTab === 'listeners' && !onDevice && <ProjectListeners key={project.id} projectId={project.id} crews={crews} tasks={tasks}
            onOpenTask={task => { showBoard(); openTask(task) }} />}
          {activeDeskTab === undefined && !editing && !gitOpen && (!knowledge || maximized) &&
            <p className="board-builder-idle" title={idleNotice ?? (selectedGroup !== undefined && idleGroups !== undefined ? `${statusLine} ${resetFilterLabel}` : statusLine)}>
              {idleGroups === undefined ? statusLine : <>{idleReason}{idleGroups.map(({ group, label }, index) => <span key={group.taskIds[0]}>
                {index === 0 ? ' ' : ', '}<button type="button" className="link-button" aria-pressed={selectedGroup === group}
                  onClick={() => setWaitingFilter(selectedGroup === group ? undefined : { projectId: project.id, taskId: group.taskIds[0]! })}>
                  {label}
                </button>
              </span>)}{idleGroups.length > 0 && '.'}
              {selectedGroup !== undefined && <> <button type="button" className="link-button" onClick={() => setWaitingFilter(undefined)}>{resetFilterLabel}</button></>}</>}
            </p>}
          {showGit && <GitPanel project={project} onChanged={setGit} />}
          {drawColumns && !columns && !readOnly && !onDevice && project.folder !== undefined &&
            <BorrowedBuilders key={project.id} projectId={project.id} tasks={tasks} localId={localId} now={now} onError={setError} />}
          {drawColumns && (
          <BoardMotion key={`${project.id}:${shown}`} readOnly={readOnly}>
          <div className="board-columns" data-compact={compact} style={columns && { '--board-tracks': columns.length } as CSSProperties} inert={maximized && knowledge}>
            {(columns ?? STATUSES).map((entry, position) => {
              const status = typeof entry === 'string' ? entry : undefined
              const id = typeof entry === 'string' ? entry : entry.id
              const label = typeof entry === 'string' ? entry : entry.label
              const owner = typeof entry === 'string' ? undefined : 'seat' in entry
                ? project.team?.find(seat => seat.seat === entry.seat)?.agentName ?? project.desk?.descriptor?.seats.find(seat => seat.id === entry.seat)?.name ?? entry.seat
                : entry.kind === 'approve' ? 'Person' : 'System'
              const finishedColumn = status === 'Done' || (typeof entry !== 'string' && entry.kind === 'done')
              const typicalMs = status === undefined ? undefined : typical?.[status]
              const column = cards.filter(task => cardStage(task).columnId === id)
              const counts = new Map<string, number>()
              if (compact) for (const task of column) {
                const state = states.get(task.id)!
                const kind = state.kind === 'stopped' ? 'attention' : state.kind
                counts.set(kind, (counts.get(kind) ?? 0) + 1)
              }
              const breakdown = ['working', 'queued', 'waiting', 'reviewing', 'merging', 'attention'].flatMap(kind => {
                const count = counts.get(kind)
                return count ? [`${count} ${kind === 'attention' ? 'needs you' : kind}`] : []
              }).join(' · ')
              const rows = compact && finishedColumn ? [...column].sort((a, b) => b.updatedAt - a.updatedAt) : column
              return (
                <section
                  key={id}
                  className="board-col"
                  data-status={id}
                  data-over={status !== undefined && over === status}
                  aria-label={`${label}, ${column.length} ${column.length === 1 ? 'task' : 'tasks'}`}
                  onDragOver={status === undefined || readOnly ? undefined : event => { event.preventDefault(); setOver(status) }}
                  onDragLeave={() => setOver(current => (current === status ? undefined : current))}
                  onDrop={status === undefined || readOnly ? undefined : event => { event.preventDefault(); move(event.dataTransfer.getData('text/plain'), status) }}
                >
                  <ColumnHeading label={label} owner={owner} count={column.length} typicalMs={typicalMs} breakdown={breakdown} />
                  {!readOnly && status === 'In progress' && <InProgressPanel key={scope} input={workProgressInput}
                    crews={crews} projectTasks={projectTasks} open={detailsOpen(status)} onToggle={open => toggleDetails(status, open)}
                    line={{ column: status, groups: progressGroups, clock: progressClock, log: moves, typicalMs, onPoint: setPointed }}
                    onOpenTask={openTask} onOpenNodes={onOpenNodes} />}
                  {!readOnly && status === 'Review' && <ReviewPanel key={scope} input={progressInput}
                    open={detailsOpen(status)} onToggle={open => toggleDetails(status, open)}
                    line={{ column: status, review: reviewProgress, clock: progressClock, log: moves, typicalMs, onPoint: setPointed }}
                    onOpenTask={openTask} onChangeLimit={openReviewLimit} />}
                  {!readOnly && (status === 'Review' || (typeof entry !== 'string' && entry.kind === 'approve')) &&
                    boards !== undefined && <BulkMergeApproval key={`bulk:${scope}`} boards={boards} project={project} tasks={column} onOpenTask={openTask} />}
                  {status === 'Backlog' && holdNotice !== undefined && <p className="board-col-hold" role="status" title="The board finishes what is in Review before it starts more. Change the limit in Project settings, or start a task yourself.">{holdNotice}</p>}
                  <BatchedCards batchSize={finishedColumn ? 10 : 20} showAll={compact && finishedColumn}
                    rows={rows.map(task => {
                      const { kind, label } = states.get(task.id)!
                      return {
                        task, boards, project: cardProject, crews, ownerLinks, compact, liveWork, today, approve, openTask,
                        linkedChange: linkedChanges.get(task.id),
                        stage: cardStage(task), readOnly: readOnly || (task.cycleId ?? cycleId(project.id, 1)) !== current,
                        mergeHolder: task.id !== holder?.id && task.status === 'Review' && task.dispatchState === 'awaiting_merge'
                          && (task.mergeTurnWait?.holder === undefined || task.mergeTurnWait.holder !== (holder?.code ?? holder?.name))
                          && (mergeTurnLine(task) !== undefined || task.mergeRequest?.state === 'ready'
                            || task.reviewNotice?.startsWith('Waiting for checks on ')) ? turnStatus : undefined,
                        buildWait: buildWaits?.projectId === project.id ? buildWaits.waits[task.id] : undefined,
                        builderAssignment: needsBuilderAssignment(task) && (task.cycleId ?? cycleId(project.id, 1)) === current ? builderAssignment : undefined,
                        run: suppliedRun(task.id), stateKind: kind, stateLabel: label,
                        slowLine: compact ? slowCardLine(task, status === 'Backlog' ? undefined : typicalMs, now) : stillCardLine(task, typicalMs, now),
                        lit: !readOnly && pointed === task.id,
                        blockers: waiting.get(task.id), asked: askedTasks.has(task.id), attention: attentionTasks.has(task.id), marked: marked.has(task.id),
                        approvalBusy: approvalBusy[task.id] === true, approvalError: approvalErrors[task.id],
                      }
                    })} />
                  {!readOnly && (columns === undefined || position === 0) && <button type="button" className="board-add" onClick={() => setDialog(status === undefined ? {} : { status })}><Plus aria-hidden="true" />Add a task</button>}
                </section>
              )
            })}
          </div>
          </BoardMotion>
            )}
          {knowledge && <section className="project-knowledge" aria-label="Project knowledge">
            {maximized && <button type="button" className="ghost project-knowledge-close" onClick={onToggleKnowledge} aria-label="Close project knowledge"><X size={16} aria-hidden="true" /></button>}
            <KnowledgeView scope={{ id: `project:${project.id}`, kind: 'project', label: project.name }} />
          </section>}
          {terminal && <TerminalPanel key={project.folder ?? ''} target={{ projectId: project.id }} place={project.folder ?? 'Home folder'} onClose={() => setTerminal(false)} />}
        </div>
        {desk !== undefined && !maximized && (
          <aside className="desk-side desk-right" data-open={layout.sparky} aria-label="Project conversations">
            {layout.sparky
              ? <>
                <div className="desk-resize" role="separator" aria-orientation="vertical" aria-label="Width of the chat panel" aria-valuemin={SPARKY_WIDTH.least} aria-valuemax={SPARKY_WIDTH.most} aria-valuenow={layout.width} tabIndex={0}
                  onKeyDown={event => {
                    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                    event.preventDefault()
                    setLayout({ width: layout.width + (event.key === 'ArrowLeft' ? 16 : -16) })
                  }}
                  onPointerDown={event => {
                    const handle = event.currentTarget
                    const startX = event.clientX
                    const startWidth = layout.width
                    const side = handle.parentElement
                    handle.setPointerCapture?.(event.pointerId)
                    const move = (moved: PointerEvent): void => { side?.style.setProperty('--sparky-width', `${clampWidth(startWidth + startX - moved.clientX)}px`) }
                    const up = (ended: PointerEvent): void => {
                      handle.removeEventListener('pointermove', move)
                      handle.removeEventListener('pointerup', up)
                      side?.style.removeProperty('--sparky-width')
                      setLayout({ width: startWidth + startX - ended.clientX })
                    }
                    handle.addEventListener('pointermove', move)
                    handle.addEventListener('pointerup', up)
                  }} />
                <div className="desk-side-tabs">
                  <div className="desk-chat-switch" role="group" aria-label="Chat view">
                    {chatChoices.filter(choice => choice.view === 'sparky' || chat !== undefined).map(({ view, label, unread }) => (
                      <button key={view} type="button" aria-pressed={chatView === view} onClick={() => setLayout({ conversation: view })}>
                        {label}{chatView !== view && unread > 0 && <span className="rail-count" aria-label={`${unread} unread`}>{unread}</span>}
                      </button>
                    ))}
                  </div>
                  <button type="button" className="ghost desk-side-close" aria-label="Hide the chat panel" title="Hide the chat panel" onClick={() => setLayout({ sparky: false })}><PanelRightClose aria-hidden="true" /></button>
                </div>
                {chatView === 'chat' ? <div className="desk-side-body desk-team-chat">{chat}</div> : desk.sparky}
              </>
              : <button type="button" className="desk-rail desk-rail-sparky" aria-label={`Show chat${unread > 0 ? `, ${unread} new` : ''}`} title="Chat" onClick={() => setLayout({ sparky: true })}>
                <span className="desk-rail-orb" aria-hidden="true" />
                {unread > 0 && <b className="desk-rail-count">{unread}</b>}
              </button>}
          </aside>
        )}
      </div>
      {question !== undefined && <dialog ref={questionDialog} className="dialog question-dialog" aria-label="Coordinator question"
        onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
        onCancel={event => { event.preventDefault(); dismissQuestion() }}>
        <div className="question-dialog-body">
          <SparkyNotes key={question.id} projectId={project.id} sparky={sparky} questions={[question]} handled={[]} tasks={tasks} onOpen={task => {
            dismissQuestion()
            setDialog({ task })
          }} onError={setError} initiallyExpanded />
        </div>
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={dismissQuestion}>Close</button>
        </div>
      </dialog>}
      {archivedTask !== undefined && <dialog open aria-label="Past cycle task" className="modal">
        <h2>{archivedTask.code} {archivedTask.name}</h2>
        <p>Read only · {columns?.find(entry => entry.id === cardStage(archivedTask).columnId)?.label ?? archivedTask.status}</p><p>{archivedTask.prompt}</p>
        <p>{archivedTask.result}</p>
        {(['Predecessors', 'Successors'] as const).map(label => <section key={label}><h3>{label}</h3><div className="task-parents">{tasks.filter(t => label === 'Predecessors' ? archivedTask.parents?.includes(t.id) : t.parents?.includes(archivedTask.id)).map(t => <TaskChip key={t.id} task={t} onOpen={() => setDialog({ task: t })} />)}</div></section>)}
        <button type="button" className="ghost" onClick={() => setDialog(undefined)}>Close</button>
      </dialog>}
      {dialog !== undefined && archivedTask === undefined && (
        <LiveTaskDialog liveWork={liveWork} key={dialog.task?.id ?? 'new'}
          {...(dialog.task === undefined ? {} : { task: tasks.find(item => item.id === dialog.task?.id) ?? dialog.task })}
          {...(dialog.status === undefined ? {} : { status: dialog.status })}
          tasks={tasks}
          columns={columns}
          initiallyShowTerminal={dialog.terminal === true}
          projectFolder={project.folder}
          plainFolder={project.folder !== undefined && git?.repo === false}
          projectId={project.id}
          sparky={project.selfRepair !== false}
          router={project.router}
          crews={crews}
          reviewRoundLimit={project.reviewRoundLimit}
          {...(typical?.Review === undefined ? {} : { reviewTypical: typical.Review })}
          {...(dialog.task === undefined ? {} : { run: suppliedRun(dialog.task.id) })}
          onOpen={task => setDialog({ task })}
          onClose={() => setDialog(undefined)}
        />
      )}
      {stoppers !== undefined && <AutoRunCheck problems={stoppers} onCancel={() => setStoppers(undefined)} onConfirm={() => { setStoppers(undefined); setAutoRun(true) }} />}
      {closingCycle && <CloseCycleConfirm number={cycle?.number ?? 1}
        onCancel={() => setClosingCycle(false)}
        onConfirm={() => {
          setClosingCycle(false)
          void window.perkos.projects.closeCycle(project.id, current).catch(failure => setError(String(failure)))
        }} />}
      {planning && <PlanDialog project={project} agents={agents} crews={crews} board={cycleTasks(project, tasks)} onClose={() => setPlanning(false)} />}
    </main>
  )

  return <div className="stage project-stage">
    {notificationsHost && createPortal(notifications, notificationsHost)}
    {board}
    {settingsOpen !== undefined && <main className="stage project-settings" hidden={!settingsOpen} aria-label="Project settings">
      <header className="stage-head project-settings-heading">
        <div><h1>Project settings</h1><p className="source">{project.name}</p></div>
        <button ref={settingsBack} type="button" className="ghost" onClick={() => closeSettings()}>Back to board</button>
      </header>
      <ProjectSettings ref={settings} project={project} crews={crews} tasks={visible} projectTasks={tasks} localId={localId} linkedNodes={linkedNodes} readOnly={readOnly}
        onCloseCycle={() => closeSettings(() => setClosingCycle(true))}
        workspace={renderControls(header.settings.filter(control => control !== 'edit'))}
        about={controls.edit} />
      {discardSettings && <dialog className="dialog" aria-labelledby={settingsId + '-discard'}
        ref={element => { if (element && !element.open) element.showModal() }}
        onCancel={event => { event.preventDefault(); setDiscardSettings(undefined) }}>
        <h2 id={settingsId + '-discard'}>Discard your changes?</h2>
        <div className="dialog-actions">
          <button type="button" className="ghost" autoFocus onClick={() => setDiscardSettings(undefined)}>Keep editing</button>
          <button type="button" className="primary" onClick={() => {
            setDiscardSettings(undefined)
            finishSettings(discardSettings.after)
          }}>Discard</button>
        </div>
      </dialog>}
    </main>}
  </div>
}

function LiveTaskDialog({ liveWork, run, ...props }: ComponentProps<typeof TaskDialog> & { liveWork: boolean }) {
  const current = useEntry(workStore, liveWork ? props.task?.id : undefined)
  return <TaskDialog {...props} run={liveWork ? current : run} />
}

const CARD_TASK_FIELDS = [
  'id', 'cycleId', 'code', 'name', 'prompt', 'status', 'completion', 'priority', 'agentId', 'agentName', 'ownerNode', 'ownerName', 'pin',
  'proof', 'mergeChecks', 'reviewClosed', 'dispatchState', 'pr', 'mergeRequest', 'reviews', 'reviewRetry', 'repair', 'rebalanceNotice', 'connectionRetry', 'waitNotice', 'reviewNotice', 'reviewAttempt', 'mergeTurnWait', 'mergeTrain',
  'reviewDiffSize', 'reviewedBy', 'reviewedOn', 'reviewedAt', 'conflicts', 'result', 'error', 'observedRuntime',
  'planning', 'pushRepo', 'worktree', 'notes', 'approvalBy', 'lookAfterMerge', 'mergeCheckOutput', 'mergeCheckReuse', 'conflictCardRepair',
] as const satisfies readonly (keyof Task)[]

function BuildWaitLine({ taskId, wait, readOnly }: { taskId: string; wait: BuildWait; readOnly: boolean }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const move = wait.move
  const accept = async () => {
    if (move === undefined) return
    setBusy(true)
    setError(undefined)
    try { await window.perkos.tasks.moveWaitingBuild(taskId, move.ownerNode, move.agentId) }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false) }
  }
  return <span className="board-card-waits">
    {wait.notice}
    {!readOnly && move !== undefined && <button type="button" className="ghost" disabled={busy}
      onClick={event => { event.stopPropagation(); void accept() }}>
      Move to {move.agentName} on {move.ownerName}
    </button>}
    {error !== undefined && <span role="alert">{error}</span>}
  </span>
}

interface TaskCardProps {
  task: Task
  boards?: BoardStore
  index: number
  project: Pick<Project, 'id' | 'review' | 'selfRepair' | 'merger' | 'reviewRoundLimit' | 'excludedBuildAgents' | 'mergeTrain'>
  crews: Crew[]
  ownerLinks: ReadonlyMap<string, BoardOwnerLink>
  compact: boolean
  stage: ReturnType<typeof resolveBoardColumn>
  readOnly: boolean
  liveWork: boolean
  run?: WorkState
  blockers?: TaskBlocker[]
  asked: boolean
  attention: boolean
  marked: boolean
  stateKind: ReturnType<typeof compactTaskState>['kind']
  stateLabel: string
  approvalBusy: boolean
  approvalError?: string
  linkedChange?: { text: string; refused: boolean }
  slowLine?: string
  mergeHolder?: string | undefined
  buildWait?: BuildWait | undefined
  builderAssignment?: string | undefined
  today: number
  lit: boolean
  approve: (task: Task) => Promise<void>
  openTask: (task: Task, terminal?: boolean) => void
}

const TaskCard = memo(function TaskCard({
  task: fallback, boards, index, project, crews, ownerLinks, compact, readOnly, liveWork, run: suppliedRun, blockers: waiting, asked, attention, marked, stateKind, stateLabel,
  approvalBusy, approvalError, approve, openTask, slowLine, today, lit, buildWait, builderAssignment, stage, mergeHolder, linkedChange,
}: TaskCardProps) {
  const { projectId, id } = fallback
  const subscribe = useCallback((listener: () => void) => boards?.subscribeTask(projectId, id, listener) ?? (() => {}), [boards, projectId, id])
  const getTask = useCallback(() => boards?.getTask(projectId, id), [boards, projectId, id])
  const task = useSyncExternalStore(subscribe, getTask) ?? fallback
  const proofHandoff = task.status === 'Review' && task.dispatchState !== 'awaiting_merge' && task.reviewNotice?.startsWith(BLOCKED_PROOF_NOTICE)
  const custom = stage.kind !== 'legacy'
  const mayApprove = !readOnly && (!custom || stage.kind === 'approve')
  const needsSavedReview = savedFolderDelivery(task) !== undefined
  const approveLabel = needsSavedReview ? 'Open review' : task.worktree === undefined ? 'Approve' : 'Approve and open a pull request'
  const approveCard = () => { if (needsSavedReview) openTask(task); else void approve(task) }
  const stageMessage = stage.kind === 'legacy' ? undefined
    : stage.kind === 'plan' && task.planning?.state === 'running' ? 'Planning is in progress.' : stage.notice
  const stageNotice = stageMessage && <span className="board-card-waits">{stageMessage}</span>
  const linkedNotice = linkedChange && <span className={linkedChange.refused ? 'board-card-error' : 'board-card-live'}
    role={linkedChange.refused ? 'alert' : 'status'}>{linkedChange.text}</span>
  const proofActions = mayApprove && proofHandoff && <div className="board-card-proof-actions">
    <button type="button" className="ghost" onClick={event => { event.stopPropagation(); openTask(task, true) }}>Run it here</button>
    <button type="button" className="ghost" disabled={approvalBusy} onClick={event => { event.stopPropagation(); approveCard() }}>{needsSavedReview ? 'Open review' : 'Approve without it'}</button>
    <button type="button" className="ghost" onClick={event => { event.stopPropagation(); openTask(task) }}>Change the task</button>
  </div>
  const pendingReview = task.reviews?.find(review => review.id === task.reviewAttempt && (review.state === 'queued' || review.state === 'reviewing'))
  const savedTurnNotice = mergeTurnLine(task)
  const train = project.mergeTrain !== false ? task.mergeTrain : undefined
  const mergeNow = useMergeTurnClock((task.mergeTurnWait !== undefined && isMergeTurnWaiting(savedTurnNotice))
    || (train !== undefined && train.expiresAt > Date.now()))
  const ownerMerge = formatMergeTurnWait(ownerMergeLine(project, task), task.mergeTurnWait, mergeNow)
  const reviewNotice = formatMergeTurnWait(task.reviewNotice, task.mergeTurnWait, mergeNow)
  const repairNote = repairLine(task, asked ? [{ taskId: task.id }] : [])
  const approval = personApprovalLine(task)
  const showPersonDecision = approval !== undefined || task.reviewNotice === PERSON_STOPPED
  const savedReviewLine = reviewCardLine(project.review, task, pendingReview, project.selfRepair !== false, today, project.reviewRoundLimit)
  const reviewLine = savedReviewLine === task.reviewNotice ? reviewNotice ?? savedReviewLine : savedReviewLine
  const reviewSentence = /[.!?…]$/.test(reviewLine.trimEnd()) || undefined
  const reviewText = reviewLine + (task.reviewDiffSize ? ` · ${task.reviewDiffSize}` : '')
  const closedWithoutMerge = task.completion?.kind === 'closed-without-merge'
  const finished = closedWithoutMerge ? CLOSED_WITHOUT_MERGE : task.status !== 'Done' ? undefined
    : task.completion?.kind === 'branch-in-main' ? 'Merged into main'
    : task.completion?.kind === 'pull-request' ? doneLine({ ...task, pr: task.completion.pr }) : doneLine(task)
  const finishedStatus = finished !== undefined && <span className={closedWithoutMerge ? 'board-card-review' : 'board-card-done'} title={finished}>{finished}</span>
  const shownReview = pendingReview ?? (task.reviewedBy === undefined ? undefined : task.reviews?.findLast(review => review.state === 'approved'))
  const reviewer = crews.flatMap(crew => crew.agents).find(agent => agent.id === shownReview?.agentId)
  const owner = crewOf(crews, task)
  const ownerLink = task.ownerNode === undefined ? undefined : ownerLinks.get(task.ownerNode)
  const permissionEnded = ownerLink === undefined ? owner?.permissionEnded : ownerLink.permissionEnded
  const agent = permissionEnded === undefined ? agentOf(crews, task) : undefined
  const agentName = agent?.name ?? task.agentName
  const excludedAgent = buildAgentExclusion(project, task.ownerNode ?? crewOf(crews, task)?.nodeId, task.agentId)
  const excludedAgentLine = excludedAgent && <span className="board-card-waits">{agentName ?? 'Assigned agent'} · {excludedAgent}</span>
  const done = task.status === 'Done'
  const live = useEntry(workStore, liveWork && !done ? task.id : undefined)
  const run = done ? undefined : live ?? suppliedRun
  const dispatch = done ? undefined : task.dispatchState
  const working = (run?.state ?? dispatch) === 'working'
  const afterUpdate = dispatch === 'after_update'
  const queuedNotice = afterUpdate
    ? task.waitNotice ?? forcedStartLine(owner?.offline ? undefined : owner?.updateForcedUntil) ?? 'Starts after the update'
    : dispatch === 'queued' ? task.waitNotice : undefined
  // Run on a linked computer: its state arrives with the board, its words stay there.
  const away = run === undefined && (dispatch === 'queued' || dispatch === 'working') ? dispatch : undefined
  const linkedPr = run === undefined ? task.pr : undefined
  const checks = checksOf(task.proof).filter(line => line.status !== 'skipped' || line.timedOut)
  const missingCaptures = missingCaptureSummary(task.proof)
  const captureStatus = missingCaptures && run === undefined && away === undefined && (task.status === 'Review' || task.status === 'Done')
    && <span className="board-card-checks">{missingCaptures}</span>
  const blockers = task.status === 'Backlog' ? waiting ?? [] : []
  const failed = checks.filter(line => line.status === 'failed').length
  const stopped = checks.find(line => line.timedOut)
  const checkSummary = failed > 0 ? `${failed} of ${checks.length} ${checks.length === 1 ? 'check' : 'checks'} failed` : stopped?.note ?? `${checks.length === 1 ? 'Check' : `All ${checks.length} checks`} passed`
  const merged = !closedWithoutMerge && (task.completion !== undefined || (finished !== undefined && task.pr !== undefined && !task.reviewClosed))
  const request = task.mergeRequest
  const mergePassed = merged
    ? (request?.state === 'merged' && request.pr === task.pr ? request.checksPassed : undefined)
      ?? (task.mergeChecks?.pr === task.pr ? task.mergeChecks?.passed : undefined)
    : undefined
  const earlierChecks = merged && mergePassed === undefined
  const doneCheckSummary = mergePassed !== undefined
    ? (mergePassed === 1 ? 'Merge check passed' : `All ${mergePassed} merge checks passed`)
    : earlierChecks ? `Earlier attempt · ${checkSummary}` : checkSummary
  const reuseNotes = [
    ...(task.mergeRequest?.mergeCheckReuse || task.mergeCheckReuse || '').split('\n').filter(Boolean),
    ...checks.flatMap(line => line.reusedFrom === undefined || !line.note ? [] : [line.note]),
  ]
  const reuseStatus = run === undefined && away === undefined && (task.status === 'Review' || task.status === 'Done') && reuseNotes.length > 0 &&
    <span className="board-card-checks" title={reuseNotes.join('\n')}>{reuseNotes[0]}</span>
  const steps = taskSteps(project.review, task, pendingReview)
  const queuedNotes = task.status === 'Review' ? task.notes?.filter(note => note.state === 'queued') ?? [] : []
  const connection = buildConnectionWait(task, owner, ownerLink)
  const buildWaitLine = connection === undefined && permissionEnded === undefined && buildWait !== undefined && buildWait.ownerNode === task.ownerNode
    && (task.status === 'Backlog' || dispatch === 'queued' || dispatch === 'after_update')
    && dispatch !== 'working'
    && task.waitNotice !== buildWait.notice
    && <BuildWaitLine taskId={task.id} wait={buildWait} readOnly={readOnly || custom} />
  const lastSeenAt = ownerLink?.lastSeenAt ?? owner?.lastSeenAt
  const lastSeen = connection === 'offline' && lastSeenAt !== undefined ? new Date(lastSeenAt) : undefined
  const computer = ownerShort(crews, task) ?? (ownerLink === undefined ? 'its computer' : shortNodeName(ownerLink.name))
  const permissionWait = 'This link’s permission ended.'
  const connectionWait = connection === 'offline'
    ? <span className="board-card-waits" role="status">Waiting for {computer} to come online.
        {lastSeen !== undefined && !Number.isNaN(lastSeen.getTime()) && <> Last seen <time dateTime={lastSeen.toISOString()}>{lastSeen.toLocaleString()}</time>.</>}
        {permissionEnded !== undefined && <> {permissionWait}</>}
      </span>
    : connection === 'permission-ended' ? <span className="board-card-waits" role="status">{permissionWait}</span>
    : !afterUpdate && task.status === 'In progress' && task.connectionRetry !== undefined && task.waitNotice
      ? <span className="board-card-live" role="status">{task.waitNotice}</span> : undefined
  const activeBuild = working && !connectionWait
  const running = task.status === 'In progress' && activeBuild
  const model = taskModelLabel(agent, activeBuild ? task.observedRuntime : undefined)
  const ownerOnline = ownerLink === undefined ? owner?.offline === false : ownerLink.state === 'online'
  const accessCheckAt = ownerOnline && permissionEnded === undefined
    && buildWait?.ownerNode === task.ownerNode && buildWait?.notice === task.waitNotice
    ? buildWait?.accessCheckRetryAt : undefined
  const nextAccessCheck = accessCheckAt === undefined ? undefined : new Date(accessCheckAt)
  const backlogWait = task.status === 'Backlog' && task.waitNotice && <span className="board-card-waits">
    {task.waitNotice}
    {nextAccessCheck !== undefined && nextAccessCheck.getTime() > Date.now() && <> Next permission check at <time
      dateTime={nextAccessCheck.toISOString()} title={nextAccessCheck.toLocaleString()}>{nextAccessCheck.toLocaleTimeString([], {
        hour: 'numeric', minute: '2-digit',
      })}</time>.</>}
  </span>
  const slowStatus = slowLine === undefined ? undefined : <span className="board-slow">{slowLine}</span>
  const noteStatus = queuedNotes.length > 0 && <span className="board-card-review" title={queuedNotes.map(note => note.text).join('\n')}>Note queued for the next run</span>
  const foot = (
    <span className="board-card-foot">
      <span className="priority" data-priority={task.priority}>{task.priority}</span>
      {/* With other computers on the project, or a task one of them does, the card says which computer. */}
      {(crews.length > 1 || (task.ownerNode !== undefined && crewOf(crews, task)?.local !== true)) && <ComputerChip crews={crews} task={task} />}
      {task.pin !== undefined && <small className="muted">Pinned</small>}
      {agentName === undefined
        ? <span className={builderAssignment === undefined ? 'board-card-agent muted' : 'board-card-agent'} data-unassigned={builderAssignment === undefined ? undefined : true}>
            {builderAssignment ?? (task.ownerNode === undefined ? 'Nobody yet' : 'Sparky picks')}
          </span>
        : (
          <span className="board-card-agent">
            <AgentOrb name={agentName} role={agent?.role ?? ''} {...(agent?.avatar === undefined ? {} : { avatar: agent.avatar })} size={24} thinking={activeBuild} />
            {shownReview !== undefined && <AgentOrb name={shownReview.agentName} role="reviewer" {...(reviewer?.avatar === undefined ? {} : { avatar: reviewer.avatar })} size={24} thinking={shownReview.state === 'reviewing'} />}
            {agentName}{task.status === 'In progress' && model ? ` · ${model}` : ''}
          </span>
        )}
    </span>
  )
  const mergeOutput = mergeFailureOutput(task)
  const withoutOldHolder = (notice: string | undefined) => mergeHolder ? notice?.replace(/ \(held by .+\)\.$/, '.') : notice
  const turnNotice = withoutOldHolder(formatMergeTurnWait(savedTurnNotice, task.mergeTurnWait, mergeNow))
  const holderStatus = mergeHolder && <span className="board-card-live" role="status">{mergeHolder}</span>
  const trainStatus = train && train.expiresAt > mergeNow && <span className="board-card-live" role="status">
    Merge train {train.position} of {train.size} · {{ checking: 'Checking', passed: 'Passed', failed: 'Failed', unavailable: 'Check unavailable' }[train.state]} on {train.computer}
  </span>
  const approveAction = !closedWithoutMerge && !proofHandoff && approval === undefined && mayApprove && task.status === 'Review'
    && !['awaiting_merge', 'working', 'queued'].includes(task.dispatchState ?? '') && run === undefined && away === undefined && !wasMerged(task)
    && <button type="button" className="ghost board-card-approve"
      title={approveLabel} aria-label={approveLabel}
      aria-busy={approvalBusy} disabled={approvalBusy}
      onClick={event => { event.stopPropagation(); approveCard() }}>
      {approvalBusy ? <LoaderCircle size={14} aria-hidden="true" /> : needsSavedReview ? <BookOpen size={14} aria-hidden="true" /> : <Check size={14} aria-hidden="true" />}
    </button>
  if (compact) {
    const waitingForBuilder = stateKind === BUILDER_WAIT_STATE.kind && stateLabel === BUILDER_WAIT_STATE.label
    const quiet = run === undefined && away === undefined
    // The merge line MergeApproval shows on the full card, for a merge waiting for the person.
    const request = task.mergeRequest
    const mergePr = request === undefined ? '' : `PR #${request.pr.split('/').pop()}`
    const mergeWaiting = request === undefined || manualMergeLine(task) || mergeCardState(project, task) === undefined ? undefined
      : request.state === 'ready' ? `Ready to merge ${mergePr}`
      : request.state === 'blocked' ? `Merge blocked${request.reason ? ':' : ''}`
      : request.state === 'dismissed' ? `Waiting to merge ${mergePr}` : undefined
    const mergeReason = request === undefined ? '' : request.reason.includes('Unsupported host GitHub operation') ? 'PerkOS could not read this pull request on GitHub' : request.reason
    const status = finished !== undefined ? finishedStatus
      : !connectionWait && queuedNotice ? <span className="board-card-live" role="status">{queuedNotice}</span>
      : !connectionWait && boardActivityVisible(task.status, run, away) ? <CardActivity taskId={task.id} nodeId={task.ownerNode ?? ''} run={run} away={away} online={crewOf(crews, task)?.offline === false} agent={agentName ?? 'The agent'} computer={ownerShort(crews, task) ?? 'its computer'} />
      : quiet && (turnNotice ?? ownerMerge) !== undefined ? <span className="board-card-live" role="status">{turnNotice ?? withoutOldHolder(ownerMerge)}</span>
      : (task.reviewNotice === REVIEW_AGAIN || isReviewAfterMain(task.reviewNotice)) ? <span className="board-card-review" data-sentence={reviewSentence}>{reviewText}</span>
      : attention && repairNote !== undefined ? <span className="board-card-repair" title={repairNote}>{repairNote}</span>
      : attention && task.conflicts !== undefined ? <span className="board-card-conflict"><GitCompareArrows aria-hidden="true" />Changed on two computers</span>
      : attention && quiet && task.error !== undefined ? <span className="board-card-error">{task.dispatchState === 'failed' ? `Stopped trying: ${task.error}` : task.error}</span>
      : attention && manualMergeLine(task, project.selfRepair !== false, today) !== undefined ? <span className="board-card-review" data-sentence="true" title={mergeOutput ?? reviewNotice ?? reviewText}>{manualMergeLine(task, project.selfRepair !== false, today)}</span>
      : attention && mergeWaiting !== undefined ? <span className="board-card-live" role="status" title={mergeOutput}>{mergeWaiting}{mergeReason && <span className="board-card-error merge-reason">{mergeReason}</span>}</span>
      : (proofHandoff || showPersonDecision) ? <span className="board-card-review" data-long="true" title={reviewText}>{reviewText}</span>
      : attention && task.status === 'Review' && (project.review !== 'person' || task.result !== undefined) ? <span className="board-card-review" data-sentence={reviewSentence} title={mergeOutput ?? reviewNotice ?? reviewText}>{reviewText}</span>
      : quiet && task.dispatchState === 'prerequisite_wait' && !task.waitNotice ? <span className="board-card-waits">{stateLabel}</span>
      : quiet && blockers.length > 0 ? <span className="board-card-waits" title={blockers.map(each => each.name).join(', ')}>{waitingLabel(blockers)}</span>
      : quiet && checks.length > 0 && (task.status === 'Review' || task.status === 'Done') ? <span className="board-card-checks" data-failed={failed > 0}>{checkSummary}</span>
      : quiet && task.status === 'Review' ? <span className="board-card-review" data-sentence={reviewSentence} title={mergeOutput ?? reviewNotice ?? reviewText}>{reviewText}</span>
      : undefined
    return <li key={task.id}><CompactTask task={task} needsYou={attention || marked} lit={lit} running={running} waitingForBuilder={waitingForBuilder} steps={steps !== undefined && <TaskSteps steps={steps} />} status={<>{stageNotice}{linkedNotice}{status}{holderStatus}{trainStatus}{excludedAgentLine}{reuseStatus}{captureStatus}{proofActions}{custom && approveAction}{(custom || proofHandoff) && approvalError && <span className="board-card-error" role="alert">{approvalError}</span>}{buildWaitLine}{connectionWait}{backlogWait}{task.rebalanceNotice && <span className="board-card-review" data-sentence="true">{task.rebalanceNotice}</span>}{noteStatus}{slowStatus}</>} foot={foot} onOpen={() => openTask(task)} /></li>
  }
  return (
    <BoardCardMotion key={task.id} id={task.id} status={task.status} index={index}>
      <div
        className="board-card"
        data-lit={lit || undefined}
        data-needs-you={stateKind === 'attention' || stateKind === 'stopped'}
        data-reviewing={pendingReview !== undefined}
        data-working={activeBuild}
        data-conflict={task.conflicts !== undefined}
        draggable={!readOnly && !custom}
        onDragStart={readOnly || custom ? undefined : event => { event.dataTransfer.setData('text/plain', task.id); event.dataTransfer.effectAllowed = 'move' }}
        onClick={event => { if (!(event.target as HTMLElement).closest('button, a, input, select, textarea, [role="button"]')) openTask(task) }}
      >
        <div className="board-card-heading">
          <button type="button" className="board-card-name board-card-open" onClick={() => openTask(task)}>
            {running && <WorkingDot />}{task.code ? `${task.code} ${task.name}` : task.name}
          </button>
          <TaskStatePill state={{ kind: stateKind, label: stateLabel }} />
        </div>
        {stageNotice}
        {linkedNotice}
        {excludedAgentLine}
        {task.rebalanceNotice && <span className="board-card-review" data-sentence="true">{task.rebalanceNotice}</span>}
        {slowStatus}
        {buildWaitLine}
        {connectionWait}
        {ownerMerge === undefined && task.reviewNotice?.startsWith('Waiting for checks on ') && <span className="board-card-live" role="status">{task.reviewNotice}</span>}
        {run === undefined && away === undefined && task.prompt !== '' && <span className="board-card-prompt">{task.prompt}</span>}
        {steps !== undefined && <TaskSteps steps={steps} />}
        {!connectionWait && queuedNotice && <span className="board-card-live" role="status">{queuedNotice}</span>}
        {!connectionWait && !queuedNotice && boardActivityVisible(task.status, run, away) && <CardActivity taskId={task.id} nodeId={task.ownerNode ?? ''} run={run} away={away} online={crewOf(crews, task)?.offline === false} agent={agentName ?? 'The agent'} computer={ownerShort(crews, task) ?? 'its computer'} />}
        {!connectionWait && task.status !== 'In progress' && away !== undefined && (
          <span className="board-card-live" role="status">
            {away === 'queued' ? `Waiting for ${agentName ?? 'the agent'} on ${ownerShort(crews, task) ?? 'its computer'}` : `${agentName ?? 'The agent'} is working on ${ownerShort(crews, task) ?? 'its computer'}…`}
          </span>
        )}
        {!connectionWait && task.status !== 'In progress' && run !== undefined && (
          <span className="board-card-live" role="status">
            {run.state === 'queued' ? `Waiting for ${agent?.name ?? 'the agent'} to finish another task` : run.text === '' ? run.activity ?? `${agent?.name ?? 'The agent'} is working…` : run.text.slice(-160)}
            {run.state === 'working' && run.text !== '' && run.activity !== undefined && <span className="board-card-activity">{run.activity}</span>}
          </span>
        )}
        {holderStatus}
        {trainStatus}
        {ownerMerge !== undefined && <span className="board-card-live" role="status">{withoutOldHolder(ownerMerge)}</span>}
        {ownerMerge === undefined && turnNotice !== undefined && mergeCardState(project, task) === undefined && <span className="board-card-live" role="status">{turnNotice}</span>}
        {!closedWithoutMerge && ownerMerge === undefined && turnNotice === undefined && !(task.dispatchState === 'awaiting_merge' && task.mergeRequest !== undefined) && !manualMergeLine(task) && run === undefined && away === undefined && (showPersonDecision || task.status === 'Review' && (project.review !== 'person' || task.result !== undefined || isReviewAfterMain(task.reviewNotice))) && task.status !== 'Done' && <span className="board-card-review" data-sentence={reviewSentence} data-long={reviewText.length > 40} title={mergeOutput ?? reviewNotice ?? reviewText}>{reviewText}</span>}
        {noteStatus}
        {task.proof?.filter(line => line.label === 'Work kept').map(line => {
          const files = line.note?.match(/\((\d+) files?\)/)?.[1]
          return <span key={line.label} className="board-card-done" title={line.note}>Work kept: {files ?? 'Unknown number of'} {files === '1' ? 'file' : 'files'} not in the merged work</span>
        })}
        {finishedStatus}
        {!closedWithoutMerge && linkedPr !== undefined && task.status !== 'Done' && <span className="board-card-pr"><GitPullRequest aria-hidden="true" />PR #{pullNumber(linkedPr)} · {task.dispatchState === 'awaiting_merge' ? 'waiting for its merge' : 'open'}</span>}
        {!readOnly && ownerMerge === undefined && <ManualMerge task={task} sparky={project.selfRepair !== false} today={today} />}
        {!readOnly && task.status !== 'Done' && (!custom || stage.kind === 'approve') && <MergeApproval project={project} task={task} turnNotice={turnNotice} />}
        {run === undefined && away === undefined && (checks.length > 0 || mergePassed !== undefined) && (task.status === 'Review' || task.status === 'Done') && (
          <span className="board-card-checks" data-failed={!merged && failed > 0} data-earlier={earlierChecks || undefined}>{doneCheckSummary}</span>
        )}
        {reuseStatus}
        {captureStatus}
        {backlogWait}
        {task.status === 'Review' && task.reviewNotice === REVIEW_UPDATE_DRAINING && owner?.updatingTo && <span className="board-card-waits">Waits for {owner.short} to update to {owner.updatingTo}</span>}
        {repairNote !== undefined && <span className="board-card-repair" title={repairNote}>{repairNote}</span>}
        {task.conflicts !== undefined && <span className="board-card-conflict"><GitCompareArrows aria-hidden="true" />Changed on two computers</span>}
        {run === undefined && away === undefined && blockers.length > 0 && <span className="board-card-waits" title={blockers.map(each => each.name).join(', ')}>{waitingLabel(blockers)}</span>}
        {!done && run === undefined && away === undefined && task.error !== undefined && <span className="board-card-error">{dispatch === 'failed' ? `Stopped trying: ${task.error}` : task.error}</span>}
        {approvalError && <span className="board-card-error" role="alert">{approvalError}</span>}
        {proofActions}
        <div className="board-card-footer">
          {foot}
          {approveAction}
        </div>
      </div>
    </BoardCardMotion>
  )
}, sameCard)

function sameCard(
  { task: previous, boards: previousStore, index: _previousIndex, ...before }: CardRow & { index?: number },
  { task: next, boards: nextStore, index: _nextIndex, ...after }: CardRow & { index?: number },
): boolean {
  // The index sets the entrance delay. Mounted cards move with their keyed rows.
  return previousStore === nextStore
    && (previous === next || CARD_TASK_FIELDS.every(field => sameSnapshot(previous[field], next[field])))
    && sameSnapshot(before, after)
}
