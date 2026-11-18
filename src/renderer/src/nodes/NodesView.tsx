import { agentModel } from '../../../shared/model'
import { computerLabel, useComputer } from './useComputer'
import { useEffect, useId, useState } from 'react'
import { Link2, MessageSquare, MonitorSmartphone, Unlink } from 'lucide-react'
import type { Bot, NodeView } from '../../../shared/contract'
import { AgentOrb } from '../avatars/AgentOrb'
import { BotDialog } from '../BotDialog'
import { useOnDevice } from '../remote/device'
import { ago, type NodeTeam } from './useNodes'
import { NodeLoadPanel } from './NodeLoadPanel'
import type { NodeLoads } from './useNodeLoad'
import { agentActivity, type AgentActivity } from '../agents/agentActivity'
import { AgentTaskCounts } from '../agents/AgentTaskCounts'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

interface SavedAgent {
  bot: Bot
  previous: Bot | undefined
}

/** What a linked computer is doing, in one line. */
export function nodeLine(node: NodeView): string {
  const waiting = node.queued.filter(item => item.state === 'waiting').length
  const queue = waiting === 0 ? '' : ` · ${waiting} ${waiting === 1 ? 'message waits' : 'messages wait'} to go`
  if (node.updatingTo) return node.updatePending ? `Update to ${node.updatingTo} waits for merges to settle` : `Updating to ${node.updatingTo} after the current runs`
  if (node.updateError) return node.updateError.split('\n')[0] ?? node.updateError
  if (node.problem !== undefined) return node.problem
  return node.state === 'online' ? `Connected now${queue}` : `Offline, last seen ${ago(node.lastSeenAt)}. It reconnects by itself${queue}.`
}

/**
 * Nodes: the person's other computers with PerkOS Runtime, linked from this one. Each runs its
 * own agents with its own subscriptions and folders; they are used from here,
 * and keep working there while this computer is offline.
 */
