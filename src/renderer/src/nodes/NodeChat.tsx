import { agentModel } from '../../../shared/model'
import { useCallback, useEffect, useRef, useState } from 'react'
import { CloudOff, FolderOpen, MonitorSmartphone, X } from 'lucide-react'
import type { Bot, ChatMessage, CoreEvent, FolderInfo, LiveTurnView, NodeView, QueuedMessage, RuntimeStatus } from '../../../shared/contract'
import { SPARKY_AVATAR } from '../../../shared/avatars'
import { withoutAction, withoutActions } from '../../../shared/sparky-actions'
import { AgentOrb } from '../avatars/AgentOrb'
import { AnswerText, Conversation, type LiveTurn } from '../chat/Conversation'
import { ProposalCard } from '../chat/ProposalCard'
import { FolderPathField } from '../chat/FolderPath'
import { useOnDevice } from '../remote/device'
import { ago } from './useNodes'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

const toLive = (turn: LiveTurnView): LiveTurn => ({ botId: turn.botId, turnId: turn.turnId, source: turn.source, text: turn.text, tools: turn.tools, approvals: turn.approvals, ...(turn.status === undefined ? {} : { status: turn.status }) })

/**
 * A chat with an agent on a linked computer. The agent answers there, with
 * that computer's subscription and folder; this window shows it. What the
 * person writes waits on this computer until the other one has it, so it
 * can be written on a plane and go when the network is back.
 */
