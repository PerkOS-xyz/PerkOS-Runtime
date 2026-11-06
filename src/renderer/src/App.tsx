import { useCallback, useEffect, useRef, useState } from 'react'
import { House, SquareKanban, Users } from 'lucide-react'
import type { Bot, ChatMessage, ConnectionView, CoreEvent, GraphNode, HomeSummary, Org, Profile, Project, RuntimeStatus, StartupCheck, Task, WorkState } from '../../shared/contract'
import { projectChatId } from '../../shared/chats'
import { hasModel, sparkyOf } from '../../shared/setup'
import { BotDialog } from './BotDialog'
import { AgentsView } from './agents/AgentsView'
import { AgentOrb } from './avatars/AgentOrb'
import { Conversation, type LiveTurn } from './chat/Conversation'
import { type SettingsTab, SettingsView } from './settings/SettingsView'
import { UserMenu } from './settings/UserMenu'
import logoName from './assets/logo-name.png'
import { Embers } from './welcome/Embers'
import { SetupWizard } from './welcome/SetupWizard'
import { Welcome } from './welcome/Welcome'
import { BusinessSwitcher } from './work/BusinessSwitcher'
import { HomeView } from './home/HomeView'
import { BusinessDialog, ProjectDialog } from './work/Dialogs'
import { ProjectBoard, readChatHidden, saveChatHidden } from './work/ProjectBoard'
import { ProjectChat } from './work/ProjectChat'
import { ProjectsView } from './work/ProjectsView'

/** An answer streaming in some conversation, and the agent giving it. */
type LiveAnswer = LiveTurn & { botId: string }

type View = 'home' | 'agents' | 'chat' | 'projects' | 'project' | 'settings'

