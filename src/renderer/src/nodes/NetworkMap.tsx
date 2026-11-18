import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check, Code, Laptop, MessageSquare, Monitor, Server, Sparkles, SquareTerminal, type LucideIcon } from 'lucide-react'
import type { ActivityStats } from '../../../shared/activity-stats'
import { AgentWeekLine } from '../agents/AgentTaskCounts'
import type { Bot, NodeView } from '../../../shared/contract'
import { networkFlows } from '../../../shared/stats'
import { AgentOrb } from '../avatars/AgentOrb'
import { networkLayout, ORB } from './networkLayout'
import { useNetworkStats, type NetworkStatsRange } from './useNetworkStats'
import { countsText, stateCounts, type AgentState, type DeviceKind, type NetworkAgent, type NetworkComputer, type NetworkModel, type RoleKind } from './networkModel'

const DEVICE_ICON: Record<DeviceKind, LucideIcon> = { linux: SquareTerminal, desktop: Monitor, 'small-desktop': Server, laptop: Laptop }
const ROLE_ICON: Record<RoleKind, LucideIcon> = { builder: Code, reviewer: Check, coordinator: Sparkles }
const ROLE_NAME: Record<RoleKind, string> = { builder: 'Builder', reviewer: 'Reviewer', coordinator: 'Coordinator' }
const STATE_NAME: Record<AgentState, string> = { working: 'Working', review: 'In review', free: 'Free', offline: 'Offline' }

export const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

/** The card's second line. */
export function subLine(computer: NetworkComputer): string {
  if (computer.here) return 'This computer'
  if (computer.notice !== undefined) return computer.notice
  if (!computer.online) return `Offline since ${clock(computer.node?.lastSeenAt ?? computer.node?.linkedAt ?? Date.now())}`
  return computer.facts.cores === undefined ? 'Connected now' : `Connected now · ${computer.facts.cores} cores`
}

function StateBar({ agents }: { agents: NetworkAgent[] }) {
  const counts = stateCounts(agents)
  const total = counts.working + counts.review + counts.free
  return (
    <span className="netmap-statebar">
      <span className="netmap-bar" aria-hidden="true">
        {total > 0 && (['working', 'review', 'free'] as const).map(state => counts[state] > 0 && <i key={state} data-state={state} style={{ flexGrow: counts[state] }} />)}
      </span>
      <span className="netmap-counts">{countsText(counts)}</span>
    </span>
  )
}

function DeviceTile({ device }: { device: DeviceKind }) {
  const Icon = DEVICE_ICON[device]
  return <span className="netmap-tile" data-device={device}><Icon size={18} aria-hidden="true" /></span>
}

function RoleBadge({ role }: { role: RoleKind }) {
  const Icon = ROLE_ICON[role]
  return <span className="netmap-role" data-role={role} title={ROLE_NAME[role]}><Icon size={10} strokeWidth={3} aria-hidden="true" /></span>
}