export function NodeChat({ node, bot, runtime }: { node: NodeView; bot: Bot; runtime: RuntimeStatus | undefined }) {
  const [history, setHistory] = useState<ChatMessage[]>([])
  const [live, setLive] = useState<LiveTurn | undefined>()
  const [notice, setNotice] = useState<string | undefined>()
  const [folder, setFolder] = useState<string | undefined>()
  const online = node.state === 'online'
  const queued = node.queued.filter(item => item.botId === bot.id)
  const model = agentModel(bot)
  const face = bot.avatar === undefined ? {} : { avatar: bot.avatar }

  const load = useCallback((): void => {
    window.perkos.nodes.call<ChatMessage[]>(node.id, 'chats.history', [bot.id]).then(setHistory, (error: unknown) => setNotice(reason(error)))
    window.perkos.nodes.call<string | undefined>(node.id, 'chats.folder', [bot.id]).then(setFolder, () => undefined)
    if (online) {
      window.perkos.nodes.call<LiveTurnView[]>(node.id, 'chats.live').then(turns => {
        const turn = turns.find(item => item.chatId === bot.id)
        setLive(turn === undefined ? undefined : toLive(turn))
      }, () => undefined)
    }
  }, [node.id, bot.id, online])
  useEffect(load, [load])

  // A message that left the queue is in the other computer's chat now.
  const gone = useRef(queued.length)
  useEffect(() => {
    if (queued.length < gone.current) load()
    gone.current = queued.length
  }, [queued.length, load])

  useEffect(() => window.perkos.onEvent((event: CoreEvent) => {
    if (event.type === 'node/reset' && event.nodeId === node.id) {
      if (event.sharingChanged) {
        setHistory([])
        setFolder(undefined)
        setLive(undefined)
      }
      load()
    }
    if (event.type !== 'node/event' || event.nodeId !== node.id) return
    const inner = event.event
    if (!inner.type.startsWith('turn/') || !('chatId' in inner) || inner.chatId !== bot.id) return
    switch (inner.type) {
      case 'turn/start':
        setNotice(undefined)
        setLive({ botId: inner.botId, turnId: inner.turnId, source: inner.source, text: '' })
        return
      case 'turn/text':
        setLive(turn => (turn === undefined ? turn : { ...turn, text: turn.text + inner.delta }))
        return
      case 'turn/status':
        setLive(turn => (turn === undefined ? turn : { ...turn, status: inner.text }))
        return
      case 'turn/tool':
        setLive(turn => {
          if (turn === undefined) return turn
          const tools = turn.tools ?? []
          return { ...turn, tools: tools.some(tool => tool.id === inner.tool.id) ? tools.map(tool => (tool.id === inner.tool.id ? inner.tool : tool)) : [...tools, inner.tool] }
        })
        return
      case 'turn/approval':
        setLive(turn => {
          if (turn === undefined) return turn
          const approvals = turn.approvals ?? []
          return { ...turn, approvals: approvals.some(item => item.id === inner.approval.id) ? approvals.map(item => (item.id === inner.approval.id ? inner.approval : item)) : [...approvals, inner.approval] }
        })
        return
      case 'turn/done':
        setHistory(messages => [...messages, inner.message])
        setLive(undefined)
        return
      case 'turn/error':
        setNotice(inner.error)
        setLive(undefined)
    }
  }), [node.id, bot.id, load])

  const call = (method: string, args: unknown[]): void => {
    window.perkos.nodes.call(node.id, method, args).catch((error: unknown) => setNotice(reason(error)))
  }
  const folderName = folder?.split(/[\\/]/).filter(part => part !== '').pop()
  // There is no folder picker for another computer: the person types the path, and that computer checks it.
  const [typing, setTyping] = useState<string | undefined>()
  useEffect(() => setTyping(undefined), [node.id, bot.id])
  const startTyping = (): void => {
    window.perkos.nodes.call<FolderInfo>(node.id, 'folders.info').then(info => setTyping(info.example), (error: unknown) => setNotice(reason(error)))
  }
  const typeFolder = async (path: string): Promise<void> => {
    setFolder(await window.perkos.nodes.call<string>(node.id, 'chats.setFolderPath', [bot.id, path]))
    setTyping(undefined)
  }
  // A paired phone or browser sees the folder; it is chosen at a computer.
  const onDevice = useOnDevice()
  const canChoose = online && runtime?.tools === true && live === undefined && !onDevice

  return (
    <main className="stage node-chat">
      <header className="stage-head">
        <AgentOrb name={bot.name} role={bot.role} {...face} size={56} status={online && runtime?.state === 'ready' ? 'available' : null} thinking={live !== undefined} />
        <div>
          <h1>{bot.name}</h1>
          <div className="source">
            <b>{runtime?.label ?? bot.runtime}</b>{model !== '' ? ` · ${model}` : ''} · <span className="node-chat-where"><MonitorSmartphone size={13} aria-hidden="true" /> on {node.name}</span>
          </div>
          {typing !== undefined && (
            <FolderPathField example={typing} current={folder} onChoose={typeFolder} onCancel={() => setTyping(undefined)} />
          )}
          {typing === undefined && folder !== undefined && (
            <div className="folder-chip" data-set="true" title={`${bot.name} works in ${folder} on ${node.name}`}>
              <FolderOpen size={14} aria-hidden="true" />
              <code>{folderName}</code>
              <span className="node-chat-there">on {node.name}</span>
              {canChoose && <button type="button" className="folder-link" onClick={startTyping}>Change</button>}
            </div>
          )}
          {typing === undefined && folder === undefined && canChoose && (
            <div className="folder-chip" data-set="false" title={`The folder ${bot.name} works in on ${node.name}`}>
              <FolderOpen size={14} aria-hidden="true" />
              <button type="button" className="folder-link" onClick={startTyping}>Work in a folder</button>
            </div>
          )}
        </div>
      </header>

      {!online && (
        <div className="node-chat-offline" role="status">
          <CloudOff size={14} aria-hidden="true" />
          <span>{node.problem ?? `${node.name} is offline (last seen ${ago(node.lastSeenAt)}). Its agents keep working there; what you write waits here and goes when it is back.`}</span>
        </div>
      )}

      <Conversation
        speaker={bot}
        liveTalk={!onDevice}
        history={[...withoutActions(bot.avatar === SPARKY_AVATAR, history)]}
        live={bot.avatar === SPARKY_AVATAR && live !== undefined ? { ...live, text: withoutAction(live.text) } : live}
        notice={notice}
        placeholder={online ? `Message ${bot.name} on ${node.name}` : `Write to ${bot.name}; it goes when ${node.name} is back`}
        onAnswer={async (approvalId, allow) => {
          await window.perkos.nodes.call(node.id, 'chats.answer', [approvalId, allow])
        }}
        card={message => {
          const proposal = message.card
          const id = message.id
          if (proposal?.kind !== 'proposal' || proposal.folderProjectId === undefined || id === undefined) return undefined
          const projectId = proposal.folderProjectId
          const settled = history.some(item => item.sparkyProposalResult?.proposalId === id || item.card?.kind === 'proposal' && item.card.replaces?.includes(id))
          return <ProposalCard proposal={proposal} at={message.at} active={!onDevice && proposal.available && !settled}
            blockedReason={online ? undefined : `${node.name} is offline.`}
            onDecision={accept => call('projects.folderDecide', [projectId, id, accept])} />
        }}
        above={queued.length === 0 ? undefined : <Queue items={queued} node={node} bot={bot} busy={live !== undefined} />}
        onSend={text => {
          setNotice(undefined)
          window.perkos.nodes.send(node.id, bot.id, text).catch((error: unknown) => setNotice(reason(error)))
        }}
        onStop={() => call('chats.stop', [bot.id])}
        empty={(
          <div className="empty">
            <AgentOrb name={bot.name} role={bot.role} {...face} size={120} />
            <h2>Say hello to {bot.name}</h2>
            <p>{bot.name} answers on {node.name}{runtime === undefined ? '' : `, with ${runtime.label}`}. You see it here, and it keeps working there when this computer goes offline.</p>
          </div>
        )}
      />
    </main>
  )
}

/** Messages written here that the other computer does not have yet. */
function Queue({ items, node, bot, busy }: { items: QueuedMessage[]; node: NodeView; bot: Bot; busy: boolean }) {
  return (
    <ol className="queue" aria-label="Waiting to go">
      {items.map(item => (
        <li key={item.id} data-state={item.state}>
          <div className="queue-text"><AnswerText text={item.text} /></div>
          <div className="queue-meta">
            {item.state === 'waiting' && <span>Waiting to send</span>}
            <span>
              {item.state === 'failed'
                ? `${node.name} did not take it: ${item.error ?? 'no reason given'}`
                : node.state !== 'online' ? `Waiting for ${node.name}` : busy ? `Goes when ${bot.name} finishes` : 'Sending…'}
            </span>
            <button type="button" className="queue-drop" onClick={() => void window.perkos.nodes.cancel(node.id, item.id)} aria-label="Drop this message" title="Drop this message">
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        </li>
      ))}
    </ol>
  )
}