/** The tabs at the top of the rail, with their keyboard shortcuts. */
const TABS = [
  { id: 'home', label: 'Home', Icon: House, key: '1' },
  { id: 'agents', label: 'Agents', Icon: Users, key: '2' },
  { id: 'projects', label: 'Projects', Icon: SquareKanban, key: '3' },
] as const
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
      window.perkos.projects.list().then(setProjects),
      window.perkos.tasks.work().then(setWork),
      window.perkos.checks.list().then(setChecks),
    ]).finally(() => setLoaded(true))
    const refresh = (): void => void window.perkos.runtimes.refresh()
    window.addEventListener('focus', refresh)
    const off = window.perkos.onEvent((event: CoreEvent) => {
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
    setProjectSpeaker(undefined)
    if (projectId === undefined) {
      setTasks([])
      return
    }
    void window.perkos.tasks.list(projectId).then(setTasks)
  }, [projectId])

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
  }, [projectId, projectSpeaker])

  // Cmd+1, 2 and 3 (Ctrl on Windows and Linux) move between the tabs from anywhere.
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
  const orgProjects = projects.filter(item => item.orgId === activeOrgId)
  const project = orgProjects.find(item => item.id === projectId)

  // Home: Sparky's conversation. Home, Agents and Projects: a fresh summary whenever the work changes while they are open.
  const sparky = sparkyOf(bots)
  useEffect(() => {
    if (view === 'home' && sparky !== undefined) setSelectedId(sparky.id)
  }, [view, sparky?.id])
  const overview = view === 'home' || view === 'agents' || view === 'projects'
  useEffect(() => {
    if (!overview || screen !== 'app') return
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
  }, [overview, screen])

  /** Open an agent's chat, switching to its business first when it works for another one. */
  const openChat = (botId: string, orgId?: string): void => {
    if (orgId !== undefined && orgId !== activeOrgId) void window.perkos.orgs.setActive(orgId)
    setSelectedId(botId)
    setView('chat')
  }
  /** Open a project's board, switching to its business first. */
  const openProject = (id: string, orgId: string): void => {
    if (orgId !== activeOrgId) void window.perkos.orgs.setActive(orgId)
    setProjectId(id)
    setView('project')
  }
  const pickNode = (node: GraphNode): void => {
    const [kind, id = ''] = node.id.split(/:(.*)/)
    if (kind === 'agent') openChat(id, node.orgId)
    else if (kind === 'project') openProject(id, node.orgId ?? activeOrgId)
    else if (kind === 'task') {
      const project = summary?.graph.links.find(link => link.source === node.id && link.kind === 'on')?.target.replace('project:', '')
      if (project !== undefined) openProject(project, node.orgId ?? activeOrgId)
    } else if (kind === 'org' && id !== activeOrgId) void window.perkos.orgs.setActive(id)
    else if (kind === 'model') openSettings('models')
  }

  // Switching business leaves the other business's agent and project behind.
  useEffect(() => {
    if (activeOrgId === '') return
    setSelectedId(current => (bots.some(item => item.id === current && (item.orgId === undefined || item.orgId === activeOrgId)) ? current : bots.find(item => item.orgId === undefined || item.orgId === activeOrgId)?.id))
    setProjectId(current => (projects.some(item => item.id === current && item.orgId === activeOrgId) ? current : undefined))
  }, [activeOrgId, bots, projects])
  useEffect(() => {
    if (view === 'project' && project === undefined) setView('projects')
  }, [view, project])

  const bot = agents.find(item => item.id === selectedId)
  const activeOrg = orgs.find(item => item.id === activeOrgId)
  const tab = view === 'chat' ? 'agents' : view === 'project' ? 'projects' : view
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
  const railTab = ({ id, label, Icon, key }: typeof TABS[number]) => (
    <button key={id} type="button" className="rail-tab" aria-current={tab === id ? 'page' : undefined} title={`${label} (${SHORTCUT}${key})`} onClick={() => setView(id)}>
      <Icon aria-hidden="true" />
      <span>{label}</span>
      {id === 'agents' && <span className="rail-count">{agents.length}</span>}
      {id === 'projects' && <span className="rail-count">{orgProjects.length}</span>}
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
    <div className="app">
      <nav className="rail" aria-label="PerkOS Agent">
        <button type="button" className="wordmark" title="Back to Home" onClick={() => setView('home')}><img src={logoName} alt="PerkOS" /><span>Agent</span></button>
        {/* Home spans every business; Agents and Projects belong to the open one, so they sit under its switcher. */}
        <div className="rail-tabs rail-tabs-home">{TABS.filter(item => item.id === 'home').map(railTab)}</div>
        <BusinessSwitcher orgs={orgs} activeOrgId={activeOrgId} onNew={() => setBusinessDialog({})} onRename={org => setBusinessDialog({ org })} />
        <div className="rail-tabs">{TABS.filter(item => item.id !== 'home').map(railTab)}</div>
        <div className="rail-scroll">
          <div className="eyebrow">Agents{inProject && <span className="eyebrow-hint">talk beside the board</span>}</div>
          <ul className="bot-list">
            {agents.map((item, index) => {
              const runtime = runtimeOf(item)
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    className="bot-item"
                    style={{ animationDelay: `${index * 40}ms` }}
                    aria-current={inProject ? (projectSpeaker ?? sparky?.id) === item.id : view === 'chat' && item.id === selectedId}
                    title={inProject ? `Talk to ${item.name} beside the board` : undefined}
                    onClick={() => {
                      if (inProject) {
                        talkInProject(item.id)
                        return
                      }
                      setSelectedId(item.id)
                      setView('chat')
                    }}
                  >
                    <AgentOrb name={item.name} role={item.role} {...(item.avatar === undefined ? {} : { avatar: item.avatar })} size={42} status={runtime?.state === 'ready' ? 'available' : null} thinking={answering(item.id) || work.some(run => run.agentId === item.id && run.state === 'working')} />
                    <span>
                      <span className="name">{item.name}</span>
                      <br />
                      <span className="meta">{runtime?.label ?? item.runtime}{item.model !== '' ? ` · ${item.model}` : ''}</span>
                    </span>
                    <span className="dot" data-state={runtime?.state ?? 'unavailable'} />
                  </button>
                </li>
              )
            })}
          </ul>
          <div className="eyebrow eyebrow-row">
            <span>Projects</span>
            <button type="button" className="eyebrow-add" aria-label="New project" title="New project" onClick={() => setProjectDialog({})}>+</button>
          </div>
          <ul className="project-list">
            {orgProjects.map(item => (
              <li key={item.id}>
                <button type="button" className="project-item" aria-current={view === 'project' && item.id === projectId} onClick={() => { setProjectId(item.id); setView('project') }}>
                  <span className="project-mark" aria-hidden="true" />
                  <span className="project-name">{item.name}</span>
                </button>
              </li>
            ))}
          </ul>
          {orgProjects.length === 0 && <button type="button" className="project-empty" onClick={() => setProjectDialog({})}>Start a project and give its tasks to your agents.</button>}
        </div>
        <button type="button" className="new-bot" onClick={() => setDialog({})}>+ New agent</button>
        <UserMenu profile={profile} active={view === 'settings'} onSettings={openSettings} onRunSetup={() => setScreen('setup')} />
      </nav>

      {view === 'home'
        ? (
          <HomeView
            profile={profile}
            sparky={sparky}
            summary={summary}
            bots={bots}
            orgs={orgs}
            activeOrgId={activeOrgId}
            history={sparky !== undefined && selectedId === sparky.id ? history : []}
            live={sparky === undefined ? undefined : live[sparky.id]}
            notice={sparky !== undefined && notice?.chatId === sparky.id ? notice.text : undefined}
            onOpenChat={openChat}
            onOpenProject={openProject}
            onPickNode={pickNode}
            onSent={message => setHistory(messages => [...messages, message])}
            onNotice={text => { if (sparky !== undefined) setNotice({ chatId: sparky.id, text }) }}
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
            work={work.filter(run => run.projectId === project.id)}
            onEdit={() => setProjectDialog({ project })}
            chatHidden={chatHidden}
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
        : view === 'settings'
        ? <SettingsView tab={settingsTab} onTab={setSettingsTab} runtimes={runtimes} connections={connections} profile={profile} onProfile={setProfile} onRunSetup={() => setScreen('setup')} />
        : bot === undefined
        ? <main className="stage"><div className="transcript"><div className="empty"><h2>No agent selected</h2><p>Create an agent to start.</p></div></div></main>
        : <Stage key={bot.id} bot={bot} runtime={runtimeOf(bot)} history={history} live={live[bot.id]} notice={notice?.chatId === bot.id ? notice.text : undefined} onEdit={() => setDialog({ bot })} onCleared={() => setHistory([])} onNotice={text => setNotice({ chatId: bot.id, text })} onSent={message => setHistory(messages => [...messages, message])} />}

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
  const model = bot.model !== '' ? bot.model : runtime?.defaultModel ?? ''
  const face = bot.avatar === undefined ? {} : { avatar: bot.avatar }

  return (
    <main className="stage">
      <header className="stage-head">
        <AgentOrb name={bot.name} role={bot.role} {...face} size={56} status={runtime?.state === 'ready' ? 'available' : null} thinking={live !== undefined} />
        <div>
          <h1>{bot.name}</h1>
          <div className="source">
            <b>{runtime?.label ?? bot.runtime}</b>{model !== '' ? ` · ${model}` : ''} · {runtime?.where ?? 'Not available'}
          </div>
        </div>
        <div className="head-actions">
          <button type="button" className="ghost" onClick={onEdit}>Edit</button>
          {history.length > 0 && <button type="button" className="ghost" onClick={() => void window.perkos.chats.clear(bot.id).then(onCleared)}>Clear chat</button>}
        </div>
      </header>

      <Conversation
        speaker={bot}
        history={history}
        live={live}
        notice={notice}
        placeholder={`Message ${bot.name}`}
        onSend={text => {
          onSent({ role: 'user', content: text, at: Date.now() })
          window.perkos.chats.send(bot.id, text).catch((error: unknown) => onNotice(reason(error)))
        }}
        onStop={() => void window.perkos.chats.stop(bot.id)}
        empty={(
          <div className="empty">
            <AgentOrb name={bot.name} role={bot.role} {...face} size={120} />
            <h2>Say hello to {bot.name}</h2>
            <p>{runtime?.state === 'ready' ? `${bot.name} runs on ${runtime.label}, ${runtime.where.toLowerCase()}.` : runtime?.detail ?? 'This agent\'s runtime is not available.'}</p>
          </div>
        )}
      />
    </main>
  )
}
