import { NodeFingerprint } from './NodeFingerprint'
import { LocalUpdate, MergeUpdateWait } from './LocalUpdate'
import { CommandStatus } from './CommandStatus'
import { buildStatus, latestKnownBuild } from '../../../shared/build-version'
import { computerLabel, useComputer } from './useComputer'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Link2, MessageSquare, MonitorSmartphone, Unlink } from 'lucide-react'
import type { Bot, CheckSlots, ComputerUpdateAnswer, NodeUnlinkCleanup, NodeView, Project, UpdateAnswer } from '../../../shared/contract'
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
import { encryptionKeyChangedLine, encryptionLine, nodeLine } from './nodeLine'
import { countsText, networkModel, stateCounts, type NetworkAgent, type NetworkLocal } from './networkModel'
import { NetworkMap, NetworkPanel } from './NetworkMap'
import { ComputerRouting, RouterSummary, useRouterOverview } from './RouterOverview'
import { useBuilderIdle } from './useBuilderIdle'
import { JoinComputer } from './JoinComputer'
import { InviteComputer } from '../settings/InviteComputer'
import { LinkedBuilderLimit } from './LinkedBuilderLimit'
import { DiskUse } from './DiskUse'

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

type UnsignedComputer = { id: string; name: string }

function useUnsignedComputers(): UnsignedComputer[] {
  const [computers, setComputers] = useState<UnsignedComputer[]>([])
  useEffect(() => {
    let request = 0
    const refresh = (): void => {
      const current = ++request
      // Silent: keep the last report if refreshing the local computer's status fails.
      void window.perkos.nodes.self().then((computer: { name: string; unsignedComputers?: UnsignedComputer[] }) => {
        if (current === request) setComputers(computer.unsignedComputers ?? [])
      }).catch(() => undefined)
    }
    refresh()
    const stop = window.perkos.onEvent(event => {
      if (event.type === 'oplog' || event.type === 'nodes' || event.type === 'remote') refresh()
    })
    return () => { request += 1; stop() }
  }, [])
  return computers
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
    // Silent: use the default mode if storage is unavailable.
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
  const diskPanel = (node?: NodeView) => <DiskUse key={node?.id} store={loadStore} node={node} fixture={loads} />
  const computer: ReturnType<typeof useComputer> & {
    missingOwnedLinks?: Array<{ computers: [{ id: string; name: string }, { id: string; name: string }]; unconfirmed?: true }>
  } = useComputer()
  const missingLinks = computer.missingOwnedLinks ?? []
  const unsignedComputers = useUnsignedComputers()
  const unsignedReport = unsignedComputers.length > 0 && <section className="notice" aria-label="Unsigned changes" role="status">
    <p>Computers whose last change was unsigned</p>
    <ul>{unsignedComputers.map(({ id, name }) => <li key={id}>{name}</li>)}</ul>
  </section>
  const linkReport = missingLinks.length > 0 && <section className="notice" aria-label="Own computer links" role="status">
    <ul>
      {missingLinks.map(({ computers: [first, second], unconfirmed }) =>
        <li key={`${first.id}/${second.id}`}>{first.name} and {second.name} · {unconfirmed ? 'Direct link unconfirmed' : 'Missing direct link'}</li>)}
    </ul>
  </section>
  const latestBuild = latestKnownBuild([computer, ...nodes])
  const overview = useRouterOverview()
  const workload = useBuilderIdle()
  const routing = (id: string | undefined, online: boolean) => id === undefined ? null :
    <ComputerRouting overview={overview} id={id} computer={online ? workload?.computers.find(node => node.id === id) : undefined} />
  const statsFor = useActivityStats(nodes)
  const localUpdate = <LocalUpdate computer={computer} />
  const [linkScreen, setLinkScreen] = useState<'invite' | 'join' | null>()
  const [linkMode, setLinkMode] = useState<NodesMode>()
  const linking = linkMode !== undefined
  const activeLinkScreen = linkScreen === undefined && nodes.length === 0 ? 'join' : linkScreen
  const [linkedNotice, setLinkedNotice] = useState<string>()
  const finishAdding = useCallback((name: string) => {
    setLinkScreen(null)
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
  const [unlinking, setUnlinking] = useState<NodeView>()
  const [saved, setSaved] = useState<Record<string, SavedAgent[]>>({})
  const [chosen, setChosen] = useState<NodesMode | undefined>(readMode)
  // The first approval can update the roster before its poll returns. Keep the form mounted until it does.
  const mode: NodesMode = linkMode ?? chosen ?? (nodes.length > 0 ? 'map' : 'list')
  const setLinking = useCallback((busy: boolean) => setLinkMode(busy ? mode : undefined), [mode])
  const linkPanel = onDevice ? null : activeLinkScreen === 'invite' ? <InviteComputer standalone />
    : (activeLinkScreen === 'join' || linking) ? <JoinComputer busy={linking} setBusy={setLinking} onLinked={finishAdding} /> : null
  const choose = (next: NodesMode): void => {
    setChosen(next)
    try { window.localStorage.setItem(MODE_KEY, next) } catch { /* Silent: the mode still changes for this session. */ }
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
          {!onDevice && (['invite', 'join'] as const).map(screen => (
            <button key={screen} type="button" className={activeLinkScreen === screen ? 'primary' : 'ghost'}
              onClick={() => setLinkScreen(activeLinkScreen === screen ? null : screen)}
              aria-expanded={activeLinkScreen === screen} disabled={linking}>
              {screen === 'invite' && <Link2 size={14} aria-hidden="true" />} {screen === 'invite' ? 'Invite a computer' : 'Join a computer'}
            </button>
          ))}
        </div>
      </header>
      {mode === 'map' ? (
        <div className="overview-scroll">
          {updateReport}
          {linkReport}
          {unsignedReport}
          {overview !== undefined && <RouterSummary overview={overview} />}
          {linkPanel}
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
                  {diskPanel(selectedComputer.node)}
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
        {unsignedReport}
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
            {diskPanel()}
            {loadPanel()}
            {routing(overview?.computer.id ?? local?.id, true)}
          </header>
          <NodeToday stats={statsFor()} onFix={fix => fixFor(undefined, fix)} />
          <div className="computer-empty">
            <button type="button" className="ghost" onClick={() => setAddingLocalAgent(true)}>Add an agent</button>
          </div>
          {local !== undefined && <AgentList stats={statsFor()} team={local} agents={localComputer!.agents} showTaskCounts onChat={onChat} onEdit={onDevice ? undefined : onEditLocal} />}
        </section>
        {linkReport}
        {linkPanel}
        {nodes.map((node, index) => (
          <section key={node.id} className="computer" data-state={node.state} data-problem={node.problem !== undefined} style={{ animationDelay: `${index * 60}ms` }} aria-label={node.name} id={`node-${node.id}`} tabIndex={-1}>
            <header className="computer-head">
              <span className="devices-dot" data-online={node.state === 'online'} aria-hidden="true" />
              <div>
                <h2 title={node.versionCommit}>{computerLabel(node.name, node)}</h2>
                <span>{buildStatus(node.version, latestBuild)}</span>
                <span>{nodeLine(node)}</span>
                {node.state === 'online' && <MergeUpdateWait computer={node} />}
                <span>{encryptionLine(node)}</span>
                {node.encryptionKeyChanged !== undefined && <span>{encryptionKeyChangedLine(node)}</span>}
                <NodeFingerprint value={node.fingerprint} />
                {node.state === 'online' && activity?.[node.id] !== undefined && <span>{countsText(stateCounts(linkedComputers[index]!.agents))}</span>}
                {node.updateError && <pre>{node.updateError.split('\n').slice(1).join('\n')}</pre>}
              </div>
              <code className="computer-url">{node.url.replace(/^https?:\/\//, '')}</code>
              {!onDevice && <button type="button" className="ghost computer-unlink" onClick={() => setUnlinking(node)} title={`End the link with ${node.name}`}><Unlink size={14} aria-hidden="true" /> Unlink</button>}
              {diskPanel(node)}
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
      {unlinking !== undefined && <UnlinkDialog node={unlinking} onClose={() => setUnlinking(undefined)} />}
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
              <CommandStatus bot={bot} {...(onEdit === undefined ? {} : { retry: { computerId: node?.id, disabled: !online } })} />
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

function UnlinkDialog({ node, onClose }: { node: NodeView; onClose: () => void }) {
  const title = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [cleanup, setCleanup] = useState<NodeUnlinkCleanup>()
  const [readyOffer, setReadyOffer] = useState<NodeUnlinkCleanup>()
  const unavailable = cleanup?.unavailable === true
  const canRemove = cleanup !== undefined && !unavailable && cleanup === readyOffer
  useEffect(() => {
    if (cleanup === undefined || unavailable) return
    const timer = setTimeout(() => setReadyOffer(cleanup), 500)
    return () => clearTimeout(timer)
  }, [cleanup, unavailable])

  const confirm = async (): Promise<void> => {
    if (busy || (cleanup !== undefined && !unavailable && !canRemove)) return
    setBusy(true)
    setError(undefined)
    try {
      const offer = cleanup === undefined ? await window.perkos.nodes.unlink(node.id)
        : await window.perkos.nodes.cleanUnlinkedKnowledge(node.id, cleanup.revision)
      if (offer === undefined) onClose()
      else {
        setCleanup(offer)
        if (cleanup !== undefined && !unavailable) setError('The items changed. Review the updated list before removing them.')
      }
    } catch (failure) {
      setError(reason(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="scrim" role="presentation" onKeyDown={event => { if (event.key === 'Escape' && !busy) onClose() }}>
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby={title}>
        <h2 id={title}>{cleanup === undefined ? `Unlink ${node.name}?` : `${node.name} was unlinked`}</h2>
        {cleanup === undefined && <p className="dialog-lead">This ends the link to {node.name}.</p>}
        {unavailable && <p className="dialog-lead">The list of notes and sync history to remove is unavailable.</p>}
        {cleanup !== undefined && !unavailable && <>
          {cleanup.notes.length > 0 && <p className="dialog-lead">Removing these notes permanently deletes their local copies.</p>}
          <ul>
            {cleanup.notes.map(note => <li key={`${note.scopeId}:${note.id}`}>{note.title} · {note.scope}</li>)}
            {cleanup.syncHistory && <li>Saved sync history for {node.name}, including sync copies used only by that computer</li>}
          </ul>
          <button type="button" className="danger" disabled={busy || !canRemove} onClick={() => void confirm()}>
            Remove from this computer
          </button>
        </>}
        {error !== undefined && <p className="error-line" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button key={cleanup === undefined ? 'cancel' : 'keep'} type="button" className="ghost" disabled={busy} onClick={onClose} autoFocus>
            {cleanup === undefined ? 'Cancel' : 'Keep everything'}
          </button>
          {cleanup === undefined && <button key="unlink" type="button" className="danger" disabled={busy} onClick={() => void confirm()}>Unlink</button>}
          {unavailable && <button key="retry" type="button" disabled={busy} onClick={() => void confirm()}>Try again</button>}
        </div>
      </div>
    </div>
  )
}
