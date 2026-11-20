import { type CSSProperties, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, BookOpen, MessageSquare, Network, PanelRightClose, PanelRightOpen, Plus, UserPlus } from 'lucide-react'
import type { Bot, ChatMessage, CoreEvent, GraphNode, HomeSummary, KnowledgeScope, Org, Profile, RuntimeStatus } from '../../../shared/contract'
import type { DeskCard } from '../../../shared/desks'
import type { LivePhase } from '../../../shared/live-talk'
import { actionLabel, readAction, withoutAction } from '../../../shared/sparky-actions'
import { spokenProposalDecision, splitProposal } from '../../../shared/sparky-proposal'
import { AgentOrb } from '../avatars/AgentOrb'
import { Conversation, type LiveTurn } from '../chat/Conversation'
import { ProposalCard } from '../chat/ProposalCard'
import { ModelSwitch } from '../chat/ModelSwitch'
import { useOnDevice } from '../remote/device'
import { categoryHue, KnowledgeView } from '../knowledge/KnowledgeView'
import { HomeCharts } from './HomeCharts'
import { NeedsYouCard } from './NeedsYouCard'
import { RecapCard } from './RecapCard'
import { KnowledgeGraph } from './KnowledgeGraph'
import { SelfRepairCard, useRepairFacts } from './SelfRepair'
import { HomeCard } from './HomeCard'

