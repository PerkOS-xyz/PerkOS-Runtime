import { RunJournal } from './run-journal'
/**
 * The `chats` service: conversations in `<dataDir>/chats/<chatId>.json`, and
 * the turn runner that sends a message to the answering agent's runtime and
 * streams the answer as `turn/*` events. An agent's own chat has the agent's
 * id; other conversations, such as a project's chat, name the agent who
 * answers and the context it answers with. In a shared conversation several
 * agents speak: the first one answers, then the ones it hands over to.
 */
import { buildContext, contextBriefs, type ContextPart, journalTrim, modelWindow } from './context-budget'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { AccessMode, Bot, ChatMessage, CoreEvent, KnowledgeNote, RouteClass, RuntimeStatus, Task, ToolView } from '../../shared/contract'
import { builtInStatusReply, waitingForSparky, type SparkyFailure, type SparkyModelChoice, type SparkyCheckpoint } from '../../shared/sparky-recovery'
import { splitProposal } from '../../shared/sparky-proposal-text'
import { answers } from '../../shared/setup'
import { computerName } from './computer'
import type { Engine } from './engine'
import { globalChatPrivacy, knowledgeRouteClass, privacyOmissions } from './knowledge-privacy'
import { knowledgeSanitizer, maskedKnowledgeNotice, type KnowledgeSanitizer } from './knowledge-sanitize'
import { resolveRuntimeIdentity, type BotRuntime } from './runtime'
import { lastRunModel } from '../../shared/model'
import { modelRouteClass } from '../../shared/model-choice'
import type { PrivacyNote } from '../../shared/knowledge-privacy'
import { fittedSources, type ChatSourceReceipt, type KnowledgeSource, type KnowledgeSourceSpan, type TaskChatOwner } from './knowledge/receipts'
import { sparkyChatProject, taskChatId } from '../../shared/chats'
import type { KnowledgeEvidenceSource } from '../../shared/knowledge-evidence'
import { readJson, writeJson } from './store'

declare module '@deepseek-ai/cordis' {
  interface Context {
    chats: Chats
  }
  interface Events {
    /** A turn started, streamed, finished or failed. */
    'turn/event'(event: CoreEvent): void
    'chats/changed'(): void
  }
}

export interface ChatsConfig {
  dataDir: string
  /** How long an approval waits for someone who can answer it to appear, when nobody can. For tests. */
  unwatchedMs?: number
}

/** How long an approval waits for someone to appear on a computer where nobody can answer it, before it is refused. */
const UNWATCHED_MS = 60_000
/** Said to the model and in the chat when an approval is refused because nobody could answer it. */
export const NOBODY_HERE = 'Nobody was here to allow this: no window is open on this computer and no device that may act is connected. It was refused. Ask again when someone is.'

export type ReadOnlyFollowUp = (instructions: string, data: string) => Promise<string>

/** A conversation and who answers in it. */
export interface ChatThread {
  /** Where it is kept: the agent's id, a project conversation id, or a task conversation id. */
  id: string
  projectId?: string
  projectOnlyKnowledge?: boolean
  taskKnowledgeOwner?: TaskChatOwner
  preview?: true
  /** Scopes whose notes or earlier model replies can appear in this conversation. */
  knowledgeScopes?: () => string[]
  /** The reply goes to a coordinator device, which has no model route. */
  coordinatorKnowledge?: boolean
  /** The agent who answers first. */
  botId: string
  /** Context added to a speaker's instructions, read as its answer starts. `runs` is the runtime that answers this turn, which is not always the agent's own. */
  brief?: (botId: string, runs?: string, signal?: AbortSignal, readTasks?: (tasks: string[]) => void, routeClass?: RouteClass, knowledge?: ChatKnowledge) => ChatBrief | Promise<ChatBrief>
  /** The question for the automatic brief in an agent's own chat. */
  ownChat?: string
  /** A chat without a workspace can turn its completed answer into an app card. */
  readOnly?: boolean
  /** An ephemeral, tool-free turn whose answer is delivered only to its caller. */
  internal?: {
    settled: (answer: string) => void
    /** Recheck the exact request and set the output limit immediately before a local model sees it. */
    authorizeLocalReply?: (promptBound: number) => number
  }
  finish?: (message: ChatMessage, turnId: string, signal: AbortSignal, followUp?: ReadOnlyFollowUp) => ChatMessage | Promise<ChatMessage>
  sparky?: {
    canPropose: boolean
    resume?: string
    choice?: SparkyModelChoice
    settled: () => void
    failure: (bot: Bot, error: string, status?: RuntimeStatus) => SparkyFailure
  }
  /** Several agents speak here: answers carry their author, and each speaker reads the conversation as a transcript. */
  shared?: boolean
  /** In a shared conversation: who answers after the first speaker, from the person's message and that answer. */
  next?: (turn: { message: string; answer: string }) => string[]
  /** Where the agent works when the conversation has no folder of its own, such as its project's folder. */
  folder?: () => string | undefined
  /** How far it may reach there, read with the folder. */
  access?: () => AccessMode
  /** Commands the person also allows there in Ask first. */
  allow?: () => string[] | undefined
}

type ChatContextPart = ContextPart & { spans?: KnowledgeSourceSpan[] }
type ChatBrief = string | {
  text: string
  required: string
  extra?: ChatContextPart[]
  spans?: KnowledgeSourceSpan[]
  projectsInContext?: readonly string[]
}

type ChatKnowledge = {
  canRead?: (note: PrivacyNote) => boolean
  revision?: string
  sanitizer?: KnowledgeSanitizer
  sanitizerForProject?: (projectId: string) => KnowledgeSanitizer | undefined
}
type ProtectedTurn = { sanitizer?: KnowledgeSanitizer; revision: string; projects: ReadonlySet<string> }
// Home can display replies from separate project consults. Keep their placeholder numbers apart.
const HOME_PLACEHOLDER_START = 1_000_000
/** The turn's optional privacy notice follows the reply to the window and linked computers. */
type ChatReply = ChatMessage & { privacyNotice?: string }
type StoredChatMessage = ChatReply & { knowledgePolicy?: string; restoredKnowledge?: true; knowledgeReceipt?: ChatSourceReceipt }
type TurnCheckpoint = SparkyCheckpoint & { knowledgePolicy?: string; privacyNotice?: string }

function visibleMessage(stored: StoredChatMessage): ChatReply {
  if (!Object.hasOwn(stored, 'knowledgePolicy') && !stored.restoredKnowledge && stored.knowledgeReceipt === undefined) return stored
  const { knowledgePolicy: _policy, restoredKnowledge: _restored, knowledgeReceipt: _receipt, ...message } = stored
  return message
}

function promptMessage(stored: StoredChatMessage): ChatMessage {
  const { privacyNotice: _notice, ...message } = visibleMessage(stored)
  return message
}

function reusableMessage(message: StoredChatMessage, policy: string | undefined): boolean {
  return !message.restoredKnowledge && message.knowledgePolicy?.startsWith('sanitized:') !== true
    && (policy === undefined || message.role === 'user' || message.knowledgePolicy === policy)
}

export function appendChatKnowledge(brief: ChatBrief, knowledge: string, spans: KnowledgeSourceSpan[]): ChatBrief {
  if (!knowledge) return brief
  const base = typeof brief === 'string' ? { text: brief, required: '' } : brief
  const prefix = base.text ? base.text + '\n\n' : ''
  return { ...base, text: prefix + knowledge, spans: [...(base.spans ?? []), ...spans.map(span => ({
    ...span, start: span.start + prefix.length, end: span.end + prefix.length,
  }))] }
}

export function chatContextParts(text: string, spans: KnowledgeSourceSpan[] = []): ChatContextPart[] {
  let last = 0
  return contextBriefs(text).map(part => {
    const start = text.indexOf(part, last)
    last = start + part.length
    const knowledge = /knowledge notes/.test(part)
    return {
      name: knowledge ? 'Knowledge' : 'Briefs', priority: knowledge ? 4 : 3, text: part,
      spans: spans.filter(span => span.start < last && span.end > start)
        .map(span => ({ ...span, start: Math.max(span.start, start) - start, end: Math.min(span.end, last) - start })),
    }
  })
}

function briefParts(brief: ChatBrief): ChatContextPart[] {
  const value: Exclude<ChatBrief, string> = typeof brief === 'string' ? { text: brief, required: '' } : brief
  return [
    ...chatContextParts(value.text, value.spans),
    ...(value.extra ?? []),
    { name: 'Open tasks', priority: 0, required: true, text: value.required },
  ]
}