export function NodesView({ nodes, teams, loads, activity, local, onChat }: {
  nodes: NodeView[]
  teams: Record<string, NodeTeam>
  activity?: Record<string, AgentActivity>
  loads?: NodeLoads | undefined
  local?: { team: NodeTeam; activity: AgentActivity; onEdit: (bot: Bot) => void }
  onChat: (nodeId: string | undefined, botId: string) => void
}) {
  const computer = useComputer()
  const [updateError, setUpdateError] = useState('')
  const [adding, setAdding] = useState(false)
  const onDevice = useOnDevice()
  const [dialog, setDialog] = useState<{ node: NodeView; bot?: Bot }>()
  const [saved, setSaved] = useState<Record<string, SavedAgent[]>>({})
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
  const online = nodes.filter(node => node.state === 'online').length
  return (
    <main className="stage overview nodes">
      <header className="stage-head">
        <span className="head-tile"><MonitorSmartphone aria-hidden="true" /></span>
        <div>
          <h1>Nodes</h1>
          <div className="source">{nodes.length === 0 ? 'Only this computer so far' : `${nodes.length} linked · ${online} online now`} · each node answers with its own subscriptions</div>
        </div>
        {nodes.length > 0 && (
          <div className="head-actions">
            <button type="button" className={adding ? 'ghost' : 'primary'} onClick={() => setAdding(open => !open)} aria-expanded={adding}>
              <Link2 size={14} aria-hidden="true" /> {adding ? 'Close' : 'Link a node'}
            </button>
          </div>
        )}
      </header>
      <div className="overview-scroll">
        <section className="computer">
          <header className="computer-head">
            <div>
              <h2>{computerLabel(computer.name ?? 'This computer', computer)}</h2>
              <span>This computer</span>
              {onDevice && computer.keepLatest && computer.updatingTo && <button type="button" className="ghost" onClick={() => {
                setUpdateError('')
                void window.perkos.nodes.updateNow().catch(failure => setUpdateError(String(failure)))
              }}>Update now</button>}
              {computer.updateError && <pre role="alert">{computer.updateError}</pre>}
              {updateError && <p role="alert">{updateError}</p>}
            </div>
            {loads !== undefined && <NodeLoadPanel load={loads.local} />}
          </header>
          {local !== undefined && local.team.bots.length > 0 && <AgentList team={local.team} activity={local.activity} onChat={onChat} onEdit={onDevice ? undefined : local.onEdit} />}
        </section>
        {(adding || nodes.length === 0) && <LinkForm first={nodes.length === 0} onLinked={() => setAdding(false)} />}
        {nodes.map((node, index) => (
          <section key={node.id} className="computer" data-state={node.state} data-problem={node.problem !== undefined} style={{ animationDelay: `${index * 60}ms` }} aria-label={node.name}>
            <header className="computer-head">
              <span className="devices-dot" data-online={node.state === 'online'} aria-hidden="true" />
              <div>
                <h2>{computerLabel(node.name, node)}</h2>
                <span>{nodeLine(node)}</span>
                {node.updateError && <pre>{node.updateError.split('\n').slice(1).join('\n')}</pre>}
              </div>
              <code className="computer-url">{node.url.replace(/^https?:\/\//, '')}</code>
              <UnlinkButton node={node} />
              {loads !== undefined && <NodeLoadPanel load={loads.linked[node.id]} offline={node.state !== 'online'} />}
            </header>
            <div className="computer-empty">
              <button type="button" className="ghost" disabled={node.state !== 'online'} aria-describedby={node.state !== 'online' ? `add-agent-${node.id}` : undefined} onClick={() => setDialog({ node })}>Add an agent</button>
              {node.state !== 'online' && <p id={`add-agent-${node.id}`}>Connect {node.name} to add an agent.</p>}
            </div>
            <AgentList node={node} team={teams[node.id]} activity={activity?.[node.id]} saved={saved[node.id]} onChat={onChat} onEdit={onDevice ? undefined : bot => setDialog({ node, bot })} />
          </section>
        ))}
      </div>
      {dialog !== undefined && <BotDialog key={dialog.node.id} computer={dialog.node} {...(dialog.bot === undefined ? {} : { bot: dialog.bot })} runtimes={[]} onClose={() => setDialog(undefined)} onSaved={bot => {
        const nodeId = dialog.node.id
        const previous = teams[nodeId]?.bots.find(item => item.id === bot.id)
        setSaved(current => ({ ...current, [nodeId]: [...(current[nodeId] ?? []).filter(item => item.bot.id !== bot.id), { bot, previous }] }))
        setDialog(undefined)
      }} />}
    </main>
  )
}

function AgentList({ node, team, activity, saved, onChat, onEdit }: {
  node?: NodeView
  team: NodeTeam | undefined
  activity: AgentActivity | undefined
  saved?: SavedAgent[] | undefined
  onChat: (nodeId: string | undefined, botId: string) => void
  onEdit: ((bot: Bot) => void) | undefined
}) {
  const editHint = useId()
  const online = node?.state !== 'offline'
  const bots = new Map(team?.bots.map(bot => [bot.id, bot]))
  for (const { bot, previous } of saved ?? []) {
    if (bots.get(bot.id) === previous) bots.set(bot.id, bot)
  }
  if (bots.size === 0 && team === undefined) return <p className="computer-empty">Loading its agents…</p>
  if (bots.size === 0 && node !== undefined) {
    return <p className="computer-empty">{node.state === 'online' ? `No agents on ${node.name} yet. Add an agent here.` : `Nothing saved from ${node.name} yet. Its agents show once it is online.`}</p>
  }
  return (
    <ul className="overview-grid computer-agents">
      {[...bots.values()].map(bot => {
        const runtime = team?.runtimes.find(item => item.id === bot.runtime)
        const { busy, doing, load } = agentActivity(bot.id, activity, runtime, node)
        const model = agentModel(bot)
        const waiting = node?.queued.filter(item => item.botId === bot.id).length ?? 0
        return (
          <li key={bot.id}>
            <article className="agent-card computer-agent">
              <button type="button" className="agent-card-main" onClick={() => onChat(node?.id, bot.id)} aria-label={`Chat with ${bot.name}${node === undefined ? '' : ` on ${node.name}`}`}>
                <AgentOrb name={bot.name} role={bot.role} {...(bot.avatar === undefined ? {} : { avatar: bot.avatar })} size={52} status={online && runtime?.state === 'ready' ? 'available' : null} />
                <span className="agent-card-text">
                  <span className="agent-card-name">{bot.name}</span>
                  <span className="agent-card-role">{bot.role === '' ? 'Generalist' : bot.role}</span>
                  <span className="agent-card-model" title={`${runtime?.label ?? bot.runtime}${model === '' ? '' : ` · ${model}`}`}>
                    <i className="dot" data-state={online ? runtime?.state ?? 'unavailable' : 'unavailable'} />
                    <span>{runtime?.label ?? bot.runtime}{model === '' ? '' : ` · ${model}`}</span>
                  </span>
                </span>
              </button>
              {(activity !== undefined || !online) && <p className="agent-card-doing" data-busy={busy}>{doing}</p>}
              {online && (node === undefined || activity !== undefined) && <AgentTaskCounts load={load} />}
              {bot.commandOutcome === 'denied' && <p className="agent-card-doing">Cannot run commands</p>}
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

function LinkForm({ first, onLinked }: { first: boolean; onLinked: () => void }) {
  const [address, setAddress] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const submit = (): void => {
    setBusy(true)
    setError(undefined)
    window.perkos.nodes.link(address, code.replace(/\D/g, '')).then(() => {
      setAddress('')
      setCode('')
      onLinked()
    }, (failure: unknown) => setError(reason(failure))).finally(() => setBusy(false))
  }
  return (
    <section className="computer-link" aria-labelledby="link-title">
      <div className="computer-link-text">
        <h2 id="link-title">{first ? 'Use your other computers from here' : 'Link a node'}</h2>
        <p>Each computer runs its own agents, with the subscriptions signed in there and its own folders. Linked, you use them from this window; they keep working on their computer while this one is offline, and what you write waits here until it can go.</p>
        <ol>
          <li>On the other computer, open PerkOS Runtime, then Settings, Devices.</li>
          <li>Choose <b>Turn on</b>, then <b>Pair a device</b>.</li>
          <li>Type the address and the code it shows here.</li>
        </ol>
        <p className="computer-link-account"><b>Same PerkOS account on both?</b> Turn Devices on there, type its address here and leave the code empty. The two computers know each other by the account.</p>
      </div>
      <form className="computer-link-form" onSubmit={event => { event.preventDefault(); submit() }}>
        <div className="field">
          <label htmlFor="link-address">Address or name</label>
          <input id="link-address" value={address} placeholder="http://100.64.0.2:3170" autoComplete="off" spellCheck={false} onChange={event => setAddress(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="link-code">Code</label>
          <input id="link-code" value={code} placeholder="123 456, or empty with the same account" inputMode="numeric" autoComplete="one-time-code" maxLength={7} onChange={event => setCode(event.target.value)} />
        </div>
        {error !== undefined && <p className="error-line" role="alert">{error}</p>}
        {/* Six digits, or none at all: with no code the two computers link by the account they share. */}
        <button type="submit" className="primary" disabled={busy || address.trim() === '' || ![0, 6].includes(code.replace(/\D/g, '').length)}>{busy ? 'Linking…' : 'Link'}</button>
      </form>
    </section>
  )
}