const RANGE_KEY = 'perkos.nodes.statsRange'
const RANGES = [
  { value: 'today', label: 'Today' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
] as const

function readRange(): NetworkStatsRange {
  try {
    const value = window.localStorage.getItem(RANGE_KEY)
    return RANGES.find(range => range.value === value)?.value ?? '7d'
  } catch {
    return '7d'
  }
}

function NetworkStatsToolbar({ model, nodes, working, agents }: {
  model: NetworkModel
  nodes: readonly NodeView[]
  working: number
  agents: number
}) {
  const [range, setRange] = useState(readRange)
  const stats = useNetworkStats(range, nodes, true)
  const choose = (next: NetworkStatsRange) => {
    setRange(next)
    try { window.localStorage.setItem(RANGE_KEY, next) } catch { /* The choice then lasts while the map is open. */ }
  }

  // The shared counters use the first answer's bounds.
  const facts = [...stats.facts].sort((a, b) => b.to - a.to)
  const flows = facts.length === 0 ? undefined : networkFlows(facts, { mergerId: model.mergerId })
  const done = flows?.nodes.reduce((sum, node) => sum + node.done, 0)
  const reviews = flows?.pairs.reduce((sum, pair) => sum + pair.count, 0)
  const merged = flows?.nodes.reduce((sum, node) => sum + node.merged, 0)
  const name = (id: string) => model.computers.find(computer => id === '' ? computer.here : computer.id === id)?.name

  return (
    <div className="netmap-toolbar">
      <div className="segmented" role="radiogroup" aria-label="Statistics range">
        {RANGES.map(({ value, label }, index) => (
          <button key={value} type="button" role="radio" aria-checked={range === value} tabIndex={range === value ? 0 : -1}
            onClick={() => choose(value)}
            onKeyDown={event => {
              const offset = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : 0
              if (offset === 0) return
              event.preventDefault()
              const next = (index + offset + RANGES.length) % RANGES.length
              choose(RANGES[next]!.value)
              event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus()
            }}>{label}</button>
        ))}
      </div>
      <div className="netmap-totals" aria-label="Network totals">
        <span><strong>{done ?? '—'}</strong> {done === 1 ? 'task' : 'tasks'} done</span>
        <span><strong>{reviews ?? '—'}</strong> {reviews === 1 ? 'review' : 'reviews'} across computers</span>
        <span><strong>{merged ?? '—'}</strong> merged into main</span>
        <span><strong>{working}/{agents}</strong> working now</span>
      </div>
      <div className="netmap-stats-status" role="status">
        {Array.from(stats.saved, ([id, at]) => <span key={id}>{name(id)} · saved {clock(at)}</span>)}
        {stats.loading
          ? facts.length === 0 && <span>Loading numbers…</span>
          : stats.unavailable.map(id => <span key={id}>{name(id)} · Numbers not available</span>)}
      </div>
    </div>
  )
}

/**
 * Every computer and its agents as one map, with what each agent does now.
 * The computers are a native radio group: choosing one shows it in the panel beside the map.
 */
export function NetworkMap({ model, selectedId, onSelect, updatedAt, nodes }: {
  model: NetworkModel
  nodes?: readonly NodeView[]
  selectedId: string
  onSelect: (computerId: string, botId?: string) => void
  updatedAt?: number | undefined
}) {
  const group = useId()
  const layout = useMemo(() => networkLayout(model.computers, model.mergerId), [model])
  const frame = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState<number | undefined>()
  useLayoutEffect(() => {
    const element = frame.current
    if (element === null) return
    setWidth(element.clientWidth || undefined)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setWidth(element.clientWidth || undefined))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const scale = width === undefined || layout.width === 0 ? 1 : Math.min(1, width / layout.width)
  const agents = model.computers.flatMap(computer => computer.agents)
  const working = agents.filter(agent => agent.state === 'working').length
  const byId = new Map(model.computers.map(computer => [computer.id, computer]))
  const merger = layout.cards.find(card => card.id === model.mergerId)
  return (
    <section className="netmap" aria-label="Map of the computers">
      <header className="netmap-head">
        <p className="netmap-total">{agents.length} {agents.length === 1 ? 'agent' : 'agents'} on {model.computers.length} {model.computers.length === 1 ? 'computer' : 'computers'} · {working} working now</p>
        <p className="netmap-live"><i aria-hidden="true" />Live{updatedAt === undefined ? '' : ` · updated ${clock(updatedAt)}`}</p>
      </header>
      {nodes !== undefined && <NetworkStatsToolbar model={model} nodes={nodes} working={working} agents={agents.length} />}
      <ul className="netmap-key" aria-label="Key">
        {(['working', 'review', 'free', 'offline'] as const).map(state => <li key={state}><i className="netmap-mark" data-state={state} aria-hidden="true" />{STATE_NAME[state]}</li>)}
        {(['builder', 'reviewer', 'coordinator'] as const).map(role => <li key={role}><RoleBadge role={role} />{ROLE_NAME[role]}</li>)}
      </ul>
      <div className="netmap-frame" ref={frame} style={{ height: layout.height * scale }}>
        <div className="netmap-stage" style={{ width: layout.width, height: layout.height, transform: `scale(${scale})` }}>
          <svg className="netmap-lines" width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} aria-hidden="true">
            {layout.lines.map(line => <line key={line.id} className="netmap-link" data-offline={byId.get(line.id)?.online === false} x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2} />)}
            {layout.agents.map(point => {
              const agent = byId.get(point.computerId)?.agents.find(item => item.bot.id === point.botId)
              return agent?.state === 'working' && <line key={`${point.computerId}:${point.botId}`} className="netmap-tether" x1={point.x} y1={point.y} x2={point.anchor.x} y2={point.anchor.y} />
            })}
            {model.mergerNamed && merger !== undefined && <rect className="netmap-halo" x={merger.x - 7} y={merger.y - 7} width={merger.w + 14} height={merger.h + 14} rx={24} />}
          </svg>
          <fieldset className="netmap-computers">
            <legend className="netmap-sr">Computers</legend>
            {/* In the computers' order, this computer first, so the arrow keys follow it. */}
            {model.computers.map(computer => {
              const card = layout.cards.find(item => item.id === computer.id)
              if (card === undefined) return null
              const isMerger = model.mergerNamed && computer.id === model.mergerId
              return (
                <label key={card.id} className="netmap-card" data-selected={computer.id === selectedId} data-merger={isMerger} data-online={computer.online} data-problem={computer.notice !== undefined} style={{ left: card.x, top: card.y, width: card.w, height: card.h }}>
                  <input className="netmap-sr" type="radio" name={group} value={computer.id} checked={computer.id === selectedId} onChange={() => onSelect(computer.id)} />
                  <span className="netmap-card-top">
                    <DeviceTile device={computer.device} />
                    <span className="netmap-card-name">{computer.name}</span>
                    {isMerger && <span className="netmap-pill">MERGER</span>}
                  </span>
                  <span className="netmap-sub">{subLine(computer)}</span>
                  {computer.online && !computer.agents.some(agent => agent.state === undefined) && <StateBar agents={computer.agents} />}
                </label>
              )
            })}
          </fieldset>
          {layout.agents.map(point => {
            const computer = byId.get(point.computerId)!
            const style = { left: point.x - ORB / 2, top: point.y - ORB / 2 }
            const labelStyle = { left: point.labelBox.x, top: point.labelBox.y, width: point.labelBox.w, height: point.labelBox.h }
            if (point.botId === undefined) {
              return (
                <button key={`${point.computerId}:more`} type="button" className="netmap-more" style={style} onClick={() => onSelect(computer.id)} aria-label={`${point.more} more agents on ${computer.name}`}>+{point.more}</button>
              )
            }
            const agent = computer.agents.find(item => item.bot.id === point.botId)!
            const { bot } = agent
            return [
              <button key={`${computer.id}:${bot.id}`} type="button" className="netmap-agent" data-state={agent.state ?? 'unknown'} style={style} onClick={() => onSelect(computer.id, bot.id)}
                aria-label={`${bot.name}, ${ROLE_NAME[agent.role]} on ${computer.name}${agent.state === undefined ? '' : `, ${STATE_NAME[agent.state].toLowerCase()}`}`} title={agent.doing}>
                <AgentOrb name={bot.name} role={bot.role} {...(bot.avatar === undefined ? {} : { avatar: bot.avatar })} size={ORB} status={null} />
                <RoleBadge role={agent.role} />
                {agent.state !== undefined && <i className="netmap-mark" data-state={agent.state} aria-hidden="true" />}
              </button>,
              <span key={`${computer.id}:${bot.id}:label`} className="netmap-label" data-side={point.label} style={labelStyle} aria-hidden="true">{bot.name}</span>,
            ]
          })}
        </div>
      </div>
    </section>
  )
}

