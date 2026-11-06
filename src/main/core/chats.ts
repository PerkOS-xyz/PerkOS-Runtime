/**
 * The `chats` service: conversations in `<dataDir>/chats/<chatId>.json`, and
 * the turn runner that sends a message to the answering agent's runtime and
 * streams the answer as `turn/*` events. An agent's own chat has the agent's
 * id; other conversations, such as a project's chat, name the agent who
 * answers and the context it answers with.
 */
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Bot, ChatMessage, CoreEvent, RuntimeStatus } from '../../shared/contract'
import type { BotRuntime } from './runtime'
import { readJson, writeJson } from './store'

declare module '@deepseek-ai/cordis' {
  interface Context {
    chats: Chats
  }
  interface Events {
    /** A turn started, streamed, finished or failed. */
    'turn/event'(event: CoreEvent): void
  }
}

export interface ChatsConfig {
  dataDir: string
}

/** A conversation and who answers in it. */
export interface ChatThread {
  /** Where it is kept: the agent's id for its own chat, or `project-<id>` for a project's chat. */
  id: string
  /** The agent who answers. */
  botId: string
  /** Context added to the agent's instructions, read as each turn starts. */
  brief?: () => string
}

/** How many earlier messages a turn sends to the runtime. */
const HISTORY_WINDOW = 40

/** Runtimes on this computer that can stand in for each other. */
const LOCAL_RUNTIMES = ['builtin', 'ollama']

function usable(status: RuntimeStatus): boolean {
  return status.state === 'ready' || (status.state !== 'unavailable' && status.models.length > 0)
}

function isMessage(value: unknown): value is ChatMessage {
  if (typeof value !== 'object' || value === null) return false
  const message = value as Record<string, unknown>
  return (message['role'] === 'user' || message['role'] === 'assistant')
    && typeof message['content'] === 'string' && typeof message['at'] === 'number'
}

export class Chats extends Service {
  static readonly inject = ['bots', 'runtimes']

  private readonly dir: string
  private readonly running = new Map<string, AbortController>()

  constructor(ctx: Context, config: ChatsConfig) {
    super(ctx, 'chats')
    this.dir = join(config.dataDir, 'chats')
  }

  /**
   * @param chatId - an agent's id, or another conversation's id.
   * @returns the stored conversation, oldest first.
   */
  history(chatId: string): ChatMessage[] {
    const stored = readJson(this.fileOf(chatId), [])
    return Array.isArray(stored) ? stored.filter(isMessage) : []
  }

  /** @param chatId - conversation to delete. */
  clear(chatId: string): void {
    this.stop(chatId)
    rmSync(this.fileOf(chatId), { force: true })
  }

  /** @param chatId - conversation whose running turn is stopped. */
  stop(chatId: string): void {
    this.running.get(chatId)?.abort()
  }

  /**
   * Start a turn in an agent's own chat. The answer arrives as `turn/*` events.
   * @param botId - bot to talk to.
   * @param text - the person's message.
   * @returns the turn id.
   */
  send(botId: string, text: string): { turnId: string } {
    return this.converse({ id: botId, botId }, text)
  }

  /**
   * Start a turn in any conversation. The answer arrives as `turn/*` events
   * that carry the conversation's id.
   * @param thread - the conversation and who answers in it.
   * @param text - the person's message.
   * @returns the turn id.
   */
  converse(thread: ChatThread, text: string): { turnId: string } {
    const bot = this.ctx.bots.get(thread.botId)
    if (bot === undefined) throw new Error('That agent no longer exists.')
    if (this.running.has(thread.id)) throw new Error(`${bot.name} is still answering. Stop it first or wait.`)
    const content = text.trim()
    if (content === '') throw new Error('Write a message first.')

    const turnId = randomUUID()
    const history = [...this.history(thread.id), { role: 'user' as const, content, at: Date.now() }]
    writeJson(this.fileOf(thread.id), history)
    const controller = new AbortController()
    this.running.set(thread.id, controller)
    void this.run(thread, turnId, history, controller).finally(() => this.running.delete(thread.id))
    return { turnId }
  }

