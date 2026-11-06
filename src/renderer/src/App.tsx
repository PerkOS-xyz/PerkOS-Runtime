import { useCallback, useEffect, useRef, useState } from 'react'
import { House } from 'lucide-react'
import type { Bot, ChatMessage, ConnectionView, CoreEvent, GraphNode, HomeSummary, Org, Profile, Project, RuntimeStatus, StartupCheck, Task, WorkState } from '../../shared/contract'
import { hasModel, sparkyOf } from '../../shared/setup'
import { BotDialog } from './BotDialog'
import { AgentOrb } from './avatars/AgentOrb'
import { type SettingsTab, SettingsView } from './settings/SettingsView'
import { UserMenu } from './settings/UserMenu'
import logoName from './assets/logo-name.png'
import { Embers } from './welcome/Embers'
import { SetupWizard } from './welcome/SetupWizard'
import { Welcome } from './welcome/Welcome'
import { BusinessSwitcher } from './work/BusinessSwitcher'
import { HomeView } from './home/HomeView'
import { BusinessDialog, ProjectDialog } from './work/Dialogs'
import { ProjectBoard } from './work/ProjectBoard'

interface LiveTurn {
  turnId: string
  source: string
  text: string
  status?: string
}

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

/** How long the welcome's loading line takes; the startup checks run meanwhile. */
const WELCOME_MS = 10000

