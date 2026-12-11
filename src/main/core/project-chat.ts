import { cycleTasks, pastCycleLine } from '../../shared/cycles'
/**
 * The `projectChat` service: the chats shown beside a project's board.
 *
 * The project chat is shared by the whole team and coordinated by Sparky:
 * Sparky answers every message with the board in view, and the teammates it
 * brings in with `@Name` (or the person does) answer after it, each with its
 * own work on the board in view. Each agent also has its own chat inside the
 * project, about the work it does there. Conversations are kept with the
 * others under the ids from `projectChatId`.
 */
import { type Context, Service } from '@deepseek-ai/cordis'
import { createHash, randomUUID } from 'node:crypto'
import { groupRepeats, projectChatId, sparkyChatId } from '../../shared/chats'
import { projectScope, scopeProject } from './board'
import { pullLabel, taskLabel } from '../../shared/tasks'
import { taskReport } from '../../shared/reports'
import { manualMergeLine } from '../../shared/review'
import { repairsToday } from '../../shared/review-exits'
import { screenshotsOf } from '../../shared/proof'
import { sparkyOf } from '../../shared/setup'
import type { Bot, ChatMessage, Project, Task } from '../../shared/contract'
import type { PrivacyNote } from '../../shared/knowledge-privacy'
import type {} from './knowledge'
import { appendChatKnowledge } from './chats'
import type { KnowledgeSourceSpan } from './knowledge/receipts'
import type { KnowledgeSanitizer } from './knowledge-sanitize'

export { projectChatId }

declare module '@deepseek-ai/cordis' {
  interface Context {
    projectChat: ProjectChat
  }
}

/** Sparky's lines about a project's work, kept in the project's shared log so every linked computer shows them. */
const NOTE = 'chat-note'
/** The most of those lines a chat shows. */
const NOTES_SHOWN = 200

const REPORT = 'report-'
const reportId = (taskId: string, pr?: string): string =>
  `${REPORT}${createHash('sha256').update(`${taskId}:${pr ?? ''}`).digest('hex').slice(0, 24)}`

/** Whether a line of Sparky's is a finished task's report, by its id: one per task and pull request. */
export function isReportNote(id: string): boolean {
  return id.startsWith(REPORT)
}

/** The most tasks a brief lists, newest last. */
const BRIEF_TASKS = 40
/** How much of a task's latest work a brief quotes. */
const WORK_EXCERPT = 280
/** The most teammates who answer after Sparky, per message. */
const FOLLOWERS = 3

const PLAIN = 'Keep it short, in plain text: the chat shows no Markdown, so no asterisks or headings.'

/** The id of Sparky's line that a task's pull request needs a manual merge: one per task and pull request. */
export function manualMergeNoteId(taskId: string, pr: string): string {
  return `manual-merge-${createHash('sha256').update(`${taskId}:${pr}`).digest('hex').slice(0, 24)}`
}

const excerpt = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= WORK_EXCERPT ? flat : `${flat.slice(0, WORK_EXCERPT - 1)}…`
}

export interface BriefInput {
  project: Project
  business: string
  team: readonly Bot[]
  tasks: readonly Task[]
  sparky: Bot
}

const nameIn = (team: readonly Bot[]) => (id: string | undefined): string => (id === undefined ? 'nobody yet' : team.find(bot => bot.id === id)?.name ?? 'an agent no longer here')

/** The board, one task per line, with the latest work where there is some. */
function boardLines(tasks: readonly Task[], team: readonly Bot[]): string[] {
  const nameOf = nameIn(team)
  return tasks.slice(-BRIEF_TASKS).map(task => {
    const head = `- [${task.status}] ${task.code === undefined ? '' : `${task.code} `}${task.name} · ${nameOf(task.agentId)} · ${task.priority}`
    const work = task.result === undefined || (task.status !== 'Review' && task.status !== 'Done') ? '' : `\n  Latest work: ${excerpt(task.result)}`
    const error = task.error === undefined ? '' : `\n  Last attempt failed: ${excerpt(task.error)}`
    return `${head}${work}${error}`
  })
}

