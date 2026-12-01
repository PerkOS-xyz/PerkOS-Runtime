import { NodeFingerprint } from './NodeFingerprint'
import { encryptionKeyChangedLine, encryptionLine } from './nodeLine'
import { CommandStatus } from './CommandStatus'
import { buildStatus, formatBuildVersion } from '../../../shared/build-version'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check, Code, Laptop, MessageSquare, Monitor, Server, Sparkles, SquareTerminal, type LucideIcon } from 'lucide-react'
import type { ActivityStats } from '../../../shared/activity-stats'
import { AgentWeekLine } from '../agents/AgentTaskCounts'
import type { Bot, NodeView } from '../../../shared/contract'
import { networkFlows, type FlowAgent, type FlowNode, type NetworkFlows } from '../../../shared/stats'
import { AgentOrb } from '../avatars/AgentOrb'
import { networkLayout, ORB, reviewOrder, type LayoutCard, type NetworkLayout } from './networkLayout'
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

const NO_NODES: readonly NodeView[] = []

function NetworkStatsToolbar({ model, stats, flows, range, setRange, working, agents }: {
  model: NetworkModel
  stats: ReturnType<typeof useNetworkStats>
  flows: NetworkFlows | undefined
  range: NetworkStatsRange
  setRange: (range: NetworkStatsRange) => void
  working: number
  agents: number
}) {
  const choose = (next: NetworkStatsRange) => {
    setRange(next)
    try { window.localStorage.setItem(RANGE_KEY, next) } catch { /* The choice then lasts while the map is open. */ }
  }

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
          ? flows === undefined && <span>Loading numbers…</span>
          : stats.unavailable.map(id => <span key={id}>{name(id)} · Numbers not available</span>)}
      </div>
    </div>
  )
}


const percent = (value: number | null | undefined) => value == null ? '—' : `${Math.round(value * 100)}%`

