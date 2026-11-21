import { NodeFingerprint } from './NodeFingerprint'
import { LocalUpdate } from './LocalUpdate'
import { CommandStatus } from './CommandStatus'
import { buildStatus, latestKnownBuild } from '../../../shared/build-version'
import { computerLabel, useComputer } from './useComputer'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Link2, MessageSquare, MonitorSmartphone, Unlink } from 'lucide-react'
import type { Bot, CheckSlots, ComputerUpdateAnswer, LinkWaiting, NodeView, Project, UpdateAnswer } from '../../../shared/contract'
import { AgentOrb } from '../avatars/AgentOrb'
import { BotDialog } from '../BotDialog'
import { useOnDevice } from '../remote/device'
import type { NodeTeam } from './useNodes'
import { NodeLoadPanel } from './NodeLoadPanel'
import { useNodeLoad, type NodeLoads } from './useNodeLoad'
import { type AgentActivity } from '../agents/agentActivity'
import { AgentTaskCounts, AgentWeekLine } from '../agents/AgentTaskCounts'
import { useActivityStats } from '../agents/useActivityStats'
import type { ActivityStats } from '../../../shared/activity-stats'
import type { FailureFix } from '../agents/activityFormat'
import { NodeToday } from './NodeToday'
import { encryptionLine, nodeLine } from './nodeLine'
import { countsText, networkModel, stateCounts, type NetworkAgent, type NetworkLocal } from './networkModel'
import { NetworkMap, NetworkPanel } from './NetworkMap'
import { ComputerRouting, RouterSummary, useRouterOverview } from './RouterOverview'
import { useBuilderIdle } from './useBuilderIdle'
import { LinkedBuilderLimit } from './LinkedBuilderLimit'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))
const updateAnswerText: Record<UpdateAnswer, string> = {
  updating: 'Updating now',
  'after-runs': 'Updating after its runs',
  unsupported: 'Unsupported on this version',
  'no-answer': 'No answer',
  'up-to-date': 'Up to date',
  unavailable: 'Update unavailable',
}

interface SavedAgent {
  bot: Bot
  previous: Bot | undefined
}

export { nodeLine }

type NodesMode = 'list' | 'map'
/** Where the List or Map choice is kept. */
export const MODE_KEY = 'perkos.nodes.mode'
/** This computer's key until its id is known. */
const HERE = 'here'

function readMode(): NodesMode | undefined {
  try {
    const value = window.localStorage.getItem(MODE_KEY)
    return value === 'list' || value === 'map' ? value : undefined
  } catch {
    return undefined
  }
}

/** A computer's agents with the ones saved from here that its event stream has not caught up with. */
function withSaved(bots: Bot[], saved: SavedAgent[] | undefined): Bot[] {
  const byId = new Map(bots.map(bot => [bot.id, bot]))
  for (const { bot, previous } of saved ?? []) {
    if (byId.get(bot.id) === previous) byId.set(bot.id, bot)
  }
  return [...byId.values()]
}

/**
 * Each computer's check slots and cores, read when the map opens and again when a linked computer comes back
 * online. A read that fails leaves them out.
 */
function useCheckSlots(open: boolean, nodes: NodeView[]): { here?: CheckSlots; linked: Record<string, CheckSlots> } {
  const [here, setHere] = useState<CheckSlots>()
  const [linked, setLinked] = useState<Record<string, CheckSlots>>({})
  const asked = useRef(new Set<string>())
  useEffect(() => {
    if (!open) {
      asked.current.clear()
      return
    }
    const read = (key: string, get: () => Promise<CheckSlots>, take: (value: CheckSlots | undefined) => void): void => {
      if (asked.current.has(key)) return
      asked.current.add(key)
      let reading: Promise<CheckSlots>
      try { reading = get() } catch (failure) { reading = Promise.reject(failure) }
      reading.then(take, () => take(undefined))
    }
    read(HERE, () => window.perkos.checks.slots(), setHere)
    for (const node of nodes) {
      if (node.state !== 'online') {
        asked.current.delete(node.id)
        continue
      }
      read(node.id, () => window.perkos.nodes.call<CheckSlots>(node.id, 'checks.slots'), value => setLinked(current => {
        if (value !== undefined) return { ...current, [node.id]: value }
        if (current[node.id] === undefined) return current
        const rest = { ...current }
        delete rest[node.id]
        return rest
      }))
    }
  }, [open, nodes])
  return { ...(here === undefined ? {} : { here }), linked }
}

