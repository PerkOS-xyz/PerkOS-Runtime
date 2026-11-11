import { agentModel } from '../../shared/model'
import { useComputer } from './nodes/useComputer'
import { activityStore } from './work/activity-store'
import { EmergencyStopBanner, useEmergencyStop } from './nav/EmergencyStop'
import { useCallback, useEffect, useRef, useState } from 'react'
import { FolderOpen, House, MonitorSmartphone, PanelLeftClose, PanelLeftOpen, ShieldAlert, ShieldCheck, SquareKanban, SquareTerminal, Users, X } from 'lucide-react'
import type { AccessMode, Bot, ChatMessage, ConnectionView, CoreEvent, GraphNode, HomeSummary, Org, Profile, Project, RuntimeStatus, StartupCheck, Task, WorkState } from '../../shared/contract'
import { projectChatId } from '../../shared/chats'
import { hasModel, sparkyOf } from '../../shared/setup'
import { BotDialog } from './BotDialog'
import { AgentsView } from './agents/AgentsView'
import { AgentOrb } from './avatars/AgentOrb'
import { Conversation, type LiveTurn } from './chat/Conversation'
import { chooseFolder, FolderPathField } from './chat/FolderPath'
import { TerminalPanel } from './chat/TerminalPanel'
import { type SettingsTab, SettingsView } from './settings/SettingsView'
import { UserMenu } from './settings/UserMenu'
import logoName from './assets/logo-name.png'
import { Embers } from './welcome/Embers'
import { SetupWizard } from './welcome/SetupWizard'
import { Welcome } from './welcome/Welcome'
import { BusinessTile, TopBar } from './nav/TopBar'
import { HomeView } from './home/HomeView'
import { BusinessDialog, ProjectDialog } from './work/Dialogs'
import { ProjectBoard, readChatHidden, saveChatHidden } from './work/ProjectBoard'
import { ProjectChat } from './work/ProjectChat'
import { ProjectsView } from './work/ProjectsView'
import { NodesView } from './nodes/NodesView'
import { NodeChat } from './nodes/NodeChat'
import { useNodes } from './nodes/useNodes'
import { RailProjects } from './work/RailProjects'
import { RemoteProjectChat } from './work/RemoteProjectChat'
import { useProjectsAcrossNodes } from './work/useProjectsAcrossNodes'
import { type JoinedProject, shortNodeName } from '../../shared/projects-across-nodes'
import type { Crew } from './work/crews'

/** An answer streaming in some conversation, and the agent giving it. */
type LiveAnswer = LiveTurn & { botId: string }

type View = 'home' | 'agents' | 'chat' | 'projects' | 'project' | 'settings' | 'nodes' | 'node-chat' | 'remote-project-chat'

/** The rail's sections, in PerkOS Cloud's order, with their keyboard shortcuts. */
const TABS = [
  { id: 'home', label: 'Home', Icon: House, key: '1' },
  { id: 'projects', label: 'Projects', Icon: SquareKanban, key: '2' },
  { id: 'agents', label: 'Agents', Icon: Users, key: '3' },
  { id: 'nodes', label: 'Nodes', Icon: MonitorSmartphone, key: '4' },
] as const
/** Sections that span every business, above the open business's sections. */
const GLOBAL_TABS: ReadonlySet<string> = new Set(['home', 'nodes'])
const SHORTCUT = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac') ? '⌘' : 'Ctrl+'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

/** How long the welcome's loading line takes; the startup checks run meanwhile. */
const WELCOME_MS = 10000