  private async run(thread: ChatThread, turnId: string, history: ChatMessage[], controller: AbortController): Promise<void> {
    const { botId, id: chatId } = thread
    const emit = (event: CoreEvent): void => {
      this.ctx.emit('turn/event', event)
    }
    const bot = this.ctx.bots.get(botId)
    if (bot === undefined) {
      emit({ type: 'turn/error', botId, chatId, turnId, error: 'That agent no longer exists.' })
      return
    }
    const picked = await this.pick(bot)
    if ('error' in picked) {
      emit({ type: 'turn/error', botId, chatId, turnId, error: picked.error })
      return
    }
    const { runtime, status, model } = picked
    const source = model === '' ? status.label : `${status.label} · ${model}`
    emit({ type: 'turn/start', botId, chatId, turnId, source })

    let answer = ''
    let failure: string | undefined
    try {
      // The conversation's context goes after the agent's own instructions.
      const brief = thread.brief?.() ?? ''
      const speaker = brief === '' ? bot : { ...bot, instructions: [bot.instructions, brief].filter(part => part !== '').join('\n\n') }
      const chunks = runtime.chat({ bot: speaker, model, messages: history.slice(-HISTORY_WINDOW), signal: controller.signal })
      for await (const chunk of chunks) {
        if (chunk.type === 'text') {
          answer += chunk.delta
          emit({ type: 'turn/text', botId, chatId, turnId, delta: chunk.delta })
        } else {
          emit({ type: 'turn/status', botId, chatId, turnId, text: chunk.text })
        }
      }
    } catch (error) {
      failure = controller.signal.aborted ? undefined : (error instanceof Error ? error.message : String(error))
    }

    const partial = controller.signal.aborted || failure !== undefined
    if (answer !== '') {
      const message: ChatMessage = { role: 'assistant', content: answer, at: Date.now(), source, ...(partial ? { partial } : {}) }
      writeJson(this.fileOf(chatId), [...this.history(chatId), message])
      emit({ type: 'turn/done', botId, chatId, turnId, message })
    }
    if (failure !== undefined) emit({ type: 'turn/error', botId, chatId, turnId, error: failure })
    else if (answer === '') emit({ type: 'turn/error', botId, chatId, turnId, error: controller.signal.aborted ? 'Stopped.' : 'The agent returned an empty answer.' })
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
  async pick(bot: Bot): Promise<{ runtime: BotRuntime; status: RuntimeStatus; model: string } | { error: string }> {
    const own = this.ctx.runtimes.get(bot.runtime)
    const ownStatus = own === undefined ? undefined : await own.status()
    if (own !== undefined && ownStatus !== undefined && usable(ownStatus)) {
      return { runtime: own, status: ownStatus, model: bot.model !== '' ? bot.model : ownStatus.defaultModel }
    }
    if (LOCAL_RUNTIMES.includes(bot.runtime)) {
      for (const id of LOCAL_RUNTIMES) {
        const other = id === bot.runtime ? undefined : this.ctx.runtimes.get(id)
        const otherStatus = other === undefined ? undefined : await other.status()
        if (other !== undefined && otherStatus !== undefined && otherStatus.state === 'ready' && otherStatus.defaultModel !== '') {
          return { runtime: other, status: otherStatus, model: otherStatus.defaultModel }
        }
      }
    }
    if (ownStatus === undefined) return { error: 'This agent\'s runtime is not available. Open Settings at the bottom left, under Models.' }
    return { error: ownStatus.local ? `${ownStatus.detail} Open Settings at the bottom left, under Models.` : ownStatus.detail }
  }

  private fileOf(chatId: string): string {
    if (!/^[\w-]+$/.test(chatId)) throw new Error('Invalid conversation id.')
    return join(this.dir, `${chatId}.json`)
  }
}