function boardSection(tasks: readonly Task[], team: readonly Bot[]): string {
  if (tasks.length === 0) return 'The board is empty.'
  const shown = Math.min(tasks.length, BRIEF_TASKS)
  return `The board now, one task per line as "[column] task · owner · priority"${tasks.length > shown ? ` (the latest ${shown} of ${tasks.length})` : ''}:\n${boardLines(tasks, team).join('\n')}`
}

const teamSection = (team: readonly Bot[], sparky: Bot, you: string): string =>
  `The team:\n${team.map(bot => `- ${bot.name}: ${bot.id === sparky.id ? 'coordinator' : bot.role || 'generalist'}${bot.id === you ? ' (you)' : ''}`).join('\n')}`

/**
 * What Sparky knows when it answers in the project chat.
 * @param input - the project, its business, team and board, and Sparky.
 * @returns instructions added to Sparky's own.
 */
export function projectBrief(input: BriefInput): string {
  const { project, business, team, sparky } = input
  const tasks = cycleTasks(project, input.tasks)
  const teammates = team.filter(bot => bot.id !== sparky.id)
  return [
    `You are in the project chat of "${project.name}" for ${business}, shown next to its board. You coordinate this chat and this project; the whole team is in it.`,
    project.goal === '' ? 'The project has no written goal yet.' : `Project goal: ${project.goal}`,
    teamSection(team, sparky, sparky.id),
    boardSection(tasks, team),
    pastCycleLine(project, input.tasks),
    `Answer about this project: what is done, what waits for the person's review, what is next and who should do it. ${PLAIN} You cannot move cards or start tasks from this chat; when the person wants new tasks, name them briefly and say that "Plan with Sparky" above the board adds them, or that they can add one by hand.`,
    teammates.length === 0
      ? 'You have no teammates in this business yet.'
      : `When a teammate should answer (the person asks for them, or the question is about their task), end your message with one line per teammate, at most ${FOLLOWERS}, in the form "@Name: what they should answer". They answer next in this chat. Only bring in teammates from the team above.`,
  ].join('\n\n')
}

/**
 * What an agent knows in the project: its own tasks first, then the rest of the board.
 * @param input - the project and its board, and the agent.
 * @param where - `team` in the project chat, `own` in the agent's own chat inside the project.
 * @returns instructions added to the agent's own.
 */
export function memberBrief(input: BriefInput & { agent: Bot }, where: 'team' | 'own'): string {
  const { project, business, team, sparky, agent } = input
  const tasks = cycleTasks(project, input.tasks)
  const own = tasks.filter(task => task.agentId === agent.id)
  const others = tasks.filter(task => task.agentId !== agent.id)
  const mine = own.map(task => [
    `- [${task.status}] ${task.code === undefined ? '' : `${task.code} `}${task.name} · ${task.priority}`,
    task.prompt === '' ? '' : `  What to do: ${excerpt(task.prompt)}`,
    task.feedback === undefined ? '' : `  The person sent it back with: ${excerpt(task.feedback)}`,
    task.result === undefined ? '' : `  Your latest work: ${excerpt(task.result)}`,
    task.error === undefined ? '' : `  Your last attempt failed: ${excerpt(task.error)}`,
  ].filter(line => line !== '').join('\n'))
  return [
    where === 'team'
      ? `You are ${agent.name} in the project chat of "${project.name}" for ${business}. ${sparky.name} coordinates the chat and has brought you in; the person and your teammates read it.`
      : `You are ${agent.name}, talking with the person about your work on the project "${project.name}" for ${business}, next to its board.`,
    project.goal === '' ? 'The project has no written goal yet.' : `Project goal: ${project.goal}`,
    teamSection(team, sparky, agent.id),
    own.length === 0 ? 'You have no tasks on this board yet.' : `Your tasks on the board:\n${mine.join('\n')}`,
    others.length === 0 ? '' : `The rest of the board, as "[column] task · owner":\n${others.slice(-BRIEF_TASKS).map(task => `- [${task.status}] ${task.code === undefined ? '' : `${task.code} `}${task.name} · ${nameIn(team)(task.agentId)}`).join('\n')}`,
    pastCycleLine(project, input.tasks),
    `Answer from your work on this project. ${PLAIN} You cannot move cards or start tasks from this chat.`,
  ].filter(part => part !== '').join('\n\n')
}

