import { compareInboxApprovals, inboxApprovals, isInboxApproval, type InboxRow } from '../../shared/inbox'
import { waitingTasksLine } from '../../shared/needs-you'
import { savedFolderDelivery, sensitiveMergeApproval } from '../../shared/review'
import { InboxTaskDetails } from './inbox/InboxTaskDetails'
import { InboxView, type InboxViewRow } from './inbox/InboxView'
import { collectUpdateDecisions, type UpdateDecision } from './inbox/UpdateDecisionCard'
import { createInboxActionHandler, messageDecisionRevision, planDecisionRevision, taskDecisionRevision, type InboxViewAction } from './inbox/inboxActions'
import { type InboxReadApi } from './inbox/readInbox'
import { useInboxSelection, useInboxSource } from './inbox/useInbox'
import { usePullRequestStates } from './inbox/usePullRequestStates'
import type { BoardSnapshot } from '../../shared/board-events'
import { agentModel } from '../../shared/model'
import { setCurrentView, ViewBoundary } from './ViewBoundary'
import { useComputer } from './nodes/useComputer'
import { canRestartUpdate, MergeUpdateWait, RestartUpdateNotice, SparkyUpdate } from './nodes/LocalUpdate'
import { activityStore, BOARD_POLL_MS, BoardStore } from './work/activity-store'
import { AllProjectNotifications, useDiskAlerts } from './work/ProjectNotifications'
import { Toasts } from './Toasts'
import { readBoardOnScreen, subscribeBoardOnScreen } from './work/board-on-screen'
import { EmergencyStopBanner, useEmergencyStop } from './nav/EmergencyStop'
import { type ComponentProps, type ReactNode, createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { FolderOpen, ShieldAlert, ShieldCheck, SquareTerminal, X } from 'lucide-react'
import type { AccessMode, Bot, ChatMessage, ConnectionView, CoreEvent, GraphNode, HomeSummary, MergeStall, NodeView, Org, Profile, Project, RuntimeStatus, StartupCheck, Task, WorkState } from '../../shared/contract'
import { isTaskStopProposal, projectChatId, sparkyChatId } from '../../shared/chats'
import { sparkyAvailability, type SparkyProblem } from '../../shared/sparky-recovery'
import { hasModel, sparkyOf } from '../../shared/setup'
import { SPARKY_AVATAR } from '../../shared/avatars'
import { withoutAction, withoutActions } from '../../shared/sparky-actions'
import { BotDialog } from './BotDialog'
import { AgentsView } from './agents/AgentsView'
import { useNodeAgentActivity } from './agents/useNodeAgentActivity'
import { AgentOrb } from './avatars/AgentOrb'
import { Conversation } from './chat/Conversation'
import { LiveStore, LiveStoreContext, useCompletedTurn, useLiveTurn } from './chat/live-store'
import { chooseFolder, FolderPathField } from './chat/FolderPath'
import { useOnDevice } from './remote/device'
import { TerminalPanel } from './chat/TerminalPanel'
import { ActivityView, isActivityTab, type ActivityTab } from './activity/ActivityView'
import { type SettingsTab, SettingsView } from './settings/SettingsView'
import { DocumentationView } from './documentation/DocumentationView'
import { SupportView } from './support/SupportView'
import { UserMenu } from './settings/UserMenu'
import { ThemesPage } from './ThemesPage'
import { AppShell, TABS } from './AppShell'
import { Embers } from './welcome/Embers'
import { ModelStep } from './welcome/ModelStep'
import { SetupWizard } from './welcome/SetupWizard'
import { Welcome } from './welcome/Welcome'
import { TopBar } from './nav/TopBar'
import { HomeView } from './home/HomeView'
import { useHomeProjects } from './home/useHomeProjects'
import type { HomeDecision } from './home/HomeDecisions'
import { BusinessDialog, ProjectDialog } from './work/Dialogs'
import { DeskPicker, DeskWizard } from './desks/DeskWizard'
import { ChatsView } from './chat/ChatsView'
import { type ChatRow, chatGroups, findChat, isLocalKey, localKey, nodeKey } from '../../shared/chat-list'
import { NamesStep } from './welcome/NamesStep'
import { type DeskAsk, ProjectBoard } from './work/ProjectBoard'
import { useBoardMaximized } from './work/useBoardMaximized'
import { ProjectChat } from './work/ProjectChat'
import { ProjectsView } from './work/ProjectsView'
// @ts-expect-error Vite needs the .tsx extension to distinguish the view from the selectors on macOS.
import { MyAgentsWorkView, MyTasksView, type CrossProjectFilters, type CrossProjectTarget } from './work/CrossProjectViews.tsx'
import { selectCrossProjectFilterOptions, selectMyAgentsWork, selectMyTasks, type CrossProjectProject } from './work/crossProjectViews'
import { useCrossProjectViews } from './work/useCrossProjectViews'
import { SparkyPanel } from './work/SparkyPanel'
import { useSparkyUnread } from './work/useSparkyDesk'
import { NodesView } from './nodes/NodesView'
import { NodeChat } from './nodes/NodeChat'
import { useNodes, type NodeTeam } from './nodes/useNodes'
import { RailProjects } from './work/RailProjects'
import { computerToOpen, projectsElsewhere } from './work/rail-projects'
import { RemoteProjectChat } from './work/RemoteProjectChat'
import { useProjectsAcrossNodes } from './work/useProjectsAcrossNodes'
import { type JoinedProject, shortNodeName } from '../../shared/projects-across-nodes'
import type { Crew } from './work/crews'
import { sameSnapshot } from './snapshots'
import { workStore } from './work/work-store'
import type { RunAssignment } from '../../shared/work-assignments'

const EMPTY_TASKS: Task[] = []

type InboxTaskTarget = ComponentProps<typeof InboxTaskDetails>['target']
type InboxRequest = { rowId?: string; task?: InboxTaskTarget }

type View = typeof TABS[number]['id'] | 'chat' | 'project' | 'settings' | 'themes' | 'support' | 'documentation' | 'node-chat' | 'remote-project-chat'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

/** How long the welcome's loading line takes; the startup checks run meanwhile. */
const WELCOME_MS = 10000

function ConfirmDesktopStartup({ interactive }: { interactive: boolean }) {
  useEffect(() => {
    // A startup effect in this view can still throw and send it to the fallback.
    const confirmation = setTimeout(() => window.runtimeLifecycle?.confirmStartup?.(interactive), 0)
    return () => clearTimeout(confirmation)
  }, [interactive])
  return null
}

export function App() {
  const [liveStore] = useState(() => new LiveStore())
  const [boardStore] = useState(() => new BoardStore(async (id, nodeId) => nodeId === undefined
    ? window.perkos.tasks.snapshot(id)
    : window.perkos.nodes.call<BoardSnapshot>(nodeId, 'tasks.snapshot', [id])))
  const inboxApi = useMemo(createAppInboxApi, [])
  return <LiveStoreContext.Provider value={liveStore}>
    <AppInbox inboxApi={inboxApi} boards={boardStore}>
      <WindowContent liveStore={liveStore} inboxApi={inboxApi} boardStore={boardStore} />
    </AppInbox>
  </LiveStoreContext.Provider>
}

function WindowContent({ liveStore, inboxApi, boardStore }: { liveStore: LiveStore; inboxApi: InboxReadApi; boardStore: BoardStore }) {
  const boardOnScreen = useSyncExternalStore(subscribeBoardOnScreen, readBoardOnScreen)
  const [bots, setBots] = useState<Bot[]>([])
  const [runtimes, setRuntimes] = useState<RuntimeStatus[]>([])
  const [selectedId, setSelectedId] = useState<string | undefined>()
  const [history, setHistory] = useState<ChatMessage[]>([])
  // Whose messages `history` holds: an agent's conversation shows them only when they are its own.
  const [historyOf, setHistoryOf] = useState<string | undefined>()
  const [answeringByChat, setAnsweringByChat] = useState(() => new Map<string, string>())
  const [mergeStalls, setMergeStalls] = useState<Record<string, MergeStall>>({})
  const [notificationsHost, setNotificationsHost] = useState<HTMLDivElement | null>(null)
  const [linkRequests, setLinkRequests] = useState(0)
  const [joinedNotice, setJoinedNotice] = useState<string>()
  const openRequestVersion = useRef(0)
  /** A clicked system notice: the project and tasks it is about. */
  const [nodeFocus, setNodeFocus] = useState<{ nodeId: string }>()
  const [settingFocus, setSettingFocus] = useState<{ projectId: string; field: 'reviewLimit' | 'workspace' }>()
  const [openRequest, setOpenRequest] = useState<{ projectId: string; taskIds: string[]; questionId?: string; notifications?: true; version: number } | undefined>()
  const [inboxRequest, setInboxRequest] = useState<InboxRequest>()
  const inboxSource = useContext(InboxContext)!
  const leaveProjectSettings = useRef<((after?: () => void) => void) | undefined>(undefined)
  const navigate = useCallback((action: () => void): void => {
    if (leaveProjectSettings.current) leaveProjectSettings.current(action)
    else action()
  }, [])
  const openCurrentProject = useRef<(id: string) => void>(() => undefined)
  const openNotice = useCallback((id: string, taskIds: string[]): void => navigate(() => {
    setOpenRequest({ projectId: id, taskIds, version: ++openRequestVersion.current })
    openCurrentProject.current(id)
  }), [navigate])
  const [{ startupProjectId, startupHome }] = useState(() => {
    const query = new URLSearchParams(location.search)
    return { startupProjectId: query.get('project'), startupHome: query.get('home') === '1' }
  })
  const openedStartupProject = useRef(false)
  const [notice, setNotice] = useState<{ chatId: string; text: string } | undefined>()
  const [dialog, setDialog] = useState<{ bot?: Bot; computer?: NodeView } | undefined>()
  const [connections, setConnections] = useState<ConnectionView[]>([])
  const [view, setView] = useState<View>('home')
  const [documentationTopic, setDocumentationTopic] = useState<string>()
  const [tasksFilters, setTasksFilters] = useState<CrossProjectFilters>({ projectId: '', computerId: '' })
  const [agentsWorkFilters, setAgentsWorkFilters] = useState<CrossProjectFilters>({ projectId: '', computerId: '' })
  const [crossProjectWork, setCrossProjectWork] = useState<WorkState[]>([])
  // Going Home from the sidebar lands on its first view, with Sparky alone, even when Home is already open.
  const [homeVisit, setHomeVisit] = useState(0)
  const [showHomeWaiting, setShowHomeWaiting] = useState(false)
  useLayoutEffect(() => {
    if (view !== 'home' || !showHomeWaiting) return
    document.querySelector<HTMLButtonElement>('.home-map-fold')?.click()
    const frame = requestAnimationFrame(() => {
      const waiting = document.querySelector<HTMLElement>('.home section[aria-label="Project alerts"]')
      if (waiting) {
        waiting.tabIndex = -1
        waiting.focus()
      }
      setShowHomeWaiting(false)
    })
    return () => cancelAnimationFrame(frame)
  }, [view, showHomeWaiting])
  // A desk asks for a folder on this computer and makes agents, so it starts at the computer itself; a paired phone or browser starts a blank project.
  const onDevice = useOnDevice()
  const localBusiness = startupProjectId !== null && !onDevice
  useEffect(() => {
    if (onDevice) return
    let active = true
    void window.perkos.remote?.linkRequests?.().then(requests => { if (active) setLinkRequests(requests.length) }, () => {})
    return () => { active = false }
  }, [onDevice])
  const startProject = (): void => (onDevice ? setProjectDialog({}) : setStarting({}))
  const [railExpanded, setRailExpanded] = useState(false)
  // The person's own choice for a wide window, kept between visits.
  const [railMinimized, setRailMinimized] = useState(() => { try { return window.localStorage.getItem('perkos.rail.minimized') === '1' } catch { return false } })
  const minimizeRail = (minimized: boolean): void => {
    setRailMinimized(minimized)
    try { window.localStorage.setItem('perkos.rail.minimized', minimized ? '1' : '0') } catch { /* The choice then lasts for this window. */ }
  }
  const [boardMaximized, setBoardMaximized] = useBoardMaximized()
  const { unread: sparkyUnread, markRead: markSparkyRead } = useSparkyUnread()
  const [summary, setSummary] = useState<HomeSummary | undefined>()
  const [orgs, setOrgs] = useState<Org[]>([])
  const [activeOrgId, setActiveOrgId] = useState('')
  const [projects, setProjects] = useState<Project[]>([])
  const projectsRef = useRef(projects)
  projectsRef.current = projects
  const [projectId, setProjectId] = useState<string | undefined>()
  useEffect(() => {
    if (projectId !== undefined) void boardStore.ensure(projectId)
  }, [boardStore, projectId])
  // Beside a project's board: the project chat (no agent) or one agent's chat inside the project.
  const [projectSpeaker, setProjectSpeaker] = useState<string | undefined>()
  const [projectHistory, setProjectHistory] = useState<ChatMessage[]>([])
  const [projectChatUnread, setProjectChatUnread] = useState<Record<string, number>>({})
  const visibleProjectChat = useRef<string | undefined>(undefined)
  const showProjectChat = useCallback((id: string): (() => void) => {
    visibleProjectChat.current = id
    const markRead = (): void => {
      if (document.visibilityState !== 'visible') return
      setProjectChatUnread(current => current[id] ? { ...current, [id]: 0 } : current)
    }
    markRead()
    document.addEventListener('visibilitychange', markRead)
    return () => {
      visibleProjectChat.current = undefined
      document.removeEventListener('visibilitychange', markRead)
    }
  }, [])
  // The latest ask for the team's chat, or for Sparky, beside a project's board.
  const [deskAsk, setDeskAsk] = useState<DeskAsk | undefined>()
  const [work, setWork] = useState<RunAssignment[]>(() => workStore.assignments)
  const [checks, setChecks] = useState<StartupCheck[]>([])
  const [businessDialog, setBusinessDialog] = useState<{ org?: Org } | undefined>()
  const [projectDialog, setProjectDialog] = useState<{ project?: Project } | undefined>()
  /** Starting a project: choosing a desk, then answering the one chosen. A name and a goal may come already talked through. */
  const [starting, setStarting] = useState<{ deskId?: string; confirmInChat?: true; seed?: { name?: string; goal?: string; folder?: string } } | undefined>()
  const confirmedProjects = useRef(new Set<string>())
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general')
  const [activityTab, setActivityTab] = useState<ActivityTab>('usage')
  // Counted as already asked until the real answer is read, so the first-run question never flashes by.
  const [profile, setProfile] = useState<Profile>({ name: 'You', introduced: true })
  // The app opens on the welcome and then on Home. The first time on a computer, Sparky first asks the names and
  // says how he will think; the setup opens again when the person asks for it.
  const [screen, setScreen] = useState<'welcome' | 'names' | 'setup' | 'app'>('welcome')
  // The first run: the names were asked in this visit, so how Sparky thinks is its third question and leads back
  // to the second. Opened later from the app, that question stands alone.
  const [firstRun, setFirstRun] = useState(false)
  const [namesStart, setNamesStart] = useState<'you' | 'computer'>('you')
  useEffect(() => { if (screen === 'app') { setFirstRun(false); setNamesStart('you') } }, [screen])
  /** In the setup: every way to think as a list, instead of Sparky's one recommendation. */
  const [everyWay, setEveryWay] = useState(false)
  const { nodes, teams, updateBot } = useNodes()
  const nodeAgentActivity = useNodeAgentActivity(nodes, screen === 'app' && (view === 'agents' || view === 'nodes'))
  /** The other computer's agent whose chat is open. */
  const [nodeChat, setNodeChat] = useState<{ nodeId: string; botId: string } | undefined>()
  // Chat: the agent whose conversation shows, among every agent here and on the linked computers.
  const [chatKey, setChatKey] = useState<string | undefined>()
  /** A linked node's project chat open in the window: by node and project, with the speaker (undefined for the project chat). */
  const [remoteChat, setRemoteChat] = useState<{ nodeId: string; projectId: string; botId?: string } | undefined>()
  /** The open project shows its knowledge instead of its board. */
  const [projectKnowledge, setProjectKnowledge] = useState(false)
  const { projects: allProjects, localId, localName } = useProjectsAcrossNodes(nodes)
  // When we open a project with a specific speaker (an agent inside it), the effect that reacts to `projectId` picks it up.
  const pendingSpeakerRef = useRef<string | undefined>(undefined)
  const [loaded, setLoaded] = useState(false)
  const [welcomed, setWelcomed] = useState(false)
  const [showing, setShowing] = useState(false)
  const [welcomeVersion, setWelcomeVersion] = useState<string>()
  const [splashActive, setSplashActive] = useState(false)
  const selectedRef = useRef<string | undefined>(undefined)
  selectedRef.current = selectedId
  const projectRef = useRef<string | undefined>(undefined)
  projectRef.current = projectId
  // The conversation shown beside the board, so its answers land there.
  const projectChatRef = useRef<string | undefined>(undefined)
  projectChatRef.current = projectId === undefined ? undefined : projectChatId(projectId, projectSpeaker)

  // The welcome's line and timer start once the window is on screen: the window opens hidden until its first paint.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let mounted = true
    const begin = (): void => {
      if (timer !== undefined || document.visibilityState !== 'visible') return
      setShowing(true)
      void window.perkos.nodes.self().then(computer => {
        if (mounted) setWelcomeVersion(computer.version)
      }).catch(() => undefined)
      timer = setTimeout(() => setWelcomed(true), WELCOME_MS)
    }
    begin()
    document.addEventListener('visibilitychange', begin)
    return () => {
      mounted = false
      document.removeEventListener('visibilitychange', begin)
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    let localProjects: Project[] = []
    let acceptInitialProjects = true
    let acceptInitialWork = true
    let mounted = true
    let chatsWithEvents: Set<string> | undefined = new Set()
    const updateWork = (runs: Parameters<typeof workStore.replace>[0]): void => {
      if (workStore.replace(runs)) setWork(workStore.assignments)
      const activity = runs.map(({ taskId, projectId, agentId, state, taskLabel, phase, startedAt, runId, attemptId }) =>
        ({ taskId, projectId, agentId, state, taskLabel, phase, startedAt, runId, attemptId, text: '' }))
      setCrossProjectWork(current => sameSnapshot(current, activity) ? current : activity)
    }
    void Promise.all([
      window.perkos.bots.list().then(list => {
        setBots(list)
        setSelectedId(current => current ?? list[0]?.id)
      }),
      window.perkos.runtimes.list().then(setRuntimes),
      window.perkos.connections.list().then(setConnections),
      window.perkos.profile.get().then(setProfile),
      window.perkos.orgs.list().then(result => {
        setOrgs(result.orgs)
        setActiveOrgId(result.activeOrgId)
      }),
      window.perkos.projects.list().then(list => {
        if (!mounted || !acceptInitialProjects) return
        localProjects = list
        setProjects(list)
      }),
      window.perkos.tasks.work().then(runs => { if (acceptInitialWork) updateWork(runs) }),
      window.perkos.checks.list().then(setChecks),
      // Turns already running (after a reload, or on a device that just connected): draw them as far as they got.
      inboxApi.chats.live().then(turns => {
        if (!mounted) return
        const seeded = new Map<string, string>()
        for (const turn of turns) {
          if (chatsWithEvents?.has(turn.chatId) || liveStore.get(turn.chatId) !== undefined) continue
          liveStore.set(turn.chatId, turn)
          seeded.set(turn.chatId, turn.botId)
        }
        if (seeded.size > 0) setAnsweringByChat(current => new Map([...seeded, ...current]))
      }).catch(() => undefined).finally(() => { chatsWithEvents = undefined }),
    ]).finally(async () => {
      if (!mounted) return
      if (startupHome || startupProjectId !== null) {
        setLoaded(true)
        return
      }
      try {
        const saved = JSON.parse(localStorage.getItem('perkos.updateProject') ?? 'null') as { id: string; orgId: string } | null
        const last = localProjects.find(item => item.id === saved?.id)
        if (last !== undefined) {
          // Persist the restored business too; an unknown business can still show its local board.
          await window.perkos.orgs.setActive(last.orgId).catch(() => undefined)
          if (!mounted) return
          setActiveOrgId(last.orgId)
          setProjectId(last.id)
          setView('project')
        }
      } catch { /* No saved project. */ }
      setLoaded(true)
    })
    // The person returned to the window. Re-check sign-ins even within the account cache TTL.
    const refresh = (): void => { void window.perkos.runtimes.refresh().catch(() => undefined) }
    window.addEventListener('focus', refresh)
    const off = window.perkos.onEvent((event: CoreEvent) => {
      activityStore.handle(event)
      boardStore.handle(event)
      switch (event.type) {
        case 'link/requests':
          setLinkRequests(event.count)
          break
        case 'link/open':
          navigate(() => { setSettingsTab('devices'); setView('settings') })
          break
        case 'link/joined':
          setJoinedNotice(`A computer joined: ${event.name}`)
          break
        case 'work/open':
          openNotice(event.projectId, event.taskIds)
          break
        case 'merge/stall':
          setMergeStalls(previous => {
            const next = { ...previous }
            if (event.alert === undefined) delete next[event.projectId]
            else next[event.projectId] = event.alert
            return next
          })
          return
        case 'bots':
          setBots(event.bots)
          return
        case 'runtimes':
          setRuntimes(event.runtimes)
          return
        case 'connections':
          setConnections(event.connections)
          return
        case 'orgs':
          setOrgs(event.orgs)
          if (!localBusiness) setActiveOrgId(event.activeOrgId)
          return
        case 'projects':
          acceptInitialProjects = false
          localProjects = event.projects
          setProjects(event.projects)
          return
        case 'work':
          acceptInitialWork = false
          updateWork(event.work)
          return
        case 'checks':
          setChecks(event.checks)
          return
        case 'turn/revised':
          if (event.chatId === selectedRef.current) {
            setHistory(messages => messages.map(message => message.id === event.message.id ? event.message : message))
          }
          return
        case 'turn/start':
        case 'turn/text':
        case 'turn/status':
        case 'turn/tool':
        case 'turn/approval':
        case 'turn/message':
        case 'turn/done':
        case 'turn/error': {
          chatsWithEvents?.add(event.chatId)
          const hadTurn = event.type === 'turn/error' && liveStore.get(event.chatId) !== undefined
          const changed = liveStore.handle(event)
          if ((event.type === 'turn/message' || event.type === 'turn/done') && event.chatId === selectedRef.current) {
            setHistory(messages => event.message.id !== undefined && messages.some(message => message.id === event.message.id) ? messages : [...messages, event.message])
          }
          if (event.type === 'turn/done') {
            if (event.chatId === projectChatRef.current) setProjectHistory(messages => [...messages, event.message])
            if (event.chatId.startsWith('project-')) {
              const id = projectsRef.current.find(project => {
                const base = projectChatId(project.id)
                return event.chatId === base || event.chatId.startsWith(base + '-')
              })?.id
              if (id !== undefined && (visibleProjectChat.current !== id || document.visibilityState !== 'visible')) {
                setProjectChatUnread(current => ({ ...current, [id]: (current[id] ?? 0) + 1 }))
              }
            }
          }
          // Preflight can fail before the core emits turn/start.
          if (event.type === 'turn/error' && (changed || !hadTurn)) setNotice({ chatId: event.chatId, text: event.error })
          if (!changed) return
          setAnsweringByChat(current => {
            if (event.type === 'turn/start' && current.get(event.chatId) === event.botId) return current
            const next = new Map(current)
            if (event.type === 'turn/start') next.set(event.chatId, event.botId)
            else next.delete(event.chatId)
            return next
          })
          if (event.type === 'turn/start') setNotice(current => current?.chatId === event.chatId ? undefined : current)
          return
        }
      }
    })
    return () => {
      mounted = false
      acceptInitialWork = false
      off()
      window.removeEventListener('focus', refresh)
    }
  }, [boardStore, liveStore, startupProjectId, startupHome, localBusiness, openNotice])

  useEffect(() => {
    boardStore.setLocalProjects(projects.map(project => project.id))
  }, [boardStore, projects])
  useEffect(() => {
    const linked = new Map(nodes.filter(node => node.permissionEnded === undefined)
      .map(node => [node.id, { online: node.state === 'online', projects: [] as string[] }]))
    for (const project of allProjects) {
      for (const chip of project.nodes) {
        if (chip.nodeId !== undefined) linked.get(chip.nodeId)?.projects.push(project.projectId)
      }
    }
    boardStore.setLinkedProjects(linked)
  }, [boardStore, allProjects, nodes])

  const configured = hasModel(runtimes)
  // What the app read of this computer, for the first run to show under its name.
  const thisComputer = runtimes.find(runtime => runtime.builtin !== undefined)?.builtin?.computer
  // The first time the app opens on a computer, the person says what to call themselves and the computer, before
  // anything else. A paired phone or browser does not sit at the computer: it is never asked.
  const unnamed = loaded && profile.introduced === false && !onDevice
  useEffect(() => {
    if (screen !== 'welcome' || !loaded || !welcomed || splashActive) return
    // With no model yet the app still opens: Home says what Sparky lacks, and the setup is one press from there.
    setScreen(unnamed ? 'names' : 'app')
  }, [screen, loaded, welcomed, splashActive, unnamed])

  useEffect(() => {
    setNotice(undefined)
    // The messages on screen are one agent's. Another one is picked: the old ones go at once, and an answer that
    // arrives late for an agent that is no longer the one picked is dropped.
    setHistory([])
    setHistoryOf(selectedId)
    if (selectedId === undefined) return
    let current = true
    window.perkos.chats.history(selectedId).then(messages => {
      if (current) setHistory(arrived => [...messages, ...arrived.filter(message => message.id === undefined || !messages.some(saved => saved.id === message.id))])
    }, () => undefined)
    return () => { current = false }
  }, [selectedId])

  useEffect(() => {
    // Opening a project from a thread can carry the agent whose chat to open beside the board.
    setProjectSpeaker(pendingSpeakerRef.current)
    pendingSpeakerRef.current = undefined
  }, [projectId])

  // The team history can synthesize merge notices from the board. Ignore unmerged tasks and board order.
  const mergeHistoryVersion = useBoardView(boardStore, projectSpeaker === undefined ? projectId : undefined, mergedTasksVersion)
  useEffect(() => {
    setProjectHistory([])
  }, [projectId, projectSpeaker])
  useEffect(() => {
    if (projectId === undefined) return
    let alive = true
    window.perkos.projects.chat.history(projectId, projectSpeaker).then(
      messages => { if (alive) setProjectHistory(messages) },
      () => undefined,
    )
    return () => {
      alive = false
    }
  }, [projectId, projectSpeaker, mergeHistoryVersion])

  const navigateRail = useCallback((to: typeof TABS[number]['id']): void => navigate(() => {
    setNodeFocus(undefined)
    setRailExpanded(false)
    setInboxRequest(undefined)
    if (to === 'home') setHomeVisit(visit => visit + 1)
    setView(to)
  }), [navigate])

  // Number shortcuts move between sidebar sections from anywhere.
  useEffect(() => {
    if (screen !== 'app') return
    const onKey = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      const tab = TABS.find(item => 'key' in item && item.key === event.key)
      if (tab === undefined) return
      event.preventDefault()
      navigateRail(tab.id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [screen, navigateRail])

  // The agents of the open business, and Sparky, who works for all of them.
  const agents = useMemo(() => bots.filter(item => item.orgId === undefined || item.orgId === activeOrgId), [bots, activeOrgId])
  const sparky = sparkyOf(bots)
  const projectTeam = useMemo(() => agents.filter(item => item.id !== sparky?.id), [agents, sparky?.id])
  const answeringAgents = useMemo(() => new Set(answeringByChat.values()), [answeringByChat])
  const localAgentActivity = { loads: summary?.agents ?? [], work, live: answeringAgents }
  const brakes = useEmergencyStop()
  const orgProjects = projects.filter(item => item.orgId === activeOrgId)
  const project = orgProjects.find(item => item.id === projectId)
  const homeSummary = useMemo(() => summary === undefined ? undefined : {
    ...summary,
    review: projects.flatMap(project => {
      const stall = mergeStalls[project.id]
      return stall === undefined ? [] : [{
        name: 'Merge turn stalled', projectId: project.id, orgId: project.orgId, reason: stall.text,
        since: stall.since, action: 'open' as const, mergeStall: true as const,
      }]
    }),
  }, [summary, projects, mergeStalls])
  // Who can take the open project's tasks: this computer's agents, then each linked computer that works on it.
  const computer = useComputer()
  const updateDecisions = useMemo(() => onDevice ? [] : collectUpdateDecisions(localId, computer, nodes),
    [onDevice, localId, computer, nodes])
  const updateNotice = !onDevice && canRestartUpdate(computer) ? <RestartUpdateNotice computer={computer} /> : undefined
  const crews: Crew[] = [
    { nodeId: localId, short: shortNodeName(localName), name: localName, local: true, offline: false, agents, runtimes, busyAgents: new Set(work.map(run => run.agentId)), updateForcedUntil: computer.updateForcedUntil, updatingTo: computer.keepLatest && !computer.updatePending ? computer.updatingTo : undefined },
    ...(allProjects.find(item => item.projectId === projectId)?.nodes ?? []).flatMap(chip => (chip.nodeId === undefined ? [] : [{
      nodeId: chip.nodeId,
      orgId: chip.orgId,
      short: chip.short,
      name: chip.name,
      local: false,
      offline: chip.offline,
      permissionEnded: nodes.find(node => node.id === chip.nodeId)?.permissionEnded,
      lastSeenAt: nodes.find(node => node.id === chip.nodeId)?.lastSeenAt,
      updateForcedUntil: nodes.find(node => node.id === chip.nodeId)?.updateForcedUntil,
      updatingTo: nodes.find(node => node.id === chip.nodeId && !node.updatePending)?.updatingTo,
      runtimes: teams[chip.nodeId]?.runtimes,
      agents: (teams[chip.nodeId]?.bots ?? []).filter(bot => bot.orgId === undefined || bot.orgId === chip.orgId),
    }])),
  ]

  // Home: Sparky's conversation. Everywhere: a fresh summary whenever the work changes, for Home, the overviews and the path on top.
  // The first day lasts while there is no project, on this computer or on a linked one. The list read at launch says
  // so before Home shows, so that no start changes under the pointer; Home's summary, which arrives later, only
  // corrects a list that could not be read.
  const firstDay = projects.length === 0 && projectsElsewhere(allProjects).length === 0 && (summary === undefined || summary.projects.length === 0)
  const modelProblem = sparky === undefined ? undefined : sparkyAvailability(sparky, runtimes)
  useEffect(() => {
    if (view === 'home' && sparky !== undefined) setSelectedId(sparky.id)
  }, [view, sparky?.id])
  useEffect(() => {
    if (screen !== 'app') return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let lastRead = -Infinity
    const read = async (): Promise<void> => {
      timer = undefined
      const started = lastRead = Date.now()
      try {
        const next = await window.perkos.home.summary()
        if (alive && lastRead === started) setSummary(current => sameSnapshot(current, next) ? current : next)
      } catch { /* Keep the last summary when a read fails. */ }
    }
    const load = (): void => { timer ??= setTimeout(() => void read(), Math.max(300, lastRead + BOARD_POLL_MS - Date.now())) }
    void read()
    const off = window.perkos.onEvent(event => {
      if (event.type === 'bots' || event.type === 'orgs' || event.type === 'projects' || event.type === 'tasks' || event.type === 'tasks/delta' || event.type === 'coordination' || event.type === 'turn/done' || event.type === 'runtimes') load()
    })
    return () => {
      alive = false
      if (timer !== undefined) clearTimeout(timer)
      off()
    }
  }, [screen])

  /**
   * Open an agent's chat. One that works for another business opens in that business: the window moves there at
   * once, without waiting for the core's answer, so the agent is never taken for a stranger meanwhile. One whose
   * business this computer does not have opens in Chat, which lists the agents of every business.
   */
  const openChat = (botId: string, orgId?: string): void => navigate(() => {
    setSelectedId(botId)
    if (orgId !== undefined && orgId !== activeOrgId) {
      if (!orgs.some(item => item.id === orgId)) {
        setChatKey(localKey(botId))
        setView('chats')
        return
      }
      setActiveOrgId(orgId)
      if (!localBusiness) void window.perkos.orgs.setActive(orgId).catch(() => undefined)
    }
    setView('chat')
  })
  /** Local ownership wins over a stale or remote overview, even if the business is unknown. */
  const selectProjectBusiness = (id: string, fallbackOrgId: string): void => {
    const orgId = projects.find(item => item.id === id)?.orgId ?? fallbackOrgId
    setActiveOrgId(orgId)
    if (!localBusiness && orgId !== activeOrgId) void window.perkos.orgs.setActive(orgId).catch(() => undefined)
  }
  /** Open a project's board (or its knowledge), switching to its business first. */
  const showProject = (id: string, orgId: string, knowledge = false): void => {
    selectProjectBusiness(id, orgId)
    setProjectId(id)
    setProjectKnowledge(knowledge)
    setView('project')
  }
  const openProject = (id: string, orgId: string, knowledge = false): void =>
    navigate(() => showProject(id, orgId, knowledge))
  const openProjectNotifications = (id: string): void => navigate(() => {
    const target = projectsRef.current.find(item => item.id === id)
    if (target === undefined) return
    setOpenRequest({ projectId: id, taskIds: [], notifications: true, version: ++openRequestVersion.current })
    showProject(id, target.orgId)
  })
  const openCrossProjectTask: ComponentProps<typeof MyTasksView>['onNavigate'] = target => navigate(() => {
    const local = projectsRef.current.find(item => item.id === target.projectId)
    if (local === undefined) return
    setOpenRequest(target.taskId === undefined ? undefined : {
      projectId: local.id, taskIds: [target.taskId], version: ++openRequestVersion.current,
    })
    showProject(local.id, local.orgId)
  })
  openCurrentProject.current = id => openProject(id, activeOrgId)
  /** Open a project on this computer with one of its chats beside the board (undefined speaker = project chat). */
  const openLocalThread = (id: string, orgId: string, speaker: string | undefined): void => navigate(() => {
    selectProjectBusiness(id, orgId)
    if (projectRef.current === id) {
      setProjectSpeaker(speaker)
    } else {
      pendingSpeakerRef.current = speaker
      setProjectId(id)
      setProjectKnowledge(false)
    }
    setDeskAsk({ projectId: id, open: 'chat' })
    setView('project')
  })
  const openNodeChat = (nodeId: string, botId: string): void => navigate(() => {
    setNodeChat({ nodeId, botId })
    setView('node-chat')
  })
  /** Open a project chat on a linked node. */
  const openRemoteThread = (nodeId: string, projectIdRemote: string, botId: string | undefined): void => navigate(() => {
    const joined = allProjects.find(item => item.projectId === projectIdRemote)
    // Only a project that also lives here has a business on this computer to switch to. One that lives only on a
    // linked computer carries that computer's own business, which this one does not have: the open business stays.
    if (joined !== undefined && projects.some(each => each.id === projectIdRemote)) selectProjectBusiness(projectIdRemote, joined.orgId)
    setRemoteChat({ nodeId, projectId: projectIdRemote, ...(botId === undefined ? {} : { botId }) })
    setView('remote-project-chat')
  })
  /**
   * Ask a linked node to take on a project it does not have yet, under the same
   * id. The person then chooses the folder on that node.
   */
  const adoptOnNode = async (nodeId: string, project: JoinedProject): Promise<void> => {
    const local = projects.find(item => item.id === project.projectId)
    const business = orgs.find(item => item.id === project.orgId)?.name
    const goal = local?.goal
    await window.perkos.nodes.call(nodeId, 'projects.adopt', [{
      id: project.projectId,
      name: project.name,
      ...(goal === undefined || goal === '' ? {} : { goal }),
      ...(business === undefined ? {} : { business }),
    }])
  }
  const pickNode = (node: GraphNode): void => {
    const [kind, id = ''] = node.id.split(/:(.*)/)
    if (kind === 'agent') openChat(id, node.orgId)
    else if (kind === 'project') openProject(id, node.orgId ?? activeOrgId)
    else if (kind === 'task') {
      const project = summary?.graph.links.find(link => link.source === node.id && link.kind === 'on')?.target.replace('project:', '')
      if (project !== undefined) openProject(project, node.orgId ?? activeOrgId)
    } else if (kind === 'org') {
      if (localBusiness) setActiveOrgId(id)
      else if (id !== activeOrgId) void window.perkos.orgs.setActive(id)
      setView('projects')
    } else if (kind === 'model') openSettings('models')
  }

  // Switching business leaves the other business's agent and project behind.
  useEffect(() => {
    if (activeOrgId === '') return
    // Chat shows the agents of every business: the one picked there is not thrown out for working for another.
    if (view !== 'chats') setSelectedId(current => (bots.some(item => item.id === current && (item.orgId === undefined || item.orgId === activeOrgId)) ? current : bots.find(item => item.orgId === undefined || item.orgId === activeOrgId)?.id))
    setProjectId(current => (projects.some(item => item.id === current && item.orgId === activeOrgId) ? current : undefined))
  }, [activeOrgId, bots, projects, view])
  useEffect(() => {
    if (loaded && view === 'project' && project === undefined) setView('projects')
  }, [view, project, loaded])

  // Open after startup reads and the cleanup for the previously active business.
  useEffect(() => {
    if (!loaded || openedStartupProject.current || startupProjectId === null || !projects.some(item => item.id === startupProjectId)) return
    openedStartupProject.current = true
    openCurrentProject.current(startupProjectId)
  }, [loaded, projects, startupProjectId])

  useEffect(() => {
    if (!loaded) return
    if (view === 'project' && projectId) localStorage.setItem('perkos.updateProject', JSON.stringify({ id: projectId, orgId: project?.orgId ?? activeOrgId }))
    else localStorage.removeItem('perkos.updateProject')
  }, [loaded, view, projectId, project, activeOrgId])

  const bot = agents.find(item => item.id === selectedId)
  // Every agent to talk to, in one list that does not depend on the open business.
  const chatList = useMemo(() => chatGroups({ bots, orgs, recent: summary?.chats ?? [], answering: answeringAgents, nodes, teams }), [bots, orgs, summary, answeringAgents, nodes, teams])
  const chatRow = findChat(chatList, chatKey)
  const pickChat = (row: ChatRow): void => {
    setChatKey(row.key)
    // An agent of this computer: its conversation is the one the window holds.
    if (row.nodeId === undefined) setSelectedId(row.bot.id)
  }
  useEffect(() => {
    if (view !== 'chats') return
    // Nobody picked yet, or the one picked on this computer is gone: the first of the list, which is Sparky.
    // An agent of a linked computer stays picked while its row is missing and the computer is still linked: it
    // may only have failed to list its agents, and the conversation shows again when it lists them. Once the
    // computer is unlinked the pick goes back to the first of the list.
    const waits = chatKey !== undefined && nodes.some(node => chatKey.startsWith(nodeKey(node.id, '')))
    const row = chatRow ?? (waits ? undefined : chatList[0]?.rows[0])
    if (row !== undefined && (row.key !== chatKey || (row.nodeId === undefined && selectedId !== row.bot.id))) pickChat(row)
  }, [view, chatRow?.key, chatList, selectedId, nodes])
  /** An agent's own conversation on this computer. */
  const stageOf = (item: Bot): ReactNode => (
    <Stage key={item.id} bot={item} updateNotice={item.id === sparky?.id ? <SparkyUpdate computer={computer} /> : undefined} runtime={runtimeOf(item)} history={historyOf === item.id ? history : []} notice={notice?.chatId === item.id ? notice.text : undefined} onEdit={() => setDialog({ bot: item })} onCleared={() => setHistory([])} onNotice={text => setNotice({ chatId: item.id, text })} onSent={message => setHistory(messages => [...messages, message])} />
  )
  const activeOrg = orgs.find(item => item.id === activeOrgId)
  // The remote-project-chat view uses the Projects crumb on top, since it is about a project, just on another computer.
  setCurrentView(view)
  const tab = view === 'chat' ? 'agents' : view === 'project' ? 'projects' : view === 'node-chat' ? 'nodes' : view === 'remote-project-chat' ? 'projects' : view
  const chatNode = nodes.find(item => item.id === nodeChat?.nodeId)
  const chatNodeBot = nodeChat === undefined ? undefined : teams[nodeChat.nodeId]?.bots.find(item => item.id === nodeChat.botId)
  const remoteChatNode = nodes.find(item => item.id === remoteChat?.nodeId)
  const remoteChatBot = remoteChat?.botId === undefined || remoteChat === undefined ? undefined : teams[remoteChat.nodeId]?.bots.find(item => item.id === remoteChat.botId)
  const remoteChatProject = remoteChat === undefined ? undefined : allProjects.find(project =>
    project.projectId === remoteChat.projectId && project.nodes.some(node => node.nodeId === remoteChat.nodeId))
  const remoteChatProjectName = remoteChatProject?.name ?? 'Project'
  const answering = (botId: string): boolean => answeringAgents.has(botId)
  const sendInProject = (text: string): void => {
    if (project === undefined) return
    const chatId = projectChatId(project.id, projectSpeaker)
    setNotice(current => (current?.chatId === chatId ? undefined : current))
    setProjectHistory(messages => [...messages, { role: 'user', content: text, at: Date.now() }])
    window.perkos.projects.chat.send(project.id, text, projectSpeaker).catch((error: unknown) => setNotice({ chatId, text: reason(error) }))
  }
  /** Inside a project, an agent opens beside the board: Sparky opens the project chat, which it coordinates. */
  const talkInProject = (botId: string | undefined): void => {
    setProjectSpeaker(botId === sparky?.id ? undefined : botId)
    if (project !== undefined) setDeskAsk({ projectId: project.id, open: 'chat' })
  }
  /** Open a project with Sparky's panel showing beside its board. */
  const openSparky = (id: string, orgId: string): void => navigate(() => {
    if (projectRef.current !== id || view !== 'project') openProject(id, orgId)
    setDeskAsk({ projectId: id, open: 'sparky' })
  })
  const openInboxConversation = (row: Extract<InboxRow, { kind: 'approval' | 'proposal' }>, here: boolean): void => {
    const { chatId, project, sourceNode } = row
    if (project !== undefined && chatId === sparkyChatId(project.id)) {
      if (here) openSparky(project.id, project.orgId)
      return
    }
    const botId = row.kind === 'approval' ? row.botId : undefined
    if (project !== undefined) {
      const speaker = chatId === projectChatId(project.id) ? undefined : botId
      if (chatId !== projectChatId(project.id, speaker)) return
      if (here) openLocalThread(project.id, project.orgId, speaker)
      else openRemoteThread(sourceNode, project.id, speaker)
    } else if (here && chatId === sparky?.id) {
      navigateRail('home')
    } else if (chatId === botId) {
      if (here) openChat(botId, bots.find(item => item.id === botId)?.orgId)
      else openNodeChat(sourceNode, botId)
    }
  }
  const inProject = view === 'project' && project !== undefined
  const projectTheme = screen === 'app' && inProject ? project.theme : undefined
  useLayoutEffect(() => {
    window.perkosTheme?.setProjectTheme(projectTheme, projectTheme !== undefined)
  }, [projectTheme])
  useLayoutEffect(() => () => window.perkosTheme?.setProjectTheme(undefined, false), [])
  const maximizeProject = inProject && boardMaximized
  useEffect(() => {
    if (maximizeProject) return
    const close = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.repeat && !event.defaultPrevented) setRailExpanded(false)
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [maximizeProject])
  /** Switch business and stay in the section; a project or an agent of the other business is left behind. */
  const switchBusiness = (orgId: string): void => {
    if (orgId === activeOrgId) return
    navigate(() => {
      if (localBusiness) setActiveOrgId(orgId)
      else void window.perkos.orgs.setActive(orgId)
      if (view === 'project') setView('projects')
      else if (view === 'chat' && bot?.orgId !== undefined) setView('agents')
    })
  }
  const runtimeOf = useCallback((item: Bot) => runtimes.find(runtime => runtime.id === item.runtime), [runtimes])
  const openSettings = (tab: SettingsTab | ActivityTab): void => navigate(() => {
    if (isActivityTab(tab)) {
      setActivityTab(tab)
      setView('activity')
    } else if (tab === 'themes') {
      setView('themes')
    } else {
      setSettingsTab(tab)
      setView('settings')
    }
  })
  const sparkyRecovery = (chatId: string) => ({
    ...(onDevice ? {} : { openModels: (kind: SparkyProblem['kind']) => {
      if (kind === 'no-model') navigate(() => { setEveryWay(false); setScreen('setup') })
      else openSettings('models')
    } }),
    retry: (requestId: string) => {
      setNotice(current => current?.chatId === chatId ? undefined : current)
      void window.perkos.home.retrySparky(chatId, requestId).catch((error: unknown) => setNotice({ chatId, text: reason(error) }))
    },
  })
  // The app's menus lead here: Settings on the tab last seen, and Help to Sparky on Home, the help this app has.
  // Not during the first run, which has no Settings to show yet.
  const toPlace = (place: string): void => {
    if (place === 'settings') openSettings(settingsTab)
    if (place === 'help') navigate(() => { setHomeVisit(visit => visit + 1); setView('home') })
  }
  // Asked for while the welcome is still up, as on every start: it opens once the app shows.
  const [placeAsked, setPlaceAsked] = useState<string | undefined>()
  const fromMenu = useRef<(place: string) => void>(() => undefined)
  fromMenu.current = place => {
    if (screen === 'welcome') setPlaceAsked(place)
    else if (screen === 'app') toPlace(place)
  }
  useEffect(() => window.runtimeLifecycle?.onGo?.(place => fromMenu.current(place)), [])
  useEffect(() => {
    if (placeAsked === undefined || screen === 'welcome') return
    // The first run's questions come before anything else: what was asked for is let go.
    if (screen === 'app') toPlace(placeAsked)
    setPlaceAsked(undefined)
  }, [screen, placeAsked])

  if (screen !== 'app') {
    return (
      <div className="first-run">
        <Embers />
        {/* The welcome waits for visibility, even after a hidden desktop has initialized. */}
        {(screen !== 'welcome' || loaded) && <ConfirmDesktopStartup interactive={screen !== 'welcome'} />}
        {screen === 'welcome'
          ? <Welcome phase={loaded && welcomed && configured ? 'ready' : 'checking'} duration={WELCOME_MS} running={showing} checks={checks} version={welcomeVersion} onSplashActive={setSplashActive} />
          : screen === 'names'
          ? <NamesStep profile={profile} start={namesStart} {...(thisComputer === undefined ? {} : { computer: thisComputer })} onDone={next => { setProfile(next); setEveryWay(false); setFirstRun(true); setScreen('setup') }} />
          : everyWay
          ? (
            <SetupWizard
              runtimes={runtimes}
              connections={connections}
              sparky={sparkyOf(bots)}
              onBack={() => setEveryWay(false)}
              onDone={() => {
                setSelectedId(sparkyOf(bots)?.id ?? selectedId)
                setScreen('app')
              }}
              onOpenConnections={() => {
                openSettings('models')
                setScreen('app')
              }}
            />
          )
          : (
            <ModelStep
              runtimes={runtimes}
              connections={connections}
              sparky={sparkyOf(bots)}
              {...(firstRun ? { onBack: () => { setNamesStart('computer'); setScreen('names') } } : {})}
              onOthers={() => setEveryWay(true)}
              onDone={() => {
                setSelectedId(sparkyOf(bots)?.id ?? selectedId)
                setScreen('app')
              }}
              onOpenConnections={() => {
                openSettings('models')
                setScreen('app')
              }}
            />
          )}
      </div>
    )
  }

  return (
    <InboxShell
      boardMaximized={maximizeProject}
      railExpanded={railExpanded} onRailExpanded={setRailExpanded} railMinimized={railMinimized} onRailMinimized={minimizeRail}
      tab={tab} onNavigate={navigateRail} activeOrg={activeOrg}
      agentCount={agents.length} projectCount={orgProjects.length}
      nodeCount={nodes.length} onlineNodeCount={nodes.filter(item => item.state === 'online').length}
      projectsWaiting={allProjects.filter(item => item.waiting).length}
      projects={(
        <LiveRailProjects
          boards={boardStore} localProjectId={projectId} work={work} crews={crews}
          projects={allProjects}
          orgs={orgs}
          openProjectId={inProject ? project.id : view === 'remote-project-chat' ? remoteChat?.projectId : undefined}
          onAllProjects={() => navigate(() => setView('projects'))}
          onBoard={item => {
            // A project that only lives on a linked computer has no board here: open its chat there instead.
            if (projects.some(each => each.id === item.projectId)) return openProject(item.projectId, item.orgId)
            const there = computerToOpen(item)
            if (there !== undefined) openRemoteThread(there, item.projectId, undefined)
          }}
          nodes={nodes}
          onOpenLocal={openLocalThread}
          onOpenRemote={openRemoteThread}
          onAdopt={adoptOnNode}
          sparkyUnread={sparkyUnread}
          onSparky={item => openSparky(item.projectId, item.orgId)}
        />
      )}
      userMenu={<UserMenu profile={profile} active={view === 'settings' || view === 'themes' || view === 'support' || view === 'documentation'} onSettings={openSettings}
        onSupport={() => navigate(() => setView('support'))}
        onDocumentation={() => navigate(() => { setDocumentationTopic(undefined); setView('documentation') })} onRunSetup={() => navigate(() => { setEveryWay(false); setScreen('setup') })} />}
      overlays={<>
        {(joinedNotice !== undefined || (linkRequests > 0 && !(view === 'settings' && settingsTab === 'devices'))) && (
          <aside className="link-notices" aria-label="Computer link notices">
            {linkRequests > 0 && !(view === 'settings' && settingsTab === 'devices') && <button type="button" className="ghost" onClick={() => openSettings('devices')}>A computer asks to join</button>}
            {joinedNotice !== undefined && <div><span role="status">{joinedNotice}</span> <button type="button" className="ghost" onClick={() => setJoinedNotice(undefined)}>Dismiss</button></div>}
          </aside>
        )}
        {businessDialog !== undefined && (
          <BusinessDialog
            {...(businessDialog.org === undefined ? {} : { name: businessDialog.org.name })}
            onSubmit={name => (businessDialog.org === undefined ? window.perkos.orgs.create(name) : window.perkos.orgs.rename(businessDialog.org.id, name))}
            onClose={() => setBusinessDialog(undefined)}
          />
        )}

        {starting !== undefined && starting.deskId === undefined && (
          <DeskPicker
            usageOrgId={onDevice ? undefined : activeOrg?.id}
            onPick={deskId => setStarting(current => ({ ...current, deskId }))}
            onBlank={() => { setStarting(undefined); setProjectDialog({}) }}
            onClose={() => setStarting(undefined)}
          />
        )}
        {starting?.deskId !== undefined && activeOrg !== undefined && (
          <DeskWizard
            deskId={starting.deskId}
            org={activeOrg}
            bots={bots}
            runtimes={runtimes}
            seed={starting.seed}
            {...(starting.confirmInChat ? { onStageConfirmation: () => { setStarting(undefined); setView('home') } } : {})}
            onClose={() => setStarting(undefined)}
            onCreated={(made, firstTask) => {
              setStarting(undefined)
              setProjectId(made.id)
              if (firstTask !== undefined) setOpenRequest({ projectId: made.id, taskIds: [firstTask.id], version: ++openRequestVersion.current })
              setView('project')
            }}
          />
        )}

        {projectDialog !== undefined && (
          <ProjectDialog
            {...(projectDialog.project === undefined ? {} : { project: projectDialog.project })}
            orgId={activeOrgId}
            onClose={() => setProjectDialog(undefined)}
            onSaved={saved => {
              setProjectDialog(undefined)
              if (saved === undefined) {
                setProjectId(undefined)
                setView('projects')
                return
              }
              setProjectId(saved.id)
              setView('project')
            }}
          />
        )}

        {dialog !== undefined && (
          <BotDialog
            {...(dialog.bot === undefined ? {} : { bot: dialog.bot })}
            computer={dialog.computer}
            runtimes={runtimes}
            onClose={() => setDialog(undefined)}
            onSaved={saved => {
              setDialog(undefined)
              if (dialog.computer !== undefined && dialog.bot !== undefined) {
                updateBot(dialog.computer.id, dialog.bot, saved)
                return
              }
              // Saved from Chat: the person stays there, on that agent, whatever business it works for.
              if (view === 'chats') {
                setChatKey(localKey(saved.id))
                setSelectedId(saved.id)
                return
              }
              setSelectedId(saved.id)
              setView('chat')
            }}
          />
        )}
      </>}
    >
        <EmergencyStopBanner state={brakes} />
        <TopBar
          place={view === 'remote-project-chat' ? 'projects' : view === 'themes' ? 'settings'
            : view === 'my-tasks' || view === 'my-agents-work' ? 'home' : view}
          {...(view === 'node-chat' && chatNode !== undefined && chatNodeBot !== undefined ? { computer: `${chatNodeBot.name} on ${chatNode.name}` } : {})}
          orgs={orgs}
          activeOrg={activeOrg}
          projects={orgProjects}
          project={view === 'project' ? project : undefined}
          agents={agents}
          agent={view === 'chat' ? bot : undefined}
          sparky={sparky}
          summary={summary}
          {...(inProject ? { notificationsRef: setNotificationsHost } : {
            notifications: <WindowNotifications projects={projects} mergeStalls={mergeStalls} update={updateNotice}
              onOpen={openProjectNotifications} onOpenComputers={() => navigateRail('nodes')} />,
          })}
          onBusiness={switchBusiness}
          onNewBusiness={() => navigate(() => setBusinessDialog({}))}
          onRenameBusiness={org => navigate(() => setBusinessDialog({ org }))}
          onProjects={() => navigate(() => setView('projects'))}
          onProject={id => openProject(id, activeOrgId)}
          onProjectSettings={!inProject ? undefined : () => setSettingFocus({ projectId: project.id, field: 'workspace' })}
          onNewProject={() => navigate(startProject)}
          onAgents={() => setView('agents')}
          onAgent={id => openChat(id)}
          onNewAgent={() => setDialog({})}
          onSparky={() => {
            if (inProject) openSparky(project.id, project.orgId)
            else { setHomeVisit(visit => visit + 1); setView('home') }
          }}
        />
      {view !== 'nodes' && view !== 'settings' && updateNotice !== undefined && <aside aria-label="PerkOS update">{updateNotice}</aside>}

      {/* One boundary for the main view shown, new for each view: a view that fails offers a reload, the rest of the window stays. */}
      <ViewBoundary key={view} view={view}>
      <ConfirmDesktopStartup interactive />
      {view === 'home'
        ? (
          <LiveHome
            key={homeVisit}
            boards={boardStore}
            localId={localId}
            work={work}
            profile={profile}
            sparky={sparky}
            summary={homeSummary}
            updateDecisions={updateDecisions}
            teams={teams}
            firstDay={firstDay}
            bots={bots}
            orgs={orgs}
            activeOrgId={activeOrgId}
            confirmedProjects={confirmedProjects.current}
            runtimes={runtimes}
            modelProblem={modelProblem}
            updateNotice={<SparkyUpdate computer={computer} />}
            mergeUpdateNotice={<>
              <MergeUpdateWait computer={computer} name={computer.name} />
              {nodes.filter(node => node.state === 'online' && node.mergeUpdateWaitSince !== undefined)
                .map(node => <MergeUpdateWait key={node.id} computer={node} name={node.name} />)}
            </>}
            sparkyRecovery={sparky === undefined ? undefined : sparkyRecovery(sparky.id)}
            onModel={(runtime, model) => {
              if (sparky === undefined) return
              window.perkos.bots.update(sparky.id, { runtime, model }).catch((error: unknown) => setNotice({ chatId: sparky.id, text: reason(error) }))
            }}
            history={sparky !== undefined && historyOf === sparky.id ? history : []}
            notice={sparky !== undefined && notice?.chatId === sparky.id ? notice.text : undefined}
            onOpenChat={openChat}
            onOpenProject={openProject}
            onOpenInbox={(rowId, openTask) => {
              if (openTask && rowId !== undefined) {
                const row = inboxSource.get().rows.find(item => item.id === rowId)
                if ((row?.kind === 'task' || row?.kind === 'question') && row.task !== undefined) {
                  if (projects.some(item => item.id === row.project.id)) {
                    openNotice(row.project.id, [row.task.id])
                    return
                  }
                  const task = {
                    nodeId: row.sourceNode, projectId: row.project.id, taskId: row.task.id,
                    computer: row.sourceName ?? nodes.find(node => node.id === row.sourceNode)?.name ?? 'the linked computer',
                  }
                  navigate(() => { setInboxRequest({ rowId, task }); setView('inbox') })
                  return
                }
              }
              navigate(() => {
                setInboxRequest(rowId === undefined ? {} : { rowId })
                setView('inbox')
              })
            }}
            onOpenNeedsYou={({ projectId, orgId, taskId, questionId, mergeStall }) => {
              if (taskId !== undefined || questionId !== undefined || mergeStall) {
                setOpenRequest({
                  projectId, taskIds: taskId === undefined ? [] : [taskId],
                  ...(questionId === undefined ? {} : { questionId }),
                  ...(mergeStall ? { notifications: true } : {}),
                  version: ++openRequestVersion.current,
                })
              }
              openProject(projectId, orgId)
            }}
            onOpenProjectKnowledge={(id, orgId) => openProject(id, orgId, true)}
            onOpenNodes={nodeId => { setNodeFocus({ nodeId }); setView('nodes') }}
            onPickNode={pickNode}
            onSend={(text, proposalId) => {
              if (sparky === undefined) return
              setNotice(current => (current?.chatId === sparky.id ? undefined : current))
              const send = proposalId === undefined ? window.perkos.home.send(text) : window.perkos.home.send(text, proposalId)
              return send.then(() => true, (error: unknown) => {
                setNotice({ chatId: sparky.id, text: reason(error) })
                return false
              })
            }}
            onNewProject={startProject}
            onNewAgent={() => setDialog({})}
            onStartDesk={(deskId, seed) => setStarting({ ...(deskId === undefined ? {} : { deskId }), seed, confirmInChat: true })}
            onOpenFirstDeskTask={({ projectId, orgId, taskId }) => {
              setOpenRequest({ projectId, taskIds: [taskId], version: ++openRequestVersion.current })
              openProject(projectId, orgId)
            }}
          />
        )
        : view === 'documentation'
        ? <DocumentationView key={documentationTopic} initialTopic={documentationTopic} onOpenSupport={() => navigate(() => setView('support'))} />
        : view === 'support'
        ? <SupportView api={window.perkos.support} accountApi={onDevice ? undefined : window.perkos.account}
          onEvent={window.perkos.onEvent} onSignIn={() => openSettings('account')}
          onOpenGuide={() => navigate(() => { setDocumentationTopic('support'); setView('documentation') })} />
        : view === 'inbox'
        ? <InboxPage boards={boardStore} projects={projects} orgs={orgs} nodes={nodes} request={inboxRequest} updates={updateDecisions}
          onOpenTask={openNotice} onOpenConversation={openInboxConversation} />
        : view === 'my-tasks' || view === 'my-agents-work'
        ? <CrossProjectPage
            tasksPage={view === 'my-tasks'}
            input={{ enabled: true, boards: boardStore, projects: allProjects, nodes, teams, localId, localName, bots, work: crossProjectWork, orgs }}
            filters={view === 'my-tasks' ? tasksFilters : agentsWorkFilters}
            onFiltersChange={view === 'my-tasks' ? setTasksFilters : setAgentsWorkFilters}
            onNavigate={openCrossProjectTask}
          />
        : view === 'agents'
        ? <AgentsView
            local={{ agents, runtimes, activity: localAgentActivity }}
            nodes={nodes}
            teams={teams}
            activity={nodeAgentActivity}
            org={activeOrg}
            onChat={(botId, node) => {
              if (node === undefined) openChat(botId)
              else openNodeChat(node.id, botId)
            }}
            onEdit={(bot, computer) => setDialog({ bot, ...(computer === undefined ? {} : { computer }) })}
            onNew={() => setDialog({})}
          />
        : view === 'projects'
        ? (
          <ProjectsView
            projects={orgProjects}
            progress={summary?.projects}
            org={activeOrg}
            bots={bots}
            elsewhere={projectsElsewhere(allProjects)}
            onOpen={id => openProject(id, activeOrgId)}
            sparkyUnread={sparkyUnread}
            states={Object.fromEntries(allProjects.map(item => [item.projectId, { waiting: item.waiting, waitingSince: item.waitingSince, working: item.working }]))}
            waitingElsewhere={allProjects.filter(item => item.waiting && item.orgId !== activeOrgId && projects.some(each => each.id === item.projectId)).map(item => ({ projectId: item.projectId, orgId: item.orgId, name: item.name, business: orgs.find(org => org.id === item.orgId)?.name ?? 'another business' }))}
            onOpenIn={openProject}
            onOpenElsewhere={item => {
              const there = computerToOpen(item)
              if (there !== undefined) openRemoteThread(there, item.projectId, undefined)
            }}
            onNew={startProject}
          />
        )
        : view === 'project' && project !== undefined
        ? (
          <LiveProjectBoard
            key={project.id}
            project={project}
            {...(openRequest?.projectId === project.id ? { open: openRequest } : {})}
            onOpened={version => setOpenRequest(request => request?.version === version ? undefined : request)}
            {...(settingFocus?.projectId === project.id ? { focusSetting: settingFocus.field } : {})}
            onFocused={() => setSettingFocus(undefined)}
            leaveSettings={leaveProjectSettings}
            boards={boardStore}
            mergeStall={mergeStalls[project.id]}
            notificationsHost={notificationsHost}
            updateNotice={updateNotice}
            agents={agents}
            crews={crews}
            localId={localId}
            linkedNodes={nodes}
            work={work.filter(run => run.projectId === project.id)}
            onOpenNodes={() => { setNodeFocus(undefined); setView('nodes') }}
            liveWork
            onEdit={() => setProjectDialog({ project })}
            maximized={boardMaximized}
            onMaximized={setBoardMaximized}
            knowledge={projectKnowledge}
            onToggleKnowledge={() => setProjectKnowledge(open => !open)}
            desk={{
              ...(deskAsk === undefined ? {} : { ask: deskAsk }),
              unread: sparkyUnread[project.id] ?? 0,
              chatUnread: projectChatUnread[project.id] ?? 0,
              sparky: (
                <LiveSparkyPanel
                  key={project.id}
                  project={project}
                  sparky={sparky}
                  runtime={sparky === undefined ? undefined : runtimeOf(sparky)}
                  modelProblem={modelProblem}
                  updateNotice={<SparkyUpdate computer={computer} />}
                  sparkyRecovery={sparkyRecovery(sparkyChatId(project.id))}
                  boards={boardStore}
                  mergeStall={mergeStalls[project.id]}
                  computers={crews.filter(crew => !crew.offline).length}
                  notice={notice?.chatId === sparkyChatId(project.id) ? notice.text : undefined}
                  onNotice={text => setNotice(text === undefined ? (current => (current?.chatId === sparkyChatId(project.id) ? undefined : current)) : { chatId: sparkyChatId(project.id), text })}
                  onRead={() => markSparkyRead(project.id)}
                  onOpenReview={task => setOpenRequest({ projectId: project.id, taskIds: [task.id], version: ++openRequestVersion.current })}
                />
              ),
            }}
            chat={(
              <LiveProjectChat
                onVisible={showProjectChat}
                project={project}
                sparky={sparky}
                team={projectTeam}
                boards={boardStore}
                work={work.filter(run => run.projectId === project.id)}
                speaker={projectSpeaker}
                answering={answering}
                history={projectHistory}
                notice={notice?.chatId === projectChatId(project.id, projectSpeaker) ? notice.text : undefined}
                onSpeaker={talkInProject}
                onSend={sendInProject}
                onCleared={() => setProjectHistory([])}
              />
            )}
          />
        )
        : view === 'nodes'
        ? <NodesView {...(nodeFocus === undefined ? {} : { focus: nodeFocus })} nodes={nodes} teams={teams} activity={nodeAgentActivity}
            local={{ id: localId, name: localName, bots, runtimes, activity: localAgentActivity }}
            projects={projects}
            onChat={(nodeId, botId) => {
              // An agent here opens in its own business; one on a linked computer in that computer's chat.
              if (nodeId === undefined) {
                openChat(botId, bots.find(item => item.id === botId)?.orgId)
                return
              }
              openNodeChat(nodeId, botId)
            }}
            onEditLocal={bot => setDialog({ bot })}
            onSignIn={() => openSettings('models')}
            onTask={(projectId, taskId) => {
              setOpenRequest({ projectId, taskIds: [taskId], version: ++openRequestVersion.current })
              openProject(projectId, projects.find(project => project.id === projectId)?.orgId ?? activeOrgId)
            }}
          />
        : view === 'node-chat'
        ? (chatNode !== undefined && chatNodeBot !== undefined
          ? <NodeChat key={`${chatNode.id}:${chatNodeBot.id}`} node={chatNode} bot={chatNodeBot} runtime={teams[chatNode.id]?.runtimes.find(item => item.id === chatNodeBot.runtime)} />
          : <main className="stage"><div className="transcript"><div className="empty"><h2>That agent is not here</h2><p>The computer was unlinked, or the agent was removed there.</p></div></div></main>)
        : view === 'remote-project-chat'
        ? (remoteChat !== undefined && remoteChatNode !== undefined && remoteChatProject !== undefined
          && (remoteChat.botId === undefined || remoteChatBot !== undefined)
          ? <RemoteProjectChat key={`${remoteChatNode.id}:${remoteChat.projectId}:${remoteChat.botId ?? 'team'}`} node={remoteChatNode} projectId={remoteChat.projectId} projectName={remoteChatProjectName} bot={remoteChatBot} />
          : <main className="stage"><div className="transcript"><div className="empty"><h2>That project is not here</h2><p>The computer was unlinked, or the project was removed there.</p></div></div></main>)
        : view === 'activity'
        ? <ActivityView tab={activityTab} onTab={setActivityTab} bots={bots} />
        : view === 'settings'
        ? <SettingsView nodes={nodes} tab={settingsTab} onTab={openSettings} runtimes={runtimes} cliComparison={{
          computer: computer.name ?? "this computer",
          peers: nodes.map(node => ({ name: node.name, runtimes: teams[node.id]?.runtimes ?? [] })),
        }} connections={connections} profile={profile} onProfile={setProfile} onRunSetup={() => { setEveryWay(false); setScreen('setup') }} />
        : view === 'themes'
        ? <ThemesPage />
        : view === 'chats'
        ? (
          <ChatsView groups={chatList} picked={chatRow?.key} onPick={pickChat}>
            {chatRow === undefined
              ? chatKey !== undefined && !isLocalKey(chatKey)
                ? <main className="stage"><div className="transcript"><div className="empty"><h2>That agent is not in reach</h2><p>Its computer did not list it: the computer may not have answered, or the agent was removed there. Pick another agent. This one comes back when that computer lists it again.</p></div></div></main>
                : <main className="stage"><div className="transcript"><div className="empty"><h2>No agent yet</h2><p>Create an agent in Agents to talk to it here.</p></div></div></main>
              : chatRow.nodeId === undefined
              ? stageOf(chatRow.bot)
              : (() => {
                const there = nodes.find(item => item.id === chatRow.nodeId)
                return there === undefined
                  ? <main className="stage"><div className="transcript"><div className="empty"><h2>That agent is not here</h2><p>The computer was unlinked, or the agent was removed there.</p></div></div></main>
                  : <NodeChat key={chatRow.key} node={there} bot={chatRow.bot} runtime={teams[there.id]?.runtimes.find(item => item.id === chatRow.bot.runtime)} />
              })()}
          </ChatsView>
        )
        : bot === undefined
        ? <main className="stage"><div className="transcript"><div className="empty"><h2>No agent selected</h2><p>Create an agent to start.</p></div></div></main>
        : stageOf(bot)}
      </ViewBoundary>
      <Toasts onScreen={boardOnScreen} onOpen={(id, taskId) => openNotice(id, [taskId])}
        onOpenWaiting={() => navigate(() => {
          setNodeFocus(undefined)
          setView('home')
          setShowHomeWaiting(true)
        })} />
    </InboxShell>
  )
}

const InboxContext = createContext<ReturnType<typeof useInboxSource> | undefined>(undefined)
type InboxState = ReturnType<ReturnType<typeof useInboxSource>['get']>
const selectInboxRows = (inbox: InboxState) => inbox.rows
const selectInboxCount = (inbox: InboxState) => inbox.rows.length
const selectInboxHome = (inbox: InboxState) => ({
  loading: inbox.loading,
  localId: inbox.localId,
  incomplete: inbox.unavailableComputers.length > 0,
  review: inbox.homeReview,
  approvals: inbox.rows.filter(isInboxApproval),
  manual: [...new Set(inbox.rows.flatMap(row => row.kind === 'task' ? row.manualMergePr ?? [] : []))].sort(),
})

function createAppInboxApi(): InboxReadApi {
  const api = window.perkos
  // The startup live-store seed and Inbox can share an in-flight read.
  let liveRead: ReturnType<InboxReadApi['chats']['live']> | undefined
  return {
    ...api,
    chats: {
      ...api.chats,
      live: () => liveRead ??= api.chats.live().finally(() => { liveRead = undefined }),
    },
  }
}

function AppInbox({ inboxApi, boards, children }: { inboxApi: InboxReadApi; boards: BoardStore; children: ReactNode }) {
  const inbox = useInboxSource(inboxApi, boards)
  return <InboxContext.Provider value={inbox}>{children}</InboxContext.Provider>
}

function InboxShell(shell: ComponentProps<typeof AppShell>) {
  // Subscribe here so Inbox refreshes don't rerender the active board.
  const source = useContext(InboxContext)!
  return <AppShell {...shell} inboxCount={useInboxSelection(source, selectInboxCount)} />
}

function WindowNotifications({ projects, mergeStalls, onOpen, onOpenComputers, update }: {
  update?: ReactNode
  projects: Project[]
  mergeStalls: Record<string, MergeStall>
  onOpen: (projectId: string) => void
  onOpenComputers: () => void
}) {
  const rows = useInboxSelection(useContext(InboxContext)!, selectInboxRows)
  const diskAlerts = useDiskAlerts()
  const firstProjectByText = new Map<string, string>()
  const computerAlerts = new Set<string>()
  for (const row of rows) {
    if (row.kind !== 'question' || row.message.taskId !== undefined) continue
    const { text } = row.message
    const firstProject = firstProjectByText.get(text)
    if (firstProject === undefined) firstProjectByText.set(text, row.project.id)
    else if (firstProject !== row.project.id) computerAlerts.add(text)
  }
  // Each project group has a board this window can open.
  const alertsByProject = new Map(projects.map(project => [project.id, new Map<string, string>()]))
  for (const row of rows) {
    if (row.project === undefined) continue
    const alerts = alertsByProject.get(row.project.id)
    if (alerts === undefined) continue
    if (row.kind === 'task' || row.kind === 'question') {
      if (row.kind === 'question' && row.message.taskId === undefined && computerAlerts.has(row.message.text)) continue
      const id = row.task === undefined ? row.id : 'task:' + row.task.id
      const reason = row.kind === 'task' ? row.reason : row.message.text
      if (!alerts.has(id)) alerts.set(id, row.task === undefined ? reason : `${row.task.code ?? row.task.name} · ${reason}`)
    } else if (row.kind === 'proposal' && row.proposal !== undefined && isTaskStopProposal(row.proposalId)) {
      alerts.set(row.id, row.proposal.intro)
    }
  }
  const groups = projects.flatMap(({ id, name, cleanupOffer }) => {
    const alerts = alertsByProject.get(id)!
    const stall = mergeStalls[id]
    if (stall !== undefined) alerts.set('merge-stall', stall.text)
    return alerts.size === 0 && cleanupOffer === undefined ? [] : [{ projectId: id, name, cleanupOffer, alerts: Array.from(alerts, ([id, text]) => ({ id, text })) }]
  })
  const alerts = [...diskAlerts, ...Array.from(computerAlerts, text => ({ id: 'notice:' + text, text }))]
  return <AllProjectNotifications groups={groups} computerAlerts={alerts} onOpen={onOpen} onOpenComputers={onOpenComputers} update={update} />
}

function InboxPage({ boards, projects, orgs, nodes, request, updates, onOpenTask, onOpenConversation }: {
  boards: BoardStore
  projects: Project[]
  orgs: Org[]
  nodes: NodeView[]
  request?: InboxRequest | undefined
  updates: UpdateDecision[]
  onOpenTask: (projectId: string, taskIds: string[]) => void
  onOpenConversation: (row: Extract<InboxRow, { kind: 'approval' | 'proposal' }>, here: boolean) => void
}) {
  const source = useContext(InboxContext)!
  const inbox = useSyncExternalStore(source.subscribe, source.get)
  const onDevice = useOnDevice()
  const [taskDetails, setTaskDetails] = useState<InboxTaskTarget | undefined>(request?.task)
  const [showAll, setShowAll] = useState(false)
  const approvalsOnly = request !== undefined && !showAll
  if (taskDetails !== undefined) {
    return <InboxTaskDetails boards={boards} target={taskDetails} node={nodes.find(node => node.id === taskDetails.nodeId)}
      onBack={() => setTaskDetails(undefined)} />
  }
  return <InboxView
    snapshot={{ ...inbox, rows: (approvalsOnly ? inbox.rows.filter(isInboxApproval).sort(compareInboxApprovals) : inbox.rows)
      .map(row => inboxViewRow(row, inbox.localId, onDevice, projects, orgs, nodes)) }}
    approvalsOnly={approvalsOnly}
    updates={updates}
    focusRowId={request?.rowId}
    onShowAll={() => setShowAll(true)}
    checkPullRequest={onDevice ? undefined : window.perkos.inbox?.pullRequestState}
    onAction={createInboxActionHandler({ api: window.perkos, boards, refresh: source.refresh, atWindow: () => !onDevice })}
    onNavigate={(item, destination) => {
      const row = inbox.rows.find(row => row.id === item.id)
      if (row === undefined) return
      if (destination === 'task' && (row.kind === 'task' || row.kind === 'question') && row.task !== undefined) {
        if (projects.some(project => project.id === row.project.id)) onOpenTask(row.project.id, [row.task.id])
        else setTaskDetails({ nodeId: row.sourceNode, projectId: row.project.id, taskId: row.task.id, computer: item.computer })
      } else if (destination === 'conversation' && (row.kind === 'approval' || row.kind === 'proposal')) {
        onOpenConversation(row, row.sourceNode === inbox.localId)
      } else if (row.kind === 'task' && row.actions.some(action => action.kind === 'open-pull-request' && action.pr === destination)) {
        void window.perkos.openExternal(destination)
      }
    }}
    onRetry={source.refresh}
  />
}

function inboxViewRow(row: InboxRow, localId: string | undefined, onDevice: boolean, projects: Project[], orgs: Org[], nodes: NodeView[]): InboxViewRow {
  const local = projects.find(project => project.id === row.project?.id)
  const orgId = local?.orgId ?? row.project?.orgId
  const business = row.project?.sharedBusiness ?? orgs.find(org => org.id === orgId)?.name
  const computer = row.sourceName ?? nodes.find(node => node.id === row.sourceNode)?.name ?? (row.sourceNode === localId ? 'This computer' : row.sourceNode)
  const task = row.kind === 'task' || row.kind === 'question' ? row.task : undefined
  const base = {
    id: row.id, since: row.since, computer,
    ...(business === undefined ? {} : { business }),
    ...(row.project === undefined ? {} : { project: row.project.name }),
    ...(task === undefined ? {} : { task: { code: task.code ?? 'Task', name: task.name } }),
  }
  const savedDelivery = savedFolderDelivery(task) !== undefined
  const openTask = task === undefined ? [] : [{ id: 'task', label: savedDelivery ? 'Open review' : 'Open task' }]
  const openConversation = [{ id: 'conversation', label: 'Open conversation' }]
  const source = { nodeId: row.sourceNode }
  if (row.kind === 'task') {
    const target = { projectId: row.project.id, taskId: row.task.id, revision: taskDecisionRevision(row.task) }
    const actions: InboxViewAction[] = []
    const destinations = [...openTask]
    for (const action of row.actions) {
      if (action.kind === 'open-pull-request') {
        destinations.push({ id: action.pr, label: 'Open pull request' })
      } else if (action.kind === 'approve' || action.kind === 'send-back') {
        if (action.kind === 'approve' && savedDelivery) continue
        actions.push({
          id: action.kind, label: action.kind === 'approve' ? action.label : 'Send back',
          decision: { ...source, ...target, kind: 'task', choice: action.kind, reminders: row.reminders },
        })
      } else {
        const labels = { merge: 'Merge', 'decline-merge': 'Decline merge', 'retry-merge': 'Retry merge', 'ask-again': 'Ask again' }
        const nodeId = action.requestId === row.task.id ? row.sourceNode : row.project.merger?.nodeId ?? localId ?? row.sourceNode
        actions.push({
          id: action.kind, label: action.label ?? labels[action.kind],
          decision: { ...target, nodeId, kind: 'merge', requestId: action.requestId, accept: action.kind !== 'decline-merge' },
          ...(onDevice || local === undefined ? { disabledReason: 'Open this project in PerkOS Runtime to decide the merge.' } : {}),
        })
      }
    }
    const evidence = row.task.result === undefined ? [] : [{ label: 'Result', text: row.task.result }]
    const sensitive = sensitiveMergeApproval(row.task)
    const title = sensitive === undefined ? row.reason : 'Approval required for ' + sensitive.path
      + (row.waitingTasks === undefined ? '' : ' · ' + waitingTasksLine(row.waitingTasks))
    return { ...base, title, evidence, actions, destinations, manualMergePr: row.manualMergePr }
  }
  if (row.kind === 'question') {
    const { message } = row
    const target = { nodeId: local && localId ? localId : row.sourceNode, projectId: row.project.id, messageId: message.id, revision: messageDecisionRevision(message) }
    const actions: InboxViewAction[] = [{
      id: 'done', label: 'Mark handled', decision: { ...target, kind: 'coordination', choice: 'done' },
    }]
    if (message.action) actions.unshift({
      id: 'act', label: message.action.label, decision: { ...target, kind: 'coordination', choice: 'act' },
    })
    return { ...base, title: message.text, ...(message.detail === undefined ? {} : { detail: message.detail }), actions, destinations: openTask }
  }
  if (row.kind === 'plan') {
    return {
      ...base, title: 'Review proposed plan',
      evidence: row.plan.tasks.map(item => ({ label: item.name, text: item.prompt })),
      actions: [{
        id: 'approve', label: 'Approve plan',
        decision: { ...source, kind: 'plan', projectId: row.project.id, planId: row.plan.id, revision: planDecisionRevision(row.plan) },
      }],
    }
  }
  if (row.kind === 'approval') {
    const needsOrigin = row.sourceNode !== localId && row.project !== undefined && row.chatId === sparkyChatId(row.project.id)
    return {
      ...base,
      ...(needsOrigin ? { guidance: 'Open this conversation in PerkOS Runtime on ' + computer + '.' } : { destinations: openConversation }),
      title: 'Allow ' + row.approval.tool + '?', detail: row.approval.reason,
      actions: [true, false].map(allow => ({
        id: allow ? 'allow' : 'refuse', label: allow ? 'Allow' : 'Refuse',
        decision: { ...source, kind: 'approval', chatId: row.chatId, turnId: row.turnId, approvalId: row.approval.id, allow },
      })),
    }
  }
  if (onDevice || row.sourceNode !== localId || row.proposal === undefined) {
    return { ...base, title: row.label ?? 'Sparky proposal', guidance: 'Confirm this proposal in PerkOS Runtime on ' + computer + '.' }
  }
  return {
    ...base, title: row.label ?? 'Sparky proposal', proposal: row.proposal, destinations: openConversation,
    actions: [true, false].map(accept => ({
      id: accept ? 'confirm' : 'cancel', label: accept ? 'Do it' : 'Cancel',
      decision: {
        ...source, kind: 'proposal', chatId: row.chatId, proposalId: row.proposalId, accept,
        ...(row.project === undefined ? {} : { projectId: row.project.id }),
      },
    })),
  }
}

function CrossProjectPage({ tasksPage, input, filters, onFiltersChange, onNavigate }: {
  tasksPage: boolean
  input: Parameters<typeof useCrossProjectViews>[0]
  filters: CrossProjectFilters
  onFiltersChange: (filters: CrossProjectFilters) => void
  onNavigate: ComponentProps<typeof MyTasksView>['onNavigate']
}) {
  const { snapshot, errors, refresh } = useCrossProjectViews(input)
  const options = selectCrossProjectFilterOptions(snapshot, tasksPage ? 'tasks' : 'agents')
  const computers = options.computers.flatMap(({ id, label }) => id === null ? [] : [{ id, label }])
  const projectOptions = new Map(options.projects.map(option => [option.id, option]))
  const computerOptions = new Map(computers.map(option => [option.id, option]))

  function target({ project, sourceComputerId }: CrossProjectProject, taskId?: string): CrossProjectTarget {
    const local = project.nodes.find(node => node.nodeId === undefined)
    if (local) return { kind: 'local', projectId: project.projectId, orgId: local.orgId, taskId }
    const source = project.nodes.find(node => node.nodeId === sourceComputerId) ?? project.nodes[0]
    return { kind: 'remote', computer: source?.name ?? 'the linked computer' }
  }

  const issues = errors.map(({ resource, projectId, computerId }) => {
    if (resource === 'work') return `Activity unavailable on ${computerOptions.get(computerId ?? '')?.label ?? computerId}.`
    const name = projectOptions.get(projectId ?? '')?.label ?? projectId
    return `${resource === 'board' ? 'Board' : 'Decisions'} unavailable for ${name}.`
  })
  const loading = snapshot.projects.some(({ project, board, decisions }) =>
    (!board && !errors.some(error => error.projectId === project.projectId && error.resource === 'board')) ||
    (tasksPage && !decisions && !board?.stale &&
      !errors.some(error => error.projectId === project.projectId && error.resource === 'decisions')))
  const props = { ...options, computers, filters, onFiltersChange, onNavigate, issues, loading, onRefresh: refresh }

  if (tasksPage) {
    const groups = selectMyTasks(snapshot).map(({ source, rows, completed }) => ({
      project: projectOptions.get(source.project.projectId)!,
      rows: [...rows, ...completed].map(row => ({
        id: row.key, title: row.name, code: row.code, column: row.task?.status,
        computer: row.computerId == null ? undefined : { id: row.computerId, label: row.computerName ?? row.computerId },
        projectDecision: row.taskId === undefined,
        createdByPerson: row.createdByPerson, updatedAt: row.task?.updatedAt,
        decision: row.decisions.length > 0 ? { since: row.decisions[0]?.since } : undefined,
        nextAction: row.decisions[0]?.personAction, completed: row.task?.status === 'Done',
        target: target(source, row.taskId),
      })),
    }))
    return <MyTasksView {...props} groups={groups} />
  }

  const { rows, rosterGaps } = selectMyAgentsWork(snapshot)
  const agents = rows.map(({ agent, computer, status, working, queued }) => ({
    id: agent.id, name: agent.name, computer: { id: computer.id, label: computer.name },
    availability: status === 'offline' || status === 'unavailable' ? status : 'available' as const,
    runs: [...working, ...queued].map(({ run, source, task, label }) => ({
      id: JSON.stringify([run.projectId, run.taskId, run.runId ?? run.attemptId]),
      project: projectOptions.get(run.projectId) ?? { id: run.projectId, label: run.projectId },
      title: label, code: task?.code, column: task?.status, state: run.state, phase: run.phase,
      startedAt: run.startedAt,
      nextAction: task && source?.decisions?.find(decision => decision.taskId === task.id)?.personAction,
      target: source && task ? target(source, task.id) : undefined,
    })),
  }))
  return <MyAgentsWorkView {...props} agents={agents}
    issues={[...issues, ...rosterGaps.map(computer => `Agent roster unavailable on ${computer.name}.`)]} />
}

function homeDecision(row: InboxRow, agentName: (nodeId: string | undefined, id: string | undefined) => string | undefined): HomeDecision {
  const task = row.kind === 'task' || row.kind === 'question' ? row.task : undefined
  const base = {
    id: row.id, project: row.project?.name, waitingTasks: row.waitingTasks, since: row.since,
    computer: task?.ownerName ?? row.sourceName,
    assignedAgent: task?.agentName ?? agentName(task?.ownerNode ?? task?.createdOn, task?.agentId),
    task: task !== undefined, highPriority: task?.priority === 'High',
  }
  if (row.kind === 'task') {
    const action = row.actions.find(action => action.kind === 'approve' || action.kind === 'merge')
    const title = [row.task.code, row.task.name].filter(Boolean).join(' · ')
    const label = action?.kind === 'approve' ? action.label : action?.kind === 'merge' ? action.label ?? 'Merge pull request'
      : row.manualMergePr !== undefined ? 'Review pull request' : 'Review decision'
    const impact = row.waitingTasks === undefined ? '' : ' · ' + waitingTasksLine(row.waitingTasks)
    const reason = impact && row.reason.endsWith(impact) ? row.reason.slice(0, -impact.length) : row.reason
    return { ...base, title, action: label, reason }
  }
  if (row.kind === 'question') {
    const title = row.task === undefined ? row.message.text : [row.task.code, row.task.name].filter(Boolean).join(' · ')
    return { ...base, title, action: row.message.action?.label ?? 'Review decision', reason: row.message.text }
  }
  if (row.kind === 'plan') return { ...base, title: row.project.name, action: 'Approve plan' }
  if (row.kind === 'approval') return {
    ...base, title: row.approval.tool, action: 'Review permission', reason: row.approval.reason,
    requestedBy: agentName(row.sourceNode, row.botId),
  }
  return { ...base, title: row.label ?? 'Sparky proposal', action: 'Review proposal', reason: row.proposal?.intro }
}

function LiveHome({ boards, localId, work, updateDecisions, teams, ...props }: Omit<ComponentProps<typeof HomeView>, 'live' | 'completed' | 'approvalCount' | 'approvalStatus' | 'approvalItems'>
  & { boards: BoardStore; localId: string; work: RunAssignment[]; updateDecisions: UpdateDecision[]; teams: Readonly<Record<string, NodeTeam>> }) {
  const live = useLiveTurn(props.sparky?.id)
  const completed = useCompletedTurn(props.sparky?.id)
  const inbox = useInboxSelection(useContext(InboxContext)!, selectInboxHome)
  const onDevice = useOnDevice()
  const projects = useHomeProjects(boards, onDevice ? undefined : props.summary?.projects, work, props.bots, localId)
  const urlsKey = inbox.manual.join('\n')
  const checkPullRequest = onDevice ? undefined : window.perkos.inbox?.pullRequestState
  const pullStates = usePullRequestStates(urlsKey, checkPullRequest)
  const checking = inbox.loading || (checkPullRequest !== undefined && inbox.manual.some(pr => !pullStates.has(pr)))
  const approvals = inboxApprovals(inbox.approvals, pullStates)
  const approvalCount = checking ? undefined : approvals.length + updateDecisions.length
  const incomplete = inbox.incomplete || inbox.manual.some(pr => !['OPEN', 'CLOSED', 'MERGED'].includes(pullStates.get(pr) ?? ''))
  const approvalStatus = checking ? 'Checking Inbox…' : incomplete ? 'Confirmed so far' : undefined
  const summary = useMemo(() => props.summary && ({
    ...props.summary,
    projects: projects ?? props.summary.projects,
    review: [...inbox.review.flatMap(item => {
      const repository = props.summary?.projects.find(project => project.projectId === item.projectId)?.home?.repository
      if (repository && item.action === 'open-pull-request') return []
      if (repository) return [item]
      const reason = item.action === 'open-pull-request' || /merge|pull request/i.test(item.reason) ? 'Needs a decision' : item.reason
      return [{ ...item, action: 'open' as const, reason }]
    }), ...props.summary.review],
  }), [inbox.review, props.summary, projects])
  const agentName = (nodeId: string | undefined, id: string | undefined): string | undefined => {
    if (nodeId === undefined || id === undefined) return undefined
    const roster = nodeId === inbox.localId ? props.bots : teams[nodeId]?.bots
    return roster?.find(agent => agent.id === id)?.name
  }
  return <HomeView {...props} summary={summary} approvalCount={approvalCount} approvalStatus={approvalStatus}
    approvalItems={[...updateDecisions.map(decision => ({
      id: decision.id, since: decision.since,
      title: 'Runtime update · ' + decision.release.commit.slice(0, 7),
      action: `${decision.computers.length} ${decision.computers.length === 1 ? 'computer' : 'computers'} · Review update`,
    })), ...approvals.slice(0, 5).map(row => homeDecision(row, agentName))].slice(0, 5)} live={live} completed={completed} />
}

function useBoardView<T>(boards: BoardStore, projectId: string | undefined, select: (tasks: Task[]) => T): T {
  const subscribe = useCallback((listener: () => void) => projectId === undefined
    ? () => {} : boards.subscribe(projectId, listener), [boards, projectId])
  const read = useCallback(() => select((projectId === undefined ? undefined : boards.get(projectId)?.tasks) ?? EMPTY_TASKS),
    [boards, projectId, select])
  return useSyncExternalStore(subscribe, read)
}

const boardTasks = (tasks: Task[]) => tasks
const mergedTasksVersion = (tasks: Task[]) => tasks.flatMap(task =>
  task.mergeRequest?.mergedAt === undefined ? [] : [`${task.id}:${task.mergeRequest.mergedAt}`]
).sort().join(',')

function LiveProjectBoard({ boards, ...props }: Omit<ComponentProps<typeof ProjectBoard>, 'tasks' | 'boards'> & { boards: BoardStore }) {
  const tasks = useBoardView(boards, props.project.id, boardTasks)
  return <ProjectBoard {...props} boards={boards} tasks={tasks} />
}

function LiveRailProjects({ boards, localProjectId, ...props }: Omit<ComponentProps<typeof RailProjects>, 'tasks'> & {
  boards: BoardStore; localProjectId?: string
}) {
  const tasks = useBoardView(boards, localProjectId, boardTasks)
  return <RailProjects {...props} tasks={tasks} />
}

function LiveProjectChat({ onVisible, boards, ...props }: Omit<ComponentProps<typeof ProjectChat>, 'tasks' | 'live' | 'completed'> & {
  boards: BoardStore
  onVisible: (projectId: string) => () => void
}) {
  useLayoutEffect(() => onVisible(props.project.id), [onVisible, props.project.id])
  const chatId = projectChatId(props.project.id, props.speaker)
  const live = useLiveTurn(chatId)
  const completed = useCompletedTurn(chatId)
  const tasks = useBoardView(boards, props.project.id, boardTasks)
  return <ProjectChat {...props} tasks={tasks} live={live} completed={completed} />
}

function LiveSparkyPanel({ boards, ...props }: Omit<ComponentProps<typeof SparkyPanel>, 'tasks' | 'live' | 'completed'> & { boards: BoardStore }) {
  const chatId = sparkyChatId(props.project.id)
  const live = useLiveTurn(chatId)
  const completed = useCompletedTurn(chatId)
  const tasks = useBoardView(boards, props.project.id, boardTasks)
  return <SparkyPanel {...props} tasks={tasks} live={live} completed={completed} />
}

function Stage({ bot, updateNotice, runtime, history, notice, onEdit, onCleared, onNotice, onSent }: {
  bot: Bot
  updateNotice?: ReactNode
  runtime: RuntimeStatus | undefined
  history: ChatMessage[]
  notice: string | undefined
  onEdit: () => void
  onCleared: () => void
  onNotice: (text: string) => void
  onSent: (message: ChatMessage) => void
}) {
  const live = useLiveTurn(bot.id)
  const model = agentModel(bot)
  const face = bot.avatar === undefined ? {} : { avatar: bot.avatar }
  const [folder, setFolder] = useState<string | undefined>()
  const [access, setAccess] = useState<AccessMode>('ask')
  const [terminal, setTerminal] = useState(false)
  // The path field's example, while the person types a folder on a device with no picker.
  const [typing, setTyping] = useState<string | undefined>()
  useEffect(() => {
    setFolder(undefined)
    setAccess('ask')
    setTerminal(false)
    setTyping(undefined)
    void window.perkos.chats.folder(bot.id).then(setFolder)
    void window.perkos.chats.access(bot.id).then(setAccess)
  }, [bot.id])
  const changeAccess = async (next: AccessMode): Promise<void> => {
    // A paired phone or browser is refused: say why instead of leaving the switch where it was.
    try {
      await window.perkos.chats.setAccess(bot.id, next)
      setAccess(next)
    } catch (error) {
      onNotice(reason(error))
    }
  }
  const folderName = folder?.split(/[\\/]/).filter(part => part !== '').pop()
  const working = runtime?.tools === true && folder !== undefined
  // A paired phone or browser sees the folder and how far the agent reaches; both are set at a computer, and so
  // are its terminal and the agent itself.
  const onDevice = useOnDevice()
  const pickFolder = (): void => {
    chooseFolder(
      async () => {
        const picked = await window.perkos.chats.pickFolder(bot.id)
        if (picked !== undefined) setFolder(picked)
      },
      setTyping,
    ).catch((error: unknown) => onNotice(reason(error)))
  }
  const typeFolder = async (path: string): Promise<void> => {
    setFolder(await window.perkos.chats.setFolderPath(bot.id, path))
    setTyping(undefined)
  }

  // Sparky ends an answer with a line that proposes an action. Only Home turns it into a button: here it is not shown.
  // By his face, as the core does when it tells him to write them: an agent that is only called Sparky keeps its words.
  const proposes = bot.avatar === SPARKY_AVATAR
  const shown = useMemo(() => [...withoutActions(proposes, history)], [proposes, history])
  const arriving = proposes && live !== undefined ? { ...live, text: withoutAction(live.text) } : live
  const send = (text: string): void => {
    onSent({ role: 'user', content: text, at: Date.now() })
    window.perkos.chats.send(bot.id, text).catch((error: unknown) => onNotice(reason(error)))
  }
  return (
    <main className="stage">
      <header className="stage-head">
        <AgentOrb name={bot.name} role={bot.role} {...face} size={56} status={runtime?.state === 'ready' ? 'available' : null} thinking={live !== undefined} />
        <div>
          <h1>{bot.name}</h1>
          <div className="source">
            <b>{runtime?.label ?? bot.runtime}</b>{model !== '' ? ` · ${model}` : ''} · {runtime?.where ?? 'Not available'}
          </div>
          {runtime?.tools === true && typing !== undefined && (
            <FolderPathField example={typing} current={folder} onChoose={typeFolder} onCancel={() => setTyping(undefined)} />
          )}
          {runtime?.tools === true && typing === undefined && (!onDevice || folder !== undefined) && (
            <div className="folder-chip" data-set={folder !== undefined} title={onDevice ? `${bot.name} works in this folder. Choose it on the computer.` : undefined}>
              <FolderOpen size={14} aria-hidden="true" />
              {folder === undefined
                ? <button type="button" className="folder-link" onClick={pickFolder}>Work in a folder</button>
                : (
                  <>
                    <code title={folder}>{folderName}</code>
                    {!onDevice && <button type="button" className="folder-link" onClick={pickFolder} disabled={live !== undefined}>Change</button>}
                    {!onDevice && <button
                      type="button"
                      className="folder-clear"
                      aria-label="Stop working in this folder"
                      title="Stop working in this folder"
                      disabled={live !== undefined}
                      onClick={() => void window.perkos.chats.clearFolder(bot.id).then(() => setFolder(undefined))}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>}
                  </>
                )}
            </div>
          )}
          {working && <>
            <div className="access-switch" role="group" aria-label={`How far ${bot.name} may reach`} data-access={access}>
              <button type="button" aria-pressed={access === 'ask'} disabled={onDevice} onClick={() => void changeAccess('ask')} title={`${bot.name} works freely in ${folderName ?? 'the folder'} and asks you before writing anywhere else`}>
                <ShieldCheck size={13} aria-hidden="true" /> Ask first
              </button>
              <button type="button" aria-pressed={access === 'full'} aria-describedby={access === 'full' ? 'chat-full-access-hint' : undefined} disabled={onDevice} onClick={() => void changeAccess('full')} title={`${bot.name} may run any command on this computer without asking`}>
                <ShieldAlert size={13} aria-hidden="true" /> Full access
              </button>
            </div>
            {access === 'full' && <p id="chat-full-access-hint" className="hint">With Full access this agent can read any file of this user on this computer, your notes included.</p>}
          </>}
        </div>
        <div className="head-actions">
          {!onDevice && folder !== undefined && <button type="button" className="ghost" onClick={() => void window.perkos.chats.preview(bot.id).catch((error: unknown) => onNotice(reason(error)))}>Preview</button>}
          {!onDevice && <button type="button" className="ghost terminal-toggle" aria-pressed={terminal} onClick={() => setTerminal(open => !open)} title="A terminal on this computer, in the agent's folder">
            <SquareTerminal size={14} aria-hidden="true" /> Terminal
          </button>}
          {!onDevice && <button type="button" className="ghost" onClick={onEdit}>Edit</button>}
          {history.length > 0 && <button type="button" className="ghost" onClick={() => void window.perkos.chats.clear(bot.id).then(onCleared)}>Clear chat</button>}
        </div>
      </header>

      <Conversation
        speaker={bot}
        knowledgeChatId={onDevice ? undefined : bot.id}
        liveTalk={!onDevice}
        above={!onDevice && runtime?.builtin?.vision === 'ready'
          ? <>{updateNotice}<InspectLocalImage key={bot.id} botId={bot.id} canPreview={working} onFix={working && live === undefined ? send : undefined} /></>
          : updateNotice}
        history={shown}
        live={arriving}
        notice={notice}
        placeholder={working ? `Ask ${bot.name} to work on ${folderName ?? 'the folder'}` : `Message ${bot.name}`}
        {...(working && access === 'ask' && !onDevice ? { onAllowAll: async () => changeAccess('full') } : {})}
        dock={terminal ? <TerminalPanel target={{ botId: bot.id }}place={folder ?? 'Home folder'} onClose={() => setTerminal(false)} /> : undefined}
        onSend={send}
        onStop={() => void window.perkos.chats.stop(bot.id)}
        empty={(
          <div className="empty">
            <AgentOrb name={bot.name} role={bot.role} {...face} size={120} />
            <h2>Say hello to {bot.name}</h2>
            <p>{working
              ? `${bot.name} works in ${folderName ?? 'your folder'}: it reads and changes files there and runs commands, and asks you before it goes outside the folder.`
              : runtime?.state === 'ready' ? `${bot.name} runs on ${runtime.label}, ${runtime.where.toLowerCase()}.` : runtime?.detail ?? 'This agent\'s runtime is not available.'}</p>
          </div>
        )}
      />
    </main>
  )
}

function InspectLocalImage({ botId, canPreview, onFix }: { botId: string; canPreview: boolean; onFix?: (text: string) => void }) {
  const [busy, setBusy] = useState(false)
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState<string>()
  const [error, setError] = useState<string>()
  const inspect = async (fromPreview = false): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      const description = await window.perkos.chats.inspectImage(botId, question, fromPreview)
      if (description !== undefined) setAnswer(description)
    } catch (cause) {
      setError(reason(cause))
    } finally { setBusy(false) }
  }
  return <details>
    <summary>Inspect image</summary>
    <form onSubmit={event => { event.preventDefault(); void inspect() }}>
      <label className="field">Question about the image<input value={question} maxLength={1200} onChange={event => setQuestion(event.target.value)} placeholder="Describe this image" /></label>
      <button className="ghost" type="submit" disabled={busy}>{busy ? 'Inspecting…' : 'Choose image'}</button>
      {canPreview && <button className="ghost" type="button" disabled={busy} onClick={() => void inspect(true)}>Inspect open preview</button>}
      {answer !== undefined && <>
        <p role="status">{answer}</p>
        {onFix !== undefined && <button className="ghost" type="button" disabled={busy} onClick={() => onFix(`Check the project against these visual observations and fix any confirmed issues.\n\n${answer}`)}>Ask agent to fix</button>}
      </>}
      {error !== undefined && <p className="error-line" role="alert">{error}</p>}
    </form>
  </details>
}