export function App() {
  const [bots, setBots] = useState<Bot[]>([])
  const [runtimes, setRuntimes] = useState<RuntimeStatus[]>([])
  const [selectedId, setSelectedId] = useState<string | undefined>()
  const [history, setHistory] = useState<ChatMessage[]>([])
  // Answers streaming now and the last error, by conversation: an agent's id, or a project's chat.
  const [live, setLive] = useState<Record<string, LiveAnswer>>({})
  const [notice, setNotice] = useState<{ chatId: string; text: string } | undefined>()
  const [dialog, setDialog] = useState<{ bot?: Bot } | undefined>()
  const [connections, setConnections] = useState<ConnectionView[]>([])
  const [view, setView] = useState<View>('home')
  const [railExpanded, setRailExpanded] = useState(false)
  useEffect(() => {
    const close = (event: KeyboardEvent): void => { if (event.key === 'Escape') setRailExpanded(false) }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [])
  const [summary, setSummary] = useState<HomeSummary | undefined>()
  const [orgs, setOrgs] = useState<Org[]>([])
  const [activeOrgId, setActiveOrgId] = useState('')
  const [projects, setProjects] = useState<Project[]>([])
  const [projectId, setProjectId] = useState<string | undefined>()
  const [tasks, setTasks] = useState<Task[]>([])
  // Beside a project's board: the project chat (no agent) or one agent's chat inside the project.
  const [projectSpeaker, setProjectSpeaker] = useState<string | undefined>()
  const [projectHistory, setProjectHistory] = useState<ChatMessage[]>([])
  const [chatHidden, setChatHidden] = useState(readChatHidden)
  const [work, setWork] = useState<WorkState[]>([])
  const [checks, setChecks] = useState<StartupCheck[]>([])
  const [businessDialog, setBusinessDialog] = useState<{ org?: Org } | undefined>()
  const [projectDialog, setProjectDialog] = useState<{ project?: Project } | undefined>()
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('models')
  const [profile, setProfile] = useState<Profile>({ name: 'You' })
  // The app opens on the welcome, moves to the setup when no model can answer, and then to the agents.
  const [screen, setScreen] = useState<'welcome' | 'setup' | 'app'>('welcome')
  const { nodes, teams } = useNodes()
  /** The other computer's agent whose chat is open. */
  const [nodeChat, setNodeChat] = useState<{ nodeId: string; botId: string } | undefined>()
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
    const begin = (): void => {
      if (timer !== undefined || document.visibilityState !== 'visible') return
      setShowing(true)
      timer = setTimeout(() => setWelcomed(true), WELCOME_MS)
    }
    begin()
    document.addEventListener('visibilitychange', begin)
    return () => {
      document.removeEventListener('visibilitychange', begin)
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    let localProjects: Project[] = []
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
      window.perkos.projects.list().then(list => { localProjects = list; setProjects(list) }),
      window.perkos.tasks.work().then(setWork),
      window.perkos.checks.list().then(setChecks),
      // Turns already running (after a reload, or on a device that just connected): draw them as far as they got.
      window.perkos.chats.live().then(turns => setLive(current => {
        const seeded: Record<string, LiveAnswer> = {}
        for (const turn of turns) {
          seeded[turn.chatId] = { botId: turn.botId, turnId: turn.turnId, source: turn.source, text: turn.text, tools: turn.tools, approvals: turn.approvals, ...(turn.status === undefined ? {} : { status: turn.status }) }
        }
        return { ...seeded, ...current }
      })).catch(() => undefined),
    ]).finally(async () => {
      try {
        const saved = JSON.parse(localStorage.getItem('perkos.updateProject') ?? 'null') as { id: string; orgId: string } | null
        const last = localProjects.find(item => item.id === saved?.id)
        if (last !== undefined) {
          // Persist the restored business too; an unknown business can still show its local board.
          await window.perkos.orgs.setActive(last.orgId).catch(() => undefined)
          setActiveOrgId(last.orgId)
          setProjectId(last.id)
          setView('project')
        }
      } catch { /* No saved project. */ }
      setLoaded(true)
    })
    const refresh = (): void => void window.perkos.runtimes.refresh()
    window.addEventListener('focus', refresh)
    const off = window.perkos.onEvent((event: CoreEvent) => {
      activityStore.handle(event)
      switch (event.type) {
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
          setActiveOrgId(event.activeOrgId)
          return
        case 'projects':
          setProjects(event.projects)
          return
        case 'tasks':
          if (event.projectId === projectRef.current) setTasks(event.tasks)
          return
        case 'work':
          setWork(event.work)
          return
        case 'checks':
          setChecks(event.checks)
          return
        case 'turn/start':
          // A new answer replaces an earlier turn's error in that conversation.
          setNotice(current => (current?.chatId === event.chatId ? undefined : current))
          setLive(turns => ({ ...turns, [event.chatId]: { botId: event.botId, turnId: event.turnId, source: event.source, text: '' } }))
          return
        case 'turn/text':
          setLive(turns => {
            const turn = turns[event.chatId]
            return turn === undefined ? turns : { ...turns, [event.chatId]: { ...turn, text: turn.text + event.delta } }
          })
          return
        case 'turn/status':
          setLive(turns => {
            const turn = turns[event.chatId]
            return turn === undefined ? turns : { ...turns, [event.chatId]: { ...turn, status: event.text } }
          })
          return
        case 'turn/tool':
          setLive(turns => {
            const turn = turns[event.chatId]
            if (turn === undefined) return turns
            const tools = turn.tools ?? []
            const known = tools.some(tool => tool.id === event.tool.id)
            return { ...turns, [event.chatId]: { ...turn, tools: known ? tools.map(tool => (tool.id === event.tool.id ? event.tool : tool)) : [...tools, event.tool] } }
          })
          return
        case 'turn/approval':
          setLive(turns => {
            const turn = turns[event.chatId]
            if (turn === undefined) return turns
            const approvals = turn.approvals ?? []
            const known = approvals.some(approval => approval.id === event.approval.id)
            return { ...turns, [event.chatId]: { ...turn, approvals: known ? approvals.map(approval => (approval.id === event.approval.id ? event.approval : approval)) : [...approvals, event.approval] } }
          })
          return
        case 'turn/done':
          if (event.chatId === selectedRef.current) setHistory(messages => [...messages, event.message])
          if (event.chatId === projectChatRef.current) setProjectHistory(messages => [...messages, event.message])
          setLive(turns => {
            const { [event.chatId]: _finished, ...rest } = turns
            return rest
          })
          return
        case 'turn/error':
          setNotice({ chatId: event.chatId, text: event.error })
          setLive(turns => {
            const { [event.chatId]: _failed, ...rest } = turns
            return rest
          })
          return
      }
    })
    return () => {
      off()
      window.removeEventListener('focus', refresh)
    }
  }, [])

  const configured = hasModel(runtimes)
  useEffect(() => {
    if (screen === 'welcome' && loaded && welcomed && configured) setScreen('app')
  }, [screen, loaded, welcomed, configured])

  useEffect(() => {
    setNotice(undefined)
    if (selectedId === undefined) {
      setHistory([])
      return
    }
    void window.perkos.chats.history(selectedId).then(setHistory)
  }, [selectedId])

  useEffect(() => {
    // Opening a project from a thread can carry the agent whose chat to open beside the board.
    setProjectSpeaker(pendingSpeakerRef.current)
    pendingSpeakerRef.current = undefined
    if (projectId === undefined) {
      setTasks([])
      return
    }
    void window.perkos.tasks.list(projectId).then(setTasks)
  }, [projectId])

  const mergeHistoryVersion = tasks.map(task => task.mergeRequest?.mergedAt ?? '').join(',')
  useEffect(() => {
    setProjectHistory([])
    if (projectId === undefined) return
    let alive = true
    window.perkos.projects.chat.history(projectId, projectSpeaker).then(
      messages => { if (alive) setProjectHistory(messages) },
      () => { if (alive) setProjectHistory([]) },
    )
    return () => {
      alive = false
    }
  }, [projectId, projectSpeaker, mergeHistoryVersion])

  // Cmd+1, 2 and 3 (Ctrl on Windows and Linux) move between the sections from anywhere.
  useEffect(() => {
    if (screen !== 'app') return
    const onKey = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      const tab = TABS.find(item => item.key === event.key)
      if (tab === undefined) return
      event.preventDefault()
      setView(tab.id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [screen])

  // The agents of the open business, and Sparky, who works for all of them.
  const agents = bots.filter(item => item.orgId === undefined || item.orgId === activeOrgId)
  const brakes = useEmergencyStop()
  const orgProjects = projects.filter(item => item.orgId === activeOrgId)
  const project = orgProjects.find(item => item.id === projectId)
  // Who can take the open project's tasks: this computer's agents, then each linked computer that works on it.
  const computer = useComputer()
  const crews: Crew[] = [
    { nodeId: localId, short: shortNodeName(localName), name: localName, local: true, offline: false, agents, updatingTo: computer.keepLatest ? computer.updatingTo : undefined },
    ...(allProjects.find(item => item.projectId === projectId)?.nodes ?? []).flatMap(chip => (chip.nodeId === undefined ? [] : [{
      nodeId: chip.nodeId,
      short: chip.short,
      name: chip.name,
      local: false,
      offline: chip.offline,
      updatingTo: nodes.find(node => node.id === chip.nodeId)?.updatingTo,
      agents: (teams[chip.nodeId]?.bots ?? []).filter(bot => bot.orgId === undefined || bot.orgId === chip.orgId),
    }])),
  ]

  // Home: Sparky's conversation. Everywhere: a fresh summary whenever the work changes, for Home, the overviews and the path on top.
  const sparky = sparkyOf(bots)
  useEffect(() => {
    if (view === 'home' && sparky !== undefined) setSelectedId(sparky.id)
  }, [view, sparky?.id])
  useEffect(() => {
    if (screen !== 'app') return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => void window.perkos.home.summary().then(next => { if (alive) setSummary(next) }), 300)
    }
    load()
    const off = window.perkos.onEvent(event => {
      if (event.type === 'bots' || event.type === 'orgs' || event.type === 'projects' || event.type === 'tasks' || event.type === 'turn/done' || event.type === 'runtimes') load()
    })
    return () => {
      alive = false
      if (timer !== undefined) clearTimeout(timer)
      off()
    }
  }, [screen])

  /** Open an agent's chat, switching to its business first when it works for another one. */
  const openChat = (botId: string, orgId?: string): void => {
    if (orgId !== undefined && orgId !== activeOrgId) void window.perkos.orgs.setActive(orgId)
    setSelectedId(botId)
    setView('chat')
  }
  /** Local ownership wins over a stale or remote overview, even if the business is unknown. */
  const selectProjectBusiness = (id: string, fallbackOrgId: string): void => {
    const orgId = projects.find(item => item.id === id)?.orgId ?? fallbackOrgId
    setActiveOrgId(orgId)
    if (orgId !== activeOrgId) void window.perkos.orgs.setActive(orgId).catch(() => undefined)
  }
  /** Open a project's board (or its knowledge), switching to its business first. */
  const openProject = (id: string, orgId: string, knowledge = false): void => {
    selectProjectBusiness(id, orgId)
    setProjectId(id)
    setProjectKnowledge(knowledge)
    setView('project')
  }
  /** Open a project on this computer with one of its chats beside the board (undefined speaker = project chat). */
  const openLocalThread = (id: string, orgId: string, speaker: string | undefined): void => {
    selectProjectBusiness(id, orgId)
    if (projectRef.current === id) {
      setProjectSpeaker(speaker)
    } else {
      pendingSpeakerRef.current = speaker
      setProjectId(id)
      setProjectKnowledge(false)
    }
    if (chatHidden) {
      setChatHidden(false)
      saveChatHidden(false)
    }
    setView('project')
  }
  /** Open a project chat on a linked node. */
  const openRemoteThread = (nodeId: string, projectIdRemote: string, botId: string | undefined): void => {
    const joined = allProjects.find(item => item.projectId === projectIdRemote)
    if (joined !== undefined) selectProjectBusiness(projectIdRemote, joined.orgId)
    setRemoteChat({ nodeId, projectId: projectIdRemote, ...(botId === undefined ? {} : { botId }) })
    setView('remote-project-chat')
  }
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
      if (id !== activeOrgId) void window.perkos.orgs.setActive(id)
      setView('projects')
    } else if (kind === 'model') openSettings('models')
  }

  // Switching business leaves the other business's agent and project behind.
  useEffect(() => {
    if (activeOrgId === '') return
    setSelectedId(current => (bots.some(item => item.id === current && (item.orgId === undefined || item.orgId === activeOrgId)) ? current : bots.find(item => item.orgId === undefined || item.orgId === activeOrgId)?.id))
    setProjectId(current => (projects.some(item => item.id === current && item.orgId === activeOrgId) ? current : undefined))
  }, [activeOrgId, bots, projects])
  useEffect(() => {
    if (loaded && view === 'project' && project === undefined) setView('projects')
  }, [view, project, loaded])

  useEffect(() => {
    if (!loaded) return
    if (view === 'project' && projectId) localStorage.setItem('perkos.updateProject', JSON.stringify({ id: projectId, orgId: project?.orgId ?? activeOrgId }))
    else localStorage.removeItem('perkos.updateProject')
  }, [loaded, view, projectId, project, activeOrgId])

  const bot = agents.find(item => item.id === selectedId)
  const activeOrg = orgs.find(item => item.id === activeOrgId)
  // The remote-project-chat view uses the Projects crumb on top, since it is about a project, just on another computer.
  const tab = view === 'chat' ? 'agents' : view === 'project' ? 'projects' : view === 'node-chat' ? 'nodes' : view === 'remote-project-chat' ? 'projects' : view
  const chatNode = nodes.find(item => item.id === nodeChat?.nodeId)
  const chatNodeBot = nodeChat === undefined ? undefined : teams[nodeChat.nodeId]?.bots.find(item => item.id === nodeChat.botId)
  const remoteChatNode = nodes.find(item => item.id === remoteChat?.nodeId)
  const remoteChatBot = remoteChat?.botId === undefined || remoteChat === undefined ? undefined : teams[remoteChat.nodeId]?.bots.find(item => item.id === remoteChat.botId)
  const remoteChatProjectName = remoteChat === undefined ? '' : allProjects.find(project => project.projectId === remoteChat.projectId)?.name ?? 'Project'
  const answering = (botId: string): boolean => Object.values(live).some(turn => turn.botId === botId)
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
    if (chatHidden) {
      setChatHidden(false)
      saveChatHidden(false)
    }
  }
  const inProject = view === 'project' && project !== undefined
  /** Switch business and stay in the section; a project or an agent of the other business is left behind. */
  const switchBusiness = (orgId: string): void => {
    if (orgId === activeOrgId) return
    void window.perkos.orgs.setActive(orgId)
    if (view === 'project') setView('projects')
    else if (view === 'chat' && bot?.orgId !== undefined) setView('agents')
  }
  const railTab = ({ id, label, Icon, key }: typeof TABS[number]) => (
    <button key={id} type="button" className="rail-tab" aria-current={tab === id ? 'page' : undefined} title={`${label} (${SHORTCUT}${key})`} onClick={() => setView(id)}>
      <Icon aria-hidden="true" />
      <span>{label}</span>
      {id === 'agents' && <span className="rail-count">{agents.length}</span>}
      {id === 'projects' && <span className="rail-count">{orgProjects.length}</span>}
      {id === 'nodes' && nodes.length > 0 && <span className="rail-count" title={`${nodes.filter(item => item.state === 'online').length} of ${nodes.length} online`}>{nodes.filter(item => item.state === 'online').length}/{nodes.length}</span>}
    </button>
  )
  const runtimeOf = useCallback((item: Bot) => runtimes.find(runtime => runtime.id === item.runtime), [runtimes])
  const openSettings = (tab: SettingsTab): void => {
    setSettingsTab(tab)
    setView('settings')
  }

  if (screen !== 'app') {
    return (
      <div className="first-run">
        <Embers />
        {screen === 'welcome'
          ? <Welcome phase={!loaded || !welcomed ? 'checking' : configured ? 'ready' : 'setup'} duration={WELCOME_MS} running={showing} checks={checks} onStart={() => setScreen('setup')} />
          : (
            <SetupWizard
              runtimes={runtimes}
              connections={connections}
              sparky={sparkyOf(bots)}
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
    <div className="app" data-rail-expanded={railExpanded}>
      {railExpanded && <button className="rail-backdrop" type="button" aria-label="Close sidebar" onClick={() => setRailExpanded(false)} />}
      <nav id="app-sidebar" className="rail" aria-label="PerkOS Runtime">
        <button type="button" className="rail-toggle ghost" title={railExpanded ? 'Collapse sidebar' : 'Expand sidebar'} aria-label={railExpanded ? 'Collapse sidebar' : 'Expand sidebar'} aria-expanded={railExpanded} aria-controls="app-sidebar" onClick={() => setRailExpanded(value => !value)}>{railExpanded ? <PanelLeftClose size={18} /> : <PanelLeftOpen size={18} />}</button>
        <button type="button" className="wordmark" title="Back to Home" onClick={() => setView('home')}><img src={logoName} alt="PerkOS" /><span>Runtime</span></button>
        {/* Sections only, never single items. Home spans every business; the sections under it belong to the open business, named at the top of the window. */}
        <div className="rail-tabs rail-tabs-home">{TABS.filter(item => GLOBAL_TABS.has(item.id)).map(railTab)}</div>
        <div className="rail-group" aria-label={activeOrg === undefined ? 'This business' : activeOrg.name}>
          <div className="rail-group-label"><BusinessTile org={activeOrg} size={16} /><span title={activeOrg?.name ?? 'This business'}>{activeOrg?.name ?? 'This business'}</span></div>
          <div className="rail-tabs">{TABS.filter(item => !GLOBAL_TABS.has(item.id)).map(railTab)}</div>
        </div>
        {/* A project's work can live on several of the person's computers; this list joins them, per project id. */}
        <RailProjects
          projects={allProjects}
          orgs={orgs}
          openProjectId={inProject ? project.id : view === 'remote-project-chat' ? remoteChat?.projectId : undefined}
          onAllProjects={() => setView('projects')}
          onBoard={item => {
            // A project that only lives on a linked computer has no board here: open its chat there instead.
            if (projects.some(each => each.id === item.projectId)) return openProject(item.projectId, item.orgId)
            const there = item.nodes.find(chip => chip.nodeId !== undefined)
            if (there?.nodeId !== undefined) openRemoteThread(there.nodeId, item.projectId, undefined)
          }}
          nodes={nodes}
          onOpenLocal={openLocalThread}
          onOpenRemote={openRemoteThread}
          onAdopt={adoptOnNode}
        />
        <div className="rail-fill" />
        <UserMenu profile={profile} active={view === 'settings'} onSettings={openSettings} onRunSetup={() => setScreen('setup')} />
      </nav>

      <div className="frame">
        <EmergencyStopBanner state={brakes} />
        <TopBar
          place={view === 'remote-project-chat' ? 'projects' : view}
          {...(view === 'node-chat' && chatNode !== undefined && chatNodeBot !== undefined ? { computer: `${chatNodeBot.name} on ${chatNode.name}` } : {})}
          orgs={orgs}
          activeOrg={activeOrg}
          projects={orgProjects}
          project={view === 'project' ? project : undefined}
          agents={agents}
          agent={view === 'chat' ? bot : undefined}
          sparky={sparky}
          summary={summary}
          onBusiness={switchBusiness}
          onNewBusiness={() => setBusinessDialog({})}
          onRenameBusiness={org => setBusinessDialog({ org })}
          onProjects={() => setView('projects')}
          onProject={id => openProject(id, activeOrgId)}
          onNewProject={() => setProjectDialog({})}
          onAgents={() => setView('agents')}
          onAgent={id => openChat(id)}
          onNewAgent={() => setDialog({})}
          onSparky={() => {
            if (inProject) talkInProject(undefined)
            else setView('home')
          }}
        />

      {view === 'home'
        ? (
          <HomeView
            profile={profile}
            sparky={sparky}
            summary={summary}
            bots={bots}
            orgs={orgs}
            history={sparky !== undefined && selectedId === sparky.id ? history : []}
            live={sparky === undefined ? undefined : live[sparky.id]}
            notice={sparky !== undefined && notice?.chatId === sparky.id ? notice.text : undefined}
            onOpenChat={openChat}
            onOpenProject={openProject}
            onOpenProjectKnowledge={(id, orgId) => openProject(id, orgId, true)}
            onPickNode={pickNode}
            onSend={text => {
              if (sparky === undefined) return
              setNotice(current => (current?.chatId === sparky.id ? undefined : current))
              setHistory(messages => [...messages, { role: 'user', content: text, at: Date.now() }])
              window.perkos.chats.send(sparky.id, text).catch((error: unknown) => setNotice({ chatId: sparky.id, text: reason(error) }))
            }}
            onNewProject={() => setProjectDialog({})}
          />
        )
        : view === 'agents'
        ? <AgentsView agents={agents} org={activeOrg} runtimes={runtimes} loads={summary?.agents} work={work} live={new Set(Object.values(live).map(turn => turn.botId))} onChat={id => openChat(id)} onEdit={item => setDialog({ bot: item })} onNew={() => setDialog({})} />
        : view === 'projects'
        ? <ProjectsView projects={orgProjects} progress={summary?.projects} org={activeOrg} bots={bots} onOpen={id => openProject(id, activeOrgId)} onNew={() => setProjectDialog({})} />
        : view === 'project' && project !== undefined
        ? (
          <ProjectBoard
            key={project.id}
            project={project}
            tasks={tasks}
            agents={agents}
            crews={crews}
            work={work.filter(run => run.projectId === project.id)}
            onEdit={() => setProjectDialog({ project })}
            chatHidden={chatHidden}
            knowledge={projectKnowledge}
            onToggleKnowledge={() => setProjectKnowledge(open => !open)}
            onToggleChat={() => {
              setChatHidden(!chatHidden)
              saveChatHidden(!chatHidden)
            }}
            chat={(
              <ProjectChat
                project={project}
                sparky={sparky}
                team={agents.filter(item => item.id !== sparky?.id)}
                tasks={tasks}
                work={work.filter(run => run.projectId === project.id)}
                speaker={projectSpeaker}
                answering={answering}
                history={projectHistory}
                live={live[projectChatId(project.id, projectSpeaker)]}
                notice={notice?.chatId === projectChatId(project.id, projectSpeaker) ? notice.text : undefined}
                onSpeaker={talkInProject}
                onSend={sendInProject}
                onCleared={() => setProjectHistory([])}
              />
            )}
          />
        )
        : view === 'nodes'
        ? <NodesView nodes={nodes} teams={teams} onChat={(nodeId, botId) => {
          setNodeChat({ nodeId, botId })
          setView('node-chat')
        }} />
        : view === 'node-chat'
        ? (chatNode !== undefined && chatNodeBot !== undefined
          ? <NodeChat key={`${chatNode.id}:${chatNodeBot.id}`} node={chatNode} bot={chatNodeBot} runtime={teams[chatNode.id]?.runtimes.find(item => item.id === chatNodeBot.runtime)} />
          : <main className="stage"><div className="transcript"><div className="empty"><h2>That agent is not here</h2><p>The computer was unlinked, or the agent was removed there.</p></div></div></main>)
        : view === 'remote-project-chat'
        ? (remoteChat !== undefined && remoteChatNode !== undefined
          ? <RemoteProjectChat key={`${remoteChatNode.id}:${remoteChat.projectId}:${remoteChat.botId ?? 'team'}`} node={remoteChatNode} projectId={remoteChat.projectId} projectName={remoteChatProjectName} bot={remoteChatBot} />
          : <main className="stage"><div className="transcript"><div className="empty"><h2>That project is not here</h2><p>The computer was unlinked, or the project was removed there.</p></div></div></main>)
        : view === 'settings'
        ? <SettingsView tab={settingsTab} onTab={setSettingsTab} runtimes={runtimes} connections={connections} bots={bots} profile={profile} onProfile={setProfile} onRunSetup={() => setScreen('setup')} />
        : bot === undefined
        ? <main className="stage"><div className="transcript"><div className="empty"><h2>No agent selected</h2><p>Create an agent to start.</p></div></div></main>
        : <Stage key={bot.id} bot={bot} runtime={runtimeOf(bot)} history={history} live={live[bot.id]} notice={notice?.chatId === bot.id ? notice.text : undefined} onEdit={() => setDialog({ bot })} onCleared={() => setHistory([])} onNotice={text => setNotice({ chatId: bot.id, text })} onSent={message => setHistory(messages => [...messages, message])} />}
      </div>

      {businessDialog !== undefined && (
        <BusinessDialog
          {...(businessDialog.org === undefined ? {} : { name: businessDialog.org.name })}
          onSubmit={name => (businessDialog.org === undefined ? window.perkos.orgs.create(name) : window.perkos.orgs.rename(businessDialog.org.id, name))}
          onClose={() => setBusinessDialog(undefined)}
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
          runtimes={runtimes}
          onClose={() => setDialog(undefined)}
          onSaved={saved => {
            setDialog(undefined)
            setSelectedId(saved.id)
            setView('chat')
          }}
        />
      )}
    </div>
  )
}

function Stage({ bot, runtime, history, live, notice, onEdit, onCleared, onNotice, onSent }: {
  bot: Bot
  runtime: RuntimeStatus | undefined
  history: ChatMessage[]
  live: LiveTurn | undefined
  notice: string | undefined
  onEdit: () => void
  onCleared: () => void
  onNotice: (text: string) => void
  onSent: (message: ChatMessage) => void
}) {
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
    await window.perkos.chats.setAccess(bot.id, next)
    setAccess(next)
  }
  const folderName = folder?.split(/[\\/]/).filter(part => part !== '').pop()
  const working = runtime?.tools === true && folder !== undefined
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
          {runtime?.tools === true && typing === undefined && (
            <div className="folder-chip" data-set={folder !== undefined}>
              <FolderOpen size={14} aria-hidden="true" />
              {folder === undefined
                ? <button type="button" className="folder-link" onClick={pickFolder}>Work in a folder</button>
                : (
                  <>
                    <code title={folder}>{folderName}</code>
                    <button type="button" className="folder-link" onClick={pickFolder} disabled={live !== undefined}>Change</button>
                    <button
                      type="button"
                      className="folder-clear"
                      aria-label="Stop working in this folder"
                      title="Stop working in this folder"
                      disabled={live !== undefined}
                      onClick={() => void window.perkos.chats.clearFolder(bot.id).then(() => setFolder(undefined))}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </>
                )}
            </div>
          )}
          {working && (
            <div className="access-switch" role="group" aria-label={`How far ${bot.name} may reach`} data-access={access}>
              <button type="button" aria-pressed={access === 'ask'} onClick={() => void changeAccess('ask')} title={`${bot.name} works freely in ${folderName ?? 'the folder'} and asks you before writing anywhere else`}>
                <ShieldCheck size={13} aria-hidden="true" /> Ask first
              </button>
              <button type="button" aria-pressed={access === 'full'} onClick={() => void changeAccess('full')} title={`${bot.name} may run any command on this computer without asking`}>
                <ShieldAlert size={13} aria-hidden="true" /> Full access
              </button>
            </div>
          )}
        </div>
        <div className="head-actions">
          <button type="button" className="ghost terminal-toggle" aria-pressed={terminal} onClick={() => setTerminal(open => !open)} title="A terminal on this computer, in the agent's folder">
            <SquareTerminal size={14} aria-hidden="true" /> Terminal
          </button>
          <button type="button" className="ghost" onClick={onEdit}>Edit</button>
          {history.length > 0 && <button type="button" className="ghost" onClick={() => void window.perkos.chats.clear(bot.id).then(onCleared)}>Clear chat</button>}
        </div>
      </header>

      <Conversation
        speaker={bot}
        history={history}
        live={live}
        notice={notice}
        placeholder={working ? `Ask ${bot.name} to work on ${folderName ?? 'the folder'}` : `Message ${bot.name}`}
        {...(working && access === 'ask' ? { onAllowAll: async () => changeAccess('full') } : {})}
        dock={terminal ? <TerminalPanel target={{ botId: bot.id }}place={folder ?? 'Home folder'} onClose={() => setTerminal(false)} /> : undefined}
        onSend={text => {
          onSent({ role: 'user', content: text, at: Date.now() })
          window.perkos.chats.send(bot.id, text).catch((error: unknown) => onNotice(reason(error)))
        }}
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