/**
 * The teammates brought into the project chat: those the person names with
 * `@Name`, then those Sparky hands over to, in the order they are named.
 * @param team - who can be brought in.
 * @param texts - the person's message, then Sparky's answer.
 * @returns agent ids, at most three.
 */
export function mentioned(team: readonly Bot[], texts: readonly string[]): string[] {
  const found: Array<{ id: string; at: number }> = []
  texts.forEach((text, order) => {
    const lower = text.toLowerCase()
    for (const bot of team) {
      const handle = `@${bot.name.toLowerCase()}`
      let at = lower.indexOf(handle)
      // A longer name that starts with this one is not this one.
      while (at >= 0 && /[\p{L}\p{N}_]/u.test(lower[at + handle.length] ?? '')) at = lower.indexOf(handle, at + 1)
      if (at >= 0) found.push({ id: bot.id, at: order * 1e9 + at })
    }
  })
  return [...new Set(found.sort((a, b) => a.at - b.at).map(item => item.id))].slice(0, FOLLOWERS)
}

export class ProjectChat extends Service {
  static readonly inject = ['chats', 'projects', 'bots', 'orgs', 'oplog', 'nodes']

  /** The shared lines each project's chat already showed, to announce only the new ones. */
  private readonly announced = new Map<string, Set<string>>()

  constructor(ctx: Context) {
    super(ctx, 'projectChat')
    // A line written on a linked computer arrives with the shared log: open windows show it at once.
    ctx.on('oplog/changed', scope => {
      const projectId = scopeProject(scope)
      if (projectId !== undefined && this.ctx.projects.project(projectId) !== undefined) this.announce(projectId)
    })
  }

  /**
   * Say something about the project's work as Sparky, in the project chat of every linked computer.
   * @param projectId - the project.
   * @param text - the line; it should name its task.
   * @param id - a stable id for a line that must be written only once.
   * @param at - when the work happened, defaulting to now.
   */
  note(projectId: string, text: string, id: string = randomUUID(), at = Date.now()): void {
    const scope = projectScope(projectId)
    if (this.ctx.oplog.get(scope, NOTE, id) !== undefined) return
    const self = this.ctx.nodes.self()
    // What was there before this computer wrote its first line is not news.
    if (!this.announced.has(projectId)) this.announced.set(projectId, new Set(this.notes(projectId).map(each => each.id!)))
    this.ctx.oplog.write(scope, NOTE, id, { text: text.slice(0, 2_000), at, from: self.id, fromName: self.name })
  }

  /** @returns Sparky's shared lines for the project, oldest first. */
  private notes(projectId: string): ChatMessage[] {
    const sparky = sparkyOf(this.ctx.bots.list())
    return this.ctx.oplog.list(projectScope(projectId), NOTE)
      .flatMap(each => typeof each.fields['text'] === 'string' && typeof each.fields['at'] === 'number'
        ? [{ id: each.id, role: 'assistant' as const, content: each.fields['text'], at: each.fields['at'], source: 'Sparky', ...(sparky ? { botId: sparky.id } : {}) }]
        : [])
      // Two lines written in the same millisecond keep one order, the same on every computer.
      .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
      .slice(-NOTES_SHOWN)
  }