function duration(ms: number | null): string {
  if (ms === null) return '—'
  if (ms > 0 && ms < 60_000) return '<1 min'
  const minutes = Math.floor(ms / 60_000)
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

function cardNumbers(numbers: FlowNode | undefined, merger: boolean) {
  return [
    ['Done', numbers?.done ?? '—'],
    ['Reviewed', numbers?.reviews ?? '—'],
    merger ? ['Merged', numbers?.merged ?? '—'] : ['First pass', percent(numbers?.firstPass)],
  ] as const
}

function agentNumbers(numbers: FlowAgent | undefined) {
  return `${numbers?.done ?? 0} done · ${numbers?.reviews ?? 0} reviewed · ${numbers?.sentBack ?? 0} sent back · ${percent(numbers?.firstPass)} first pass · ${duration(numbers?.busyMs ?? 0)} busy`
}

function computerName(model: NetworkModel, id: string) {
  return model.computers.find(computer => computer.id === id)?.name ?? id
}

type MapNumbers = { model: NetworkModel; flows: NetworkFlows | undefined; range: NetworkStatsRange; loading: boolean; saved: ReadonlyMap<string, number> }

function PairTable({ model, flows }: { model: NetworkModel; flows: NetworkFlows }) {
  const known = new Set(model.computers.map(computer => computer.id))
  const pairs = flows.pairs.filter(pair => known.has(pair.reviewer) && known.has(pair.builder))
  const merges = flows.merges.filter(merge => merge.builder !== model.mergerId && known.has(merge.builder))
  const liveReviews = flows.live.reviews.filter(review => review.builder !== undefined && review.builder !== review.reviewer
    && known.has(review.builder) && known.has(review.reviewer))
  const liveMerges = flows.live.merges.filter(merge => merge.builder !== merge.merger && known.has(merge.builder) && known.has(merge.merger))
  if (pairs.length + merges.length + liveReviews.length + liveMerges.length === 0) return null
  return <div className="netmap-sr">
    <table>
      <caption>Work between computer pairs</caption>
      <thead><tr><th scope="col">From</th><th scope="col">To</th><th scope="col">Activity</th><th scope="col">Count or task</th></tr></thead>
      <tbody>
        {pairs.map(pair => <tr key={JSON.stringify([pair.reviewer, pair.builder])}>
          <td>{computerName(model, pair.reviewer)}</td><td>{computerName(model, pair.builder)}</td><td>Reviews given</td><td>{pair.count}</td>
        </tr>)}
        {merges.map(merge => <tr key={`merge:${merge.builder}`}>
          <td>{computerName(model, merge.builder)}</td><td>{computerName(model, model.mergerId)}</td>
          <td>Merges</td><td>{merge.byApp} by the app · {merge.byHand} by hand</td>
        </tr>)}
        {liveReviews.map(review => <tr key={`live-review:${review.id}`}>
          <td>{computerName(model, review.reviewer)}</td><td>{computerName(model, review.builder!)}</td>
          <td>{review.state === 'queued' ? 'Queued for review' : 'Reviewing'}</td><td>{review.code}</td>
        </tr>)}
        {liveMerges.map(merge => <tr key={`live-merge:${merge.taskId}`}>
          <td>{computerName(model, merge.builder)}</td><td>{computerName(model, merge.merger)}</td>
          <td>Merging</td><td>{merge.code}</td>
        </tr>)}
      </tbody>
    </table>
  </div>
}

function phoneRings(model: NetworkModel): NetworkLayout {
  const rings = model.computers.map(computer => networkLayout([computer], computer.id))
  const width = Math.max(0, ...rings.map(ring => ring.width))
  const layout: NetworkLayout = { width, height: 0, cards: [], agents: [], lines: [] }
  for (const ring of rings) {
    const shift = <T extends { x: number; y: number }>(item: T): T => ({
      ...item, x: item.x + (width - ring.width) / 2, y: item.y + layout.height,
    })
    layout.cards.push(...ring.cards.map(shift))
    layout.agents.push(...ring.agents.map(agent => ({ ...shift(agent), anchor: shift(agent.anchor), labelBox: shift(agent.labelBox) })))
    layout.height += ring.height
  }
  const hereId = model.computers.find(computer => computer.here)?.id
  const here = layout.cards.find(card => card.id === hereId)
  if (here !== undefined) {
    layout.lines = layout.cards.filter(card => card !== here).map(card => ({
      id: card.id, x1: here.x + here.w / 2, y1: here.y + here.h / 2,
      x2: card.x + card.w / 2, y2: card.y + card.h / 2,
    }))
  }
  return layout
}

function trackGeometry(from: LayoutCard, to: LayoutCard, offset: number) {
  const x = from.x + from.w / 2
  const y = from.y + from.h / 2
  const dx = to.x + to.w / 2 - x
  const dy = to.y + to.h / 2 - y
  const length = Math.hypot(dx, dy)
  const ux = dx / length
  const uy = dy / length
  const ox = -uy * offset
  const oy = ux * offset
  const edge = (card: LayoutCard, direction: number) => Math.min(
    ux === 0 ? Infinity : (card.w / 2 - Math.sign(ux * direction) * ox) / Math.abs(ux),
    uy === 0 ? Infinity : (card.h / 2 - Math.sign(uy * direction) * oy) / Math.abs(uy),
  )
  const start = edge(from, 1) + 3
  const end = length - edge(to, -1) - 3
  const at = (fraction: number) => {
    const distance = start + (end - start) * fraction
    return { x: x + ox + ux * distance, y: y + oy + uy * distance }
  }
  const first = at(0)
  const last = at(1)
  return { at, line: { x1: first.x, y1: first.y, x2: last.x, y2: last.y } }
}

function NetworkTracks({ model, layout, flows, selectedId }: {
  model: NetworkModel
  layout: NetworkLayout
  flows: NetworkFlows
  selectedId: string
}) {
  const arrow = useId()
  const computers = new Map(model.computers.map(computer => [computer.id, computer]))
  const cards = new Map(layout.cards.map(card => [card.id, card]))
  const pairs = new Map<string, {
    from: string; to: string; forward: number; reverse: number; byApp: number; byHand: number
    reviewing: string[]; merging: string[]
  }>()
  const pairFor = (a: string, b: string) => {
    if (a === b || !cards.has(a) || !cards.has(b)) return
    // Keep the merger at the end so the arrow always points toward it.
    const [from, to] = a === model.mergerId || (b !== model.mergerId && a > b) ? [b, a] : [a, b]
    const key = JSON.stringify([from, to])
    const pair = pairs.get(key) ?? { from, to, forward: 0, reverse: 0, byApp: 0, byHand: 0, reviewing: [], merging: [] }
    pairs.set(key, pair)
    return pair
  }
  for (const { reviewer, builder, count } of flows.pairs) {
    const pair = pairFor(reviewer, builder)
    if (pair !== undefined) pair[reviewer === pair.from ? 'forward' : 'reverse'] += count
  }
  for (const merge of flows.merges) {
    const pair = pairFor(merge.builder, model.mergerId)
    if (pair !== undefined) {
      pair.byApp += merge.byApp
      pair.byHand += merge.byHand
    }
  }
  for (const review of flows.live.reviews) {
    if (review.builder !== undefined) pairFor(review.builder, review.reviewer)?.reviewing.push(`${review.code} · ${review.state}`)
  }
  for (const merge of flows.live.merges) pairFor(merge.builder, merge.merger)?.merging.push(merge.code)
  const maxReviews = Math.max(1, ...Array.from(pairs.values(), pair => pair.forward + pair.reverse))

  return <>
    <defs>
      <marker id={arrow} markerWidth={8} markerHeight={8} refX={8} refY={4} orient="auto" markerUnits="userSpaceOnUse">
        <path className="netmap-merge-arrow" d="M0 0 L8 4 L0 8 Z" />
      </marker>
    </defs>
    {Array.from(pairs, ([key, pair]) => {
      const from = computers.get(pair.from)!
      const to = computers.get(pair.to)!
      const reviews = pair.forward + pair.reverse
      const merges = pair.byApp + pair.byHand
      const split = (reviews > 0 || pair.reviewing.length > 0) && (merges > 0 || pair.merging.length > 0)
      return <g key={key} className="netmap-pair" data-from={from.id} data-to={to.id}
        data-dimmed={selectedId !== from.id && selectedId !== to.id} data-offline={!from.online || !to.online}>
        {(['review', 'merge'] as const).map(kind => {
          const review = kind === 'review'
          const count = review ? reviews : merges
          const live = review ? pair.reviewing : pair.merging
          if (count === 0 && live.length === 0) return null
          const { at, line } = trackGeometry(cards.get(from.id)!, cards.get(to.id)!, split ? (review ? -5 : 5) : 0)
          const chip = at(split ? (review ? 0.32 : 0.68) : 0.5)
          const pulse = at(count === 0 ? 0.5 : review ? 0.68 : 0.32)
          const label = review ? `${count} ${count === 1 ? 'review' : 'reviews'}` : `${count} ${count === 1 ? 'merge' : 'merges'}`
          const title = review
            ? `${from.name} → ${to.name}: ${pair.forward} · ${to.name} → ${from.name}: ${pair.reverse}`
            : `${from.name} → ${to.name}: ${pair.byApp} by the app · ${pair.byHand} by hand`
          const chipWidth = label.length * 7 + 12
          return <g key={kind} className="netmap-track" data-kind={kind}>
            {count > 0 && <>
              <line className="netmap-track-line" {...line} strokeWidth={review ? 1.6 + 4.2 * (count / maxReviews) : 2}
                markerEnd={review ? undefined : `url(#${arrow})`} />
              {!review && from.online && to.online && <line className="netmap-beads" {...line} />}
              <g className="netmap-track-chip" transform={`translate(${chip.x} ${chip.y})`} role="img" aria-label={`${label}. ${title}`}>
                <title>{title}</title>
                <rect x={-chipWidth / 2} y={-9} width={chipWidth} height={18} rx={9} />
                <text textAnchor="middle" dominantBaseline="central">{label}</text>
              </g>
            </>}
            {live.length > 0 && <circle className="netmap-pulse" cx={pulse.x} cy={pulse.y} r={5}
              role="img" aria-label={live.join(', ')}><title>{live.join(', ')}</title></circle>}
          </g>
        })}
      </g>
    })}
  </>
}

/**
 * Every computer and its agents as one map, with what each agent does now.
 * The computers are a native radio group: choosing one shows it in the panel beside the map.
 */
export function NetworkMap({ model, selectedId, onSelect, updatedAt, nodes, renderPanel }: {
  model: NetworkModel
  nodes?: readonly NodeView[]
  renderPanel?: (numbers: MapNumbers) => ReactNode
  selectedId: string
  onSelect: (computerId: string, botId?: string) => void
  updatedAt?: number | undefined
}) {
  const group = useId()
  const [range, setRange] = useState(readRange)
  const stats = useNetworkStats(range, nodes ?? NO_NODES, nodes !== undefined)
  // The shared counters use the newest answer's bounds.
  const facts = nodes === undefined ? [] : [...stats.facts].sort((a, b) => b.to - a.to)
  const flows = facts.length === 0 ? undefined : networkFlows(facts, { mergerId: model.mergerId })
  const order = flows === undefined ? undefined : reviewOrder(model.computers, model.mergerId, flows.pairs)
  const orderKey = JSON.stringify(order ?? [])
  const [hoveredReviewer, setHoveredReviewer] = useState<{ computerId: string; botId: string }>()
  const [focusedReviewer, setFocusedReviewer] = useState<{ computerId: string; botId: string }>()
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
  const phone = width !== undefined && width < 480
  const layout = useMemo(() => phone
    ? phoneRings(model)
    : networkLayout(model.computers, model.mergerId, JSON.parse(orderKey)), [model, orderKey, phone])
  const scale = width === undefined || layout.width === 0 ? 1 : Math.min(1, width / layout.width)
  const left = phone || width === undefined ? undefined : Math.max(0, (width - layout.width) / 2)
  const agents = model.computers.flatMap(computer => computer.agents)
  const working = agents.filter(agent => agent.state === 'working').length
  const byId = new Map(model.computers.map(computer => [computer.id, computer]))
  const merger = layout.cards.find(card => card.id === model.mergerId)
  const reviewer = hoveredReviewer ?? focusedReviewer
  const origin = reviewer === undefined ? undefined : layout.agents.find(point => point.computerId === reviewer.computerId && point.botId === reviewer.botId)
  const reach = origin === undefined ? [] : layout.cards.filter(card => card.id !== origin.computerId && (
    flows?.pairs.some(pair => pair.reviewer === origin.computerId && pair.builder === card.id)
    || flows?.live.reviews.some(review => review.reviewer === origin.computerId && review.agentId === origin.botId && review.builder === card.id)
  ))
  const map = (
    <section className="netmap" aria-label="Map of the computers">
      <header className="netmap-head">
        <p className="netmap-total">{agents.length} {agents.length === 1 ? 'agent' : 'agents'} on {model.computers.length} {model.computers.length === 1 ? 'computer' : 'computers'} · {working} working now</p>
        <p className="netmap-live"><i aria-hidden="true" />Live{updatedAt === undefined ? '' : ` · updated ${clock(updatedAt)}`}</p>
      </header>
      {nodes !== undefined && <NetworkStatsToolbar model={model} stats={stats} flows={flows} range={range} setRange={setRange} working={working} agents={agents.length} />}
      <ul className="netmap-key" aria-label="Key">
        {(['working', 'review', 'free', 'offline'] as const).map(state => <li key={state}><i className="netmap-mark" data-state={state} aria-hidden="true" />{STATE_NAME[state]}</li>)}
        {(['builder', 'reviewer', 'coordinator'] as const).map(role => <li key={role}><RoleBadge role={role} />{ROLE_NAME[role]}</li>)}
      </ul>
      <div className="netmap-frame" data-phone={phone} ref={frame} style={{ height: layout.height * scale }}>
        <div className="netmap-stage" style={{ left, width: layout.width, height: layout.height, transform: `scale(${scale})` }}>
          <svg className="netmap-lines" width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} aria-hidden="true">
            {layout.lines.map(line => <line key={line.id} className="netmap-link" data-offline={byId.get(line.id)?.online === false} x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2} />)}
            {layout.agents.map(point => {
              const agent = byId.get(point.computerId)?.agents.find(item => item.bot.id === point.botId)
              return agent?.state === 'working' && <line key={`${point.computerId}:${point.botId}`} className="netmap-tether" x1={point.x} y1={point.y} x2={point.anchor.x} y2={point.anchor.y} />
            })}
            {model.mergerNamed && merger !== undefined && <rect className="netmap-halo" x={merger.x - 7} y={merger.y - 7} width={merger.w + 14} height={merger.h + 14} rx={24} />}
            {flows !== undefined && <NetworkTracks model={model} layout={layout} flows={flows} selectedId={selectedId} />}
            {origin !== undefined && reach.map(card =>
              <line key={card.id} className="netmap-reach" aria-hidden="true" x1={origin.x} y1={origin.y} x2={card.x + card.w / 2} y2={card.y + card.h / 2} />)}
          </svg>
          <fieldset className="netmap-computers">
            <legend className="netmap-sr">Computers</legend>
            {/* In the computers' order, this computer first, so the arrow keys follow it. */}
            {model.computers.map(computer => {
              const card = layout.cards.find(item => item.id === computer.id)
              if (card === undefined) return null
              const isMerger = model.mergerNamed && computer.id === model.mergerId
              const numbers = cardNumbers(flows?.nodes.find(node => node.nodeId === computer.id), isMerger)
              const showState = computer.online && !computer.agents.some(agent => agent.state === undefined)
              const encryption = computer.node === undefined ? undefined : encryptionLine(computer.node)
              const summary = [computer.name, isMerger ? 'Merger' : '', subLine(computer), encryption,
                showState ? countsText(stateCounts(computer.agents)) : '',
                ...(nodes === undefined ? [] : numbers.map(([label, value]) => `${label} ${value === '—' ? 'unavailable' : value}`)),
              ].filter(Boolean).join(', ')
              return (
                <div key={card.id} className="netmap-card" data-selected={computer.id === selectedId} data-merger={isMerger} data-online={computer.online} data-problem={computer.notice !== undefined} style={{ left: card.x, top: card.y, width: card.w, height: card.h }}>
                  <label className="netmap-card-choice">
                    <input className="netmap-sr" type="radio" name={group} value={computer.id} aria-label={summary} checked={computer.id === selectedId} onChange={() => onSelect(computer.id)} />
                    <span className="netmap-card-top">
                      <DeviceTile device={computer.device} />
                      <span className="netmap-card-name">{computer.name}</span>
                      {isMerger && <span className="netmap-pill">MERGER</span>}
                    </span>
                    <span className="netmap-sub">{subLine(computer)}</span>
                    {encryption !== undefined && <span className="netmap-encryption" title={encryption}>{encryption}</span>}
                    {showState && <StateBar agents={computer.agents} />}
                    {nodes !== undefined && <span className="netmap-card-numbers" aria-hidden="true">
                      {numbers.map(([label, value]) => <span key={label}><strong>{value}</strong> {label}</span>)}
                    </span>}
                  </label>
                  <NodeFingerprint value={computer.fingerprint} local={computer.here} />
                </div>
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
            const numbers = flows?.nodes.some(node => node.nodeId === computer.id)
              ? agentNumbers(flows.agents.find(item => item.agentId === bot.id))
              : undefined
            return [
              <button key={`${computer.id}:${bot.id}`} type="button" className="netmap-agent" data-state={agent.state ?? 'unknown'} style={style} onClick={() => onSelect(computer.id, bot.id)}
                onMouseEnter={agent.role === 'reviewer' ? () => setHoveredReviewer({ computerId: computer.id, botId: bot.id }) : undefined}
                onMouseLeave={agent.role === 'reviewer' ? () => setHoveredReviewer(undefined) : undefined}
                onFocus={agent.role === 'reviewer' ? () => setFocusedReviewer({ computerId: computer.id, botId: bot.id }) : undefined}
                onBlur={agent.role === 'reviewer' ? () => setFocusedReviewer(undefined) : undefined}
                aria-label={`${bot.name}, ${ROLE_NAME[agent.role]} on ${computer.name}${agent.state === undefined ? '' : `, ${STATE_NAME[agent.state].toLowerCase()}`}`} title={[agent.doing, numbers].filter(Boolean).join(' · ')}>
                <AgentOrb name={bot.name} role={bot.role} {...(bot.avatar === undefined ? {} : { avatar: bot.avatar })} size={ORB} status={null} />
                <RoleBadge role={agent.role} />
                {agent.state !== undefined && <i className="netmap-mark" data-state={agent.state} aria-hidden="true" />}
              </button>,
              <span key={`${computer.id}:${bot.id}:label`} className="netmap-label" data-side={point.label} style={labelStyle} aria-hidden="true">{bot.name}</span>,
            ]
          })}
        </div>
      </div>
      {flows !== undefined && <PairTable model={model} flows={flows} />}
      {nodes !== undefined && <section className="netmap-explainer">
        <h2>How work moves</h2>
        <p>Builders do the work. Amber tracks show reviews across computers. Green arrows point from the builder’s computer to the merger, which lands changes on main.</p>
        {phone
          ? <p>Select a computer to see its reviews and merges in the side panel below the map.</p>
          : <p>Pulses mark queued or running work. Dashed tracks connect to an offline computer.</p>}
      </section>}
    </section>
  )
  return <>{map}{renderPanel?.({ model, flows, range, loading: stats.loading, saved: stats.saved })}</>
}

