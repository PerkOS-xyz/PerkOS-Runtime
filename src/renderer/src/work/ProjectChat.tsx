import { useOnDevice } from '../remote/device'
import type { RunAssignment } from '../../../shared/work-assignments'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { MergeTray } from './MergeTray'
import { ProjectCleanupCard } from './ProjectCleanupCard'
import { Activity, Users } from 'lucide-react'
import { REVIEW_ROUND_CAP } from '../../../shared/review'
import { isActivity, projectChatId } from '../../../shared/chats'
import type { Bot, ChatMessage, Project, Task } from '../../../shared/contract'
import { AgentOrb } from '../avatars/AgentOrb'
import { Conversation, type LiveTurn } from '../chat/Conversation'

const faceOf = (bot: Bot) => (bot.avatar === undefined ? {} : { avatar: bot.avatar })
const shorten = (text: string, length = 34): string => (text.length <= length ? text : `${text.slice(0, length - 1)}…`)

/**
 * The chats beside a project's board. First the project chat, shared by the
 * whole team and coordinated by Sparky: Sparky answers, and the teammates it
 * or the person names with @Name answer after it. Then one chat per agent,
 * about the work that agent does in this project.
 */
export function ProjectChat({ project, sparky, team, tasks, work, speaker, answering, history, live, completed, notice, onSpeaker, onSend, onCleared }: {
  project: Project
  sparky: Bot | undefined
  /** The business's agents, Sparky aside. */
  team: Bot[]
  tasks: Task[]
  work: RunAssignment[]
  /** The agent whose chat is open, or none for the project chat. */
  speaker: string | undefined
  answering: (botId: string) => boolean
  history: ChatMessage[]
  live: LiveTurn | undefined
  completed?: ChatMessage | undefined
  notice: string | undefined
  onSpeaker: (botId: string | undefined) => void
  onSend: (text: string) => void
  onCleared: () => void
}) {
  const onDevice = useOnDevice()
  // The agents with work on this board first.
  const members = [...team].sort((a, b) => Number(tasks.some(task => task.agentId === b.id)) - Number(tasks.some(task => task.agentId === a.id)))
  const agent = members.find(bot => bot.id === speaker)
  const busy = (botId: string): boolean => answering(botId) || work.some(run => run.agentId === botId && run.state === 'working')
  const own = agent === undefined ? [] : tasks.filter(task => task.agentId === agent.id)
  const withTask = members.map(bot => ({ bot, task: tasks.find(task => task.agentId === bot.id && task.status !== 'Done') })).find(item => item.task !== undefined)
  const reviewing = agent === undefined ? [] : tasks.filter(task => task.reviews?.some(review => review.agentId === agent.id && review.id === task.reviewAttempt))
  const who = agent ?? sparky
  const teamChat = agent === undefined
  // Author lookup uses the roster. Only the tabs need to follow board assignments.
  const authors = useMemo(() => sparky === undefined ? team : [sparky, ...team], [sparky, team])
  // What the app did (merges, retries, send backs) stays out of the conversation until the person asks for it.
  const [showActivity, setShowActivity] = useState(false)
  const activity = useMemo(() => teamChat ? history.filter(isActivity) : [], [history, teamChat])
  const shown = useMemo(() => teamChat && !showActivity ? history.filter(message => !isActivity(message)) : history, [history, teamChat, showActivity])
  const tabsRef = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState({ left: false, right: false, before: 0, after: 0 })
  const tabLayout = JSON.stringify(members.map(bot => [bot.id, bot.name, tasks.filter(task => task.agentId === bot.id).length]))

  useLayoutEffect(() => {
    const strip = tabsRef.current
    if (strip === null) return
    const tabs = Array.from(strip.querySelectorAll<HTMLElement>('[role="tab"]'))
    const measure = () => {
      const bounds = strip.getBoundingClientRect()
      const left = strip.scrollLeft > 1
      const right = strip.scrollWidth - strip.clientWidth - strip.scrollLeft > 1
      const start = bounds.left + (left ? 28 : 0)
      const end = bounds.left + strip.clientWidth - (right ? 28 : 0)
      const before = tabs.filter(tab => tab.getBoundingClientRect().left < start - 1).length
      const after = tabs.filter(tab => tab.getBoundingClientRect().right > end + 1).length
      setOverflow(previous => previous.left === left && previous.right === right && previous.before === before && previous.after === after
        ? previous : { left, right, before, after })
    }
    const reveal = () => {
      const selected = strip.querySelector<HTMLElement>('[aria-selected="true"]')
      if (selected !== null && strip.clientWidth > 0) {
        const bounds = strip.getBoundingClientRect()
        const tab = selected.getBoundingClientRect()
        const available = strip.clientWidth - 56
        // An oversized tab is aligned to its start so its label stays visible.
        if (tab.left < bounds.left + 28 || tab.width > available) {
          strip.scrollLeft += tab.left - bounds.left - 28
        } else if (tab.right > bounds.left + strip.clientWidth - 28) {
          strip.scrollLeft += tab.right - bounds.left - strip.clientWidth + 28
        }
      }
      measure()
    }
    reveal()
    strip.addEventListener('scroll', measure, { passive: true })
    const observer = new ResizeObserver(reveal)
    observer.observe(strip)
    tabs.forEach(tab => observer.observe(tab))
    return () => {
      strip.removeEventListener('scroll', measure)
      observer.disconnect()
    }
  }, [project.id, speaker, tabLayout])

  return (
    <section className="room" aria-label={agent === undefined ? 'Project chat' : `Chat with ${agent.name} about ${project.name}`}>
      <div className="room-tabs-wrap">
        {overflow.left && <button type="button" className="room-tabs-more room-tabs-before" aria-label={`${overflow.before} tabs hidden to the left. Scroll left`} onClick={() => tabsRef.current?.scrollBy({ left: -tabsRef.current.clientWidth * 0.75, behavior: 'smooth' })}>‹{overflow.before}</button>}
        <div ref={tabsRef} className="room-picker room-tabs" data-fade-left={overflow.left} data-fade-right={overflow.right} role="tablist" aria-label="Who to talk to">
          <button type="button" role="tab" className="room-pick" aria-selected={agent === undefined} onClick={() => onSpeaker(undefined)}>
            <span className="room-pick-team" aria-hidden="true"><Users /></span>
            <span>Project chat</span>
            {sparky !== undefined && busy(sparky.id) && <i className="room-pick-busy" aria-label="answering" />}
          </button>
          {members.map(bot => {
            const count = tasks.filter(task => task.agentId === bot.id).length
            return (
              <button key={bot.id} type="button" role="tab" className="room-pick" aria-selected={bot.id === speaker} title={`${bot.name}: ${count === 0 ? 'no tasks here yet' : `${count} ${count === 1 ? 'task' : 'tasks'} here`}`} onClick={() => onSpeaker(bot.id)}>
                <AgentOrb name={bot.name} role={bot.role} {...faceOf(bot)} size={22} thinking={busy(bot.id)} />
                <span>{bot.name}</span>
                {count > 0 && <span className="room-pick-count">{count}</span>}
              </button>
            )
          })}
        </div>
        {overflow.right && <button type="button" className="room-tabs-more room-tabs-after" aria-label={`${overflow.after} tabs hidden to the right. Scroll right`} onClick={() => tabsRef.current?.scrollBy({ left: tabsRef.current.clientWidth * 0.75, behavior: 'smooth' })}>{overflow.after}›</button>}
      </div>

      <header className="room-head">
        {who !== undefined && <AgentOrb name={who.name} role={who.role} {...faceOf(who)} size={30} thinking={live !== undefined} />}
        <div>
          <h2>{agent === undefined ? 'Project chat' : agent.name}</h2>
          <p>
            {agent === undefined
              ? `${sparky?.name ?? 'Sparky'} coordinates the team`
              : `${agent.role === '' ? 'Generalist' : agent.role} · ${own.length === 0 ? 'no tasks here yet' : `${own.length} ${own.length === 1 ? 'task' : 'tasks'} here`}`}
          </p>
        </div>
        {activity.length > 0 && (
          <button type="button" className="ghost icon-label room-activity" aria-pressed={showActivity} onClick={() => setShowActivity(show => !show)} title={showActivity ? 'Hide what the app did, and leave the conversation' : 'Show what the app did with the tasks, in between the conversation'}>
            <Activity aria-hidden="true" />Activity<b>{activity.length}</b>
          </button>
        )}
        {history.length > 0 && live === undefined && (
          <button type="button" className="ghost room-clear" onClick={() => void window.perkos.projects.chat.clear(project.id, speaker).then(onCleared)}>Clear</button>
        )}
      </header>

      {agent === undefined && <MergeTray project={project} tasks={tasks} />}
      {teamChat && project.cleanupOffer && <div className="room-cleanup"><ProjectCleanupCard key={project.cleanupOffer.id} projectId={project.id} offer={project.cleanupOffer} /></div>}
      {who === undefined
        ? <p className="room-missing">Sparky coordinates the project chat. Add an agent named Sparky, or talk to one of the team above.</p>
        : (
          <div className="room-conversation">
            {/* Conversation renders transcript and composer as sibling DOM nodes. */}
            <Conversation
              key={speaker ?? 'team'}
              draftKey={'team:' + projectChatId(project.id, speaker)}
              knowledgeChatId={onDevice ? undefined : projectChatId(project.id, speaker)}
              compact
              multilineComposer
              liveTalk
              speaker={who}
              team={teamChat ? authors : undefined}
              lead={reviewing.map(task => <p key={task.id} className="board-card-live">Reviewing {task.name} · round {task.reviews?.find(review => review.id === task.reviewAttempt)?.round} of {task.reviewRoundLimit ?? project.reviewRoundLimit ?? REVIEW_ROUND_CAP}</p>)}
              history={shown}
              live={live}
              completed={completed}
              notice={notice}
              placeholder={agent === undefined ? 'Message the team or @Name' : `Ask ${agent.name} about this project`}
              onSend={onSend}
              onStop={() => void window.perkos.projects.chat.stop(project.id, speaker)}
              empty={(
                <div className="room-empty">
                  {agent === undefined
                    ? (
                      <span className="room-faces" aria-hidden="true">
                        <AgentOrb name={who.name} role={who.role} {...faceOf(who)} size={58} />
                        {members.slice(0, 3).map(bot => <AgentOrb key={bot.id} name={bot.name} role={bot.role} {...faceOf(bot)} size={40} />)}
                      </span>
                    )
                    : <AgentOrb name={agent.name} role={agent.role} {...faceOf(agent)} size={64} />}
                  <p>
                    {agent === undefined
                      ? `The whole team is here. ${who.name} answers from the board and brings in whoever knows; name someone with @ to hear from them.`
                      : `${agent.name} answers from the work it does in ${project.name}${own.length === 0 ? ', though it has no tasks here yet' : ''}.`}
                  </p>
                  <div className="room-starters">
                    {(agent === undefined
                      ? ['What is left to do?', 'What is waiting for my review?', ...(withTask?.task === undefined ? [] : [`@${withTask.bot.name} how is "${shorten(withTask.task.name)}" going?`])]
                      : own.length === 0 ? ['What could you take on here?', 'What do you need from me?'] : ['How is your work going?', 'What do you need from me?', 'What will you do next?']
                    ).map(starter => <button key={starter} type="button" className="room-starter" onClick={() => onSend(starter)}>{starter}</button>)}
                  </div>
                </div>
              )}
            />
          </div>
        )}
    </section>
  )
}
