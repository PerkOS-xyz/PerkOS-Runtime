import { MergeApproval } from './MergeApproval'
import { Users } from 'lucide-react'
import type { Bot, ChatMessage, Project, Task, WorkState } from '../../../shared/contract'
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
export function ProjectChat({ project, sparky, team, tasks, work, speaker, answering, history, live, notice, onSpeaker, onSend, onCleared }: {
  project: Project
  sparky: Bot | undefined
  /** The business's agents, Sparky aside. */
  team: Bot[]
  tasks: Task[]
  work: WorkState[]
  /** The agent whose chat is open, or none for the project chat. */
  speaker: string | undefined
  answering: (botId: string) => boolean
  history: ChatMessage[]
  live: LiveTurn | undefined
  notice: string | undefined
  onSpeaker: (botId: string | undefined) => void
  onSend: (text: string) => void
  onCleared: () => void
}) {
  // The agents with work on this board first.
  const members = [...team].sort((a, b) => Number(tasks.some(task => task.agentId === b.id)) - Number(tasks.some(task => task.agentId === a.id)))
  const agent = members.find(bot => bot.id === speaker)
  const busy = (botId: string): boolean => answering(botId) || work.some(run => run.agentId === botId && run.state === 'working')
  const own = agent === undefined ? [] : tasks.filter(task => task.agentId === agent.id)
  const withTask = members.map(bot => ({ bot, task: tasks.find(task => task.agentId === bot.id && task.status !== 'Done') })).find(item => item.task !== undefined)
  const reviewing = agent === undefined ? [] : tasks.filter(task => task.reviews?.some(review => review.agentId === agent.id && review.id === task.reviewAttempt))
  const who = agent ?? sparky

  return (
    <section className="room" aria-label={agent === undefined ? 'Project chat' : `Chat with ${agent.name} about ${project.name}`}>
      <div className="room-picker" role="tablist" aria-label="Who to talk to">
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
        {history.length > 0 && live === undefined && (
          <button type="button" className="ghost room-clear" onClick={() => void window.perkos.projects.chat.clear(project.id, speaker).then(onCleared)}>Clear</button>
        )}
      </header>

      {agent === undefined && tasks.map(task => <MergeApproval key={task.id} project={project} task={task} />)}
      {reviewing.map(task => <p key={task.id} className="board-card-live">Reviewing {task.name} · round {task.reviews?.find(review => review.id === task.reviewAttempt)?.round} of 3</p>)}
      {who === undefined
        ? <p className="room-missing">Sparky coordinates the project chat. Add an agent named Sparky, or talk to one of the team above.</p>
        : (
          <Conversation
            key={speaker ?? 'team'}
            compact
            speaker={who}
            {...(agent === undefined ? { team: [who, ...members] } : {})}
            history={history}
            live={live}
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
        )}
    </section>
  )
}