  /** Tell open windows about the shared lines that arrived since the last look. */
  private announce(projectId: string): void {
    const notes = this.notes(projectId)
    const seen = this.announced.get(projectId)
    if (seen === undefined) { this.announced.set(projectId, new Set(notes.map(each => each.id!))); return }
    for (const message of notes) {
      if (seen.has(message.id!)) continue
      seen.add(message.id!)
      this.ctx.emit('turn/event', { type: 'turn/done', botId: message.botId ?? 'sparky', chatId: projectChatId(projectId), turnId: message.id!, message })
    }
  }

  /**
   * @param projectId - project id.
   * @param botId - an agent, for its own chat inside the project; none for the project chat.
   * @returns the conversation, oldest first.
   */
  history(projectId: string, botId?: string): ChatMessage[] {
    const project = this.projectOf(projectId)
    if (botId !== undefined) this.memberOf(project, botId)
    const messages = this.ctx.chats.history(projectChatId(projectId, botId))
    if (botId !== undefined) return messages
    const scope = projectScope(projectId)
    const merges: ChatMessage[] = this.ctx.projects.board(projectId).flatMap(task => {
      const request = task.mergeRequest
      if (!request?.mergedBy || !request.mergedAt) return []
      if (this.ctx.oplog.get(scope, NOTE, reportId(task.id, task.pr || request.pr)) !== undefined) return []
      // Every line names its task and pull request: the same sentence about another task is otherwise the same line.
      const pull = pullLabel(request.pr)
      return [{ role: 'assistant' as const, content: `${taskLabel(task)}: ${request.mergedBy}${pull === '' ? '' : ` (${pull})`}`, at: request.mergedAt, source: 'PerkOS Runtime' }]
    })
    // Sparky's lines come from the shared log, so they read the same on every computer; repeats show once.
    return groupRepeats([...messages, ...merges, ...this.notes(projectId)].sort((a, b) => a.at - b.at))
  }

  report(task: Task): void {
    const { taskId, code, name, summary, pr, at } = taskReport(task)
    const label = code || name
    const empty = task.proof?.findLast(item => item.label === 'Nothing to merge' && item.status === 'passed')?.note
    const line = pr === undefined ? `${label} is done: ${empty ?? summary}` : `${label} merged: ${summary} ${pr}`
    const look = pr === undefined ? undefined : task.lookAfterMerge?.note.trim()
    const shots = look ? screenshotsOf(task.proof).length : 0
    const followUp = look ? ` Look at: ${look}${/[.!?…]$/.test(look) ? '' : '.'} Screenshots: ${shots}.` : ''
    this.note(task.projectId, line + followUp, reportId(taskId, pr), at)
  }

  manualMerge(task: Task, line: string): void {
    if (!line.startsWith('Needs a manual merge on GitHub:') || !task.pr) return
    // Once per task and pull request, whichever computer says it first.
    const id = manualMergeNoteId(task.id, task.pr)
    const today = repairsToday(this.ctx.projects.board(task.projectId), Date.now())
    const text = manualMergeLine({ ...task, mergeRequest: undefined, reviewNotice: line }, this.ctx.projects.selfRepair(task.projectId), today) ?? line
    this.note(task.projectId, `${taskLabel(task)}: ${text}${text.endsWith('.') ? '' : '.'} ${task.pr}`, id)
  }