/** When the activity shown last changed. */
function useUpdatedAt(local: AgentActivity | undefined, linked: Record<string, AgentActivity> | undefined): number | undefined {
  const parts = [local?.loads, local?.work, ...Object.values(linked ?? {})]
  const seen = useRef<unknown[]>([])
  const [at, setAt] = useState<number>()
  useEffect(() => {
    const changed = parts.length !== seen.current.length || parts.some((part, index) => part !== seen.current[index])
    seen.current = parts
    if (changed && parts.some(part => part !== undefined)) setAt(Date.now())
  })
  return at
}

/**
 * Nodes: this computer and the other computers linked from it. Each runs its
 * own agents with its own subscriptions and folders; they are used from here,
 * and keep working there while this computer is offline.
 */
export function NodesView({ nodes, teams, loads, activity, local, projects, focus, onChat, onEditLocal, onSignIn, onTask }: {
  focus?: { nodeId: string }
  nodes: NodeView[]
  teams: Record<string, NodeTeam>
  activity?: Record<string, AgentActivity>
  loads?: NodeLoads | undefined
  /** This computer: its id and name, every business's agents, its runtimes and what they do now. */
  local?: Omit<NetworkLocal, 'version' | 'versionCommit'>
  /** This computer's projects, which name the computer that merges. */
  projects?: Project[]
  /** Open an agent's chat: on a linked computer, or here when `nodeId` is undefined. */
  onChat: (nodeId: string | undefined, botId: string) => void
  onEditLocal?: (bot: Bot) => void
  onSignIn?: () => void
  onTask?: (projectId: string, taskId: string) => void
}) {
  const loadStore = useNodeLoad(loads === undefined)
  const loadPanel = (id?: string, offline?: boolean) => <NodeLoadPanel
    store={loadStore} id={id} offline={offline} fixture={loads} />
  const computer = useComputer()
  const latestBuild = latestKnownBuild([computer, ...nodes])
  const overview = useRouterOverview()
  const workload = useBuilderIdle()
  const routing = (id: string | undefined, online: boolean) => id === undefined ? null :
    <ComputerRouting overview={overview} id={id} computer={online ? workload?.computers.find(node => node.id === id) : undefined} />
  const statsFor = useActivityStats(nodes)
  const localUpdate = <LocalUpdate computer={computer} />
  const [adding, setAdding] = useState(false)
  const [linkMode, setLinkMode] = useState<NodesMode>()
  const linking = linkMode !== undefined
  const [linkedNotice, setLinkedNotice] = useState<string>()
  const finishAdding = useCallback((name: string) => {
    setAdding(false)
    setLinkedNotice(`Linked to ${name}.`)
  }, [])
  const [addingLocalAgent, setAddingLocalAgent] = useState(false)
  const onDevice = useOnDevice()
  const [updatingAll, setUpdatingAll] = useState(false)
  const [updateAnswers, setUpdateAnswers] = useState<ComputerUpdateAnswer[]>()
  const [updateError, setUpdateError] = useState<string>()
  const updateAll = async (): Promise<void> => {
    setUpdatingAll(true)
    setUpdateAnswers(undefined)
    setUpdateError(undefined)
    try { setUpdateAnswers(await window.perkos.nodes.updateAll()) }
    catch (failure) { setUpdateError(reason(failure)) }
    finally { setUpdatingAll(false) }
  }
  const updateReport = <div role="status" aria-label="Computer update requests" hidden={!updatingAll && updateError === undefined && updateAnswers === undefined}>
    {updatingAll && <p>Waiting for computers to answer…</p>}
    {updateError !== undefined && <p className="error-line">{updateError}</p>}
    {updateAnswers !== undefined && <ul>
      {updateAnswers.map(({ id, name, answer }) => <li key={id}>{name} · {updateAnswerText[answer]}</li>)}
    </ul>}
  </div>
  const [dialog, setDialog] = useState<{ node: NodeView; bot?: Bot }>()
  const [saved, setSaved] = useState<Record<string, SavedAgent[]>>({})
  const [chosen, setChosen] = useState<NodesMode | undefined>(readMode)
  // The first approval can update the roster before its poll returns. Keep the form mounted until it does.
  const mode: NodesMode = linkMode ?? chosen ?? (nodes.length > 0 ? 'map' : 'list')
  const setLinking = useCallback((busy: boolean) => setLinkMode(busy ? mode : undefined), [mode])
  const choose = (next: NodesMode): void => {
    setChosen(next)
    try { window.localStorage.setItem(MODE_KEY, next) } catch { /* The choice then lasts while the page is open. */ }
  }
  const slots = useCheckSlots(mode === 'map', nodes)
  const here: NetworkLocal = {
    id: local?.id || HERE,
    name: local?.name || computer.name || 'This computer',
    bots: local?.bots ?? [],
    runtimes: local?.runtimes ?? [],
    activity: local?.activity,
    version: computer.version,
    fingerprint: computer.fingerprint,
    versionCommit: computer.versionCommit,
  }
  const shownTeams = Object.fromEntries(Object.entries(teams).map(([id, team]) => [id, { ...team, bots: withSaved(team.bots, saved[id]) }]))
  for (const [id, entries] of Object.entries(saved)) {
    if (shownTeams[id] === undefined) shownTeams[id] = { bots: withSaved([], entries), runtimes: [] }
  }
  const model = networkModel({ local: here, nodes, teams: shownTeams, activity, projects: projects ?? [], slots: { ...slots.linked, ...(slots.here === undefined ? {} : { [here.id]: slots.here }) } })
  const [localComputer, ...linkedComputers] = model.computers
  const [selected, setSelected] = useState<{ id: string; botId?: string } | undefined>(() => focus && { id: focus.nodeId })
  useEffect(() => {
    if (focus === undefined || mode !== 'list') return
    const computer = document.getElementById('node-' + focus.nodeId)
    computer?.scrollIntoView?.({ block: 'start' })
    computer?.focus({ preventScroll: true })
  }, [focus, mode, nodes, here.id])
  const selectedComputer = model.computers.find(item => item.id === selected?.id) ?? model.computers[0]!
  const updatedAt = useUpdatedAt(local?.activity, activity)
  // Keep the returned agent visible until its computer's event stream catches up.
  useEffect(() => {
    setSaved(current => {
      let changed = false
      const next = Object.fromEntries(Object.entries(current).map(([nodeId, entries]) => {
        const pending = entries.filter(({ bot, previous }) => teams[nodeId]?.bots.find(item => item.id === bot.id) === previous)
        if (pending.length !== entries.length) changed = true
        return [nodeId, pending] as const
      }).filter(([, pending]) => pending.length > 0))
      return changed ? next : current
    })
  }, [teams, saved])
  const editAgent = (node: NodeView | undefined): ((bot: Bot) => void) | undefined => {
    if (onDevice) return undefined
    return node === undefined ? onEditLocal : bot => setDialog({ node, bot })
  }
  const fixFor = (node: NodeView | undefined, fix: FailureFix): (() => void) | undefined => {
    if (fix.kind === 'settings') return onSignIn
    if (fix.kind === 'task') return onTask === undefined ? undefined : () => onTask(fix.projectId, fix.taskId)
    if (node !== undefined && node.state !== 'online') return undefined
    const edit = editAgent(node)
    const bot = (node === undefined ? here.bots : shownTeams[node.id]?.bots)?.find(agent => agent.id === fix.agentId)
    return bot === undefined || edit === undefined ? undefined : () => edit(bot)
  }
  const online = nodes.filter(node => node.state === 'online').length
  return (
    <main className="stage overview nodes">
      <header className="stage-head">
        <span className="head-tile"><MonitorSmartphone aria-hidden="true" /></span>
        <div>
          <h1>Nodes</h1>
          <div className="source">{nodes.length === 0 ? 'Only this computer so far' : `${nodes.length} linked · ${online} online now`} · each node answers with its own subscriptions</div>
        </div>
        <div className="head-actions">
          {!onDevice && <button type="button" className="ghost" disabled={updatingAll} onClick={() => void updateAll()}>
            Update all computers
          </button>}
          <div className="segmented nodes-mode" role="radiogroup" aria-label="Show the nodes as">
            {(['list', 'map'] as const).map(item => (
              <button key={item} type="button" role="radio" aria-checked={mode === item} disabled={linking} tabIndex={mode === item ? 0 : -1} onClick={() => choose(item)}
                onKeyDown={event => {
                  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
                  event.preventDefault()
                  const next = mode === 'list' ? 'map' : 'list'
                  choose(next)
                  const group = event.currentTarget.parentElement
                  queueMicrotask(() => group?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus())
                }}>{item === 'list' ? 'List' : 'Map'}</button>
            ))}
          </div>
          {nodes.length > 0 && (
            <button type="button" className={adding ? 'ghost' : 'primary'} onClick={() => setAdding(open => !open)} aria-expanded={adding} disabled={linking}>
              <Link2 size={14} aria-hidden="true" /> {adding ? 'Close' : 'Link a node'}
            </button>
          )}
        </div>
      </header>
      {mode === 'map' ? (
        <div className="overview-scroll">
          {updateReport}
          {overview !== undefined && <RouterSummary overview={overview} />}
          {(adding || linking || nodes.length === 0) && <LinkForm first={nodes.length === 0} busy={linking} setBusy={setLinking} onLinked={finishAdding} />}
          <div className="netmap-wrap">
            <NetworkMap nodes={nodes} model={model} selectedId={selectedComputer.id} updatedAt={updatedAt}
              onSelect={(id, botId) => setSelected({ id, ...(botId === undefined ? {} : { botId }) })}
              renderPanel={numbers => <NetworkPanel
                key={selectedComputer.id}
                computer={selectedComputer}
                latestBuild={latestBuild}
                merger={model.mergerNamed && model.mergerId === selectedComputer.id}
                picked={selected?.id === selectedComputer.id ? selected.botId : undefined}
                canEdit={!onDevice && (selectedComputer.here ? onEditLocal !== undefined : selectedComputer.online)}
                onAdd={selectedComputer.here ? () => setAddingLocalAgent(true) : undefined}
                stats={statsFor(selectedComputer.node)}
                numbers={numbers}
                today={<>
                  {selectedComputer.here && localUpdate}
                  {loadPanel(selectedComputer.node?.id, !selectedComputer.online)}
                  {routing(selectedComputer.here ? overview?.computer.id ?? local?.id : selectedComputer.id, selectedComputer.online)}
                  {selectedComputer.node && <LinkedBuilderLimit node={selectedComputer.node} />}
                  <NodeToday stats={statsFor(selectedComputer.node)} offline={!selectedComputer.online} onFix={fix => fixFor(selectedComputer.node, fix)} />
                </>}
                onChat={bot => onChat(selectedComputer.here ? undefined : selectedComputer.id, bot.id)}
                onEdit={bot => {
                  if (selectedComputer.here) onEditLocal?.(bot)
                  else if (selectedComputer.node !== undefined) setDialog({ node: selectedComputer.node, bot })
                }}
              />}
            />
          </div>
        </div>
      ) : (
      <div className="overview-scroll">
        {updateReport}
        {overview !== undefined && <RouterSummary overview={overview} />}
        <section className="computer" aria-label="This computer" id={`node-${here.id}`} tabIndex={-1}>
          <header className="computer-head">
            <div>
              <h2 title={computer.versionCommit}>{computerLabel(computer.name ?? 'This computer', { version: computer.version })}</h2>
              <span>{buildStatus(computer.version, latestBuild)}</span>
              <span>This computer</span>
              <NodeFingerprint value={computer.fingerprint} local />
              <span>{countsText(stateCounts(localComputer!.agents))}</span>
              {localUpdate}
            </div>
            {loadPanel()}
            {routing(overview?.computer.id ?? local?.id, true)}
          </header>
          <NodeToday stats={statsFor()} onFix={fix => fixFor(undefined, fix)} />
          <div className="computer-empty">
            <button type="button" className="ghost" onClick={() => setAddingLocalAgent(true)}>Add an agent</button>
          </div>
          {local !== undefined && <AgentList stats={statsFor()} team={local} agents={localComputer!.agents} showTaskCounts onChat={onChat} onEdit={onDevice ? undefined : onEditLocal} />}
        </section>
        {(adding || linking || nodes.length === 0) && <LinkForm first={nodes.length === 0} busy={linking} setBusy={setLinking} onLinked={finishAdding} />}
        {nodes.map((node, index) => (
          <section key={node.id} className="computer" data-state={node.state} data-problem={node.problem !== undefined} style={{ animationDelay: `${index * 60}ms` }} aria-label={node.name} id={`node-${node.id}`} tabIndex={-1}>
            <header className="computer-head">
              <span className="devices-dot" data-online={node.state === 'online'} aria-hidden="true" />
              <div>
                <h2 title={node.versionCommit}>{computerLabel(node.name, node)}</h2>
                <span>{buildStatus(node.version, latestBuild)}</span>
                <span>{nodeLine(node)}</span>
                <span>{encryptionLine(node)}</span>
                <NodeFingerprint value={node.fingerprint} />
                {node.state === 'online' && activity?.[node.id] !== undefined && <span>{countsText(stateCounts(linkedComputers[index]!.agents))}</span>}
                {node.updateError && <pre>{node.updateError.split('\n').slice(1).join('\n')}</pre>}
              </div>
              <code className="computer-url">{node.url.replace(/^https?:\/\//, '')}</code>
              <UnlinkButton node={node} />
              {loadPanel(node.id, node.state !== 'online')}
              {routing(node.id, node.state === 'online')}
            </header>
            <LinkedBuilderLimit node={node} />
            <NodeToday stats={statsFor(node)} offline={node.state !== 'online'} onFix={fix => fixFor(node, fix)} />
            <div className="computer-empty">
              <button type="button" className="ghost" disabled={node.state !== 'online' || node.permissionEnded !== undefined}
                aria-describedby={node.state !== 'online' || node.permissionEnded !== undefined ? `add-agent-${node.id}` : undefined}
                onClick={() => setDialog({ node })}>Add an agent</button>
              {node.permissionEnded !== undefined
                ? <p id={`add-agent-${node.id}`}>This link’s permission ended on {new Date(node.permissionEnded).toLocaleString()}.</p>
                : node.state !== 'online' && <p id={`add-agent-${node.id}`}>Connect {node.name} to add an agent.</p>}
            </div>
            <AgentList stats={statsFor(node)} node={node} team={shownTeams[node.id]} agents={linkedComputers[index]!.agents} showTaskCounts={activity?.[node.id] !== undefined} onChat={onChat} onEdit={onDevice ? undefined : bot => setDialog({ node, bot })} />
          </section>
        ))}
      </div>
      )}
      {linkedNotice !== undefined && <p className="notice link-notices" role="status">{linkedNotice} <button type="button" className="ghost" onClick={() => setLinkedNotice(undefined)}>Dismiss</button></p>}
      {addingLocalAgent && <BotDialog runtimes={here.runtimes} onClose={() => setAddingLocalAgent(false)} onSaved={() => setAddingLocalAgent(false)} />}
      {dialog !== undefined && <BotDialog key={dialog.node.id} computer={dialog.node} {...(dialog.bot === undefined ? {} : { bot: dialog.bot })} runtimes={[]} onClose={() => setDialog(undefined)} onSaved={bot => {
        const nodeId = dialog.node.id
        const previous = teams[nodeId]?.bots.find(item => item.id === bot.id)
        setSaved(current => ({ ...current, [nodeId]: [...(current[nodeId] ?? []).filter(item => item.bot.id !== bot.id), { bot, previous }] }))
        setDialog(undefined)
      }} />}
    </main>
  )
}

function AgentList({ stats, node, team, agents, showTaskCounts, onChat, onEdit }: {
  stats: ActivityStats | undefined
  node?: NodeView
  team: NodeTeam | undefined
  agents: NetworkAgent[]
  showTaskCounts: boolean
  onChat: (nodeId: string | undefined, botId: string) => void
  onEdit: ((bot: Bot) => void) | undefined
}) {
  const editHint = useId()
  const online = node === undefined || node.state === 'online'
  if (agents.length === 0 && team === undefined) return <p className="computer-empty">Loading its agents…</p>
  if (agents.length === 0) {
    return <p className="computer-empty">{node === undefined ? 'No agents on this computer yet.' : online ? `No agents on ${node.name} yet. Add an agent here.` : `Nothing saved from ${node.name} yet. Its agents show once it is online.`}</p>
  }
  return (
    <ul className="overview-grid computer-agents">
      {agents.map(({ bot, busy, doing, load, model }) => {
        const runtime = team?.runtimes.find(item => item.id === bot.runtime)
        const week = stats?.week[bot.id]
        const waiting = node?.queued.filter(item => item.botId === bot.id).length ?? 0
        return (
          <li key={bot.id}>
            <article className="agent-card computer-agent">
              <button type="button" className="agent-card-main" onClick={() => onChat(node?.id, bot.id)} aria-label={`Chat with ${bot.name}${node === undefined ? '' : ` on ${node.name}`}`}>
                <AgentOrb name={bot.name} role={bot.role} {...(bot.avatar === undefined ? {} : { avatar: bot.avatar })} size={52} status={online && runtime?.state === 'ready' ? 'available' : null} thinking={busy} />
                <span className="agent-card-text">
                  <span className="agent-card-name">{bot.name}</span>
                  <span className="agent-card-role">{bot.role === '' ? 'Generalist' : bot.role}</span>
                  <span className="agent-card-model" title={`${runtime?.label ?? bot.runtime}${model === '' ? '' : ` · ${model}`}`}>
                    <i className="dot" data-state={online ? runtime?.state ?? 'unavailable' : 'unavailable'} />
                    <span>{runtime?.label ?? bot.runtime}{model === '' ? '' : ` · ${model}`}</span>
                  </span>
                </span>
              </button>
              <p className="agent-card-doing" data-busy={busy}>{doing}</p>
              {online && showTaskCounts && <AgentTaskCounts load={load} done={stats === undefined ? undefined : week?.done ?? 0} />}
              <CommandStatus bot={bot} />
              <AgentWeekLine week={week} role={bot.role} />
              {onEdit !== undefined && node?.state === 'offline' && <p className="hint" id={`${editHint}-${bot.id}`}>Connect {node.name} to edit its agents.</p>}
              <footer className="agent-card-foot">
                {waiting > 0 && <span className="computer-waiting">{waiting} waiting</span>}
                <button type="button" className="ghost icon-label" onClick={() => onChat(node?.id, bot.id)}><MessageSquare aria-hidden="true" />Chat</button>
                {onEdit !== undefined && <button type="button" className="ghost" disabled={!online} aria-describedby={!online ? `${editHint}-${bot.id}` : undefined} onClick={() => onEdit(bot)}>Edit</button>}
              </footer>
            </article>
          </li>
        )
      })}
    </ul>
  )
}

function UnlinkButton({ node }: { node: NodeView }) {
  const [asking, setAsking] = useState(false)
  const waiting = node.queued.length
  if (!asking) return <button type="button" className="ghost computer-unlink" onClick={() => setAsking(true)} title={`Stop using ${node.name} from here`}><Unlink size={14} aria-hidden="true" /> Unlink</button>
  return (
    <span className="computer-confirm" role="group" aria-label={`Unlink ${node.name}`}>
      <span>{waiting === 0 ? 'Unlink?' : `Unlink and drop ${waiting} waiting ${waiting === 1 ? 'message' : 'messages'}?`}</span>
      <button type="button" className="ghost danger" onClick={() => void window.perkos.nodes.unlink(node.id)}>Unlink</button>
      <button type="button" className="ghost" onClick={() => setAsking(false)}>Keep</button>
    </span>
  )
}

function LinkForm({ first, busy, setBusy, onLinked }: {
  first: boolean; busy: boolean; setBusy: (busy: boolean) => void; onLinked: (name: string) => void
}) {
  const [address, setAddress] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | undefined>()
  const [waiting, setWaiting] = useState<LinkWaiting>()
  const [cancelling, setCancelling] = useState(false)
  useEffect(() => {
    if (waiting === undefined) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const poll = (): void => {
      void window.perkos.nodes.finishLink(waiting.id).then(node => {
        if (!active) return
        if (node === undefined) {
          timer = setTimeout(poll, 1500)
          return
        }
        setWaiting(undefined)
        setBusy(false)
        setAddress('')
        setCode('')
        onLinked(waiting.name)
      }, (failure: unknown) => {
        if (!active) return
        setWaiting(undefined)
        setBusy(false)
        setError(reason(failure))
      })
    }
    timer = setTimeout(poll, 1500)
    return () => { active = false; clearTimeout(timer) }
  }, [waiting, onLinked, setBusy])
  const submit = (): void => {
    if (busy) return
    setBusy(true)
    setError(undefined)
    window.perkos.nodes.link(address, code.replace(/\D/g, '')).then(setWaiting, (failure: unknown) => {
      setError(reason(failure))
      setBusy(false)
    })
  }
  return (
    <section className="computer-link" aria-labelledby="link-title">
      <div className="computer-link-text">
        <h2 id="link-title">{first ? 'Use your other computers from here' : 'Link a node'}</h2>
        <p>Each computer runs its own agents, with the subscriptions signed in there and its own folders. Linked, you use them from this window; they keep working on their computer while this one is offline, and what you write waits here until it can go.</p>
        <ol>
          <li>On the other computer, open PerkOS Runtime, then Settings, Devices.</li>
          <li>Choose <b>Turn on</b>, then <b>Invite a computer</b>.</li>
          <li>Type the address and the code it shows here.</li>
        </ol>
        <p className="computer-link-account"><b>Same PerkOS account on both?</b> Turn Devices on there, type its address here and leave the code empty. The two computers know each other by the account.</p>
      </div>
      <form className="computer-link-form" onSubmit={event => { event.preventDefault(); submit() }}>
        <div className="field">
          <label htmlFor="link-address">Address or name</label>
          <input id="link-address" value={address} disabled={busy} placeholder="http://100.64.0.2:3170" autoComplete="off" spellCheck={false} onChange={event => setAddress(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="link-code">Code</label>
          <input id="link-code" value={code} disabled={busy} placeholder="123 456, or empty with the same account" inputMode="numeric" autoComplete="one-time-code" maxLength={7} onChange={event => setCode(event.target.value)} />
        </div>
        {error !== undefined && <p className="error-line" role="alert">{error}</p>}
        {waiting !== undefined && <div className="link-waiting">
          <p role="status">Waiting for approval on {waiting.name}. Give it this number: <strong>{waiting.check.slice(0, 3)} {waiting.check.slice(3)}</strong></p>
          <p>Inviting computer’s fingerprint <code>{waiting.fingerprint}</code></p>
          <button type="button" className="ghost" disabled={cancelling} onClick={async () => {
            setCancelling(true)
            try {
              if (await window.perkos.nodes.cancelLink(waiting.id)) {
                setWaiting(undefined)
                setBusy(false)
                setError(undefined)
              }
            } catch (failure) {
              setError(reason(failure))
            } finally {
              setCancelling(false)
            }
          }}>Cancel</button>
        </div>}
        <button type="submit" className="primary" disabled={busy || address.trim() === '' || ![0, 6].includes(code.replace(/\D/g, '').length)}>{busy ? 'Linking…' : 'Link'}</button>
      </form>
    </section>
  )
}