/** Short relative time: "now", "5 min", "3 h", "2 d". */
function ago(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours} h` : `${Math.round(hours / 24)} d`
}

/** Where the window keeps whether Home's knowledge side is open. */
const KNOWLEDGE_OPEN = 'perkos.home.knowledge'

/** How many items each "pick up" list shows on Home. */
const PICK = 3

const faceOf = (bot: Bot) => (bot.avatar === undefined ? {} : { avatar: bot.avatar })

export function HomeView({ profile, sparky, summary, firstDay, bots, orgs, runtimes, lacksModel, history, live, completed, notice, onModel, onOpenChat, onOpenProject, onOpenNeedsYou, onOpenProjectKnowledge, onOpenNodes, onOpenProjectSettings, onPickNode, onSend, onNewProject, onNewAgent, onStartDesk }: {
  profile: Profile
  sparky: Bot | undefined
  summary: HomeSummary | undefined
  /**
   * There is no project yet, on this computer or on a linked one: nothing needs the person, so the question and
   * the starts are the ones that make sense before any work exists. The app knows it before Home shows, so that
   * no start changes under the pointer while the summary is still on its way.
   */
  firstDay: boolean
  bots: Bot[]
  orgs: Org[]
  /** What this computer can think with, for the switch in Sparky's box. */
  runtimes: RuntimeStatus[]
  /**
   * Set while nothing can answer for Sparky: the subscription he waits for, when his is only busy; or how far the
   * model for this computer is, when one is downloading; and the way to choose how he thinks. The way is left out
   * on a paired phone or browser, where it is not chosen.
   */
  lacksModel?: { waiting?: string; getting?: { label: string; percent?: number }; onChoose?: () => void }
  history: ChatMessage[]
  live: LiveTurn | undefined
  completed?: ChatMessage | undefined
  notice: string | undefined
  onOpenChat: (botId: string, orgId?: string) => void
  onOpenProject: (projectId: string, orgId: string) => void
  onOpenNeedsYou: (item: HomeSummary['review'][number]) => void
  /** Open a project on its knowledge instead of its board. */
  onOpenProjectKnowledge: (projectId: string, orgId: string) => void
  /** Open the Nodes view, from a computer's part of the recap's bar. */
  onOpenNodes?: (nodeId: string) => void
  /** Open a project's settings at its Review limit. */
  onOpenProjectSettings?: (projectId: string, orgId: string) => void
  onPickNode: (node: GraphNode) => void
  /** Switch what Sparky thinks with. Left out where it cannot be changed. */
  onModel?: (runtime: string, model: string) => void
  onSend: (text: string) => void | Promise<boolean>
  onNewProject: () => void
  /** Open the form for a new agent, offered while there is no project yet. */
  onNewAgent: () => void
  /** Start a project from a desk, with a name and a goal already talked through with Sparky. */
  onStartDesk: (deskId: string, seed: { name?: string; goal?: string }) => void
}) {
  // What Sparky may propose is read against what this computer really has.
  const [desks, setDesks] = useState<DeskCard[]>([])
  useEffect(() => {
    let listening = true
    window.perkos.desks.list().then(found => { if (listening) setDesks(found) }, () => undefined)
    return () => { listening = false }
  }, [])
  const known = useMemo(() => summary?.projects ?? [], [summary])
  // Sparky's answers without their proposal line; the last one's proposal becomes a button once the answer is whole.
  const shown = useMemo(() => history.map(message => (message.role === 'assistant' ? { ...message, content: readAction(message.content, known, desks).text } : message)), [history, known, desks])
  const lastMessage = history.at(-1)
  // An answer that was stopped or failed half way may have cut its proposal short: it proposes nothing. And a desk
  // starts at the computer itself, so a paired phone or browser is offered none.
  const onDevice = useOnDevice()
  const read = live === undefined && lastMessage?.role === 'assistant' && lastMessage.partial !== true ? readAction(lastMessage.content, known, desks).action : undefined
  const proposal = read?.kind === 'start' && onDevice ? undefined : read
  // He said a button would follow: where a desk cannot start, the page says where it can.
  const elsewhere = read?.kind === 'start' && onDevice
  const arriving = live === undefined ? undefined : { ...live, text: withoutAction(splitProposal(live.text).text) }
  const deciding = useRef(false)
  const [decided, setDecided] = useState<string>()
  const [decisionError, setDecisionError] = useState<string>()
  const taskProposalId = !onDevice && lastMessage?.card?.kind === 'proposal'
    && lastMessage.card.available && lastMessage.id !== decided ? lastMessage.id : undefined
  const blockedReason = live === undefined ? undefined : 'Wait for Sparky to finish answering.'
  const decide = (id: string, accept: boolean, via: 'button' | 'voice'): boolean => {
    if (id !== taskProposalId || blockedReason !== undefined || deciding.current) return false
    deciding.current = true
    setDecided(id)
    setDecisionError(undefined)
    void window.perkos.home.decideProposal(id, accept, via)
      .catch((error: unknown) => setDecisionError(error instanceof Error ? error.message : String(error)))
      .finally(() => { deciding.current = false })
    return true
  }
  const spokenSend = (text: string, id: string): string | undefined => {
    const answer = spokenProposalDecision(text)
    return answer !== undefined && decide(id, answer, 'voice') ? 'result-' + id : undefined
  }
  const [side, setSide] = useState<'map' | 'notes'>('map')
  // The knowledge side starts folded away, so the talk has the window; the person's choice is kept between visits.
  const [knowledge, setKnowledge] = useState(() => { try { return window.localStorage.getItem(KNOWLEDGE_OPEN) === '1' } catch { return false } })
  const showKnowledge = (open: boolean): void => {
    setKnowledge(open)
    try { window.localStorage.setItem(KNOWLEDGE_OPEN, open ? '1' : '0') } catch { /* The choice then lasts for this visit. */ }
  }
  // Keep the transcript folded until the person says or opens something.
  const [talking, setTalking] = useState(false)
  useEffect(() => { if (live !== undefined || taskProposalId !== undefined) setTalking(true) }, [live, taskProposalId])
  const alone = sparky !== undefined && !talking && live === undefined
  const say = (text: string): void | Promise<boolean> => {
    setTalking(true)
    setDecisionError(undefined)
    return onSend(text)
  }
  // Where a live conversation stands, so his face shows that he listens or speaks.
  const [talkPhase, setTalkPhase] = useState<LivePhase>('off')
  // With more than one business, every item says whose it is.
  const businessOf = (orgId: string | undefined): string | undefined => (orgs.length < 2 || orgId === undefined ? undefined : orgs.find(org => org.id === orgId)?.name)
  const hour = new Date().getHours()
  const greeting = hour < 12 ? 'Good morning' : hour < 19 ? 'Good afternoon' : 'Good evening'
  const review = summary?.review ?? []
  const repair = useRepairFacts(summary !== undefined)
  const projects = known
  const recentProjects = projects.slice(0, PICK)
  const chats = (summary?.chats ?? []).flatMap(item => {
    const agent = bots.find(bot => bot.id === item.botId && bot.id !== sparky?.id)
    return agent === undefined ? [] : [{ item, agent }]
  }).slice(0, PICK)
  const latestProject = recentProjects[0]
  const latestChat = chats[0]?.item
  const nodes = summary?.graph.nodes ?? []
  const count = (test: (node: GraphNode) => boolean): number => nodes.filter(test).length
  const plural = (value: number, one: string, many = `${one}s`): string => `${value} ${value === 1 ? one : many}`

  const pickUp = (
    <section className="home-pick" aria-label="At a glance">
      <NeedsYouCard waiting={review} projects={projects} onOpenItem={onOpenNeedsYou} />
      <HomeCharts repair={repair} projects={projects} onOpenProject={onOpenProject} />
      {summary !== undefined && <RecapCard waiting={review} projects={projects} onOpenProject={onOpenProject} {...(onOpenNodes === undefined ? {} : { onOpenNodes })} {...(onOpenProjectSettings === undefined ? {} : { onOpenProjectSettings })} />}
      {latestProject !== undefined && (
        <HomeCard kind="projects" count={recentProjects.length} action={{ label: 'Open latest project', run: () => onOpenProject(latestProject.projectId, latestProject.orgId) }}>
          {recentProjects.map(item => (
            <button key={item.projectId} type="button" className="resume-item" onClick={() => onOpenProject(item.projectId, item.orgId)}>
              <span className="resume-project" aria-hidden="true" />
              <span className="resume-text">
                <span className="resume-name">{item.name}</span>
                <span className="resume-progress" aria-label={`${item.done} of ${item.total} done`}><i style={{ width: `${item.total === 0 ? 0 : Math.round((item.done / item.total) * 100)}%` }} /></span>
                <span className="resume-meta">{[`${item.done} of ${item.total} done`, item.working > 0 ? `${item.working} in progress` : '', item.review > 0 ? `${item.review} to review` : '', businessOf(item.orgId)].filter(Boolean).join(' · ')}</span>
              </span>
              <ArrowRight className="resume-go" aria-hidden="true" />
            </button>
          ))}
        </HomeCard>
      )}
      {latestChat !== undefined && (
        <HomeCard kind="conversations" count={chats.length} action={{ label: 'Resume latest conversation', run: () => onOpenChat(latestChat.botId, latestChat.orgId) }}>
          {chats.map(({ item, agent }) => (
            <button key={item.botId} type="button" className="resume-item" onClick={() => onOpenChat(item.botId, item.orgId)}>
              <AgentOrb name={agent.name} role={agent.role} {...faceOf(agent)} size={28} />
              <span className="resume-text">
                <span className="resume-name">{agent.name}<span className="resume-when">{ago(item.at)}</span></span>
                <span className="resume-meta">{[businessOf(item.orgId), item.snippet ? (item.fromAgent ? item.snippet : 'You: ' + item.snippet) : undefined].filter(Boolean).join(' · ')}</span>
              </span>
              <ArrowRight className="resume-go" aria-hidden="true" />
            </button>
          ))}
        </HomeCard>
      )}
      {summary !== undefined && repair.read !== undefined && <SelfRepairCard {...repair.read} refreshing={repair.refreshing} onRefresh={repair.refresh} />}
    </section>
  )

  // What the person can start from. A proposal belongs to the talk it came from, so it shows only there.
  const offered = alone ? undefined : proposal
  const starts = (
    <div className="home-starts">
      {/* What Sparky proposed: it happens only when the person presses it. */}
      {offered !== undefined && <button type="button" className="home-start" data-primary="true" data-proposed="true" onClick={() => (offered.kind === 'open' ? onOpenProject(offered.projectId, offered.orgId) : onStartDesk(offered.deskId, { ...(offered.name === undefined ? {} : { name: offered.name }), ...(offered.goal === undefined ? {} : { goal: offered.goal }) }))}><ArrowRight aria-hidden="true" />{actionLabel(offered)}</button>}
      {!alone && elsewhere && <span className="home-start-note" role="note">A desk starts in PerkOS Runtime on the computer itself.</span>}
      <button type="button" className="home-start" data-primary={offered === undefined} onClick={onNewProject}><Plus aria-hidden="true" />{firstDay ? 'Start a project' : 'Start a new project'}</button>
      {/* Agents are made at a computer: a paired phone or browser is not offered one. */}
      {firstDay
        ? !onDevice && <button type="button" className="home-start" onClick={onNewAgent}><UserPlus aria-hidden="true" />Add an agent</button>
        : <button type="button" className="home-start" disabled={live !== undefined} onClick={() => say('What needs me today?')}>What needs me today?</button>}
      <button type="button" className="home-start" disabled={live !== undefined} onClick={() => say('What can you and the team do for me?')}>What can you do?</button>
      {alone && history.length > 0 && <button type="button" className="home-start" data-opens="talk" onClick={() => setTalking(true)}><MessageSquare aria-hidden="true" />Our conversation</button>}
      {alone && !knowledge && <button type="button" className="home-start" data-opens="map" onClick={() => showKnowledge(true)}><Network aria-hidden="true" />Map and notes</button>}
    </div>
  )

  return (
    <main className="stage home" data-alone={alone} data-knowledge={knowledge ? 'open' : 'closed'}>
      <div className="home-dashboard">
        {!knowledge && (
          <aside className="home-map-rail" aria-label="What this computer knows">
            <button type="button" className="ghost" aria-expanded="false" aria-label="Show the knowledge graph and notes" title="Show the knowledge graph and notes" onClick={() => showKnowledge(true)}>
              <PanelRightOpen size={18} aria-hidden="true" />
              <span>Knowledge</span>
            </button>
          </aside>
        )}
        {knowledge && (
          <section className="home-map" data-side={side} aria-label="What this computer knows">
            <button type="button" className="ghost home-map-fold" aria-expanded="true" aria-label="Minimize the knowledge graph and notes" title="Minimize" onClick={() => showKnowledge(false)}><PanelRightClose size={18} aria-hidden="true" /></button>
            <div className="home-map-tabs" role="group" aria-label="Show">
              <button type="button" aria-pressed={side === 'map'} onClick={() => setSide('map')}><Network aria-hidden="true" />Map</button>
              <button type="button" aria-pressed={side === 'notes'} onClick={() => setSide('notes')}><BookOpen aria-hidden="true" />Notes</button>
            </div>
            {side === 'notes'
              ? <KnowledgeView scope={{ id: 'global', kind: 'global', label: 'Global' }} lead={<ProjectScopes orgs={orgs} onOpen={onOpenProjectKnowledge} />} onOpenProject={onOpenProjectKnowledge} />
              : (
                <>
                  <header className="home-map-head">
                    <h2>Knowledge graph</h2>
                    <p>Everything on this computer: businesses, agents, projects, the work they finished and the conversations kept.</p>
                  </header>
                  <div className="home-graph">
                    {summary !== undefined && <KnowledgeGraph nodes={summary.graph.nodes} links={summary.graph.links} bots={bots} onPick={onPickNode} />}
                  </div>
                  <div className="home-legend" aria-hidden="true">
                    <span data-kind="business">Businesses</span>
                    <span data-kind="agent">Agents</span>
                    <span data-kind="project">Projects</span>
                    <span data-kind="task">Tasks</span>
                    <span data-kind="learned">Finished work</span>
                    <span data-kind="chat">Conversations</span>
                    <span data-kind="model">Models</span>
                  </div>
                  {summary !== undefined && (
                    <p className="home-map-stats">
                      {[
                        plural(count(node => node.type === 'business'), 'business', 'businesses'),
                        plural(count(node => node.type === 'agent' || node.type === 'sparky'), 'agent'),
                        plural(count(node => node.type === 'project'), 'project'),
                        `${count(node => node.learned === true)} finished`,
                        plural(count(node => node.type === 'chat'), 'conversation'),
                      ].join(' · ')}
                    </p>
                  )}
                </>
              )}
          </section>
        )}
        {pickUp}
      </div>
      <section className="home-sparky" aria-label={`${sparky?.name ?? 'Sparky'} on Home`}>
        <header className="home-sparky-head">
          {sparky !== undefined && (
            <span className="home-sparky-face" data-live={live !== undefined} data-talk={talkPhase}>
              <AgentOrb name={sparky.name} role={sparky.role} {...faceOf(sparky)} size={alone ? 84 : 64} thinking={live !== undefined} />
            </span>
          )}
          <div>
            <h1>{greeting}, {profile.name}.</h1>
            <p>{firstDay ? 'What should we work on first?' : 'What should we work on?'}</p>
          </div>
        </header>
        {/* He cannot answer yet: said where he is asked, with how far his model is or the way to give him one. */}
        {sparky !== undefined && lacksModel !== undefined && (
          <p className="home-model" role="status">
            {lacksModel.getting !== undefined
              // The number is not read out at every step: the sentence is said once.
              ? <>Getting my model ready<span aria-hidden="true">{lacksModel.getting.percent === undefined ? '' : `: ${lacksModel.getting.percent}%`}</span>. I will answer as soon as it is here.</>
              : <>{lacksModel.waiting !== undefined ? `I am waiting for ${lacksModel.waiting}.` : 'I have no model to think with yet.'} {lacksModel.onChoose === undefined ? 'How I think is chosen at the computer itself.' : <button type="button" className="link-button" onClick={lacksModel.onChoose}>Choose how I think</button>}</>}
          </p>
        )}
        {sparky === undefined
          ? <p className="home-empty">Sparky waits here for you. Add an agent named Sparky to talk on Home.</p>
          : (
            <Conversation
              key={sparky.id}
              draftKey="home"
              speaker={sparky}
              history={alone ? [] : shown}
              live={arriving}
              completed={completed}
              notice={alone ? undefined : decisionError ?? notice}
              placeholder="Ask Sparky anything, about any project or none"
              startAtTop
              empty={null}
              liveTalk={!onDevice}
              voiceFirst
              onTalk={setTalkPhase}
              foot={<ModelSwitch bot={sparky} runtimes={runtimes} disabled={live !== undefined} {...(onModel === undefined ? {} : { onChange: onModel })} />}
              card={message => {
                const id = message.id
                if (message.card?.kind !== 'proposal') return undefined
                return <ProposalCard proposal={message.card} active={id !== undefined && id === taskProposalId}
                  blockedReason={blockedReason} onDecision={accept => { if (id !== undefined) decide(id, accept, 'button') }} />
              }}
              onSend={say}
              {...(onDevice ? {} : { onSpokenSend: spokenSend })}
              onStop={() => void window.perkos.chats.stop(sparky.id)}
              above={alone ? undefined : starts}
            />
          )}
        {/* The talk is out of sight while he is alone, so what went wrong in it is said here. */}
        {alone && notice !== undefined && <div className="notice error" role="alert">{notice}</div>}
        {alone && starts}
      </section>

    </main>
  )
}

/** Each project's knowledge on Home: how many notes, in which categories, one click from opening it. */
function ProjectScopes({ orgs, onOpen }: { orgs: Org[]; onOpen: (projectId: string, orgId: string) => void }) {
  const [scopes, setScopes] = useState<KnowledgeScope[]>([])
  useEffect(() => {
    const load = (): void => void window.perkos.knowledge.scopes().then(all => setScopes(all.filter(scope => scope.kind === 'project')), () => undefined)
    load()
    return window.perkos.onEvent((event: CoreEvent) => {
      if (event.type === 'knowledge' || event.type === 'projects') load()
    })
  }, [])
  if (scopes.length === 0) return null
  return (
    <section className="kn-scopes" aria-label="Each project's knowledge">
      <h3>In your projects</h3>
      <ul>
        {scopes.map(scope => (
          <li key={scope.id}>
            <button type="button" onClick={() => scope.projectId !== undefined && scope.orgId !== undefined && onOpen(scope.projectId, scope.orgId)}>
              <span className="kn-scope-name">
                <span className="project-mark" aria-hidden="true" />
                {scope.label}
                {orgs.length > 1 && <small>{orgs.find(org => org.id === scope.orgId)?.name}</small>}
              </span>
              <span className="kn-scope-cats">
                {scope.notes === 0
                  ? <em>No notes yet</em>
                  : scope.categories.slice(0, 4).map(item => <span key={item.category} style={{ '--hue': categoryHue(item.category) } as CSSProperties}><i aria-hidden="true" />{item.category} {item.count}</span>)}
              </span>
              <ArrowRight className="kn-scope-go" aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