function chatReceipt(thread: ChatThread, context: ChatBrief, briefs: ChatContextPart[], fitted: string[],
  route: RouteClass | undefined, folder?: string): ChatSourceReceipt | undefined {
  if (thread.internal || thread.coordinatorKnowledge) return
  // A rule or lesson can cross paragraph boundaries. Every fragment has to survive fitting.
  const complete = new Map<KnowledgeSource, boolean>()
  briefs.forEach(({ text, spans }, index) => {
    if (!spans?.length) return
    const kept = new Set(fittedSources(text, fitted[index + 1]!, spans))
    for (const { source } of spans) complete.set(source, complete.get(source) !== false && kept.has(source))
  })
  const sources = new Map<string, KnowledgeSource>()
  for (const [source, keep] of complete) {
    if (keep) sources.set(JSON.stringify([source.scopeId, source.id, source.revision, source.kind]), source)
  }
  if (sources.size) return {
    route, projectId: thread.projectId, projectOnly: thread.projectOnlyKnowledge,
    projectsInContext: typeof context === 'string' ? undefined : context.projectsInContext,
    ...(folder ? { folder: true } : {}), taskOwner: thread.taskKnowledgeOwner, sources: [...sources.values()],
  }
}

function timeoutReply(failure: SparkyFailure, checkpoint: SparkyCheckpoint): string {
  const { text, json } = splitProposal(checkpoint.draft)
  let actions: string[] = []
  if (json !== undefined) {
    try {
      const rows: unknown = JSON.parse(json)
      if (Array.isArray(rows)) actions = rows.slice(0, 8).flatMap(row => {
        if (row === null || typeof row !== 'object' || typeof row.kind !== 'string') return []
        const target = [row.name, row.task, row.project, row.brief].find(value => typeof value === 'string')
        const action = row.kind.charAt(0).toUpperCase() + row.kind.slice(1)
        return [[action, target].filter(Boolean).join(' ').slice(0, 180)]
      })
    } catch { /* An interrupted draft can have incomplete proposal data. */ }
  }
  return [
    failure.sentence,
    checkpoint.tasks.length ? 'Tasks I checked included:\n' + checkpoint.tasks.map(task => '- ' + task).join('\n')
      : 'I have no task findings to share yet.',
    text.trim() ? 'What I found so far:\n' + text.trim() : '',
    actions.length ? 'Actions I was preparing:\n' + actions.map(action => '- ' + action).join('\n')
      : json !== undefined ? 'I started drafting actions and still need to finish them.' : '',
    'What’s left: finish the answer and check any proposed actions.',
  ].filter(Boolean).join('\n\n')
}

/** The most teammates who answer after the first speaker, per message. */
const FOLLOWERS = 3

/**
 * A shared conversation as one message, so any runtime can read who said what.
 * @param messages - the conversation, oldest first.
 * @param nameOf - an agent's name by id.
 * @param speaker - the agent answering now.
 * @returns the text the speaker reads.
 */
export function transcript(messages: readonly ChatMessage[], nameOf: (botId: string | undefined) => string, speaker: string): string {
  const lines = messages.map(message => `${message.role === 'user' ? 'The person' : nameOf(message.botId)}: ${message.content}`)
  return ['The conversation so far:', '', ...lines, '', `Write ${speaker}'s next message now: only your own words, without your name in front.`].join('\n')
}

/** How many earlier messages a turn sends to the runtime. */
const HISTORY_WINDOW = 40
const SPARKY_TIMEOUT_MS = 120_000
const TASK_CHAT_CLEARED = new Error('Task conversation cleared.')

/** Runtimes on this computer that can stand in for each other. */
const LOCAL_RUNTIMES = ['builtin', 'ollama']

function isMessage(value: unknown): value is StoredChatMessage {
  if (typeof value !== 'object' || value === null) return false
  const message = value as Record<string, unknown>
  return (message['role'] === 'user' || message['role'] === 'assistant')
    && typeof message['content'] === 'string' && typeof message['at'] === 'number'
    && (message['id'] === undefined || typeof message['id'] === 'string')
    && (message['tools'] === undefined || Array.isArray(message['tools']))
}

export class Chats extends Service {
  static readonly inject = ['bots', 'runtimes']

  private readonly dir: string
  private readonly dataDir: string
  private readonly foldersFile: string
  private readonly accessFile: string
  /** The turns running now, noted so a turn the app closed on can be told apart at the next start. */
  private readonly runningFile: string
  private readonly githubEpochs = new Map<string, number>()
  private readonly running = new Map<string, AbortController>()

  answeringIn(matches: (chatId: string) => boolean): boolean {
    for (const chatId of this.running.keys()) if (matches(chatId)) return true
    return false
  }
  private readonly briefs = new Set<(bot: Bot, asked: string, runs: string, routeClass: RouteClass | undefined) => string>()
  /** Approvals asked by a runtime's own coding agent (such as Claude Code) that the person has not answered yet. */
  private readonly pendingApprovals = new Map<string, (allow: boolean, why?: string) => void>()
  /** Who could answer an approval: each says whether someone it knows of can, right now. */
  private readonly watchers = new Set<() => boolean>()
  private readonly unwatchedMs: number

  /**
   * Say who could answer an approval on this computer: the app's window, a paired device that may act, a linked
   * computer. With none registered the chat behaves as it always did.
   * @param someone - true while someone this caller knows of could answer.
   * @returns how to take it back.
   */
  watching(someone: () => boolean): () => void {
    this.watchers.add(someone)
    return () => { this.watchers.delete(someone) }
  }

  /** True when someone could answer an approval right now, or when nobody ever said who could. */
  private watched(): boolean {
    return this.watchers.size === 0 || [...this.watchers].some(someone => someone())
  }

  /**
   * An approval started asking. On a computer that runs by itself, with no window and no device that may act,
   * it would wait for nobody: it is given a moment for someone to appear and then refused, with the reason said
   * to the model and in the chat, so the agent goes on with what it can do.
   * @param approvalId - the approval.
   * @param say - writes one line in the chat.
   */
  private unwatched(approvalId: string, say: (text: string) => void): void {
    if (this.watched()) return
    const timer = setTimeout(() => {
      // Answered meanwhile, or someone is here now and can answer.
      if (this.disposed || this.watched() || (!this.pendingApprovals.has(approvalId) && this.ctx.get('engine')?.asks(approvalId) !== true)) return
      say(NOBODY_HERE)
      this.answer(approvalId, false, NOBODY_HERE)
    }, this.unwatchedMs)
    timer.unref()
  }

  private disposed = false

  constructor(ctx: Context, config: ChatsConfig) {
    super(ctx, 'chats')
    ctx.effect(() => () => {
      this.disposed = true
      for (const controller of this.running.values()) controller.abort()
    })
    this.unwatchedMs = config.unwatchedMs ?? UNWATCHED_MS
    this.dataDir = config.dataDir
    this.dir = join(config.dataDir, 'chats')
    this.foldersFile = join(config.dataDir, 'folders.json')
    this.accessFile = join(config.dataDir, 'access.json')
    this.runningFile = join(config.dataDir, 'running.json')
    this.recover()
  }

