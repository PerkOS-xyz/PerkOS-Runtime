/**
 * Sparky beside a project's board: a living presence at the top (a glowing orb that breathes while Sparky listens
 * and pulses while it thinks or acts, what it does now, what it runs on, its latest words) and, under it, the
 * person's own chat with Sparky about the project, where where-things-stand shows as cards with buttons.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { PanelRightClose, Radar } from 'lucide-react'
import type { Bot, CoordinationMessage, CoreEvent, Project, RuntimeStatus, Task } from '../../../shared/contract'
import { deskSparky, SPARKY_GREETING, type SparkyGroup } from '../../../shared/desks'
import { readRuntimeIdentity } from '../../../shared/model'
import { needsYou } from '../../../shared/needs-you'
import { type NewsItem, sparkyStatus } from '../../../shared/sparky-status'
import { taskLabel } from '../../../shared/tasks'
import type { RunAssignment } from '../../../shared/work-assignments'
import { Conversation, type LiveTurn } from '../chat/Conversation'
import { type Asked, DecisionDialog, runDecision, sparkyCard } from './SparkyCards'
import { useSparkyThread } from './useSparkyDesk'

/** What Sparky does now, as the chip under the orb says it. */
export type SparkyPhase = 'listening' | 'thinking' | 'acting' | 'speaking'
const PHASE_LABEL: Readonly<Record<SparkyPhase, string>> = { listening: 'Listening', thinking: 'Thinking', acting: 'Acting', speaking: 'Speaking' }

