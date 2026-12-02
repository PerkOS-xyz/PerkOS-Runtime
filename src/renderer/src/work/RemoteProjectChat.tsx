import { BookOpen, CloudOff, MonitorSmartphone } from 'lucide-react'
import { useCallback, useEffect, useId, useState } from 'react'
import type { Bot, ChatMessage, CoreEvent, LiveTurnView, NodeView } from '../../../shared/contract'
import { projectChatId } from '../../../shared/chats'
import { AgentOrb } from '../avatars/AgentOrb'
import { Conversation, type LiveTurn } from '../chat/Conversation'
import { KnowledgeView } from '../knowledge/KnowledgeView'
import { ago } from '../nodes/useNodes'
import { useOnDevice } from '../remote/device'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

const toLive = (turn: LiveTurnView): LiveTurn => ({
  botId: turn.botId,
  turnId: turn.turnId,
  source: turn.source,
  text: turn.text,
  tools: turn.tools,
  approvals: turn.approvals,
  ...(turn.status === undefined ? {} : { status: turn.status }),
})

/**
 * A chat beside a project on a linked computer: its history, its turn as it
 * streams, and its approvals. Sending goes to the other computer; while the
 * node is offline, the view says so and sending is disabled.
 */
export function RemoteProjectChat({ node, projectId, projectName, bot }: {
  node: NodeView
  projectId: string
  projectName: string
  /** The agent whose chat is open inside the project; undefined for the project chat. */
  bot: Bot | undefined
}) {
  const chatId = projectChatId(projectId, bot?.id)
  const [history, setHistory] = useState<ChatMessage[]>([])
  const [live, setLive] = useState<LiveTurn | undefined>()
  const [notice, setNotice] = useState<string | undefined>()
  const [showKnowledge, setShowKnowledge] = useState(false)
  const knowledgeTitle = useId()
  const online = node.state === 'online'
  const onDevice = useOnDevice()

  const load = useCallback((): void => {
    // While the other computer is away it has nothing to read: what was read last stays, and the banner says why.
    if (!online) return
    window.perkos.nodes.call<ChatMessage[]>(node.id, 'projects.chat.history', [projectId, bot?.id]).then(setHistory, (error: unknown) => setNotice(reason(error)))
    window.perkos.nodes.call<LiveTurnView[]>(node.id, 'chats.live').then(turns => {
      const turn = turns.find(item => item.chatId === chatId)
      setLive(turn === undefined ? undefined : toLive(turn))
    }, () => undefined)
  }, [node.id, projectId, bot?.id, online, chatId])
  useEffect(load, [load])

  useEffect(() => window.perkos.onEvent((event: CoreEvent) => {
    if (event.type === 'node/reset' && event.nodeId === node.id) {
      if (event.sharingChanged) {
        setHistory([])
        setLive(undefined)
      }
      load()
    }
    if (event.type !== 'node/event' || event.nodeId !== node.id) return
    const inner = event.event
    if (!inner.type.startsWith('turn/') || !('chatId' in inner) || inner.chatId !== chatId) return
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
  }), [node.id, chatId, load])

  const face = bot?.avatar === undefined ? {} : { avatar: bot.avatar }
  const speaker: Bot = bot ?? { id: 'project-chat', name: 'Project chat', role: '', runtime: '', model: '', instructions: '', createdAt: 0 }

  return (
    <main className="stage node-chat remote-project-chat">
      <header className="stage-head">
        {bot === undefined
          ? <span className="head-tile" aria-hidden="true"><MonitorSmartphone /></span>
          : <AgentOrb name={bot.name} role={bot.role} {...face} size={56} status={online ? 'available' : null} thinking={live !== undefined} />}
        <div>
          <h1>{bot === undefined ? `${projectName} · project chat` : bot.name}</h1>
          <div className="source">
            <span className="node-chat-where"><MonitorSmartphone size={13} aria-hidden="true" /> on {node.name}</span>
            {bot !== undefined && ` · ${bot.role === '' ? 'Generalist' : bot.role}`}
          </div>
        </div>
        <div className="head-actions">
          <button type="button" className="ghost icon-label" aria-haspopup="dialog" disabled={!online} onClick={() => setShowKnowledge(true)}>
            <BookOpen aria-hidden="true" />Knowledge
          </button>
        </div>
      </header>

      {showKnowledge && (
        <dialog className="dialog home-card-detail kn-linked-dialog" aria-labelledby={knowledgeTitle}
          ref={element => { if (element && !element.open) element.showModal() }}
          onClose={() => setShowKnowledge(false)}>
          <header className="home-card-detail-head">
            <h2 id={knowledgeTitle}>Knowledge on {node.name}</h2>
            <button type="button" className="ghost" autoFocus onClick={event => event.currentTarget.closest('dialog')?.close()}>Close</button>
          </header>
          {!online && <p className="kn-privacy-reason">{node.name} is offline.</p>}
          <KnowledgeView scope={{ id: `project:${projectId}`, kind: 'project', label: projectName }} linkedComputer={node} />
        </dialog>
      )}

      {!online && (
        <div className="node-chat-offline" role="status">
          <CloudOff size={14} aria-hidden="true" />
          <span>{node.problem ?? `${node.name} is offline (last seen ${ago(node.lastSeenAt)}). The chat shows what was last read; you can write again when it is back.`}</span>
        </div>
      )}

      <Conversation
        speaker={speaker}
        liveTalk={!onDevice}
        history={history}
        live={live}
        notice={notice}
        placeholder={online ? (bot === undefined ? `Message the team on ${node.name}` : `Message ${bot.name} on ${node.name}`) : `${node.name} is offline; write when it is back`}
        onAnswer={async (approvalId, allow) => {
          await window.perkos.nodes.call(node.id, 'chats.answer', [approvalId, allow])
        }}
        onSend={text => {
          setNotice(undefined)
          if (!online) {
            setNotice(`${node.name} is offline.`)
            return
          }
          setHistory(messages => [...messages, { role: 'user', content: text, at: Date.now() }])
          window.perkos.nodes.call(node.id, 'projects.chat.send', [projectId, text, bot?.id]).catch((error: unknown) => setNotice(reason(error)))
        }}
        onStop={() => { window.perkos.nodes.call(node.id, 'projects.chat.stop', [projectId, bot?.id]).catch((error: unknown) => setNotice(reason(error))) }}
        empty={(
          <div className="empty">
            {bot === undefined
              ? <span className="head-tile" aria-hidden="true"><MonitorSmartphone /></span>
              : <AgentOrb name={bot.name} role={bot.role} {...face} size={120} />}
            <h2>{bot === undefined ? `The ${projectName} team on ${node.name}` : `${bot.name} on ${node.name}`}</h2>
            <p>{bot === undefined
              ? `This project runs on ${node.name}; what the team says there shows up here.`
              : `${bot.name} answers on ${node.name}, where it works on ${projectName}.`}</p>
          </div>
        )}
      />
    </main>
  )
}