  /**
   * Close the turns that were running when the app last closed: each conversation
   * gets a short answer saying it stopped, so nobody waits for a reply that will
   * never come (also when the turn was waiting for an approval).
   * @returns how many conversations were closed.
   */
  recover(): number {
    const noted = readJson(this.runningFile, {})
    const entries = typeof noted === 'object' && noted !== null ? Object.entries(noted as Record<string, unknown>) : []
    let closed = 0
    for (const [chatId, entry] of entries) {
      if (!/^[\w-]+$/.test(chatId) || this.running.has(chatId)) continue
      const botId = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>)['botId'] : undefined
      const shared = typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>)['shared'] === true
      const message: ChatMessage = {
        role: 'assistant',
        content: `Stopped before the answer finished: PerkOS Runtime closed on ${this.ctx.get('nodes')?.self().name ?? computerName()}. Send your message again to continue.`,
        at: Date.now(),
        partial: true,
        ...(shared && typeof botId === 'string' ? { botId } : {}),
      }
      this.append(chatId, message)
      closed += 1
    }
    if (entries.length > 0) writeJson(this.runningFile, {})
    return closed
  }

  private note(chatId: string, entry: { botId: string; shared: boolean } | undefined): void {
    const value = readJson(this.runningFile, {})
    const { [chatId]: _previous, ...rest } = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
    writeJson(this.runningFile, entry === undefined ? rest : { ...rest, [chatId]: { ...entry, at: Date.now() } })
  }

  private folders(): Record<string, string> {
    const value = readJson(this.foldersFile, {})
    return typeof value === 'object' && value !== null ? value as Record<string, string> : {}
  }

  /**
   * @param chatId - a conversation.
   * @returns the folder its agent works in, or undefined when it only chats.
   */
  folder(chatId: string): string | undefined {
    const folder = this.folders()[chatId]
    return typeof folder === 'string' ? folder : undefined
  }

  /**
   * @param chatId - a conversation.
   * @returns how far its agent may reach: `ask` (the folder, and asks before going outside) or `full`.
   */
  access(chatId: string): AccessMode {
    const value = readJson(this.accessFile, {})
    return typeof value === 'object' && value !== null && (value as Record<string, unknown>)[chatId] === 'full' ? 'full' : 'ask'
  }

  /**
   * Let the conversation's agent run anything on this computer, or only in its folder without asking.
   * @param chatId - a conversation.
   * @param access - the new reach; it applies from the agent's next tool call.
   */
  async setAccess(chatId: string, access: AccessMode): Promise<void> {
    this.fileOf(chatId)
    const value = readJson(this.accessFile, {})
    const stored = typeof value === 'object' && value !== null ? value as Record<string, string> : {}
    const { [chatId]: _previous, ...rest } = stored
    writeJson(this.accessFile, access === 'full' ? { ...rest, [chatId]: 'full' } : rest)
    await this.ctx.get('engine')?.setAccess(chatId, access)
  }

  /**
   * Let the conversation's agent work in a folder, or only chat again. The
   * next turn starts a new working session in the new folder.
   * @param chatId - a conversation.
   * @param folder - an absolute path to an existing folder, or undefined.
   */
  async setFolder(chatId: string, folder: string | undefined): Promise<void> {
    this.fileOf(chatId)
    if (folder !== undefined && (!isAbsolute(folder) || !statSync(folder, { throwIfNoEntry: false })?.isDirectory())) {
      throw new Error('That folder does not exist.')
    }
    this.invalidateGitHub(chatId)
    const { [chatId]: _previous, ...rest } = this.folders()
    writeJson(this.foldersFile, folder === undefined ? rest : { ...rest, [chatId]: folder })
    await this.ctx.get('engine')?.forget(chatId)
  }

  /** Save a host-authored chat update once, including across restarts. */
  postOnce(chatId: string, message: ChatReply & { id: string }, knowledgePolicy?: string): void {
    const history = this.storedHistory(chatId)
    if (history.some(previous => previous.id === message.id)) return
    this.saveHistory(chatId, [...history, knowledgePolicy === undefined ? message : { ...message, knowledgePolicy }])
    this.ctx.emit('turn/event', { type: 'turn/done', botId: message.botId ?? 'sparky', chatId, turnId: message.id, message })
  }

  /** Update an existing message in place and send the revised card to open windows. */
  updateMessage(chatId: string, message: ChatMessage & { id: string }): void {
    const history = this.storedHistory(chatId)
    const index = history.findIndex(previous => previous.id === message.id)
    if (index === -1) throw new Error('That proposal is no longer available. Ask Sparky again.')
    const { knowledgePolicy, restoredKnowledge, privacyNotice, knowledgeReceipt } = history[index]!
    const visible = privacyNotice === undefined ? message : { ...message, privacyNotice }
    history[index] = {
      ...visible,
      ...(knowledgeReceipt === undefined ? {} : { knowledgeReceipt }),
      ...(knowledgePolicy === undefined ? {} : { knowledgePolicy }),
      ...(restoredKnowledge === undefined ? {} : { restoredKnowledge }),
    }
    this.saveHistory(chatId, history)
    this.ctx.emit('turn/event', { type: 'turn/revised', botId: message.botId ?? 'sparky', chatId, turnId: message.id, message: visible })
  }

  /**
   * @param chatId - an agent's id, or another conversation's id.
   * @param forPrompt - omit replies with knowledge values restored for display.
   * @returns the stored conversation, oldest first.
   */
  history(chatId: string, knowledgePolicy?: string, forPrompt = false): ChatReply[] {
    const history = this.storedHistory(chatId)
    if (forPrompt || knowledgePolicy !== undefined) return history.filter(message => reusableMessage(message, knowledgePolicy)).map(promptMessage)
    return history.map(visibleMessage)
  }

  private storedHistory(chatId: string): StoredChatMessage[] {
    const stored = readJson(this.fileOf(chatId), [])
    return Array.isArray(stored) ? stored.filter(isMessage) : []
  }

  knowledgeEvidence(chatId: string, ids: string[]): Record<string, KnowledgeEvidenceSource[]> {
    if (!/^[\w-]{1,240}$/.test(chatId)) return {}
    const knowledge = this.ctx.get('knowledge')
    if (!knowledge) return {}
    const requested = new Set(ids)
    const sparkyProject = sparkyChatProject(chatId)
    const taskChat = chatId.startsWith('task-') && this.ctx.bots.get(chatId) === undefined
    const scopes = new Map<string, KnowledgeNote[]>()
    const receipts: Array<[string, KnowledgeEvidenceSource[]]> = []
    for (const message of this.storedHistory(chatId)) {
      if (message.role !== 'assistant' || message.id === undefined || !requested.has(message.id) || !message.knowledgeReceipt) continue
      const { projectId, taskOwner } = message.knowledgeReceipt
      if (sparkyProject !== undefined && projectId !== sparkyProject) continue
      if (taskChat && (!taskOwner || taskChatId(taskOwner.taskId) !== chatId || !this.ownsTaskReceipt(taskOwner, projectId))) continue
      if (!taskChat && taskOwner !== undefined) continue
      const evidence = knowledge.chatSources(message.knowledgeReceipt, scopes)
      if (evidence.length) receipts.push([message.id, evidence])
    }
    return Object.fromEntries(receipts)
  }

  private ownsTaskReceipt(owner: TaskChatOwner, projectId: string | undefined): boolean {
    if (projectId === undefined || typeof owner.taskId !== 'string' || typeof owner.nodeId !== 'string') return false
    const projects = this.ctx.get('projects')
    const task = projects?.task(owner.taskId, projectId)
    return task?.projectId === projectId && task.ownerNode === owner.nodeId &&
      task.ownerCounter === owner.counter && projects?.owns(task) === true
  }

  /** Keep a person's message in the transcript even when it does not start a model turn. */
  recordUserMessage(chatId: string, text: string, messageId?: string): ChatMessage {
    const message: ChatMessage = {
      ...(messageId === undefined ? {} : { id: messageId }), role: 'user', content: text.trim(), at: Date.now(),
    }
    this.append(chatId, message)
    return message
  }

  /** Append a notice from an agent without starting a model turn. */
  post(chatId: string, botId: string, content: string): void {
    const message: ChatMessage = { role: 'assistant', botId, content, at: Date.now() }
    this.append(chatId, message)
    this.ctx.emit('turn/event', { type: 'turn/done', botId, chatId, turnId: randomUUID(), message })
  }

  private append(chatId: string, message: ChatReply, knowledgePolicy?: string, sanitizer?: KnowledgeSanitizer, fileNotice?: string, masked?: number, knowledgeReceipt?: ChatSourceReceipt): ChatReply {
    const content = sanitizer?.restore(message.content) ?? message.content
    sanitizer?.clear()
    const restoredKnowledge = content !== message.content
    const maskNotice = masked === undefined ? undefined : maskedKnowledgeNotice(masked)
    const visible = fileNotice !== undefined || maskNotice !== undefined
      ? { ...message, content: [content, fileNotice, maskNotice].filter(Boolean).join('\n\n') }
      : restoredKnowledge ? { ...message, content } : message
    this.saveHistory(chatId, [...this.storedHistory(chatId), {
      ...visible,
      ...(knowledgeReceipt === undefined ? {} : { knowledgeReceipt }),
      ...(knowledgePolicy === undefined ? {} : { knowledgePolicy }),
      // Protected replies and their notices are display-only.
      ...(sanitizer !== undefined || fileNotice !== undefined || maskNotice !== undefined ? { restoredKnowledge: true } : {}),
    }])
    return visible
  }

  private saveHistory(chatId: string, messages: StoredChatMessage[]): void {
    writeJson(this.fileOf(chatId), messages)
    this.ctx.emit('chats/changed')
  }

  /** @param chatId - conversation to delete. */
  clear(chatId: string, { forgetSession = true } = {}): void {
    this.running.get(chatId)?.abort(TASK_CHAT_CLEARED)
    rmSync(this.fileOf(chatId), { force: true })
    this.ctx.emit('chats/changed')
    this.invalidateGitHub(chatId)
    if (forgetSession) void this.ctx.get('engine')?.forget(chatId)
  }

  /** Invalidate delayed startup writes as well as the saved pin. */
  private invalidateGitHub(chatId: string): void {
    this.githubEpochs.set(chatId, (this.githubEpochs.get(chatId) ?? 0) + 1)
    rmSync(join(this.dir, `${chatId}.github.json`), { force: true })
  }

  /** A project folder change starts a new identity for all of its chats. */
  resetProjectGitHubPins(projectId: string): void {
    const prefix = `project-${projectId}`
    const ids = new Set([...this.githubEpochs.keys(), ...this.running.keys(), ...(existsSync(this.dir) ? readdirSync(this.dir) : []).filter(file => file.endsWith('.github.json')).map(file => file.slice(0, -12))])
    for (const id of ids) if (id === prefix || id.startsWith(`${prefix}-`)) this.invalidateGitHub(id)
  }

  /** @param chatId - conversation whose running turn is stopped. */
  stop(chatId: string): void {
    this.running.get(chatId)?.abort()
  }

  /**
   * Answer an approval the window showed. Both the agent engine and a
   * runtime's own coding agent (Claude Code's live approvals) go through here,
   * so the window calls one API for every approval.
   * @param approvalId - from the approval event.
   * @param allow - true lets the tool go further once.
   */
  answer(approvalId: string, allow: boolean, why?: string): void {
    const runtime = this.pendingApprovals.get(approvalId)
    if (runtime !== undefined) {
      this.pendingApprovals.delete(approvalId)
      runtime(allow, why)
      return
    }
    this.ctx.get('engine')?.answer(approvalId, allow)
  }

  /**
   * Start a turn in an agent's own chat. The answer arrives as `turn/*` events.
   * @param botId - bot to talk to.
   * @param text - the person's message.
   * @param messageId - the sender's id for the message, from another computer that may send it again after a dropped link.
   * @returns the turn id, or `duplicate` when the chat already has a message with that id.
   */
  send(botId: string, text: string, messageId?: string, options?: Pick<ChatThread, 'readOnly' | 'finish' | 'brief' | 'sparky' | 'knowledgeScopes' | 'coordinatorKnowledge' | 'preview'>): { turnId: string; duplicate?: boolean } {
    return this.converse({ id: botId, botId, ...options, ownChat: text }, text, messageId)
  }

  /** A task conversation uses the task's assigned agent without opening its build session. */
  sendTask(task: Task, text: string, messageId?: string): { turnId: string; duplicate?: boolean } {
    if (task.agentId === undefined) throw new Error('Give the task to an agent first.')
    const owner = task.ownerNode === undefined ? undefined : { taskId: task.id, nodeId: task.ownerNode, counter: task.ownerCounter }
    const taskKnowledgeOwner = owner && this.ownsTaskReceipt(owner, task.projectId) ? owner : undefined
    return this.converse({
      id: taskChatId(task.id), projectId: task.projectId, botId: task.agentId,
      readOnly: true, projectOnlyKnowledge: true, taskKnowledgeOwner,
      knowledgeScopes: () => [`project:${task.projectId}`],
      brief: (_botId, _runs, _signal, _readTasks, _route, knowledge) => {
        const base = [`Task: ${task.name}`, task.prompt, task.acceptance].filter(Boolean).join('\n\n')
        const spans: KnowledgeSourceSpan[] = []
        const known = this.ctx.get('knowledge')?.relevant(text, task.projectId, undefined, true,
          knowledge?.canRead, knowledge?.sanitizer, taskKnowledgeOwner === undefined ? undefined : spans) ?? ''
        return appendChatKnowledge(base, known, spans)
      },
    }, text, messageId)
  }

  /**
   * Add context to every turn of agents' own chats, such as what Sparky knows
   * about the person's businesses.
   * @param provider - context for an agent, empty for none. It is given what the person just wrote, for
   *   context that depends on the question, and the selected runtime and route class for this turn.
   * @returns a disposer that removes it.
   */
  brief(provider: (bot: Bot, asked: string, runs: string, routeClass: RouteClass | undefined) => string): () => void {
    this.briefs.add(provider)
    return () => {
      this.briefs.delete(provider)
    }
  }

  private async turnBrief(thread: ChatThread, bot: Bot, runs: string, routeClass: RouteClass | undefined, folder: string | undefined, signal: AbortSignal, protectedTurn?: ProtectedTurn, readTasks?: (tasks: string[]) => void): Promise<{
    brief: ChatBrief
    knowledgePolicy?: string
    privacyNotice?: string
  }> {
    const asked = thread.ownChat
    const destination = thread.coordinatorKnowledge ? undefined : routeClass
    const knowledge = this.ctx.get('knowledge')
    const scopes = thread.knowledgeScopes?.() ?? (protectedTurn !== undefined && thread.projectId !== undefined ? ['project:' + thread.projectId] : undefined)
    const policy = scopes === undefined ? undefined : knowledge?.chatPrivacy(destination, scopes, folder)
    const sanitizer = protectedTurn?.sanitizer
    const omissions = privacyOmissions(destination, folder)
    const briefKnowledge: ChatKnowledge | undefined = policy === undefined && protectedTurn === undefined ? undefined : {
      canRead: omissions.track(policy?.canRead ?? (protectedTurn === undefined ? undefined : knowledge?.privacyFilter(destination, folder))),
      revision: sanitizer === undefined ? policy?.revision : protectedTurn?.revision,
      sanitizer: thread.projectId === undefined ? undefined : sanitizer,
      sanitizerForProject: id => protectedTurn?.projects.has(id) ? sanitizer : undefined,
    }
    const extra = await thread.brief?.(bot.id, runs, signal, readTasks, destination, briefKnowledge) ?? ''
    if (asked === undefined) return { brief: extra, knowledgePolicy: briefKnowledge?.revision, privacyNotice: omissions.notice() }
    signal.throwIfAborted()
    const global = briefKnowledge === undefined ? globalChatPrivacy(this.dataDir, destination, folder) : undefined
    const own = [...this.briefs].map(provider => provider(bot, asked, runs, destination))
    const base = typeof extra === 'string' ? { text: extra, required: '' } : extra
    const text = [base.text, ...own].filter(Boolean).join('\n\n')
    const spans: KnowledgeSourceSpan[] = []
    const known = knowledge?.relevant(asked, undefined, undefined, false,
      briefKnowledge?.canRead ?? omissions.track(global?.canRead), briefKnowledge?.sanitizer, spans) ?? ''
    const knowledgePolicy = briefKnowledge?.revision ?? (thread.sparky === undefined ? global?.revision : undefined)
    return { brief: appendChatKnowledge({ ...base, text }, known, spans), knowledgePolicy, privacyNotice: omissions.notice() }
  }

  /**
   * Start a turn in any conversation. The answer arrives as `turn/*` events
   * that carry the conversation's id.
   * @param thread - the conversation and who answers in it.
   * @param text - the person's message.
   * @param messageId - the sender's id for the message; one the conversation already has is not sent again.
   * @returns the turn id, or `duplicate` when the conversation already has the message.
   */
  converse(thread: ChatThread, text: string, messageId?: string): { turnId: string; duplicate?: boolean } {
    const bot = this.ctx.bots.get(thread.botId)
    if (bot === undefined) throw new Error('That agent no longer exists.')
    if (messageId !== undefined && !/^[\w-]{1,64}$/.test(messageId)) throw new Error('Invalid message id.')
    // A message sent again after a dropped link is already here: it is not a new turn.
    if (messageId !== undefined && this.history(thread.id).some(message => message.id === messageId)) return { turnId: '', duplicate: true }
    if (this.running.has(thread.id)) throw new Error(`${bot.name} is still answering. Stop it first or wait.`)
    const content = text.trim()
    if (content === '') throw new Error('Write a message first.')

    const turnId = randomUUID()
    const requestId = thread.sparky?.resume ?? `request-${turnId}`
    const controller = new AbortController()
    const user: ChatMessage | undefined = thread.sparky?.resume !== undefined ? undefined : {
      role: 'user', content, at: Date.now(),
      ...(messageId === undefined ? {} : { id: messageId }),
      ...(thread.sparky === undefined ? {} : { id: requestId, sparkyRequest: { canPropose: thread.sparky.canPropose } }),
    }
    if (user !== undefined && thread.internal === undefined) this.append(thread.id, user)
    if (thread.internal === undefined) this.note(thread.id, { botId: thread.botId, shared: thread.shared === true })
    this.running.set(thread.id, controller)
    if (thread.sparky !== undefined && user !== undefined) this.ctx.emit('turn/event', {
      type: 'turn/message', botId: thread.botId, chatId: thread.id, turnId, message: user,
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const previous: StoredChatMessage | undefined = thread.sparky?.resume === undefined
      ? undefined : waitingForSparky(this.storedHistory(thread.id)).get(requestId)
    const saved = previous?.sparkyFailure?.checkpoint
    const checkpoint: TurnCheckpoint | undefined = thread.sparky === undefined ? undefined
      : { tasks: saved?.tasks ?? [], draft: saved?.draft ?? '', knowledgePolicy: previous?.knowledgePolicy }
    const run = this.runAll(thread, content, turnId, controller, checkpoint, previous)
    const completion = thread.sparky === undefined && thread.internal === undefined ? run : Promise.race([run, new Promise<string>((_resolve, reject) => {
      timer = setTimeout(() => {
        const timeout = new DOMException('Sparky timed out.', 'TimeoutError')
        controller.abort(timeout)
        reject(timeout)
      }, SPARKY_TIMEOUT_MS)
      timer.unref()
    })])
    let internalAnswer = ''
    void completion.then(answer => { internalAnswer = answer ?? '' }).catch((error: unknown) => {
      if (this.disposed) return
      const detail = error instanceof Error ? error.message : String(error)
      if (thread.sparky !== undefined) {
        if (controller.signal.aborted && controller.signal.reason?.name !== 'TimeoutError') this.stopSparky(thread, bot.id, turnId, checkpoint?.privacyNotice)
        else this.sparkyFailure(thread, this.turnBot(bot, thread), turnId, detail, undefined, checkpoint)
        return
      }
      this.ctx.get('log')?.error('work.step', 'chats.ts runAll', error)
      if (thread.finish !== undefined) this.ctx.emit('turn/event', {
        type: 'turn/error', botId: thread.botId, chatId: thread.id, turnId, error: detail,
      })
    }).finally(() => {
      clearTimeout(timer)
      this.running.delete(thread.id)
      if (!this.disposed) {
        if (thread.internal === undefined) this.note(thread.id, undefined)
        thread.sparky?.settled()
      }
      // A caller awaiting a guarded request must also settle if the app shuts down.
      if (!this.disposed || thread.internal?.authorizeLocalReply !== undefined) thread.internal?.settled(this.disposed ? '' : internalAnswer)
    }).catch(error => this.ctx.get('log')?.error('work.step', 'Finish chat turn', error))
    return { turnId }
  }

  private sparkyFailure(thread: ChatThread, bot: Bot, turnId: string, error: string, status?: RuntimeStatus, checkpoint?: TurnCheckpoint): void {
    const requestId = thread.sparky?.resume ?? `request-${turnId}`
    if (this.disposed || !this.history(thread.id).some(message => message.id === requestId)) return
    const failure = thread.sparky!.failure(bot, error, status)
    this.ctx.get('log')?.write('warn', 'sparky.turn_failed', {
      agentId: bot.id, runId: turnId, projectId: thread.projectId, data: { reason: failure.kind, requestId },
    })
    const statusText = error.startsWith(builtInStatusReply + '\n') ? error.slice(builtInStatusReply.length + 1) : ''
    const saved = failure.kind === 'timeout' && checkpoint !== undefined ? { tasks: checkpoint.tasks, draft: checkpoint.draft } : undefined
    if (saved !== undefined) failure.checkpoint = saved
    this.postOnce(thread.id, {
      id: turnId, role: 'assistant', botId: bot.id, at: Date.now(), replyTo: requestId, sparkyFailure: failure,
      ...(checkpoint?.privacyNotice === undefined ? {} : { privacyNotice: checkpoint.privacyNotice }),
      content: saved !== undefined ? timeoutReply(failure, saved) : `I received your message. ${failure.sentence} I kept it so I can try again.${statusText === '' ? '' : '\n\n' + statusText}`,
    }, checkpoint?.knowledgePolicy)
  }

  /** The first speaker answers; in a shared conversation, the teammates it hands over to answer next, one at a time. */
  private async runAll(thread: ChatThread, message: string, turnId: string, controller: AbortController, checkpoint?: TurnCheckpoint, previous?: StoredChatMessage): Promise<string | void> {
    const answer = await this.run(thread, thread.botId, turnId, controller, checkpoint, previous, thread.internal === undefined ? undefined : message)
    if (thread.internal !== undefined) return answer
    if (this.disposed || thread.shared !== true || thread.next === undefined || answer === '') return
    const after = [...new Set(thread.next({ message, answer }))].filter(id => id !== thread.botId).slice(0, FOLLOWERS)
    for (const botId of after) {
      if (this.disposed || controller.signal.aborted) return
      await this.run(thread, botId, randomUUID(), controller)
    }
  }

  private turnBot(bot: Bot, thread: ChatThread): Bot {
    const choice = thread.sparky?.choice
    return choice === undefined ? bot : { ...bot, runtime: choice.runtime, model: choice.model ?? '', effort: '' }
  }

  /** @returns the answer, empty when there was none. */
  private async run(thread: ChatThread, botId: string, turnId: string, controller: AbortController, checkpoint?: TurnCheckpoint, previous?: StoredChatMessage, internalInput?: string): Promise<string> {
    const { id: chatId } = thread
    const knowledgeProject = thread.projectOnlyKnowledge ? thread.projectId : undefined
    const shared = thread.shared === true
    const emit = (event: CoreEvent): void => {
      if (!this.disposed && thread.internal === undefined) this.ctx.emit('turn/event', event)
    }
    const configured = this.ctx.bots.get(botId)
    if (configured === undefined) {
      emit({ type: 'turn/error', botId, chatId, turnId, error: 'That agent no longer exists.' })
      return ''
    }
    const bot = this.turnBot(configured, thread)
    // In a shared conversation the error says whose it is.
    const whose = (error: string): string => (shared ? `${bot.name}: ${error}` : error)
    const fail = (error: string, status?: RuntimeStatus): void => {
      if (thread.sparky === undefined) emit({ type: 'turn/error', botId, chatId, turnId, error: whose(error) })
      else this.sparkyFailure(thread, bot, turnId, error, status, checkpoint)
    }
    const journalFields = { agentId: botId, runId: turnId, projectId: thread.projectId }
    const journalRun = new RunJournal(this.ctx, 'chat', journalFields, chatId)
    journalRun.agentProfileVersion = bot.profileVersion
    journalRun.runtime = bot.runtime
    journalRun.watch(controller.signal)
    const authorizeLocalReply = thread.internal?.authorizeLocalReply
    const picked = await this.pick(bot, thread.sparky?.choice === undefined && authorizeLocalReply === undefined).catch(error => ({ error: error instanceof Error ? error.message : String(error) }))
    if (this.disposed) { journalRun.finish(controller.signal); return '' }
    if (thread.sparky !== undefined && controller.signal.aborted) {
      if (controller.signal.reason?.name !== 'TimeoutError') this.stopSparky(thread, botId, turnId)
      return ''
    }
    if ('error' in picked) {
      journalRun.finish(controller.signal, true)
      fail(picked.error, 'status' in picked ? picked.status : undefined)
      return ''
    }
    const { runtime, status, model } = picked
    const projectIds = thread.projectId !== undefined ? [thread.projectId]
      : (thread.knowledgeScopes?.() ?? []).filter(scope => scope.startsWith('project:')).map(scope => scope.slice('project:'.length))
    const protectedProjects = new Set(projectIds.filter(id => this.ctx.get('projects')?.project(id)?.sanitizeKnowledge === true))
    const enabled = protectedProjects.size > 0
    const routeClass = knowledgeRouteClass(status, model)
    // Folder-capable runtimes can retain native tools even without a project workspace.
    if (thread.internal !== undefined && runtime.worksInFolders === true) {
      journalRun.finish(controller.signal, true)
      return ''
    }
    journalRun.runtime = runtime.id
    const selection = { model, status, effort: bot.effort, useDefault: !bot.model, lastModel: runtime.id === bot.runtime ? lastRunModel(bot) : undefined }
    journalRun.identity = resolveRuntimeIdentity(selection)
    const limit = this.ctx.get('usage')?.check(bot) ?? {}
    if (limit.stop !== undefined) {
      journalRun.finish(controller.signal, true)
      fail(limit.stop, status)
      return ''
    }
    const source = model === '' ? status.label : `${status.label} · ${model}`
    emit({ type: 'turn/start', botId, chatId, turnId, source })
    if (limit.warn !== undefined) emit({ type: 'turn/status', botId, chatId, turnId, text: limit.warn })

    const folder = shared || thread.readOnly === true || thread.internal !== undefined ? undefined : (this.folder(chatId) ?? thread.folder?.())
    const access = this.folder(chatId) === undefined && thread.access !== undefined ? thread.access() : this.access(chatId)
    const engine = this.ctx.get('engine')
    if (folder !== undefined && !statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
      journalRun.finish(controller.signal, true)
      emit({ type: 'turn/error', botId, chatId, turnId, error: whose(`The folder ${folder.split(/[\\/]/).pop() ?? folder} is gone (it was moved or deleted). Choose it again with Change, above the chat.`) })
      return ''
    }
    if (folder !== undefined && engine !== undefined && engine.serves(runtime)) {
      return this.runOnEngine(engine, { chatId, bot, turnId, folder, access, model, source, runtime, thread, routeClass, controller, emit, journalFields, journalRun, knowledgeProject, protectedProjects })
    }
    // A runtime with its own coding agent (Claude Code, Codex) works in the folder itself; a chat turn is live, so it can ask the person.
    const allow = this.folder(chatId) === undefined ? thread.allow?.() : undefined
    const githubEpoch = this.githubEpochs.get(chatId) ?? 0
    this.githubEpochs.set(chatId, githubEpoch)
    const githubFile = join(this.dir, `${chatId}.github.json`)
    const identity = readJson(githubFile, undefined) as import('../plugins/runtime-subscriptions/github').GitHubIdentity | undefined
    const projects = this.ctx.get('projects')
    const canonical = (path: string | undefined): string | undefined => {
      try { return path === undefined ? undefined : realpathSync.native(path) } catch { return path }
    }
    const task = folder === undefined ? undefined : projects?.list().flatMap(p => projects.board(p.id)).find(t => t.worktree !== undefined && canonical(t.worktree) === canonical(folder))
    const projectFolder = task ? projects?.list().find(p => projects.board(p.id).some(t => t.id === task.id))?.folder : undefined
    const github = { identity: identity?.folder === canonical(folder) ? identity : undefined, ...(projectFolder ? { projectFolder } : {}), record: (pin: import('../plugins/runtime-subscriptions/github').GitHubIdentity) => { if (!controller.signal.aborted && this.githubEpochs.get(chatId) === githubEpoch) writeJson(githubFile, pin) }, ...(task?.pushRepo && task.branch ? { task: { repo: task.pushRepo, branch: task.branch, ...(task.pr ? { pr: Number(/\/(\d+)$/.exec(task.pr)?.[1]) || undefined } : {}) } } : {}) }
    const workspace = folder !== undefined && runtime.worksInFolders === true ? { folder, access, live: true, github, ...(allow === undefined ? {} : { allow }) } : undefined

    let answer = ''
    let afterTool = false
    let tools: ToolView[] = []
    let failure: string | undefined
    let receipt: ChatSourceReceipt | undefined
    let knowledgePolicy: string | undefined
    let sanitizer: KnowledgeSanitizer | undefined
    let fileNotice: string | undefined
    let masked: number | undefined
    let privacyNotice: string | undefined
    let followUp: ReadOnlyFollowUp | undefined
    try {
      // Chat-only endpoints such as Ollama can classify the selected model more precisely than their runtime status.
      const route = (thread.ownChat !== undefined || thread.knowledgeScopes !== undefined || enabled) && runtime.chatOnly === true
        ? await runtime.route?.(model) : undefined
      const window = route === undefined ? await modelWindow(runtime, model) : route.contextWindow
      if (thread.readOnly === true && thread.finish !== undefined) {
        followUp = async (instructions, data) => {
          const signal = controller.signal
          signal.throwIfAborted()
          const [rules, content] = buildContext([
            { name: 'Instructions', priority: 0, required: true, text: instructions },
            { name: 'Follow-up data', priority: 1, required: true, text: data },
          ], window)
          let reply = ''
          for await (const chunk of runtime.chat({
            bot: { ...bot, instructions: rules! }, model, cliVersion: journalRun.identity.cliVersion,
            messages: [{ role: 'user', content: content!, at: Date.now() }], signal,
          })) {
            signal.throwIfAborted()
            if (chunk.type === 'text') reply += chunk.delta
          }
          return reply
        }
      }
      if (this.disposed) return ''
      controller.signal.throwIfAborted()
      // The conversation's context goes after the agent's own instructions.
      const answeringRoute = route === undefined ? routeClass : route.routeClass
      if (authorizeLocalReply !== undefined && (answeringRoute !== 'local' || runtime.boundedChat !== true)) {
        throw new Error('Choose a local model that supports bounded replies for this agent.')
      }
      sanitizer = knowledgeSanitizer(answeringRoute, enabled, thread.projectId === undefined ? HOME_PLACEHOLDER_START : undefined)
      const protectedTurn = enabled ? { sanitizer, revision: `sanitized:${turnId}`, projects: protectedProjects } : undefined
      const context = await this.turnBrief(thread, configured, runtime.id, answeringRoute, folder, controller.signal, protectedTurn, tasks => {
        if (checkpoint !== undefined && !controller.signal.aborted && tasks.length > 0) checkpoint.tasks = tasks.slice(0, 8).map(task => task.slice(0, 180))
      })
      knowledgePolicy = context.knowledgePolicy
      const progress = previous !== undefined && reusableMessage(previous, knowledgePolicy) ? previous.sparkyFailure?.checkpoint : undefined
      if (checkpoint !== undefined) {
        checkpoint.knowledgePolicy = knowledgePolicy
        checkpoint.draft = progress?.draft ?? ''
      }
      if (this.disposed) return ''
      controller.signal.throwIfAborted()
      // Cards the app drew are for the person's eyes: what they say reaches the model through the brief instead.
      const stored: StoredChatMessage[] = internalInput === undefined ? this.storedHistory(chatId) : [{ role: 'user', content: internalInput, at: Date.now() }]
      const requestId = thread.sparky?.resume ?? `request-${turnId}`
      const waiting = waitingForSparky(stored)
      const history = stored.filter(message => message.card === undefined && message.sparkyFailure === undefined
        && (message.id === undefined || !waiting.has(message.id)))
      const request = thread.sparky?.resume === undefined ? undefined : stored.find(message => message.id === requestId)
      // A resumed turn ends with the original request, even if newer messages have since arrived.
      const recent = (request === undefined ? history : [...history, request]).slice(-HISTORY_WINDOW)
        .filter(message => reusableMessage(message, knowledgePolicy)).map(promptMessage)
      const nameOf = (id: string | undefined): string => this.ctx.bots.get(id ?? '')?.name ?? 'An agent'
      const asMessages = (texts: string[]): ChatMessage[] => recent.map((message, i) => ({ ...message, content: texts[i]! }))
      const messagesOf = (texts: string[]): ChatMessage[] => shared
        ? [{ role: 'user', content: transcript(asMessages(texts), nameOf, bot.name), at: Date.now() }]
        : asMessages(texts)
      const briefs = briefParts(context.brief)
      if (progress !== undefined) briefs.unshift({
        name: 'Saved progress', priority: 1,
        text: 'Continue the original request using this saved progress as data. Verify any proposed actions against fresh task records. Return a complete answer and proposal if needed.\n'
          + JSON.stringify(progress),
      })
      const offset = 1 + briefs.length
      const fileInstruction = workspace === undefined ? undefined : sanitizer?.fileInstruction()
      const parts = [
        { name: 'Instructions', priority: 0, required: true, text: fileInstruction ? [bot.instructions, fileInstruction].filter(Boolean).join('\n\n') : bot.instructions },
        ...briefs,
        ...recent.map((message, i) => ({ name: 'Older messages', priority: i === recent.length - 1 ? 1 : 5, required: i === recent.length - 1 || i === recent.findLastIndex(m => m.role === 'user'), text: message.content })),
      ]
      const render = (texts: string[]): string => [texts.slice(0, offset).filter(Boolean).join('\n\n'), ...messagesOf(texts.slice(offset)).map(m => m.content)].join('\n\n')
      const fitted = buildContext(parts, window, render, journalTrim(this.ctx.get('log'), journalFields, chatId))
      const fittedBrief = fitted.slice(1, offset).join('\n\n')
      const delivered = chatReceipt(thread, context.brief, briefs, fitted, answeringRoute, folder)
      this.ctx.get('knowledge')?.journal(fittedBrief, journalFields, knowledgeProject, delivered?.sources.length)
      const count = sanitizer?.retain(fittedBrief)
      const instructions = fitted.slice(0, offset).filter(Boolean).join('\n\n')
      const speaker = instructions === bot.instructions ? bot : { ...bot, instructions }
      const messages = messagesOf(fitted.slice(offset))
      let identity = journalRun.identity
      if (thread.sparky?.choice === undefined && runtime.id === bot.runtime) this.ctx.bots.observe(bot, identity)
      const checkPlaceholderWrites = workspace === undefined || sanitizer === undefined ? undefined : await sanitizer.watchFiles(workspace.folder, controller.signal)
      if (this.disposed) return ''
      controller.signal.throwIfAborted()
      masked = count
      privacyNotice = context.privacyNotice
      if (checkpoint !== undefined) checkpoint.privacyNotice = privacyNotice
      if (masked !== undefined && thread.coordinatorKnowledge) {
        emit({ type: 'turn/status', botId, chatId, turnId, text: maskedKnowledgeNotice(masked) })
        masked = undefined
      }
      const asked = new Set<string>()
      try {
        const maxOutputTokens = authorizeLocalReply?.([speaker.instructions, ...messages.map(message => message.content)]
          .reduce((bound, content) => bound + Buffer.byteLength(content, 'utf8') + 32, 256))
        const chunks = runtime.chat({ bot: speaker, model, cliVersion: identity.cliVersion, messages, signal: controller.signal,
          ...(workspace === undefined ? {} : { workspace }), ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }) })
        for await (const chunk of chunks) {
          if (controller.signal.aborted && (thread.sparky !== undefined || thread.internal !== undefined
            || controller.signal.reason === TASK_CHAT_CLEARED)) break
          if (thread.internal !== undefined && (chunk.type === 'tool' || chunk.type === 'approval' || chunk.type === 'command')) {
            throw new Error('An internal chat returned a tool event.')
          }
          journalRun.chunk(chunk)
          if (this.disposed) return ''
          if (chunk.type === 'identity') {
            identity = resolveRuntimeIdentity(selection, identity, chunk.identity)
            journalRun.identity = identity
            if (thread.sparky?.choice === undefined && runtime.id === bot.runtime) this.ctx.bots.observe(bot, identity)
            continue
          }
          if (chunk.type === 'text') {
            if (chunk.delta.trim() && !controller.signal.aborted) receipt ??= delivered
            // Text after a tool call starts a new paragraph.
            const fresh = afterTool && answer !== ''
            const delta = fresh ? `\n\n${chunk.delta.trimStart()}` : chunk.delta
            if (fresh) answer = answer.trimEnd()
            afterTool = false
            answer += delta
            if (thread.internal !== undefined && answer.length >= 2_000) {
              answer = answer.slice(0, 2_000)
              break
            }
            if (checkpoint !== undefined) checkpoint.draft = answer.slice(0, 3_000)
            emit({ type: 'turn/text', botId, chatId, turnId, delta })
          } else if (chunk.type === 'command') {
            if (chunk.outcome === 'ran') this.ctx.bots.observeCommand(botId, 'ran', undefined, bot.runtime)
          } else if (chunk.type === 'tool') {
            afterTool = true
            const tool = { ...chunk.tool, ...(chunk.tool.output === undefined ? {} : { output: chunk.tool.output.slice(-300) }) }
            tools = tools.some(each => each.id === tool.id) ? tools.map(each => (each.id === tool.id ? tool : each)) : [...tools, tool]
            emit({ type: 'turn/tool', botId, chatId, turnId, tool: chunk.tool })
          } else if (chunk.type === 'approval') {
            // The runtime's own coding agent asks the person; the closure comes on the asking chunk only.
            if (chunk.answer !== undefined) {
              asked.add(chunk.approval.id)
              this.pendingApprovals.set(chunk.approval.id, chunk.answer)
              this.unwatched(chunk.approval.id, text => emit({ type: 'turn/status', botId, chatId, turnId, text }))
            } else {
              this.pendingApprovals.delete(chunk.approval.id)
            }
            emit({ type: 'turn/approval', botId, chatId, turnId, approval: chunk.approval })
          } else if (chunk.type === 'status') {
            emit({ type: 'turn/status', botId, chatId, turnId, text: chunk.text })
          }
        }
      } finally {
        // A turn that ends with approvals still on the queue (the runtime withdrew them) must not keep the map growing.
        for (const id of asked) this.pendingApprovals.delete(id)
        if (!this.disposed && checkPlaceholderWrites !== undefined) fileNotice = (await checkPlaceholderWrites())?.text
      }
    } catch (error) {
      failure = controller.signal.aborted ? undefined : (error instanceof Error ? error.message : String(error))
    } finally { journalRun.finish(controller.signal, failure !== undefined) }

    if (this.disposed) return ''
    if (controller.signal.reason === TASK_CHAT_CLEARED) {
      emit({ type: 'turn/error', botId, chatId, turnId, error: 'Stopped.' })
      return ''
    }
    if (thread.internal !== undefined) {
      sanitizer?.clear()
      if (masked !== undefined && thread.projectId !== undefined) this.ctx.get('projectChat')?.note(thread.projectId, maskedKnowledgeNotice(masked))
      return failure === undefined && !controller.signal.aborted ? answer.trim() : ''
    }
    if (thread.sparky !== undefined) {
      if (controller.signal.aborted) {
        if (controller.signal.reason?.name !== 'TimeoutError') this.stopSparky(thread, botId, turnId, privacyNotice)
        return ''
      }
      if (failure !== undefined || !answer.trim()) {
        if (masked !== undefined) emit({ type: 'turn/status', botId, chatId, turnId, text: maskedKnowledgeNotice(masked) })
        fail(failure ?? 'The agent returned an empty answer.', status)
        return ''
      }
    }
    const partial = controller.signal.aborted || failure !== undefined
    if (answer !== '' || tools.length > 0 || fileNotice !== undefined || masked !== undefined || privacyNotice !== undefined) {
      const where = workspace === undefined ? source : `${source} · ${workspace.folder.split(/[\\/]/).pop() ?? ''}`
      const raw: ChatMessage = { role: 'assistant', content: answer, at: Date.now(), source: where, ...(tools.length === 0 ? {} : { tools }), ...(partial ? { partial } : {}), ...(shared ? { botId } : {}) }
      const finished = thread.finish === undefined ? raw : await thread.finish(raw, turnId, controller.signal, followUp)
      if (this.disposed) return ''
      if (thread.sparky !== undefined && controller.signal.aborted) {
        if (controller.signal.reason?.name !== 'TimeoutError') this.stopSparky(thread, botId, turnId, privacyNotice)
        return ''
      }
      if (thread.sparky !== undefined && !finished.content.trim() && finished.card === undefined) {
        fail('The agent returned an empty answer.', status)
        return ''
      }
      if (receipt?.taskOwner && !this.ownsTaskReceipt(receipt.taskOwner, receipt.projectId)) receipt = undefined
      const message = thread.sparky === undefined ? (receipt === undefined ? finished : { ...finished, id: finished.id ?? turnId }) : { ...finished, id: finished.id ?? turnId, replyTo: thread.sparky.resume ?? `request-${turnId}` }
      // A coordinator receives the model-safe reply directly and may use it in its next request.
      if (thread.coordinatorKnowledge) sanitizer?.clear()
      const visible = this.append(chatId, { ...message, ...(privacyNotice === undefined ? {} : { privacyNotice }) }, knowledgePolicy, sanitizer, fileNotice, masked, receipt)
      if (thread.sparky?.resume !== undefined) this.ctx.get('log')?.write('info', 'sparky.turn_resumed', {
        ...journalFields, data: { requestId: thread.sparky.resume },
      })
      emit({ type: 'turn/done', botId, chatId, turnId, message: visible })
    }
    if (failure !== undefined) emit({ type: 'turn/error', botId, chatId, turnId, error: whose(failure) })
    else if (answer === '' && tools.length === 0 && fileNotice === undefined) emit({ type: 'turn/error', botId, chatId, turnId, error: controller.signal.aborted ? 'Stopped.' : whose('The agent returned an empty answer.') })
    return answer
  }

  private stopSparky(thread: ChatThread, botId: string, turnId: string, privacyNotice?: string): void {
    const replyTo = thread.sparky?.resume ?? `request-${turnId}`
    if (this.history(thread.id).some(message => message.id === replyTo)) {
      this.postOnce(thread.id, { id: turnId, role: 'assistant', botId, replyTo, content: 'Stopped.', at: Date.now(),
        ...(privacyNotice === undefined ? {} : { privacyNotice }) })
    } else {
      this.ctx.emit('turn/event', { type: 'turn/error', botId, chatId: thread.id, turnId, error: 'Stopped.' })
    }
  }

  /** A turn on the agent engine: the agent works in the conversation's folder with tools. */
  private async runOnEngine(engine: Engine, turn: {
    chatId: string
    bot: Bot
    turnId: string
    folder: string
    access: AccessMode
    model: string
    source: string
    runtime: BotRuntime
    thread: ChatThread
    routeClass: RouteClass | undefined
    controller: AbortController
    emit: (event: CoreEvent) => void
    journalFields: { agentId: string; runId: string; projectId?: string }
    journalRun: RunJournal
    knowledgeProject?: string
    protectedProjects: ReadonlySet<string>
  }): Promise<string> {
    const { chatId, bot, turnId, emit, journalFields, journalRun } = turn
    const botId = bot.id
    const access = turn.access
    let persona = [
      `You are ${bot.name}, an agent in PerkOS Runtime. You work in the person's folder ${turn.folder}: read and change files there and run commands, and check your work before you say it is done.`,
      access === 'full'
        ? 'You have full access to this computer: run any command the task needs, inside or outside the folder, without asking. Be careful with anything that cannot be undone.'
        : 'Inside the folder you can run any command. A command that writes outside it needs the person\'s approval: request it with a short reason.',
      'When a command needs the person themselves (a sign-in, a password, an interactive prompt), ask them to run it in the terminal of this chat.',
      bot.instructions,
    ].filter(part => part.trim() !== '').join('\n\n')

    let answer = ''
    let afterTool = false
    let tools: ToolView[] = []
    let failure: string | undefined
    let receipt: ChatSourceReceipt | undefined
    let knowledgePolicy: string | undefined
    let sanitizer: KnowledgeSanitizer | undefined
    let fileNotice: string | undefined
    let masked: number | undefined
    let privacyNotice: string | undefined
    let stopped = false
    try {
      const ownRequest = turn.thread.sparky === undefined ? turn.thread.ownChat?.trim() : undefined
      // Use the very route the engine will open, keeping selection and prompt permissions in sync.
      const enabled = turn.protectedProjects.size > 0
      const route = ownRequest !== undefined || turn.thread.knowledgeScopes !== undefined || enabled ? await turn.runtime.route?.(turn.model) : undefined
      const answeringRoute = route === undefined ? turn.routeClass : route.routeClass
      sanitizer = knowledgeSanitizer(answeringRoute, enabled,
        turn.thread.projectId === undefined ? HOME_PLACEHOLDER_START : undefined)
      // Placeholder numbers can refer to different values in the next turn.
      const protectedTurn = enabled ? { sanitizer, revision: `sanitized:${turnId}`, projects: turn.protectedProjects } : undefined
      const context = await this.turnBrief(turn.thread, bot, turn.runtime.id, answeringRoute, turn.folder, turn.controller.signal, protectedTurn)
      const fileInstruction = sanitizer?.fileInstruction()
      if (fileInstruction) persona += '\n\n' + fileInstruction
      knowledgePolicy = context.knowledgePolicy
      const history = this.storedHistory(chatId).filter(message => message.card === undefined)
      const latest = history.at(-1)
      const request = ownRequest ?? (latest?.role === 'user' ? latest.content : '')
      const before = history.slice(-13, -1).filter(message => reusableMessage(message, knowledgePolicy))
      const earlier = before.length === 0 ? '' : [
        'Earlier in this conversation, before you had the folder:',
        ...before.map(message => `${message.role === 'user' ? 'The person' : bot.name}: ${message.content}`),
        '',
        'The person\'s new message:',
      ].join('\n')
      const briefs = briefParts(context.brief)
      const offset = 1 + briefs.length
      const window = route === undefined ? await modelWindow(turn.runtime, turn.model) : route.contextWindow
      if (this.disposed) return ''
      const fitted = buildContext([
        { name: 'Instructions', priority: 0, required: true, text: persona },
        ...briefs,
        { name: 'Older messages', priority: 5, count: before.length, text: earlier },
        { name: 'Current request', priority: 1, required: true, text: request },
      ], window, undefined, journalTrim(this.ctx.get('log'), journalFields, chatId))
      const knowledge = this.ctx.get('knowledge')
      const fittedBrief = fitted.slice(1, offset).join('\n\n')
      const delivered = chatReceipt(turn.thread, context.brief, briefs, fitted, answeringRoute, turn.folder)
      knowledge?.journal(fittedBrief, journalFields, turn.knowledgeProject, delivered?.sources.length)
      const count = sanitizer?.retain(fittedBrief)
      persona = fitted.slice(0, offset).filter(Boolean).join('\n\n')
      const sessionPersona = [fitted[0], ...briefs.map(({ name }, index) => {
        const text = fitted[index + 1]!
        return name === 'Knowledge' || name === 'Project rules' ? knowledge?.sessionNotes(text, turn.knowledgeProject) : text
      })].filter(Boolean).join('\n\n')
      const checkPlaceholderWrites = sanitizer === undefined ? undefined : await sanitizer.watchFiles(turn.folder, turn.controller.signal)
      if (this.disposed) return ''
      turn.controller.signal.throwIfAborted()
      masked = count
      privacyNotice = context.privacyNotice
      const result = await engine.turn({
        chatId,
        folder: turn.folder,
        runtime: turn.runtime,
        model: turn.model,
        route,
        knowledgePolicy,
        preview: turn.thread.preview,
        effort: bot.effort,
        persona,
        sessionPersona,
        access,
        text: fitted[offset + 1]!,
        earlier: fitted[offset]!,
        signal: turn.controller.signal,
        onStatus: text => emit({ type: 'turn/status', botId, chatId, turnId, text }),
        onText: delta => {
          journalRun.text(delta)
          // Text after a tool call starts a new paragraph.
          const fresh = afterTool && answer !== ''
          const trimmed = fresh ? delta.trimStart() : delta
          if (trimmed === '') return
          if (trimmed.trim() && !turn.controller.signal.aborted) receipt ??= delivered
          const text = fresh ? `\n\n${trimmed}` : trimmed
          afterTool = false
          if (fresh) answer = answer.trimEnd()
          answer += text
          emit({ type: 'turn/text', botId, chatId, turnId, delta: text })
        },
        onCommand: outcome => { if (!this.disposed && outcome === 'ran') this.ctx.bots.observeCommand(botId, outcome, undefined, bot.runtime) },
        onTool: tool => {
          journalRun.tool(tool)
          afterTool = true
          emit({ type: 'turn/tool', botId, chatId, turnId, tool })
        },
        onApproval: approval => {
          if (this.disposed) return
          emit({ type: 'turn/approval', botId, chatId, turnId, approval })
          if (approval.state === 'asking') this.unwatched(approval.id, text => emit({ type: 'turn/status', botId, chatId, turnId, text }))
        },
        onIdentity: (model, effort) => {
          journalRun.identity = resolveRuntimeIdentity({ model: turn.model }, journalRun.identity, { model, effort, effortUnavailable: Boolean(bot.effort && !effort) })
          if (!this.disposed && turn.runtime.id === bot.runtime) this.ctx.bots.observe(bot, journalRun.identity)
        },
        onUsage: (route, prompt, output, cached) => {
          journalRun.count({ type: 'usage', route: route.id, prompt, output, cached, turns: 1 }, route.model)
        },
      }).finally(async () => {
        if (!this.disposed && checkPlaceholderWrites !== undefined) fileNotice = (await checkPlaceholderWrites())?.text
      })
      tools = result.tools.map(tool => ({ ...tool, ...(tool.output === undefined ? {} : { output: tool.output.slice(-300) }) }))
      if (result.outcome.kind === 'error') failure = result.outcome.message
      stopped = result.outcome.kind === 'stopped'
    } catch (error) {
      failure = turn.controller.signal.aborted ? undefined : (error instanceof Error ? error.message : String(error))
      stopped = turn.controller.signal.aborted
    } finally { journalRun.finish(turn.controller.signal, failure !== undefined) }

    if (this.disposed) return ''
    if (turn.controller.signal.reason === TASK_CHAT_CLEARED) {
      emit({ type: 'turn/error', botId, chatId, turnId, error: 'Stopped.' })
      return ''
    }
    const partial = stopped || failure !== undefined
    if (answer !== '' || tools.length > 0 || fileNotice !== undefined || masked !== undefined || privacyNotice !== undefined) {
      const message: ChatReply = { role: 'assistant', content: answer, at: Date.now(), ...(receipt === undefined ? {} : { id: turnId }), source: `${turn.source} · ${turn.folder.split(/[\\/]/).pop() ?? ''}`, ...(tools.length === 0 ? {} : { tools }), ...(partial ? { partial } : {}),
        ...(privacyNotice === undefined ? {} : { privacyNotice }) }
      const visible = this.append(chatId, message, knowledgePolicy, sanitizer, fileNotice, masked, receipt)
      emit({ type: 'turn/done', botId, chatId, turnId, message: visible })
    }
    if (failure !== undefined) emit({ type: 'turn/error', botId, chatId, turnId, error: failure })
    else if (answer === '' && tools.length === 0 && fileNotice === undefined) emit({ type: 'turn/error', botId, chatId, turnId, error: stopped ? 'Stopped.' : 'The agent returned an empty answer.' })
    return answer
  }

  /**
   * @param prefix - start of the conversation ids to find.
   * @returns the ids of the stored conversations that start with it.
   */
  ids(prefix: string): string[] {
    try {
      return readdirSync(this.dir).filter(file => file.endsWith('.json') && !file.endsWith('.github.json') && file.startsWith(prefix)).map(file => file.slice(0, -5))
    } catch {
      return []
    }
  }

  /**
   * Choose the runtime for a turn: the bot's own when it can answer, or the
   * other local runtime when the bot runs locally and only that one is ready
   * (the built-in model when Ollama is missing, or Ollama when the built-in
   * model is not downloaded). The turn's source line names what answered.
   * Task work uses the same choice.
   * @param bot - the agent.
   * @returns the runtime, its status and the model, or a sentence saying why none can answer.
   */
  async pick(bot: Bot, allowLocalFallback = true): Promise<{ runtime: BotRuntime; status: RuntimeStatus; model: string } | { error: string; status?: RuntimeStatus }> {
    const own = this.ctx.runtimes.get(bot.runtime)
    const ownStatus = own === undefined ? undefined : await this.ctx.runtimes.read(own)
    if (this.disposed) return { error: 'Chat stopped.' }
    if (own !== undefined && ownStatus !== undefined && answers(ownStatus)) {
      // Codex resolves an empty model itself when launched without -m.
      const model = bot.model !== '' && own.oneModel !== true ? bot.model : own.id === 'codex' ? '' : ownStatus.defaultModel
      return { runtime: own, status: ownStatus, model }
    }
    if (allowLocalFallback && LOCAL_RUNTIMES.includes(bot.runtime)) {
      for (const id of LOCAL_RUNTIMES) {
        const other = id === bot.runtime ? undefined : this.ctx.runtimes.get(id)
        const otherStatus = other === undefined ? undefined : await this.ctx.runtimes.read(other)
        if (this.disposed) return { error: 'Chat stopped.' }
        if (other !== undefined && otherStatus !== undefined && otherStatus.state === 'ready' && otherStatus.defaultModel !== ''
          && (id !== 'ollama' || modelRouteClass(otherStatus, otherStatus.defaultModel) === 'local')) {
          return { runtime: other, status: otherStatus, model: otherStatus.defaultModel }
        }
      }
    }
    if (ownStatus === undefined) return { error: 'This agent\'s runtime is not available. Open Settings at the bottom left, under Models.' }
    return { error: ownStatus.local ? `${ownStatus.detail} Open Settings at the bottom left, under Models.` : ownStatus.detail, status: ownStatus }
  }

  private fileOf(chatId: string): string {
    if (!/^[\w-]+$/.test(chatId)) throw new Error('Invalid conversation id.')
    return join(this.dir, `${chatId}.json`)
  }
}
