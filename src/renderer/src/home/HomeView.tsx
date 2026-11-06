import { useEffect, useRef, useState } from 'react'
import { ArrowRight, CircleCheck, MessageSquare, SquareKanban } from 'lucide-react'
import type { Bot, ChatMessage, GraphNode, HomeSummary, Org, Profile } from '../../../shared/contract'
import { AgentOrb } from '../avatars/AgentOrb'
import { KnowledgeGraph } from './KnowledgeGraph'

export interface LiveSparky {
  text: string
  status?: string
}

/** Short relative time: "now", "5 min", "3 h", "2 d". */
function ago(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours} h` : `${Math.round(hours / 24)} d`
}

/**
 * Home: Sparky at the center of the local knowledge graph, ready to talk, and
 * everything to pick up from any business: work waiting for review, projects
 * and conversations. Opening something from another business switches to it.
 */
export function HomeView({ profile, sparky, summary, bots, orgs, activeOrgId, history, live, notice, onOpenChat, onOpenProject, onPickNode, onSent, onNotice }: {
  profile: Profile
  sparky: Bot | undefined
  summary: HomeSummary | undefined
  bots: Bot[]
  orgs: Org[]
  activeOrgId: string
  history: ChatMessage[]
  live: LiveSparky | undefined
  notice: string | undefined
  onOpenChat: (botId: string, orgId?: string) => void
  onOpenProject: (projectId: string, orgId: string) => void
  onPickNode: (node: GraphNode) => void
  onSent: (message: ChatMessage) => void
  onNotice: (text: string) => void
}) {
  const [draft, setDraft] = useState('')
  const convo = useRef<HTMLDivElement>(null)
  const recent = history.slice(-4)
  const businessOf = (orgId: string | undefined): string | undefined => (orgId === undefined || orgId === activeOrgId ? undefined : orgs.find(org => org.id === orgId)?.name)

  useEffect(() => {
    convo.current?.scrollTo({ top: convo.current.scrollHeight, behavior: 'smooth' })
  }, [history.length, live?.text])

  const send = (): void => {
    const text = draft.trim()
    if (text === '' || sparky === undefined || live !== undefined) return
    setDraft('')
    window.perkos.chats.send(sparky.id, text).then(
      () => onSent({ role: 'user', content: text, at: Date.now() }),
      (failure: unknown) => onNotice(failure instanceof Error ? failure.message : String(failure)),
    )
  }

  const hour = new Date().getHours()
  const greeting = hour < 12 ? 'Good morning' : hour < 19 ? 'Good afternoon' : 'Good evening'
  const nothing = summary !== undefined && summary.review.length === 0 && summary.projects.length === 0 && summary.chats.length === 0

  return (
    <main className="stage home">
      <section className="home-main" aria-label="Sparky and your system">
        <div className="home-graph">
          {summary !== undefined && <KnowledgeGraph nodes={summary.graph.nodes} links={summary.graph.links} bots={bots} onPick={onPickNode} />}
          <div className="home-legend" aria-hidden="true">
            <span data-kind="business">Businesses</span>
            <span data-kind="agent">Agents</span>
            <span data-kind="project">Projects</span>
            <span data-kind="task">Tasks</span>
            <span data-kind="model">Models</span>
          </div>
        </div>
        <h1 className="home-hello">{greeting}, {profile.name}. <span>What should we work on?</span></h1>
        <div className="home-talk">
          {(recent.length > 0 || live !== undefined) && (
            <div className="home-convo" ref={convo} aria-live="polite">
              {recent.map(message => (
                <div key={`${message.at}-${message.role}`} className="home-msg" data-role={message.role}>
                  {message.role === 'assistant' && sparky !== undefined && <AgentOrb name={sparky.name} role={sparky.role} {...(sparky.avatar === undefined ? {} : { avatar: sparky.avatar })} size={24} />}
                  <span>{message.content}</span>
                </div>
              ))}
              {live !== undefined && (
                <div className="home-msg" data-role="assistant" data-live="true">
                  {sparky !== undefined && <AgentOrb name={sparky.name} role={sparky.role} {...(sparky.avatar === undefined ? {} : { avatar: sparky.avatar })} size={24} thinking />}
                  <span>{live.text === '' ? live.status ?? 'Thinking…' : live.text}</span>
                </div>
              )}
            </div>
          )}
          {notice !== undefined && <p className="notice home-notice">{notice}</p>}
          <form className="home-ask" onSubmit={event => { event.preventDefault(); send() }}>
            <textarea
              rows={1}
              value={draft}
              placeholder="Ask Sparky to plan a project, set up an agent, or explain anything here"
              aria-label="Message Sparky"
              onChange={event => setDraft(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send() } }}
            />
            {live !== undefined && sparky !== undefined
              ? <button type="button" className="ghost" onClick={() => void window.perkos.chats.stop(sparky.id)}>Stop</button>
              : <button type="submit" className="primary" disabled={draft.trim() === '' || sparky === undefined}>Send</button>}
          </form>
        </div>
      </section>

      <aside className="home-resume" aria-label="Pick up where you left off">
        <h2>Pick up where you left off</h2>
        {summary === undefined && <p className="home-empty">Looking at your work…</p>}
        {nothing && <p className="home-empty">Nothing yet. Start a project in the left column, or ask Sparky to plan one.</p>}
        {summary !== undefined && summary.review.length > 0 && (
          <section>
            <h3><CircleCheck aria-hidden="true" />Waiting for your review</h3>
            <ul>
              {summary.review.map(item => {
                const agent = bots.find(bot => bot.id === item.agentId)
                return (
                  <li key={item.taskId}>
                    <button type="button" className="resume-item" onClick={() => onOpenProject(item.projectId, item.orgId)}>
                      {agent !== undefined ? <AgentOrb name={agent.name} role={agent.role} {...(agent.avatar === undefined ? {} : { avatar: agent.avatar })} size={30} /> : <span className="resume-dot" />}
                      <span className="resume-text">
                        <span className="resume-name">{item.name}</span>
                        <span className="resume-meta">{[agent?.name, businessOf(item.orgId), ago(item.at)].filter(Boolean).join(' · ')}</span>
                      </span>
                      <ArrowRight className="resume-go" aria-hidden="true" />
                    </button>
                  </li>
                )
              })}
            </ul>
          </section>
        )}
        {summary !== undefined && summary.projects.length > 0 && (
          <section>
            <h3><SquareKanban aria-hidden="true" />Projects</h3>
            <ul>
              {summary.projects.slice(0, 6).map(item => (
                <li key={item.projectId}>
                  <button type="button" className="resume-item" onClick={() => onOpenProject(item.projectId, item.orgId)}>
                    <span className="resume-project" aria-hidden="true" />
                    <span className="resume-text">
                      <span className="resume-name">{item.name}</span>
                      <span className="resume-progress" aria-label={`${item.done} of ${item.total} done`}><i style={{ width: `${item.total === 0 ? 0 : Math.round((item.done / item.total) * 100)}%` }} /></span>
                      <span className="resume-meta">{[`${item.done} of ${item.total} done`, item.working > 0 ? `${item.working} in progress` : '', item.review > 0 ? `${item.review} to review` : '', businessOf(item.orgId)].filter(Boolean).join(' · ')}</span>
                    </span>
                    <ArrowRight className="resume-go" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {summary !== undefined && summary.chats.length > 0 && (
          <section>
            <h3><MessageSquare aria-hidden="true" />Conversations</h3>
            <ul>
              {summary.chats.map(item => {
                const agent = bots.find(bot => bot.id === item.botId)
                if (agent === undefined) return null
                return (
                  <li key={item.botId}>
                    <button type="button" className="resume-item" onClick={() => onOpenChat(item.botId, item.orgId)}>
                      <AgentOrb name={agent.name} role={agent.role} {...(agent.avatar === undefined ? {} : { avatar: agent.avatar })} size={30} />
                      <span className="resume-text">
                        <span className="resume-name">{agent.name}<span className="resume-when">{ago(item.at)}</span></span>
                        <span className="resume-meta">{item.fromAgent ? '' : 'You: '}{item.snippet}</span>
                      </span>
                      <ArrowRight className="resume-go" aria-hidden="true" />
                    </button>
                  </li>
                )
              })}
            </ul>
          </section>
        )}
      </aside>
    </main>
  )
}