function FlowBars({ label, items, kind }: {
  label: string
  items: { id: string; name: string; count: number; detail?: string }[]
  kind: 'review' | 'merge'
}) {
  if (items.length === 0) return null
  const max = Math.max(...items.map(item => item.count))
  return <ul className="netmap-flow-bars" aria-label={label} data-kind={kind}>
    {[...items].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).map(({ id, name, count, detail }) => <li key={id}>
      <span>{name}</span><strong>{count}</strong>
      <span className="netmap-flow-bar" aria-hidden="true"><i style={{ width: `${100 * count / max}%` }} /></span>
      {detail !== undefined && <small>{detail}</small>}
    </li>)}
  </ul>
}

function PanelLive({ computer, numbers }: { computer: NetworkComputer; numbers: MapNumbers }) {
  const { model, flows, loading } = numbers
  const reviews = flows?.live.reviews.filter(item => item.builder === computer.id || item.reviewer === computer.id) ?? []
  const merges = flows?.live.merges.filter(item => item.builder === computer.id || item.merger === computer.id) ?? []
  if (!computer.online) return null
  if (reviews.length === 0 && merges.length === 0) {
    return flows?.nodes.some(node => node.nodeId === computer.id) && <p className="netmap-note">No reviews or merges in progress.</p>
  }
  return <ul className="netmap-live-work" aria-label="Live work" aria-busy={loading}>
    {reviews.map(item => <li key={`review:${item.id}`}>
      {item.state === 'queued' ? 'Queued for review' : 'Reviewing'} {item.code} · {computerName(model, item.reviewer)}
      {item.builder !== undefined && item.builder !== item.reviewer ? ` for ${computerName(model, item.builder)}` : ''}
    </li>)}
    {merges.map(item => <li key={`merge:${item.taskId}`}>
      Merging {item.code} · {computerName(model, item.builder)} → {computerName(model, item.merger)}
    </li>)}
  </ul>
}

