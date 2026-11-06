/**
 * The `projectChat` service: each project's chat, shown beside its board.
 * Sparky answers there as the project's coordinator, with the board in view:
 * the goal, the team, and every task with its column, owner and latest work.
 * The conversation is kept with the others as `chats/project-<projectId>.json`.
 */
import { type Context, Service } from '@deepseek-ai/cordis'
import { sparkyOf } from '../../shared/setup'
import type { Bot, ChatMessage, Project, Task } from '../../shared/contract'

declare module '@deepseek-ai/cordis' {
  interface Context {
    projectChat: ProjectChat
  }
}

/** The most tasks the brief lists, newest last. */
const BRIEF_TASKS = 40
/** How much of a task's latest work the brief quotes. */
const WORK_EXCERPT = 280

/** @returns the conversation id of a project's chat. */
export const projectChatId = (projectId: string): string => `project-${projectId}`

const excerpt = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= WORK_EXCERPT ? flat : `${flat.slice(0, WORK_EXCERPT - 1)}…`
}

/**
 * What Sparky knows when it answers in a project's chat.
 * @param input - the project, its business, team and board, and Sparky.
 * @returns instructions added to Sparky's own.
 */
export function projectBrief(input: { project: Project; business: string; team: readonly Bot[]; tasks: readonly Task[]; sparky: Bot }): string {
  const { project, business, team, tasks, sparky } = input
  const nameOf = (id: string | undefined): string => (id === undefined ? 'nobody yet' : team.find(bot => bot.id === id)?.name ?? 'an agent no longer here')
  const shown = tasks.slice(-BRIEF_TASKS)
  const lines = shown.map(task => {
    const head = `- [${task.status}] ${task.name} · ${nameOf(task.agentId)} · ${task.priority}`
    const work = task.result === undefined || (task.status !== 'Review' && task.status !== 'Done') ? '' : `\n  Latest work: ${excerpt(task.result)}`
    const error = task.error === undefined ? '' : `\n  Last attempt failed: ${excerpt(task.error)}`
    return `${head}${work}${error}`
  })
  return [
    `You are in the chat of the project "${project.name}" for ${business}, shown next to its board. You coordinate this project.`,
    project.goal === '' ? 'The project has no written goal yet.' : `Project goal: ${project.goal}`,
    `The team:\n${team.map(bot => `- ${bot.name}: ${bot.id === sparky.id ? 'coordinator (you)' : bot.role || 'generalist'}`).join('\n')}`,
    tasks.length === 0
      ? 'The board is empty.'
      : `The board now, one task per line as "[column] task · owner · priority"${tasks.length > shown.length ? ` (the latest ${shown.length} of ${tasks.length})` : ''}:\n${lines.join('\n')}`,
    'Answer about this project: what is done, what waits for the person\'s review, what is next and who should do it. Keep answers short, in plain text: the chat shows no Markdown, so no asterisks or headings. You cannot move cards or start tasks from this chat; when the person wants new tasks, name them briefly and say that "Plan with Sparky" above the board adds them, or that they can add one by hand.',
  ].join('\n\n')
}

export class ProjectChat extends Service {
  static readonly inject = ['chats', 'projects', 'bots', 'orgs']

  constructor(ctx: Context) {
    super(ctx, 'projectChat')
  }

  /**
   * @param projectId - project id.
   * @returns the project's chat, oldest first.
   */
  history(projectId: string): ChatMessage[] {
    this.projectOf(projectId)
    return this.ctx.chats.history(projectChatId(projectId))
  }

  /**
   * Ask Sparky in the project's chat. The answer arrives as `turn/*` events.
   * @param projectId - project id.
   * @param text - the person's message.
   * @returns the turn id.
   */
  send(projectId: string, text: string): { turnId: string } {
    this.projectOf(projectId)
    const sparky = sparkyOf(this.ctx.bots.list())
    if (sparky === undefined) throw new Error('Sparky is not here to answer. Add an agent named Sparky.')
    return this.ctx.chats.converse({ id: projectChatId(projectId), botId: sparky.id, brief: () => this.brief(projectId, sparky) }, text)
  }

  /** @param projectId - project whose running answer is stopped. */
  stop(projectId: string): void {
    this.ctx.chats.stop(projectChatId(projectId))
  }

  /** @param projectId - project whose chat is deleted, also when the project goes. */
  clear(projectId: string): void {
    this.ctx.chats.clear(projectChatId(projectId))
  }

  private brief(projectId: string, sparky: Bot): string {
    const project = this.ctx.projects.project(projectId)
    if (project === undefined) return ''
    const team = this.ctx.bots.list().filter(bot => bot.orgId === undefined || bot.orgId === project.orgId)
    const business = this.ctx.orgs.list().find(org => org.id === project.orgId)?.name ?? 'the business'
    return projectBrief({ project, business, team, tasks: this.ctx.projects.board(projectId), sparky })
  }

  private projectOf(projectId: string): Project {
    const project = this.ctx.projects.project(projectId)
    if (project === undefined) throw new Error('That project no longer exists.')
    return project
  }
}
