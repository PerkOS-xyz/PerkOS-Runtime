import type { Bot, ChatMessage, Project } from '../../../shared/contract'
import { AgentOrb } from '../avatars/AgentOrb'
import { Conversation, type LiveTurn } from '../chat/Conversation'

/** Things to ask Sparky about a project, shown before the first message. */
const STARTERS = ['What is left to do?', 'What is waiting for my review?', 'Who should take the next task?']

/**
 * A project's chat, beside its board. Sparky answers as the project's
 * coordinator and sees the board as it is when each answer starts.
 */
export function ProjectChat({ project, sparky, history, live, notice, onSend, onCleared }: {
  project: Project
  sparky: Bot | undefined
  history: ChatMessage[]
  live: LiveTurn | undefined
  notice: string | undefined
  onSend: (text: string) => void
  onCleared: () => void
}) {
  if (sparky === undefined) {
    return (
      <section className="room" aria-label="Project chat">
        <p className="room-missing">Sparky answers in the project chat. Add an agent named Sparky to talk about this board.</p>
      </section>
    )
  }
  const face = sparky.avatar === undefined ? {} : { avatar: sparky.avatar }
  return (
    <section className="room" aria-label="Project chat">
      <header className="room-head">
        <AgentOrb name={sparky.name} role={sparky.role} {...face} size={30} thinking={live !== undefined} />
        <div>
          <h2>Project chat</h2>
          <p>{sparky.name} sees this board</p>
        </div>
        {history.length > 0 && live === undefined && (
          <button type="button" className="ghost room-clear" onClick={() => void window.perkos.projects.chat.clear(project.id).then(onCleared)}>Clear</button>
        )}
      </header>
      <Conversation
        compact
        speaker={sparky}
        history={history}
        live={live}
        notice={notice}
        placeholder={`Ask ${sparky.name} about ${project.name}`}
        onSend={onSend}
        onStop={() => void window.perkos.projects.chat.stop(project.id)}
        empty={(
          <div className="room-empty">
            <AgentOrb name={sparky.name} role={sparky.role} {...face} size={64} />
            <p>Ask {sparky.name} where {project.name} stands. The answer comes from the board on the right.</p>
            <div className="room-starters">
              {STARTERS.map(starter => <button key={starter} type="button" className="room-starter" onClick={() => onSend(starter)}>{starter}</button>)}
            </div>
          </div>
        )}
      />
    </section>
  )
}