export function App() {
  const [bots, setBots] = useState<Bot[]>([])
  const [runtimes, setRuntimes] = useState<RuntimeStatus[]>([])
  const [selectedId, setSelectedId] = useState<string | undefined>()
  const [history, setHistory] = useState<ChatMessage[]>([])
  const [live, setLive] = useState<Record<string, LiveTurn>>({})
  const [notice, setNotice] = useState<{ botId: string; text: string } | undefined>()
  const [dialog, setDialog] = useState<{ bot?: Bot } | undefined>()
  const [connections, setConnections] = useState<ConnectionView[]>([])
  const [view, setView] = useState<'home' | 'chat' | 'settings' | 'project'>('home')
  const [summary, setSummary] = useState<HomeSummary | undefined>()
  const [orgs, setOrgs] = useState<Org[]>([])
  const [activeOrgId, setActiveOrgId] = useState('')
  const [projects, setProjects] = useState<Project[]>([])
  const [projectId, setProjectId] = useState<string | undefined>()
  const [tasks, setTasks] = useState<Task[]>([])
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
          setLive(turns => ({ ...turns, [event.botId]: { turnId: event.turnId, source: event.source, text: '' } }))
          return
        case 'turn/text':
          setLive(turns => {
            const turn = turns[event.botId]
            return turn === undefined ? turns : { ...turns, [event.botId]: { ...turn, text: turn.text + event.delta } }
          })
          return
        case 'turn/status':
          setLive(turns => {
            const turn = turns[event.botId]
            return turn === undefined ? turns : { ...turns, [event.botId]: { ...turn, status: event.text } }
          })
          return
        case 'turn/done':
          if (event.botId === selectedRef.current) setHistory(messages => [...messages, event.message])
          setLive(turns => {
            const { [event.botId]: _finished, ...rest } = turns
            return rest
          })
          return
        case 'turn/error':
          setNotice({ botId: event.botId, text: event.error })
          setLive(turns => {
            const { [event.botId]: _failed, ...rest } = turns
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
    if (projectId === undefined) {
      setTasks([])
      return
    }
    void window.perkos.tasks.list(projectId).then(setTasks)
  }, [projectId])

  // The agents of the open business, and Sparky, who works for all of them.
  const agents = bots.filter(item => item.orgId === undefined || item.orgId === activeOrgId)
  const orgProjects = projects.filter(item => item.orgId === activeOrgId)
  const project = orgProjects.find(item => item.id === projectId)

  // Home: Sparky's conversation, and a fresh summary whenever the work changes while Home is open.
  const sparky = sparkyOf(bots)
  useEffect(() => {
    if (view === 'home' && sparky !== undefined) setSelectedId(sparky.id)
  }, [view, sparky?.id])
  useEffect(() => {
    if (view !== 'home' || screen !== 'app') return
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
  }, [view, screen])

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
    if (view === 'project' && project === undefined) setView('chat')
  }, [view, project])

  const bot = agents.find(item => item.id === selectedId)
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
      <nav className="rail" aria-label="Your agents">
        <div className="wordmark"><img src={logoName} alt="PerkOS" /><span>Agent</span></div>
        <button type="button" className="rail-home" aria-current={view === 'home'} onClick={() => setView('home')}>
          <House aria-hidden="true" />Home
        </button>
        <BusinessSwitcher orgs={orgs} activeOrgId={activeOrgId} onNew={() => setBusinessDialog({})} onRename={org => setBusinessDialog({ org })} />
        <div className="rail-scroll">
          <div className="eyebrow">Agents</div>
          <ul className="bot-list">
            {agents.map((item, index) => {
              const runtime = runtimeOf(item)
              return (
                <li key={item.id}>
                  <button type="button" className="bot-item" style={{ animationDelay: `${index * 40}ms` }} aria-current={view === 'chat' && item.id === selectedId} onClick={() => { setSelectedId(item.id); setView('chat') }}>
                    <AgentOrb name={item.name} role={item.role} {...(item.avatar === undefined ? {} : { avatar: item.avatar })} size={42} status={runtime?.state === 'ready' ? 'available' : null} thinking={live[item.id] !== undefined || work.some(run => run.agentId === item.id && run.state === 'working')} />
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
            notice={sparky !== undefined && notice?.botId === sparky.id ? notice.text : undefined}
            onOpenChat={openChat}
            onOpenProject={openProject}
            onPickNode={pickNode}
            onSent={message => setHistory(messages => [...messages, message])}
            onNotice={text => { if (sparky !== undefined) setNotice({ botId: sparky.id, text }) }}
          />
        )
        : view === 'project' && project !== undefined
        ? <ProjectBoard project={project} tasks={tasks} agents={agents} work={work.filter(run => run.projectId === project.id)} onEdit={() => setProjectDialog({ project })} />
        : view === 'settings'
        ? <SettingsView tab={settingsTab} onTab={setSettingsTab} runtimes={runtimes} connections={connections} profile={profile} onProfile={setProfile} onRunSetup={() => setScreen('setup')} />
        : bot === undefined
        ? <main className="stage"><div className="transcript"><div className="empty"><h2>No agent selected</h2><p>Create an agent to start.</p></div></div></main>
        : <Stage key={bot.id} bot={bot} runtime={runtimeOf(bot)} history={history} live={live[bot.id]} notice={notice?.botId === bot.id ? notice.text : undefined} onEdit={() => setDialog({ bot })} onCleared={() => setHistory([])} onNotice={text => setNotice({ botId: bot.id, text })} onSent={message => setHistory(messages => [...messages, message])} />}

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
              setView('chat')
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
  const [draft, setDraft] = useState('')
  const end = useRef<HTMLDivElement>(null)
  const model = bot.model !== '' ? bot.model : runtime?.defaultModel ?? ''
  const face = bot.avatar === undefined ? {} : { avatar: bot.avatar }

  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' })
  }, [history.length, live?.text])

  const send = (): void => {
    const text = draft.trim()
    if (text === '' || live !== undefined) return
    setDraft('')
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
        </div>
        <div className="head-actions">
          <button type="button" className="ghost" onClick={onEdit}>Edit</button>
          {history.length > 0 && <button type="button" className="ghost" onClick={() => void window.perkos.chats.clear(bot.id).then(onCleared)}>Clear chat</button>}
        </div>
      </header>

      <div className="transcript" aria-live="polite">
        {history.length === 0 && live === undefined && (
          <div className="empty">
            <AgentOrb name={bot.name} role={bot.role} {...face} size={120} />
            <h2>Say hello to {bot.name}</h2>
            <p>{runtime?.state === 'ready' ? `${bot.name} runs on ${runtime.label}, ${runtime.where.toLowerCase()}.` : runtime?.detail ?? 'This agent\'s runtime is not available.'}</p>
          </div>
        )}
        {history.map(message => (
          message.role === 'assistant'
            ? (
              <div key={`${message.at}-${message.role}`} className="msg-row">
                <AgentOrb name={bot.name} role={bot.role} {...face} size={30} />
                <div className="msg assistant">
                  {message.content}
                  {message.source !== undefined && <span className="stamp">{message.source}{message.partial === true ? ' · stopped' : ''}</span>}
                </div>
              </div>
            )
            : <div key={`${message.at}-${message.role}`} className="msg user">{message.content}</div>
        ))}
        {live !== undefined && (
          <div className="msg-row">
            <AgentOrb name={bot.name} role={bot.role} {...face} size={30} thinking />
            <div className="msg assistant">
              {live.text === '' ? <span className="stamp">{live.status ?? `Thinking · ${live.source}`}</span> : live.text}
            </div>
          </div>
        )}
        {notice !== undefined && <div className="notice error" role="alert">{notice}</div>}
        <div ref={end} />
      </div>

      <div className="composer">
        <div className="composer-box">
          <textarea
            rows={1}
            value={draft}
            placeholder={`Message ${bot.name}`}
            aria-label={`Message ${bot.name}`}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                send()
              }
            }}
          />
          {live !== undefined
            ? <button type="button" className="ghost" onClick={() => void window.perkos.chats.stop(bot.id)}>Stop</button>
            : <button type="button" className="primary" onClick={send} disabled={draft.trim() === ''}>Send</button>}
        </div>
      </div>
    </main>
  )
}