/** The selected computer: its facts, its counts and each agent with what it does now. */
export function NetworkPanel({ computer, merger, picked, canEdit, onAdd, onChat, onEdit, today, stats }: {
  computer: NetworkComputer
  today?: ReactNode
  stats?: ActivityStats | undefined
  merger: boolean
  /** The agent chosen on the map, shown first in view. */
  picked?: string | undefined
  canEdit: boolean
  onAdd?: (() => void) | undefined
  onChat: (bot: Bot) => void
  onEdit: (bot: Bot) => void
}) {
  const rows = useRef<HTMLUListElement>(null)
  useEffect(() => {
    if (picked === undefined) return
    const row = [...rows.current?.children ?? []].find(item => (item as HTMLElement).dataset.bot === picked)
    row?.scrollIntoView?.({ block: 'nearest' })
  }, [picked, computer.id])
  const { facts } = computer
  const address = computer.node?.url.replace(/^https?:\/\//, '')
  const status = computer.here ? 'This computer' : computer.online ? `Connected now${address === undefined ? '' : ` · ${address}`}` : subLine(computer)
  const chips = [
    facts.chip,
    facts.memoryGb === undefined ? undefined : `${facts.memoryGb} GB`,
    facts.cores === undefined ? undefined : `${facts.cores} cores`,
    facts.checkSlots === undefined ? undefined : `${facts.checkSlots} check ${facts.checkSlots === 1 ? 'slot' : 'slots'}`,
    facts.versionCommit !== undefined ? `main @ ${facts.versionCommit.slice(0, 7)}` : facts.version === undefined ? undefined : `main @ ${facts.version}`,
  ].filter((chip): chip is string => chip !== undefined)
  return (
    <aside className="netmap-panel" aria-label={computer.name} data-merger={merger}>
      <header className="netmap-panel-head">
        <DeviceTile device={computer.device} />
        <div>
          <h2>{computer.name}{merger && <span className="netmap-pill">MERGER</span>}</h2>
          <p data-problem={computer.notice !== undefined}>{computer.notice ?? status}</p>
        </div>
      </header>
      {chips.length > 0 && <ul className="netmap-facts" aria-label="Facts">{chips.map(chip => <li key={chip}>{chip}</li>)}</ul>}
      {today}
      <h3>Right now</h3>
      {computer.online && !computer.agents.some(agent => agent.state === undefined) && <StateBar agents={computer.agents} />}
      {onAdd !== undefined && <button type="button" className="ghost" onClick={onAdd}>Add an agent</button>}
      {computer.agents.length === 0
        ? <p className="computer-empty">{computer.online ? `No agents on ${computer.name} yet.` : `Nothing saved from ${computer.name} yet. Its agents show once it is online.`}</p>
        : (
          <ul className="netmap-rows" ref={rows}>
            {computer.agents.map(agent => {
              const { bot } = agent
              return (
                <li key={bot.id} data-bot={bot.id} data-picked={bot.id === picked}>
                  <span className="netmap-row-face">
                    <AgentOrb name={bot.name} role={bot.role} {...(bot.avatar === undefined ? {} : { avatar: bot.avatar })} size={36} status={null} />
                    {agent.state !== undefined && <i className="netmap-mark" data-state={agent.state} aria-hidden="true" />}
                  </span>
                  <span className="netmap-row-text">
                    <span className="netmap-row-name">{bot.name}{agent.state === undefined ? '' : <span className="netmap-sr">, {STATE_NAME[agent.state].toLowerCase()}</span>}</span>
                    <span className="netmap-row-role">{bot.role === '' ? 'Generalist' : bot.role}</span>
                    <span className="netmap-row-model">{agent.runtime}{agent.model === '' ? '' : ` · ${agent.model}`}</span>
                    <AgentWeekLine week={stats?.week[bot.id]} role={bot.role} inline />
                    <span className="netmap-doing" data-state={agent.state ?? 'unknown'}>{agent.doing}</span>
                  </span>
                  <span className="netmap-row-actions">
                    <button type="button" className="ghost icon-label" onClick={() => onChat(bot)} aria-label={`Chat with ${bot.name}`}><MessageSquare aria-hidden="true" />Chat</button>
                    {canEdit && <button type="button" className="ghost" onClick={() => onEdit(bot)} aria-label={`Edit ${bot.name}`}>Edit</button>}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
    </aside>
  )
}
