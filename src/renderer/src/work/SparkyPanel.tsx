/**
 * Sparky beside a project's board: a living presence at the top (a glowing orb that breathes while Sparky listens
 * and pulses while it thinks or acts, what it does now, what it runs on, its latest words) and, under it, the
 * person's own chat with Sparky about the project, where where-things-stand shows as cards with buttons.
 */
import { createContext, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { PanelRightClose, Radar } from 'lucide-react'
import { isTaskStopProposal, sparkyChatId } from '../../../shared/chats'
import type { Bot, ChatMessage, CoordinationMessage, CoreEvent, MergeStall, Project, RuntimeStatus, Task } from '../../../shared/contract'
import { deskSparky, SPARKY_GREETING, type SparkyGroup } from '../../../shared/desks'
import { readRuntimeIdentity } from '../../../shared/model'
import { needsYou } from '../../../shared/needs-you'
import type { SparkyProblem } from '../../../shared/sparky-recovery'
import { SparkyModelNotice, type SparkyRecoveryControls } from '../chat/SparkyRecovery'
import { splitProposal } from '../../../shared/sparky-proposal-text'
import { isSparkyAnswer, type NewsItem, runningTasks, type SparkyStatus } from '../../../shared/sparky-status'
import { splitWorkload } from '../../../shared/sparky-workload'
import { taskLabel } from '../../../shared/tasks'
import { ThemeSparkyAvatar, useActiveTemplate } from '../ThemeBranding'
import { useOnDevice } from '../remote/device'
import { Conversation, type LiveTurn } from '../chat/Conversation'
import { ProposalCard } from '../chat/ProposalCard'
import { type Asked, atTheWindow, DecisionDialog, runDecision, sparkyCard, StatusCard } from './SparkyCards'
import { SparkyWorkloadCard } from './SparkyWorkloadCard'
import { useSparkyThread } from './useSparkyDesk'

/** What Sparky does now, as the chip under the orb says it. */
export type SparkyPhase = 'listening' | 'thinking' | 'acting' | 'speaking'
const PHASE_LABEL: Readonly<Record<SparkyPhase, string>> = { listening: 'Listening', thinking: 'Thinking', acting: 'Acting', speaking: 'Speaking' }

/** How long Sparky's latest words may be under the orb. */
const CAPTION = 160
const PROPOSAL_READ_GAP_MS = 10_000

interface ProposalRead {
  startedAt: number
  pending?: Promise<void> | undefined
}

// The history request can outlive the panel, which is unmounted when the person switches chats.
const proposalReads = new WeakMap<typeof window.perkos, Map<string, ProposalRead>>()

function proposalReadFor(projectId: string): ProposalRead {
  let reads = proposalReads.get(window.perkos)
  if (reads === undefined) {
    reads = new Map()
    proposalReads.set(window.perkos, reads)
  }
  let read = reads.get(projectId)
  if (read === undefined) {
    read = { startedAt: -Infinity }
    reads.set(projectId, read)
  }
  return read
}

const StatusTasks = createContext<readonly Task[]>([])

function LiveStatusCard({ status, groups, onAsk, onOpenReview }: {
  status: SparkyStatus; groups: SparkyGroup[]; onAsk: (asked: Asked) => void; onOpenReview?: (task: Task) => void
}) {
  const tasks = useContext(StatusTasks)
  return <StatusCard status={status} tasks={tasks} groups={groups} onAsk={onAsk} onOpenReview={onOpenReview} />
}

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value)).replace(/^Error: /, '')
const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`

/**
 * Sparky's head sits inside a slow ring of marks and a ring that fills while a job runs. The glow breathes
 * while Sparky listens, pulses faster while it thinks or acts, and brightens while it speaks.
 * News triggers a ripple. With reduced motion the glow stays still.
 * @param progress - how far a job is, from 0 to 1; undefined when none runs, and an open arc for one of no known length.
 */
export function SparkyOrb({ phase, progress, ripple, size = 80 }: { phase: SparkyPhase; progress?: number | 'open'; ripple: number; size?: number }) {
  const template = useActiveTemplate()
  const circumference = 2 * Math.PI * 46
  const filled = progress === undefined ? 0 : progress === 'open' ? 0.28 : Math.max(0.02, Math.min(1, progress))
  return (
    <div className="sparky-orb" data-phase={phase} data-job={progress === undefined ? undefined : progress === 'open' ? 'open' : 'known'} style={{ '--orb-size': `${size}px` } as React.CSSProperties} aria-hidden="true">
      <span className="sparky-orb-halo" />
      <span className="sparky-orb-ring-layer sparky-orb-marks-layer">
        <svg className="sparky-orb-rings" viewBox="0 0 100 100">
          <circle className="sparky-orb-marks" cx="50" cy="50" r="46" pathLength="120" />
        </svg>
      </span>
      <svg className="sparky-orb-rings" viewBox="0 0 100 100">
        <circle className="sparky-orb-track" cx="50" cy="50" r="46" />
      </svg>
      {progress !== undefined && (
        <span className="sparky-orb-ring-layer sparky-orb-job-layer">
          <svg className="sparky-orb-rings" viewBox="0 0 100 100">
            <circle className="sparky-orb-job" cx="50" cy="50" r="46" strokeDasharray={`${circumference * filled} ${circumference}`} />
          </svg>
        </span>
      )}
      <ThemeSparkyAvatar className="sparky-orb-head" image={template?.sparky} />
      {ripple > 0 && <span key={ripple} className="sparky-orb-ripple" />}
    </div>
  )
}

/** What Sparky is doing right now, in a few words. */
function activityLine(live: LiveTurn | undefined, acting: string | undefined, news: NewsItem | undefined): string {
  if (acting !== undefined) return acting
  if (live !== undefined) {
    const tool = live.tools?.findLast(each => each.state === 'running')
    if (tool !== undefined) return `${tool.title || tool.name}…`
    if (live.status !== undefined && live.status !== '') return live.status
    return live.text === '' ? 'Reading the board…' : 'Answering…'
  }
  if (news !== undefined) return news.what === 'sparky' ? news.line : `${taskLabel(news)}: ${news.line}`
  return 'Watching the board'
}

export function SparkyPanel({ project, sparky, runtime, modelProblem, sparkyRecovery, updateNotice, tasks, mergeStall, computers, live, completed, notice, onNotice, onRead, onCollapse, onOpenReview }: {
  project: Project
  sparky: Bot | undefined
  /** What Sparky's turns run on, on this computer. */
  runtime: RuntimeStatus | undefined
  modelProblem?: SparkyProblem | undefined
  sparkyRecovery?: SparkyRecoveryControls | undefined
  updateNotice?: ReactNode
  mergeStall?: MergeStall | undefined
  tasks: Task[]
  /** The computers that work on the project, online now: this one and the linked ones. */
  computers: number
  live: LiveTurn | undefined
  completed?: ChatMessage | undefined
  notice: string | undefined
  onNotice: (text: string | undefined) => void
  /** The person saw the latest messages. */
  onRead: () => void
  onCollapse?: () => void
  onOpenReview?: (task: Task) => void
}) {
  const onDevice = useOnDevice()
  const [history, setHistory] = useSparkyThread(project.id)
  const [messages, setMessages] = useState<CoordinationMessage[]>([])
  const [desk, setDesk] = useState<{ greeting: string; groups: SparkyGroup[] }>(() => deskSparky(undefined))
  const [asked, setAsked] = useState<Asked | undefined>()
  const [job, setJob] = useState<{ line: string; progress: number } | undefined>()
  const [ripple, setRipple] = useState(0)
  const submitting = useRef<string | undefined>(undefined)
  const noticeRef = useRef(onNotice)
  useLayoutEffect(() => { noticeRef.current = onNotice }, [onNotice])
  const activeProposals = useMemo(() => {
    const ids = new Set<string>()
    if (!atTheWindow()) return ids
    const latest = history.findLast(message => message.role === 'assistant'
      && isSparkyAnswer(message.card) && !isTaskStopProposal(message.id?.replace(/^result-/, '')))
    const resolved = new Set(history.map(message => message.id))
    for (const { id, card } of history) {
      if (id !== undefined && card?.kind === 'proposal' && card.available && !resolved.has('result-' + id)
        && id === latest?.id) ids.add(id)
    }
    return ids
  }, [history])
  const pinned = history.findLast(({ id }) => id !== undefined && activeProposals.has(id))
  const pinnedId = pinned?.id
  const transcript = useMemo(() => {
    const messages = history.filter(message => !isTaskStopProposal(message.id)
      && !(isTaskStopProposal(message.sparkyProposalResult?.proposalId) && message.content === 'Cancelled'))
    if (mergeStall !== undefined) {
      messages.push({ id: 'merge-stall', role: 'assistant', content: mergeStall.text, at: mergeStall.at })
      messages.sort((a, b) => a.at - b.at)
    }
    return messages
  }, [history, mergeStall])
  const requestProposalRead = useRef<(() => void) | undefined>(undefined)
  useEffect(() => {
    if (pinnedId === undefined) return
    const read = proposalReadFor(project.id)
    let current = true
    let queued = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = (): void => {
      if (!current || !queued) return
      if (read.pending !== undefined) {
        void read.pending.then(check)
        return
      }
      const now = performance.now()
      const delay = read.startedAt + PROPOSAL_READ_GAP_MS - now
      if (delay > 0) {
        timer = setTimeout(check, delay)
        return
      }
      queued = false
      read.startedAt = now
      read.pending = window.perkos.projects.sparky.history(project.id).then(messages => {
        if (!current) return
        const proposal = messages.find(message => message.id === pinnedId)?.card
        if (proposal?.kind === 'proposal' && !proposal.available) {
          queued = false
          setHistory(history => history.map(message => message.id === pinnedId && message.card?.kind === 'proposal' && message.card.available
            ? { ...message, card: { ...message.card, available: false } } : message))
        }
      }, () => undefined).finally(() => { read.pending = undefined })
    }
    requestProposalRead.current = () => {
      if (queued) return
      queued = true
      check()
    }
    return () => {
      current = false
      clearTimeout(timer)
      requestProposalRead.current = undefined
    }
  }, [pinnedId, project.id, setHistory])
  // History already checks availability on load. Recheck when the board changes under a pinned proposal.
  useEffect(() => { requestProposalRead.current?.() }, [tasks])
  const blockedReason = activeProposals.size === 0 ? undefined
    : job?.line ?? (live === undefined ? undefined : 'Wait for Sparky to finish answering.')
  useEffect(() => {
    window.perkos.coordination.get(project.id).then(result => setMessages(result.messages), () => undefined)
    return window.perkos.onEvent((event: CoreEvent) => {
      if (event.type === 'coordination' && event.projectId === project.id) setMessages(event.messages)
    })
  }, [project.id])
  // The desk the project came from says how Sparky greets and which decisions its work has; one made by hand has the defaults.
  const { id: deskId, version: deskVersion, descriptor } = project.desk ?? {}
  useEffect(() => {
    setDesk(deskSparky(descriptor))
    if (deskId === undefined || descriptor !== undefined) return
    let alive = true
    window.perkos.desks.get(deskId, deskVersion).then(found => {
      if (alive && found.version === deskVersion) setDesk(deskSparky(found))
    }, () => undefined)
    return () => { alive = false }
  }, [deskId, deskVersion, descriptor])

  // Read while it shows: the count in the sidebar stays at what arrived while the person looked elsewhere.
  const latest = transcript.at(-1)?.at ?? 0
  const readRef = useRef(onRead)
  readRef.current = onRead
  useEffect(() => {
    if (document.visibilityState === 'visible') readRef.current()
    const seen = (): void => { if (document.visibilityState === 'visible') readRef.current() }
    document.addEventListener('visibilitychange', seen)
    return () => document.removeEventListener('visibilitychange', seen)
  }, [latest])

  // News that arrives while the chat shows makes the orb ripple once.
  const { newsCount, news, lastAnswer } = useMemo(() => {
    const items = history.filter(message => message.card?.kind === 'news')
    const last = items.at(-1)?.card
    return {
      newsCount: items.length,
      news: last?.kind === 'news' ? last.items.at(-1) : undefined,
      lastAnswer: history.findLast(message => message.role === 'assistant' && (message.card === undefined || message.card.kind === 'workload') && message.content !== '')?.content,
    }
  }, [history])
  const decide = useCallback((id: string, accept: boolean): boolean => {
    if (blockedReason !== undefined || !activeProposals.has(id) || submitting.current !== undefined) return false
    const reportNotice = noticeRef.current
    submitting.current = id
    reportNotice(undefined)
    setJob({ line: accept ? 'Carrying out your request…' : 'Canceling the proposal…', progress: 0 })
    void window.perkos.projects.sparky.decideProposal(project.id, id, accept, 'button')
      .catch((error: unknown) => reportNotice(reason(error)))
      .finally(() => {
        setHistory(current => current.map(message => message.id === id && message.card?.kind === 'proposal'
          ? { ...message, card: { ...message.card, available: false } } : message))
        submitting.current = undefined
        setJob(undefined)
      })
    return true
  }, [project.id, blockedReason, activeProposals, setHistory])
  const drawCard = useCallback((message: ChatMessage) => {
    if (message.card?.kind === 'workload') return <SparkyWorkloadCard projectId={project.id} initialCharts={message.card.charts} summary={message.content} />
    if (message.card?.kind === 'status') return <LiveStatusCard status={message.card.status} groups={desk.groups} onAsk={setAsked} onOpenReview={onOpenReview} />
    if (message.card?.kind !== 'proposal') return sparkyCard(message, { tasks: [], onAsk: setAsked })
    const id = message.id
    return <ProposalCard proposal={message.card} at={message.at} active={id !== undefined && activeProposals.has(id)}
      blockedReason={blockedReason} onDecision={accept => { if (id !== undefined) decide(id, accept) }} />
  }, [project.id, desk.groups, activeProposals, blockedReason, decide, onOpenReview])
  const pinnedCard = useMemo(() => pinnedId !== undefined && pinned?.card?.kind === 'proposal'
    ? <ProposalCard key={pinnedId} pinned proposal={pinned.card} at={pinned.at} active
      blockedReason={blockedReason} onDecision={accept => { decide(pinnedId, accept) }} />
    : null, [pinned, pinnedId, blockedReason, decide])
  const firstNews = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (firstNews.current === undefined) { firstNews.current = newsCount; return }
    if (newsCount > firstNews.current) setRipple(value => value + 1)
    firstNews.current = newsCount
  }, [newsCount])
  useEffect(() => { firstNews.current = undefined }, [project.id])

  // Counted from the board alone, by the status card's own rule, so a streamed word of any chat does not count it again.
  const running = useMemo(() => runningTasks(project, tasks).length, [project, tasks])
  // The board's own rule for what waits on the person, so both say the same number.
  const needs = useMemo(() => needsYou(project, tasks, messages).length, [project, tasks, messages]) + Number(mergeStall !== undefined)
  const line = [`Watching ${plural(computers, 'computer', 'computers')}`, `${plural(running, 'task', 'tasks')} running`, needs === 0 ? 'nothing needs you' : `${needs} ${needs === 1 ? 'needs' : 'need'} you`].join(' · ')

  const phase: SparkyPhase = job !== undefined ? 'acting'
    : live === undefined ? 'listening'
    : live.tools?.some(each => each.state === 'running') === true ? 'acting'
    : live.text === '' ? 'thinking' : 'speaking'
  const activity = activityLine(live, job?.line, news)
  const visibleLive = useMemo(() => live === undefined ? undefined : { ...live, text: splitWorkload(splitProposal(live.text).text).text }, [live])
  const said = visibleLive !== undefined && visibleLive.text !== '' ? visibleLive.text : lastAnswer
  const caption = said === undefined ? undefined : said.replace(/\s+/g, ' ').trim().slice(0, CAPTION) + (said.length > CAPTION ? '…' : '')
  // The model it last answered with, else the one it is set to, else what its runtime uses by default.
  const model = (sparky === undefined ? undefined : readRuntimeIdentity(sparky.observedRuntime)?.model) || sparky?.model || runtime?.defaultModel || ''
  const thinksWith = runtime === undefined ? 'No model yet' : `${runtime.label}${model === '' ? '' : ` · ${model}`}`

  const send = (text: string, proposalId?: string): Promise<boolean> => {
    onNotice(undefined)
    const call = proposalId === undefined ? window.perkos.projects.sparky.send(project.id, text)
      : window.perkos.projects.sparky.send(project.id, text, proposalId)
    return call.then(() => true, (error: unknown) => { onNotice(reason(error)); return false })
  }
  const spokenSend = (text: string, answerId: string): string | undefined => {
    if (!activeProposals.has(answerId) || blockedReason !== undefined || submitting.current !== undefined) return undefined
    void send(text, answerId)
    return 'result-' + answerId
  }
  const status = (): void => {
    onNotice(undefined)
    window.perkos.projects.sparky.status(project.id).catch((error: unknown) => onNotice(reason(error)))
  }
  const confirm = (taskIds: string[], note: string): void => {
    const pressed = asked
    setAsked(undefined)
    if (pressed === undefined) return
    const first = pressed.targets.find(target => taskIds.includes(target.task.id))?.task
    setJob({ line: `${pressed.action === 'approve' ? 'Approving' : pressed.action === 'send-back' ? 'Sending back' : pressed.action === 'start' ? 'Starting' : pressed.action === 'drop-wait' ? 'Dropping the wait of' : 'Asking another review of'} ${first === undefined ? 'the tasks' : taskLabel(first)}${taskIds.length > 1 ? ` and ${taskIds.length - 1} more` : ''}…`, progress: 0 })
    void runDecision(project.id, pressed, taskIds, note, (done, total) => setJob(current => (current === undefined ? current : { ...current, progress: done / total })))
      .catch((error: unknown) => onNotice(reason(error)))
      .finally(() => setJob(undefined))
  }

  const greeting = desk.greeting === '' ? SPARKY_GREETING : desk.greeting
  const name = sparky?.name ?? 'Sparky'
  return (
    <section className="sparky-panel" data-phase={phase} aria-label={`${name}, about ${project.name}`}>
      <header className="sparky-presence">
        <div className="sparky-presence-tools">
          {history.length > 0 && <button type="button" className="ghost" onClick={() => void window.perkos.projects.sparky.clear(project.id).then(() => setHistory([]), (error: unknown) => onNotice(reason(error)))}>Clear</button>}
          {onCollapse !== undefined && <button type="button" className="ghost sparky-collapse" aria-label={`Hide ${name}`} title={`Hide ${name}`} onClick={onCollapse}><PanelRightClose aria-hidden="true" /></button>}
        </div>
        <SparkyOrb phase={phase} progress={job !== undefined ? job.progress : live !== undefined ? 'open' : undefined} ripple={ripple} />
        <h2 className="sparky-presence-name">{name}</h2>
        <p className="sparky-presence-line">{line}</p>
        <div className="sparky-chips">
          <span className="sparky-chip" data-phase={phase} role="status">{PHASE_LABEL[phase]}</span>
          <span className="sparky-chip sparky-chip-model" title="What Sparky thinks with on this computer">{thinksWith}</span>
        </div>
        <p className="sparky-activity" title={activity}><Radar aria-hidden="true" /><span>{activity}</span></p>
        {caption !== undefined && <p className="sparky-caption">{caption}</p>}
      </header>
      {modelProblem !== undefined && <SparkyModelNotice problem={modelProblem} controls={sparkyRecovery} />}
      {sparky !== undefined && updateNotice}
      <div className="room-conversation sparky-conversation">
        {sparky === undefined
          ? <div className="transcript"><div className="empty"><h2>Sparky is not here</h2><p>Add an agent named Sparky to talk with him about this project.</p></div></div>
          : <StatusTasks.Provider value={tasks}>
            <Conversation
              key={project.id}
              compact
              messageBubbles
              multilineComposer
              searchable
              draftKey={'project:' + project.id}
              knowledgeChatId={onDevice ? undefined : sparkyChatId(project.id)}
              speaker={sparky}
              history={transcript}
              sparkyRecovery={sparkyRecovery}
              live={visibleLive}
              completed={completed}
              liveTalk
              notice={notice}
              placeholder={`Ask ${name} about ${project.name}`}
              card={drawCard}
              above={<>
                <div className="sparky-starters">
                  <button type="button" className="room-starter sparky-status-button" onClick={status}>Status</button>
                  {transcript.length === 0 && ['What needs me?', 'What merged today?'].map(text => <button key={text} type="button" className="room-starter" disabled={live !== undefined} onClick={() => send(text)}>{text}</button>)}
                </div>
                {pinnedCard}
              </>}
              empty={<div className="empty sparky-empty"><p>{greeting}</p></div>}
              onSend={send}
              onSpokenSend={spokenSend}
              onStop={() => void window.perkos.projects.sparky.stop(project.id)}
            />
          </StatusTasks.Provider>}
      </div>
      {asked !== undefined && <DecisionDialog asked={asked} onCancel={() => setAsked(undefined)} onConfirm={confirm} />}
    </section>
  )
}
