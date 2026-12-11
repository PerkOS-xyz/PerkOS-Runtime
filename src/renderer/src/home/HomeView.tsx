import { watchVisiblePolling } from '../visible-polling'
import { type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, BookOpen, MessageSquare, Network, PanelRightClose, PanelRightOpen, Plus, UserPlus } from 'lucide-react'
import { HomeDecisions, type HomeDecision } from './HomeDecisions'
import type { Bot, ChatMessage, CoreEvent, GraphNode, HomeSummary, HomeWorkload, KnowledgeScope, Org, Profile, RuntimeStatus } from '../../../shared/contract'
import { checkAnswers, type Desk, type DeskAnswers, type DeskCard, type DeskLook } from '../../../shared/desks'
import { POWER_WORDS, answersOf, firstTaskSeat, reviewerSeated, seatCandidates, startState, withLook, type DeskSetupOutcome, type WizardState } from '../../../shared/desk-wizard'
import type { LivePhase } from '../../../shared/live-talk'
import { agoText } from '../../../shared/recap'
import { actionLabel, readAction, withoutAction, type KnownProject, type ProjectSeed, type SparkyAction } from '../../../shared/sparky-actions'
import { ACCESS_LABEL } from '../../../shared/setup'
import { SUPPORT_TRIAGE_DESK_ID } from '../../../shared/support'
import { waitingForSparky, type SparkyProblem } from '../../../shared/sparky-recovery'
import { SparkyModelNotice, type SparkyRecoveryControls } from '../chat/SparkyRecovery'
import { SPARKY_ADMIN, SPARKY_PM } from '../../../shared/sparky-roles'
import { REPLACED_PROPOSAL } from '../../../shared/sparky-status'
import { sparkyHeadline } from '../../../shared/sparky-headline'
import { splitProposal } from '../../../shared/sparky-proposal-text'
import { AgentOrb } from '../avatars/AgentOrb'
import sparkyHead from '../avatars/sparky-head.webp'
import { Conversation, type LiveTurn } from '../chat/Conversation'
import { ProposalCard } from '../chat/ProposalCard'
import { ModelSwitch } from '../chat/ModelSwitch'
import { useOnDevice } from '../remote/device'
import { categoryHue, KnowledgeView } from '../knowledge/KnowledgeView'
import { HomeDataPanel } from './HomeDataPanel'
import { KnowledgeGraph } from './KnowledgeGraph'
import { SelfRepair } from './SelfRepair'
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
const NO_DESKS: DeskCard[] = []

const faceOf = (bot: Bot) => (bot.avatar === undefined ? {} : { avatar: bot.avatar })

/** The person can explicitly ask for the picker without waiting for a model action. */
function askedToChooseDesk(text: string): boolean {
  const request = text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
  return request.split(/[.!?;\n]+/).some(line => {
    const sentence = line.trim().replace(/^¿/, '').replace(/\s+/g, ' ')
    return /^(?:(?:can |could |would )?you help me |help me )(?:choose|pick) (?:a|the right|the best) desk(?:$|[, ]+(?:for|between|please)\b)/.test(sentence)
      || /^(?:which|what) desk should i (?:choose|pick|use)(?:$|[, ]+(?:for|between|please)\b)/.test(sentence)
      || /^(?:ayudame a|me puedes ayudar a|puedes ayudarme a) (?:elegir|escoger) (?:un|el mejor) desk(?:$|[, ]+(?:para|entre|por favor)\b)/.test(sentence)
      || /^que desk (?:me recomiendas|debo elegir|elijo)(?:$|[, ]+(?:para|entre|por favor)\b)/.test(sentence)
  })
}

function shownHomeAnswer(message: ChatMessage, projects: readonly KnownProject[], desks: readonly DeskCard[]): ChatMessage {
  if (message.role !== 'assistant') return message
  const { text, action } = readAction(message.content, projects, desks)
  const deskId = action?.kind === 'start' || action?.kind === 'create' ? action.deskId : undefined
  const recommendation = deskId !== undefined && message.partial !== true && message.card === undefined
    ? desks.find(desk => desk.id === deskId) : undefined
  // A validated Desk recommendation describes the local template, while the wizard supplies the actual setup.
  return { ...message, content: recommendation?.description ?? text }
}