/** How long Sparky's latest words may be under the orb. */
const CAPTION = 160

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value)).replace(/^Error: /, '')
const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`

/**
 * The orb: an ember core drawn with CSS, a slow ring of marks, and a ring that fills while a job runs. It breathes
 * while Sparky listens, pulses faster while it thinks or acts, and ripples once when news arrives. With reduced
 * motion it is a still glow.
 * @param progress - how far a job is, from 0 to 1; undefined when none runs, and an open arc for one of no known length.
 */
export function SparkyOrb({ phase, progress, ripple, size = 80 }: { phase: SparkyPhase; progress?: number | 'open'; ripple: number; size?: number }) {
  const circumference = 2 * Math.PI * 46
  const filled = progress === undefined ? 0 : progress === 'open' ? 0.28 : Math.max(0.02, Math.min(1, progress))
  return (
    <div className="sparky-orb" data-phase={phase} data-job={progress === undefined ? undefined : progress === 'open' ? 'open' : 'known'} style={{ '--orb-size': `${size}px` } as React.CSSProperties} aria-hidden="true">
      <span className="sparky-orb-halo" />
      <svg className="sparky-orb-rings" viewBox="0 0 100 100">
        <circle className="sparky-orb-marks" cx="50" cy="50" r="46" pathLength="120" />
        <circle className="sparky-orb-track" cx="50" cy="50" r="46" />
        {progress !== undefined && <circle className="sparky-orb-job" cx="50" cy="50" r="46" strokeDasharray={`${circumference * filled} ${circumference}`} />}
      </svg>
      <span className="sparky-orb-core"><span className="sparky-orb-swirl" /><span className="sparky-orb-iris" /></span>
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

export function SparkyPanel({ project, sparky, runtime, tasks, work, computers, live, notice, onNotice, onRead, onCollapse }: {
  project: Project
  sparky: Bot | undefined
  /** What Sparky's turns run on, on this computer. */
  runtime: RuntimeStatus | undefined
  tasks: Task[]
  /** Who runs what now: the panel counts the runs, it does not follow what each one does. */
  work: RunAssignment[]
  /** The computers that work on the project, online now: this one and the linked ones. */
  computers: number
  live: LiveTurn | undefined
  notice: string | undefined
  onNotice: (text: string | undefined) => void
  /** The person saw the latest messages. */
  onRead: () => void
  onCollapse?: () => void
}) {
  const [history, setHistory] = useSparkyThread(project.id)
  const [messages, setMessages] = useState<CoordinationMessage[]>([])
  const [desk, setDesk] = useState<{ greeting: string; groups: SparkyGroup[] }>(() => deskSparky(undefined))
  const [asked, setAsked] = useState<Asked | undefined>()
  const [job, setJob] = useState<{ line: string; progress: number } | undefined>()
  const [ripple, setRipple] = useState(0)
  useEffect(() => {
    window.perkos.coordination.get(project.id).then(result => setMessages(result.messages), () => undefined)
    return window.perkos.onEvent((event: CoreEvent) => {
      if (event.type === 'coordination' && event.projectId === project.id) setMessages(event.messages)
    })
  }, [project.id])
  // The desk the project came from says how Sparky greets and which decisions its work has; one made by hand has the defaults.
  const deskId = project.desk?.id
  useEffect(() => {
    setDesk(deskSparky(undefined))
    if (deskId === undefined) return
    let alive = true
    window.perkos.desks.get(deskId).then(found => { if (alive) setDesk(deskSparky(found)) }, () => undefined)
    return () => { alive = false }
  }, [deskId])

  // Read while it shows: the count in the sidebar stays at what arrived while the person looked elsewhere.
  const latest = history.at(-1)?.at ?? 0
  const readRef = useRef(onRead)
  readRef.current = onRead
  useEffect(() => {
    if (document.visibilityState === 'visible') readRef.current()
    const seen = (): void => { if (document.visibilityState === 'visible') readRef.current() }
    document.addEventListener('visibilitychange', seen)
    return () => document.removeEventListener('visibilitychange', seen)
  }, [latest])

  // News that arrives while the chat shows makes the orb ripple once.
  const newsCount = history.filter(message => message.card?.kind === 'news').length
  const firstNews = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (firstNews.current === undefined) { firstNews.current = newsCount; return }
    if (newsCount > firstNews.current) setRipple(value => value + 1)
    firstNews.current = newsCount
  }, [newsCount])
  useEffect(() => { firstNews.current = undefined }, [project.id])

  const now = useMemo(() => sparkyStatus({ project, tasks, messages, work, agentName: () => undefined, here: '', now: Date.now(), groups: desk.groups }), [project, tasks, messages, work, desk.groups])
  const running = now.running.length
  // The board's own rule for what waits on the person, so both say the same number.
  const needs = useMemo(() => needsYou(project, tasks, messages).length, [project, tasks, messages])
  const line = [`Watching ${plural(computers, 'computer', 'computers')}`, `${plural(running, 'task', 'tasks')} running`, needs === 0 ? 'nothing needs you' : `${needs} ${needs === 1 ? 'needs' : 'need'} you`].join(' · ')

  const phase: SparkyPhase = job !== undefined ? 'acting'
    : live === undefined ? 'listening'
    : live.tools?.some(each => each.state === 'running') === true ? 'acting'
    : live.text === '' ? 'thinking' : 'speaking'
  const lastNews = history.findLast(message => message.card?.kind === 'news')
  const news = lastNews?.card?.kind === 'news' ? lastNews.card.items.at(-1) : undefined
  const activity = activityLine(live, job?.line, news)
  const said = live !== undefined && live.text !== '' ? live.text : history.findLast(message => message.role === 'assistant' && message.card === undefined && message.content !== '')?.content
  const caption = said === undefined ? undefined : said.replace(/\s+/g, ' ').trim().slice(0, CAPTION) + (said.length > CAPTION ? '…' : '')
  // The model it last answered with, else the one it is set to, else what its runtime uses by default.
  const model = (sparky === undefined ? undefined : readRuntimeIdentity(sparky.observedRuntime)?.model) || sparky?.model || runtime?.defaultModel || ''
  const thinksWith = runtime === undefined ? 'No model yet' : `${runtime.label}${model === '' ? '' : ` · ${model}`}`

  const send = (text: string): void => {
    onNotice(undefined)
    setHistory(current => [...current, { role: 'user', content: text, at: Date.now() }])
    window.perkos.projects.sparky.send(project.id, text).catch((error: unknown) => onNotice(reason(error)))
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
      <div className="room-conversation sparky-conversation">
        {sparky === undefined
          ? <div className="transcript"><div className="empty"><h2>Sparky is not here</h2><p>Add an agent named Sparky to talk with him about this project.</p></div></div>
          : (
            <Conversation
              compact
              speaker={sparky}
              history={history}
              live={live}
              notice={notice}
              placeholder={`Ask ${name} about ${project.name}`}
              card={message => sparkyCard(message, { tasks, groups: desk.groups, onAsk: setAsked })}
              above={(
                <div className="sparky-starters">
                  <button type="button" className="room-starter sparky-status-button" onClick={status}>Status</button>
                  {history.length === 0 && ['What needs me?', 'What merged today?'].map(text => <button key={text} type="button" className="room-starter" disabled={live !== undefined} onClick={() => send(text)}>{text}</button>)}
                </div>
              )}
              empty={<div className="empty sparky-empty"><p>{greeting}</p></div>}
              onSend={send}
              onStop={() => void window.perkos.projects.sparky.stop(project.id)}
            />
          )}
      </div>
      {asked !== undefined && <DecisionDialog asked={asked} onCancel={() => setAsked(undefined)} onConfirm={confirm} />}
    </section>
  )
}