function PanelRange({ computer, merger, numbers, counts }: {
  computer: NetworkComputer
  merger: boolean
  numbers: MapNumbers
  counts: FlowNode | undefined
}) {
  const { model, flows, range, loading, saved } = numbers
  const savedAt = saved.get(computer.id)
  const incoming = flows?.pairs.filter(pair => pair.builder === computer.id) ?? []
  const outgoing = flows?.pairs.filter(pair => pair.reviewer === computer.id) ?? []
  const merged = flows?.merges ?? []
  const sent = merged.find(item => item.builder === computer.id)
  const hasFlows = incoming.length > 0 || outgoing.length > 0 || (merger ? merged.length > 0 : sent !== undefined)
  const bar = (id: string, count: number) => ({ id, name: computerName(model, id), count })
  const mergeBar = (id: string, byApp: number, byHand: number) => ({
    ...bar(id, byApp + byHand), detail: `${byApp} by the app · ${byHand} by hand`,
  })
  return <section className="netmap-range">
    <h3>{RANGES.find(item => item.value === range)?.label}</h3>
    {counts === undefined
      ? <p className="netmap-note" role="status">{loading ? 'Loading numbers…' : 'Numbers not available'}</p>
      : <>
        {savedAt !== undefined && <p className="netmap-note">Saved {clock(savedAt)}</p>}
        <dl className="netmap-range-tiles">
          {[...cardNumbers(counts, false), ['Typical build', duration(counts.building)], ['Typical review wait', duration(counts.waitForReviewer)]].map(([label, value]) =>
            <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      </>}
    <h3>Work between computers</h3>
    {incoming.length > 0 && <><h4>Reviews received from</h4>
      <FlowBars label="Reviews received from" kind="review" items={incoming.map(pair => bar(pair.reviewer, pair.count))} /></>}
    {outgoing.length > 0 && <><h4>Reviews given to</h4>
      <FlowBars label="Reviews given to" kind="review" items={outgoing.map(pair => bar(pair.builder, pair.count))} /></>}
    {!merger && sent !== undefined && <><h4>Merged into main by</h4>
      <FlowBars label="Merged into main by" kind="merge" items={[mergeBar(model.mergerId, sent.byApp, sent.byHand)]} /></>}
    {!hasFlows && counts !== undefined && <p className="netmap-note">No work between computers in this range.</p>}
    {merger && <section className="netmap-merger-stats">
      <h4>Merger · {counts === undefined ? '—' : counts.merged} merged into main</h4>
      <FlowBars label="Merges by builder computer" kind="merge" items={merged.map(item => mergeBar(item.builder, item.byApp, item.byHand))} />
      {merged.length === 0 && counts !== undefined && <p className="netmap-note">No merges by builder computer in this range.</p>}
    </section>}
  </section>
}

/** The selected computer: its facts, its counts and each agent with what it does now. */
export function NetworkPanel({ computer, merger, picked, canEdit, onAdd, onChat, onEdit, today, stats, numbers, latestBuild }: {
  computer: NetworkComputer
  today?: ReactNode
  stats?: ActivityStats | undefined
  numbers?: MapNumbers
  latestBuild: number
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
  const counts = numbers?.flows?.nodes.find(node => node.nodeId === computer.id)
  const address = computer.node?.url.replace(/^https?:\/\//, '')
  const status = computer.here ? 'This computer' : computer.online ? `Connected now${address === undefined ? '' : ` · ${address}`}` : subLine(computer)
  const chips = [
    facts.chip,
    facts.memoryGb === undefined ? undefined : `${facts.memoryGb} GB`,
    facts.cores === undefined ? undefined : `${facts.cores} cores`,
    facts.checkSlots === undefined ? undefined : `${facts.checkSlots} check ${facts.checkSlots === 1 ? 'slot' : 'slots'}`,
  ].filter((chip): chip is string => chip !== undefined)
  return (
    <aside className="netmap-panel" aria-label={computer.name} data-merger={merger}>
      <header className="netmap-panel-head">
        <DeviceTile device={computer.device} />
        <div>
          <h2>{computer.name}{merger && <span className="netmap-pill">MERGER</span>}</h2>
          <p data-problem={computer.notice !== undefined}>{computer.notice ?? status}</p>
          {computer.node !== undefined && <p>{encryptionLine(computer.node)}</p>}
          {computer.node?.encryptionKeyChanged !== undefined && <p>{encryptionKeyChangedLine(computer.node)}</p>}
        </div>
      </header>
      {chips.length > 0 && <ul className="netmap-facts" aria-label="Facts">{chips.map(chip => <li key={chip}>{chip}</li>)}</ul>}
      <p className="netmap-note" title={facts.versionCommit}>
        {formatBuildVersion(facts.version)} · {buildStatus(facts.version, latestBuild)}
      </p>
      {today}
      <h3>Right now</h3>
      {computer.online && !computer.agents.some(agent => agent.state === undefined) && <StateBar agents={computer.agents} />}
      {numbers !== undefined && <PanelLive computer={computer} numbers={numbers} />}
      {numbers !== undefined && <PanelRange computer={computer} merger={merger} numbers={numbers} counts={counts} />}
      {onAdd !== undefined && <button type="button" className="ghost" onClick={onAdd}>Add an agent</button>}
      {computer.agents.length === 0
        ? <p className="computer-empty">{computer.online ? `No agents on ${computer.name} yet.` : `Nothing saved from ${computer.name} yet. Its agents show once it is online.`}</p>
        : (
          <ul className="netmap-rows" ref={rows}>
            {computer.agents.map(agent => {
              const { bot } = agent
              const summary = counts === undefined ? undefined : agentNumbers(numbers?.flows?.agents.find(item => item.agentId === bot.id))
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
                    <CommandStatus bot={bot} map />
                    <AgentWeekLine week={stats?.week[bot.id]} role={bot.role} inline />
                    {summary !== undefined && <span className="netmap-agent-numbers" title={summary}>{summary}</span>}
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