  /**
   * Write in the project chat, where Sparky answers and brings teammates in, or
   * in an agent's own chat inside the project. Answers arrive as `turn/*` events.
   * @param projectId - project id.
   * @param text - the person's message.
   * @param botId - an agent, for its own chat inside the project; none for the project chat.
   * @returns the first answer's turn id.
   */
  send(projectId: string, text: string, botId?: string, projectOnlyKnowledge = false): { turnId: string } {
    const project = this.projectOf(projectId)
    const sparky = sparkyOf(this.ctx.bots.list())
    const knowledgeScopes = () => [projectScope(projectId), 'global']
    if (botId !== undefined) {
      const agent = this.memberOf(project, botId)
      // An agent's own chat in the project works in the project's folder, when it has one.
      return this.ctx.chats.converse({
        id: projectChatId(projectId, botId),
        projectId,
        botId: agent.id,
        readOnly: projectOnlyKnowledge,
        projectOnlyKnowledge,
        knowledgeScopes,
        brief: (_speaker, _runtime, _signal, _readTasks, _route, knowledge) => this.brief(projectId, agent.id, 'own', text, projectOnlyKnowledge, knowledge?.canRead, knowledge?.sanitizer),
        folder: () => this.ctx.projects.project(projectId)?.folder,
        access: () => this.ctx.projects.project(projectId)?.access ?? 'ask',
        allow: () => this.ctx.projects.project(projectId)?.allow,
      }, text)
    }
    if (sparky === undefined) throw new Error('Sparky coordinates the project chat. Add an agent named Sparky.')
    return this.ctx.chats.converse({
      id: projectChatId(projectId),
      projectId,
      botId: sparky.id,
      shared: true,
      projectOnlyKnowledge,
      knowledgeScopes,
      brief: (speaker, _runtime, _signal, _readTasks, _route, knowledge) => this.brief(projectId, speaker, 'team', text, projectOnlyKnowledge, knowledge?.canRead, knowledge?.sanitizer),
      next: ({ message, answer }) => mentioned(this.team(project).filter(bot => bot.id !== sparky.id), [message, answer]),
    }, text)
  }

  /** Stop the answer running in the project chat, or in an agent's chat inside the project. */
  stop(projectId: string, botId?: string): void {
    this.ctx.chats.stop(projectChatId(projectId, botId))
  }

  /** Delete the project chat, or an agent's chat inside the project. */
  clear(projectId: string, botId?: string): void {
    this.ctx.chats.clear(projectChatId(projectId, botId))
  }

  /** @param projectId - project whose chats all go, as the project does. */
  remove(projectId: string): void {
    this.clear(projectId)
    // The person's own chat with Sparky about the project goes with it.
    this.ctx.chats.clear(sparkyChatId(projectId))
    for (const id of this.ctx.chats.ids(`${projectChatId(projectId)}-`)) this.ctx.chats.clear(id)
  }

  private brief(projectId: string, speaker: string, where: 'team' | 'own', asked: string, projectOnlyKnowledge: boolean, canRead?: (note: PrivacyNote) => boolean, sanitizer?: KnowledgeSanitizer) {
    const project = this.ctx.projects.project(projectId)
    const sparky = sparkyOf(this.ctx.bots.list())
    const agent = this.ctx.bots.get(speaker)
    if (project === undefined || sparky === undefined || agent === undefined) return ''
    const input = {
      project,
      business: this.ctx.orgs.list().find(org => org.id === project.orgId)?.name ?? 'the business',
      team: this.team(project),
      tasks: this.ctx.projects.board(projectId),
      sparky,
    }
    const spans: KnowledgeSourceSpan[] = []
    const known = this.ctx.get('knowledge')?.relevant(asked, projectId, 'What this project knows (its knowledge notes):', projectOnlyKnowledge, canRead, sanitizer, spans) ?? ''
    const brief = where === 'team' && agent.id === sparky.id ? projectBrief(input) : memberBrief({ ...input, agent }, where)
    return appendChatKnowledge(brief, known, spans)
  }

  /** The project's team: its business's agents, and Sparky. */
  private team(project: Project): Bot[] {
    return this.ctx.bots.list().filter(bot => bot.orgId === undefined || bot.orgId === project.orgId)
  }

  private memberOf(project: Project, botId: string): Bot {
    const agent = this.team(project).find(bot => bot.id === botId)
    if (agent === undefined) throw new Error('That agent does not work for this project\'s business.')
    return agent
  }

  private projectOf(projectId: string): Project {
    const project = this.ctx.projects.project(projectId)
    if (project === undefined) throw new Error('That project no longer exists.')
    return project
  }
}