function homeAuthorLabel(message?: ChatMessage): string {
  // Earlier request reports recorded the project name only in their generated text.
  const legacyProject = message?.source === 'PerkOS Runtime' && message.id?.startsWith('request-report-')
    ? /^(.*?) (?:finished|needs you for) its part of "/.exec(message.content)?.[1]
    : undefined
  const project = message?.sparkyProjectName ?? legacyProject
  return project === undefined ? SPARKY_ADMIN : `${SPARKY_PM} · ${project}`
}

export function HomeView({ profile, sparky, summary, approvalCount, approvalStatus, approvalItems, onOpenInbox, firstDay, bots, orgs, activeOrgId, runtimes, modelProblem, sparkyRecovery, updateNotice, mergeUpdateNotice, history, live, completed, notice, confirmedProjects, onModel, onOpenChat, onOpenProject, onOpenNeedsYou, onOpenProjectKnowledge, onOpenNodes, onPickNode, onSend, onNewProject, onNewAgent, onStartDesk, onOpenFirstDeskTask }: {
  profile: Profile
  sparky: Bot | undefined
  summary: HomeSummary | undefined
  approvalCount?: number | undefined
  approvalStatus?: string | undefined
  approvalItems?: readonly HomeDecision[] | undefined
  onOpenInbox?: ((rowId?: string, openTask?: boolean) => void) | undefined
  /**
   * There is no project yet, on this computer or on a linked one: nothing needs the person, so the question and
   * the starts are the ones that make sense before any work exists. The app knows it before Home shows, so that
   * no start changes under the pointer while the summary is still on its way.
   */
  firstDay: boolean
  bots: Bot[]
  orgs: Org[]
  activeOrgId?: string
  /** What this computer can think with, for the switch in Sparky's box. */
  runtimes: RuntimeStatus[]
  /**
   * Set while nothing can answer for Sparky: the subscription he waits for, when his is only busy; or how far the
   * model for this computer is, when one is downloading; and the way to choose how he thinks. The way is left out
   * on a paired phone or browser, where it is not chosen.
   */
  modelProblem?: SparkyProblem | undefined
  sparkyRecovery?: SparkyRecoveryControls | undefined
  updateNotice?: ReactNode
  mergeUpdateNotice?: ReactNode
  history: ChatMessage[]
  live: LiveTurn | undefined
  completed?: ChatMessage | undefined
  notice: string | undefined
  confirmedProjects?: Set<string>
  onOpenChat: (botId: string, orgId?: string) => void
  onOpenProject: (projectId: string, orgId: string) => void
  onOpenNeedsYou: (item: HomeSummary['review'][number]) => void
  /** Open a project on its knowledge instead of its board. */
  onOpenProjectKnowledge: (projectId: string, orgId: string) => void
  /** Open the Nodes view at a computer. */
  onOpenNodes?: (nodeId: string) => void
  onPickNode: (node: GraphNode) => void
  /** Switch what Sparky thinks with. Left out where it cannot be changed. */
  onModel?: (runtime: string, model: string) => void
  onSend: (text: string, proposalId?: string) => void | Promise<boolean>
  onNewProject: () => void
  /** Open the form for a new agent, offered while there is no project yet. */
  onNewAgent: () => void
  /** Start a project from a desk, with a name and a goal already talked through with Sparky. */
  onStartDesk: (deskId: string | undefined, seed: Omit<ProjectSeed, 'seats'>) => void
  onOpenFirstDeskTask?: (outcome: DeskSetupOutcome) => void
}) {
  // What Sparky may propose is read against what this computer really has.
  const [deskList, setDesks] = useState<DeskCard[]>()
  const desks = deskList ?? NO_DESKS
  useEffect(() => {
    let listening = true
    window.perkos.desks.list().then(found => { if (listening) setDesks(found) }, () => { if (listening) setDesks(NO_DESKS) })
    return () => { listening = false }
  }, [])
  const known = useMemo(() => summary?.projects ?? [], [summary])
  // Sparky's answers without their proposal line; the last one's proposal becomes a button once the answer is whole.
  const shown = useMemo(() => history.map(message => shownHomeAnswer(message, known, desks)), [history, known, desks])
  const visibleCompleted = useMemo(() => completed === undefined ? undefined : shownHomeAnswer(completed, known, desks), [completed, known, desks])
  const lastMessage = history.at(-1)
  // An answer that was stopped or failed half way may have cut its proposal short: it proposes nothing. And a desk
  // starts at the computer itself, so a paired phone or browser is offered none.
  const onDevice = useOnDevice()
  const read = live === undefined && lastMessage?.role === 'assistant' && lastMessage.partial !== true ? readAction(lastMessage.content, known, desks).action : undefined
  const lastRequest = lastMessage?.replyTo === undefined ? history.at(-2) : history.findLast(message => message.role === 'user')
  const noDeskSelected = read === undefined || (read.kind === 'create' && read.deskId === undefined)
  const chooseDesk = !onDevice && live === undefined && noDeskSelected && lastMessage?.role === 'assistant'
    && lastMessage.partial !== true && lastMessage.card === undefined && lastMessage.sparkyFailure === undefined
    && lastRequest?.role === 'user' && lastRequest.sparkyRequest?.canPropose !== false
    && (lastMessage.replyTo === undefined || lastMessage.replyTo === lastRequest.id)
    && desks.filter(desk => desk.unavailable === undefined).length > 1 && askedToChooseDesk(lastRequest.content)
  const proposal = chooseDesk || (onDevice && read?.kind !== 'open') || (deskList === undefined && read?.kind === 'create') ? undefined : read
  // He said a button would follow: where a desk cannot start, the page says where it can.
  const elsewhere = onDevice && read !== undefined && read.kind !== 'open'
  const arriving = live === undefined ? undefined : { ...live, text: withoutAction(splitProposal(live.text).text) }
  const deciding = useRef(false)
  const [pendingDecision, setPendingDecision] = useState<string>()
  const [pendingRetry, setPendingRetry] = useState<{ id: string; projectId: string }>()
  const [decisionError, setDecisionError] = useState<string>()
  const [unavailable, setUnavailable] = useState<ReadonlyMap<string, string>>(new Map())
  const chatId = sparky?.id
  const closedProposal = 'This proposal is no longer available. Ask Sparky again.'
  useEffect(() => {
    if (onDevice || chatId === undefined || !history.some(message => message.card?.kind === 'proposal' && message.card.available)) return
    const chats = window.perkos.chats
    if (chats === undefined) return
    let generation = 0
    const refresh = (): void => {
      const request = ++generation
      void chats.history(chatId).then(messages => {
        if (request !== generation) return
        const reasons = new Map<string, string>()
        const ids = new Set(messages.map(message => message.id))
        for (const message of messages) {
          if (message.id === undefined || message.card?.kind !== 'proposal' || message.card.available) continue
          reasons.set(message.id, message.card.unavailableReason
            ?? (ids.has('result-' + message.id) ? 'This card was already decided.' : closedProposal))
        }
        setUnavailable(reasons)
      }, () => undefined)
    }
    refresh()
    const off = window.perkos.onEvent(event => {
      if (event.type === 'tasks' || event.type === 'tasks/delta' || event.type === 'projects') refresh()
    })
    return () => { generation++; off() }
  }, [chatId, history, onDevice, decisionError])

  const resultIds = new Set(history.map(message => message.id))
  const replacedIds = new Set(history.flatMap(message => message.card?.kind === 'proposal' ? message.card.replaces ?? [] : []))
  const cardWasDecided = (answer: ChatMessage): boolean => answer.card?.kind === 'proposal'
    && (resultIds.has('result-' + answer.id) || (!answer.card.available && answer.card.unavailableReason === undefined))
  const unavailableReason = (message: ChatMessage): string | undefined => {
    if (message.card?.kind !== 'proposal') return undefined
    const { id } = message
    if (id !== undefined && replacedIds.has(id)) return REPLACED_PROPOSAL
    if (message.card.unavailableReason !== undefined) return message.card.unavailableReason
    const refreshedReason = id === undefined ? undefined : unavailable.get(id)
    if (id !== undefined && resultIds.has('result-' + id)) return refreshedReason ?? 'This card was already decided.'
    if (refreshedReason !== undefined) return refreshedReason
    if (onDevice) return 'Choose Do it or Cancel on the computer running PerkOS.'
    if (id === undefined || !message.card.available) return closedProposal
    return undefined
  }
  const activeIds = new Set(history.flatMap(message => message.card?.kind === 'proposal' && message.id !== undefined
    && unavailableReason(message) === undefined ? [message.id] : []))
  const blockedReason = live !== undefined ? 'Wait for Sparky to finish answering.'
    : pendingRetry !== undefined ? 'Wait for the project retry to finish.'
    : pendingDecision !== undefined ? 'Wait for the proposal decision to finish.' : undefined
  const decide = (id: string, accept: boolean): boolean => {
    if (!activeIds.has(id) || blockedReason !== undefined || deciding.current) return false
    deciding.current = true
    setPendingDecision(id)
    setDecisionError(undefined)
    void window.perkos.home.decideProposal(id, accept, 'button')
      .then(outcome => { if (outcome) onOpenFirstDeskTask?.(outcome) })
      .catch((error: unknown) => setDecisionError(error instanceof Error ? error.message : String(error)))
      .finally(() => { deciding.current = false; setPendingDecision(undefined) })
    return true
  }
  const retryProject = (id: string, projectId: string): void => {
    if (!activeIds.has(id) || blockedReason !== undefined || deciding.current) return
    deciding.current = true
    setPendingRetry({ id, projectId })
    setDecisionError(undefined)
    void window.perkos.home.retryProject(id, projectId)
      .catch((error: unknown) => setDecisionError(error instanceof Error ? error.message : String(error)))
      .finally(() => { deciding.current = false; setPendingRetry(undefined) })
  }
  const spokenSend = (text: string, id: string): string | undefined => {
    if (!activeIds.has(id) || blockedReason !== undefined || deciding.current) return undefined
    void say(text, id)
    return 'result-' + id
  }
  const lastReply = shown.findLast(message => message.role === 'assistant')
  const reply = visibleCompleted?.role === 'assistant' && (lastReply === undefined ||
    (visibleCompleted.id === undefined || visibleCompleted.id !== lastReply.id) && visibleCompleted.at >= lastReply.at)
    ? visibleCompleted : lastReply
  const lastSaid = shown.findLast(message => message.role === 'user')?.content
  // Next to his face goes a headline, never a page: the whole answer is in the conversation.
  const arrivingText = arriving?.text.trim()
  const headline = sparkyHeadline(arrivingText || reply?.content.trim() || '')
  const headlineAnswer = !arrivingText && headline.line ? reply : undefined
  const openingQuestion = firstDay ? 'Would you like to start your first project?' : 'Would you like to see what needs your attention?'
  const [side, setSide] = useState<'map' | 'notes'>('map')
  const dashboard = useRef<HTMLDivElement>(null)
  // The knowledge side starts folded away, so the talk has the window; the person's choice is kept between visits.
  const [knowledge, setKnowledge] = useState(() => { try { return window.localStorage.getItem(KNOWLEDGE_OPEN) === '1' } catch { return false } })
  const showKnowledge = (open: boolean): void => {
    setKnowledge(open)
    try { window.localStorage.setItem(KNOWLEDGE_OPEN, open ? '1' : '0') } catch { /* The choice then lasts for this visit. */ }
  }
  // Keep the transcript folded until the person says or opens something.
  const [talking, setTalking] = useState(false)
  const hasOpenProposal = activeIds.size > 0
  const projectProposal = proposal !== undefined && proposal.kind !== 'open' ? lastMessage?.content : undefined
  useEffect(() => { if (live !== undefined || hasOpenProposal || projectProposal !== undefined) setTalking(true) }, [live, hasOpenProposal, projectProposal])
  const alone = sparky !== undefined && !talking && live === undefined && waitingForSparky(history).size === 0
  const say = (text: string, proposalId?: string): void | Promise<boolean> => {
    setTalking(true)
    setDecisionError(undefined)
    return proposalId === undefined ? onSend(text) : onSend(text, proposalId)
  }
  // Where a live conversation stands, so his face shows that he listens or speaks.
  const [talkPhase, setTalkPhase] = useState<LivePhase>('off')
  // With more than one business, every item says whose it is.
  const businessOf = (orgId: string | undefined): string | undefined => (orgs.length < 2 || orgId === undefined ? undefined : orgs.find(org => org.id === orgId)?.name)
  const hour = new Date().getHours()
  const greeting = hour < 12 ? 'Good morning' : hour < 19 ? 'Good afternoon' : 'Good evening'
  const chats = (summary?.chats ?? []).flatMap(item => {
    const agent = bots.find(bot => bot.id === item.botId && bot.id !== sparky?.id)
    return agent === undefined ? [] : [{ item, agent }]
  }).slice(0, PICK)
  const latestChat = chats[0]?.item
  const nodes = summary?.graph.nodes ?? []
  const count = (test: (node: GraphNode) => boolean): number => nodes.filter(test).length
  const plural = (value: number, one: string, many = `${one}s`): string => `${value} ${value === 1 ? one : many}`

  const [workload, setWorkload] = useState<HomeWorkload | 'failed'>()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    let active = true
    let pending = false
    const refresh = async (): Promise<void> => {
      const read = window.perkos.home?.workload
      if (pending || read === undefined) return
      pending = true
      setNow(Date.now())
      try {
        const result = await read()
        if (active) setWorkload(result)
      } catch {
        if (active) setWorkload('failed')
      } finally {
        pending = false
      }
    }
    const stopPolling = watchVisiblePolling(() => {
      void refresh()
      const timer = window.setInterval(() => void refresh(), 15_000)
      return () => window.clearInterval(timer)
    })
    return () => { active = false; stopPolling() }
  }, [])
  const idleNotice = workload === 'failed' ? undefined : workload?.idleNotice
  const showDecisions = !firstDay && approvalItems !== undefined && onOpenInbox !== undefined
  const pickUp = (
    <section className="home-pick" aria-label="At a glance">
      <HomeDataPanel now={now} computers={workload === 'failed' ? workload : workload?.computers} projects={known} waiting={summary?.review ?? []} rulesToReview={summary?.rulesToReview} onOpenProject={onOpenProject}
        openTaskGroups={workload === 'failed' ? undefined : workload?.openTaskGroups} graph={summary?.graph}
        approvalCount={approvalCount} approvalStatus={approvalStatus} onOpenInbox={onOpenInbox} showApprovals={!showDecisions}
        onOpenItem={onOpenNeedsYou} onOpenNodes={onOpenNodes} />
      {known.length > 0 && (
        <KnowledgeView scope={{ id: 'global', kind: 'global', label: 'Global' }}
          onOpenProject={onOpenProjectKnowledge} onBrowse={() => {
            setSide('notes')
            showKnowledge(true)
            if (dashboard.current !== null) dashboard.current.scrollTop = 0
          }} />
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
      {summary !== undefined && <SelfRepair />}
    </section>
  )

  // What the person can start from. A proposal belongs to the talk it came from, so it shows only there.
  const offered = alone ? undefined : proposal
  const starts = (
    <div className="home-starts">
      {/* What Sparky proposed: it happens only when the person presses it. */}
      {offered?.kind === 'open' && <button type="button" className="home-start" data-primary="true" data-proposed="true"
        onClick={() => onOpenProject(offered.projectId, offered.orgId)}><ArrowRight aria-hidden="true" />{actionLabel(offered)}</button>}
      {!alone && elsewhere && <span className="home-start-note" role="note">A desk starts in PerkOS Runtime on the computer itself.</span>}
      <button type="button" className="home-start" data-primary={offered === undefined} onClick={chooseDesk ? () => onStartDesk(undefined, {}) : onNewProject}>
        <Plus aria-hidden="true" />{chooseDesk ? 'Choose a Desk' : firstDay ? 'Start a project' : 'Start a new project'}
      </button>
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
      <div className="home-dashboard" ref={dashboard}>
        {showDecisions && <HomeDecisions items={approvalItems} count={approvalCount} status={approvalStatus} onOpen={onOpenInbox} />}
        {idleNotice !== undefined && <p className="builder-idle-notice">{idleNotice}</p>}
        {mergeUpdateNotice}
        {summary?.pausedReviewers?.map(({ agentId, nodeId, agentName, nodeName }) =>
          <p className="notice" role="status" key={nodeId + ':' + agentId}>{agentName} on {nodeName} is paused after three invalid review verdicts.</p>
        )}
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
              ? <KnowledgeView scope={{ id: 'global', kind: 'global', label: 'Global' }} lead={(scopes, scopeChip) => <ProjectScopes scopes={scopes} scopeChip={scopeChip} orgs={orgs} onOpen={onOpenProjectKnowledge} />} onOpenProject={onOpenProjectKnowledge} />
              : (
                <>
                  <header className="home-map-head">
                    <h2>System map</h2>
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
        {/* Knowledge takes the data side's place: one or the other, and Sparky's talk stays beside it. */}
        {!knowledge && pickUp}
      </div>
      <section className="home-sparky" aria-label={`${sparky?.name ?? 'Sparky'} on Home`}>
        <header className="home-sparky-voice">
          {sparky !== undefined && (
            <>
              <div className="home-sparky-face" data-live={live !== undefined} data-talk={talkPhase}>
                <span className="home-sparky-glow" aria-hidden="true" />
                <img src={sparkyHead} alt={sparky.name} draggable={false} />
              </div>
              <div className="home-sparky-wave-slot" aria-hidden="true">
                {talkPhase === 'speaking' && <span className="home-sparky-wave"><i /><i /><i /><i /><i /><i /><i /></span>}
              </div>
            </>
          )}
          <div className="home-sparky-words">
            {sparky !== undefined && <strong>{SPARKY_ADMIN}</strong>}
            <h1>{greeting}, {profile.name}.</h1>
            {sparky !== undefined && <p className="home-sparky-reply">{headline.line || openingQuestion}</p>}
            {sparky !== undefined && headlineAnswer !== undefined && <p className="home-empty">Answered {agoText(headlineAnswer.at, now)}</p>}
            {sparky !== undefined && headlineAnswer !== undefined && cardWasDecided(headlineAnswer) && <p className="home-empty">This card was already decided.</p>}
            {sparky !== undefined && headline.more && alone && <button type="button" className="link-button home-sparky-more" onClick={() => setTalking(true)}>Read the whole answer</button>}
            {lastSaid !== undefined && <p className="home-sparky-heard"><strong>You said</strong> {lastSaid}</p>}
          </div>
        </header>
        {sparky !== undefined && modelProblem !== undefined && <SparkyModelNotice problem={modelProblem} controls={sparkyRecovery} />}
        {sparky === undefined
          ? <p className="home-empty">Sparky waits here for you. Add an agent named Sparky to talk on Home.</p>
          : (
            <Conversation
              key={sparky.id}
              draftKey="home"
              knowledgeChatId={onDevice ? undefined : sparky.id}
              speaker={sparky}
              authorLabel={homeAuthorLabel}
              history={alone ? [] : shown}
              sparkyRecovery={sparkyRecovery}
              live={arriving}
              completed={visibleCompleted}
              notice={alone ? undefined : decisionError ?? notice}
              placeholder={`Ask ${SPARKY_ADMIN} anything, about any project or none`}
              startAtTop
              empty={null}
              liveTalk={!onDevice}
              multilineComposer
              showVoiceLabels
              onTalk={setTalkPhase}
              foot={<ModelSwitch bot={sparky} runtimes={runtimes} disabled={live !== undefined} {...(onModel === undefined ? {} : { onChange: onModel })} />}
              card={message => {
                const id = message.id
                if (offered !== undefined && offered.kind !== 'open' && message === shown.at(-1)) {
                  const key = id ?? `${message.at}:${lastMessage?.content}`
                  return <CreateProjectProposal key={key} action={offered} at={message.at} intro={message.content} bots={bots} runtimes={runtimes}
                    confirmed={confirmedProjects?.has(key) === true} onConfirmed={() => confirmedProjects?.add(key)}
                    org={orgs.find(org => org.id === (activeOrgId ?? (orgs.length === 1 ? orgs[0]?.id : undefined)))}
                    onOpenProject={onOpenProject} onStartDesk={onStartDesk} />
                }
                if (message.card?.kind !== 'proposal') return undefined
                const reason = unavailableReason(message)
                return <ProposalCard proposal={reason === undefined ? message.card : { ...message.card, unavailableReason: reason }}
                  at={message.at} active={id !== undefined && activeIds.has(id)}
                  blockedReason={blockedReason} onDecision={accept => { if (id !== undefined) decide(id, accept) }}
                  retryingProject={pendingRetry?.id === id ? pendingRetry?.projectId : undefined}
                  onRetryProject={id === undefined ? undefined : projectId => retryProject(id, projectId)} />
              }}
              onSend={say}
              {...(onDevice ? {} : { onSpokenSend: spokenSend })}
              onStop={() => void window.perkos.chats.stop(sparky.id)}
              above={<>{updateNotice}{!alone && starts}</>}
            />
          )}
        {/* The talk is out of sight while he is alone, so what went wrong in it is said here. */}
        {alone && notice !== undefined && <div className="notice error" role="alert">{notice}</div>}
        {alone && starts}
      </section>

    </main>
  )
}

/** Resolve the seat assignments proposed on Home. */
function proposedSeats(desk: Desk, bots: readonly Bot[], orgId: string, state: WizardState, written: ProjectSeed['seats'] = {}): {
  seats: WizardState['seats']
  problems: string[]
} {
  const seats = state.seats
  const assignments = new Map<string, string[]>()
  const problems: string[] = []
  for (const [label, agent] of Object.entries(written)) {
    const wanted = label.trim().toLowerCase()
    const matches = desk.seats.filter(seat => seat.id.toLowerCase() === wanted || seat.name.toLowerCase() === wanted)
    if (matches.length !== 1) {
      problems.push('Choose the actual Desk seats in the wizard.')
      continue
    }
    const id = matches[0]!.id
    assignments.set(id, [...(assignments.get(id) ?? []), agent.trim()])
  }
  for (const seat of desk.seats) {
    const choices = assignments.get(seat.id) ?? []
    if (choices.length !== 1) {
      problems.push(choices.length === 0 ? `Choose an agent for ${seat.name}.` : `Choose one agent for ${seat.name}.`)
      continue
    }
    const agent = choices[0]!
    const matches = seatCandidates(seat, bots, orgId, state)
      .filter(bot => bot.id === agent || bot.name.toLowerCase() === agent.toLowerCase())
    if (matches.length === 1) seats[seat.id] = { kind: 'agent', agentId: matches[0]!.id }
    else problems.push(`“${agent}” could not be matched to an available agent for ${seat.name}.`)
  }
  return { seats, problems }
}

function CreateProjectProposal({ action, at, intro, bots, runtimes, org, confirmed, onConfirmed, onOpenProject, onStartDesk }: {
  action: Exclude<SparkyAction, { kind: 'open' }>
  at: number
  intro: string
  bots: Bot[]
  runtimes: RuntimeStatus[]
  org: Org | undefined
  confirmed: boolean
  onConfirmed: () => void
  onOpenProject: (projectId: string, orgId: string) => void
  onStartDesk: (deskId: string | undefined, seed: Omit<ProjectSeed, 'seats'>) => void
}) {
  const { deskId, deskName } = action
  const setupOnly = action.kind === 'start'
  const seed: ProjectSeed = action.kind === 'create' ? action.seed : {
    ...(action.name === undefined ? {} : { name: action.name }),
    ...(action.goal === undefined ? {} : { goal: action.goal }),
    ...(action.folder === undefined ? {} : { folder: action.folder }),
  }
  const [lookup, setLookup] = useState<{ desk?: Desk; look?: DeskLook; problems: string[] }>()
  const [busy, setBusy] = useState(false)
  const [created, setCreated] = useState(confirmed)
  const [failure, setFailure] = useState<string>()
  const creating = useRef(false)
  const folderToCheck = setupOnly ? undefined : seed.folder
  useEffect(() => {
    let current = true
    void Promise.allSettled([
      deskId === undefined ? undefined : window.perkos.desks.get(deskId),
      folderToCheck === undefined ? undefined : window.perkos.desks.look(folderToCheck),
    ]).then(([desk, look]) => {
      if (!current) return
      const problems: string[] = []
      if (desk.status === 'rejected') problems.push(`Could not load the desk. ${String(desk.reason)}`)
      if (look.status === 'rejected') problems.push(`Could not find the folder. ${String(look.reason)}`)
      setLookup({
        problems,
        ...(desk.status === 'fulfilled' && desk.value !== undefined ? { desk: desk.value } : {}),
        ...(look.status === 'fulfilled' && look.value !== undefined ? { look: look.value } : {}),
      })
    })
    return () => { current = false }
  }, [deskId, folderToCheck])
  const { desk, look } = lookup ?? {}
  const problems = [...(lookup?.problems ?? ['Checking the desk and folder…'])]
  if (deskId === undefined) problems.push(deskName === '' ? 'Choose a desk.' : `Could not find the desk “${deskName}”.`)
  if (seed.name === undefined) problems.push('Enter the project name.')
  if (seed.goal === undefined) problems.push('Enter the project goal.')
  if (seed.folder === undefined) problems.push('Enter an absolute folder path.')
  if (org === undefined) problems.push('Choose a business.')
  if (action.kind === 'create' && action.seatProblem !== undefined) problems.push(action.seatProblem)
  const state = desk === undefined ? undefined : startState(desk, bots, runtimes, org?.id ?? '', seed)
  if (!setupOnly && state !== undefined) state.seats = {}
  const assignments = desk === undefined || org === undefined || state === undefined || setupOnly
    ? undefined
    : proposedSeats(desk, bots, org.id, state, seed.seats)
  if (!setupOnly && desk !== undefined && state !== undefined) {
    state.power.review = reviewerSeated(desk, state) ? 'reviewer' : 'person'
  }
  problems.push(...(assignments?.problems ?? []))
  let answers: DeskAnswers | undefined
  if (desk !== undefined) {
    const targets = desk.steps.flatMap(step => step.questions.flatMap(question => 'fills' in question ? [question.fills] : []))
    if (!targets.includes('project.name') || !targets.includes('project.goal') || !targets.includes('project.folder')) {
      problems.push('Open this desk in the wizard to review which project details it accepts.')
    }
    if (!setupOnly && look !== undefined && state !== undefined && problems.length === 0) {
      const checked = withLook(desk, state, look, true)
      try {
        const given = answersOf(desk, checked, true)
        checkAnswers(desk, given)
        answers = given
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error))
      }
    }
  }
  const rows = [
    { label: `Desk: ${desk?.name ?? (deskName || 'Missing')}`, details: [] },
    { label: `Business: ${org?.name ?? (setupOnly ? 'Choose in setup' : 'Missing')}`, details: [] },
    ...(setupOnly && seed.name === undefined ? [] : [{ label: `Project: ${seed.name ?? 'Missing'}`, details: [] }]),
    ...(setupOnly && seed.goal === undefined ? [] : [{ label: `Goal: ${seed.goal ?? 'Missing'}`, details: [] }]),
    { label: `Folder: ${look?.folder ?? 'Choose in setup'}`, details: [] },
    ...(look === undefined ? [] : [{ label: `Repository: ${look.github ?? (look.repo ? 'Local Git repository' : 'No Git repository')}`, details: [] }]),
    ...(desk?.seats ?? []).map(seat => {
      const choice = assignments?.seats[seat.id]
      const agent = choice?.kind === 'agent' ? bots.find(bot => bot.id === choice.agentId)?.name : undefined
      return { label: `${seat.name} · ${seat.role}${agent === undefined ? '' : ': ' + agent}`, details: [] }
    }),
    ...(desk === undefined || state === undefined ? [] : [
      { label: `${POWER_WORDS['project.access'].label}: ${ACCESS_LABEL[state.power.access]}`, details: [] },
      { label: `${POWER_WORDS['project.review'].label}: ${desk.columns !== undefined ? 'Assigned reviewer required'
        : desk.id === SUPPORT_TRIAGE_DESK_ID || state.power.review === 'person' ? 'You' : 'Reviewer agent'}`, details: [] },
      { label: `Board: ${desk.id === SUPPORT_TRIAGE_DESK_ID || state.power.autoRun === false
        ? 'Start tasks manually' : 'Start automatically when a builder is eligible'}`, details: [] },
      ...(firstTaskSeat(desk) === undefined ? [] : [{ label: 'Optional first task: waits for you to start it.', details: [] }]),
    ]),
  ]
  const decide = (create: boolean): void => {
    if (creating.current || created) return
    if (!create) {
      const { seats: _seats, ...wizardSeed } = seed
      return onStartDesk(deskId, wizardSeed)
    }
    if (setupOnly || desk === undefined || answers === undefined || org === undefined || failure !== undefined) return
    creating.current = true
    setBusy(true)
    void window.perkos.desks.create({ deskId: desk.id, version: desk.version, orgId: org.id, answers })
      .then(({ project }) => {
        onConfirmed()
        setCreated(true)
        onOpenProject(project.id, project.orgId)
      }, (error: unknown) => {
        creating.current = false
        setFailure(error instanceof Error ? error.message : String(error))
      })
      .finally(() => setBusy(false))
  }
  const blocked = setupOnly ? lookup?.problems[0] ?? (desk === undefined ? 'Checking the Desk…' : 'Review the setup in the wizard.')
    : problems.length > 0 ? problems.join(' ') : undefined
  return <ProposalCard proposal={{ kind: 'proposal', intro: created ? 'Project created.' : desk?.description ?? intro, rows, available: !created }} at={at}
    active={!created} blockedReason={failure ?? blocked} onDecision={decide} project busy={busy} />
}

/** Each project's knowledge on Home: how many notes, in which categories, one click from opening it. */
function ProjectScopes({ scopes, scopeChip, orgs, onOpen }: {
  scopes: KnowledgeScope[]
  scopeChip: (scope: KnowledgeScope) => ReactNode
  orgs: Org[]
  onOpen: (projectId: string, orgId: string) => void
}) {
  const projects = scopes.filter(scope => scope.kind === 'project')
  if (projects.length === 0) return null
  return (
    <section className="kn-scopes" aria-label="Each project's knowledge">
      <h3>In your projects</h3>
      <ul>
        {projects.map(scope => (
          <li className="kn-privacy-row" key={scope.id}>
            <button type="button" className="kn-scope-row" onClick={() => scope.projectId !== undefined && scope.orgId !== undefined && onOpen(scope.projectId, scope.orgId)}>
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
            {scopeChip(scope)}
          </li>
        ))}
      </ul>
    </section>
  )
}
