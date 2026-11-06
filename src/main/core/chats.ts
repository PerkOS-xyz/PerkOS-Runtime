/**
 * The `chats` service: each bot's conversation in `<dataDir>/chats/<botId>.json`,
 * and the turn runner that sends a message to the bot's runtime and streams
 * the answer as `turn/*` events.
 */
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { ChatMessage, CoreEvent } from '../../shared/contract'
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

/** How many earlier messages a turn sends to the runtime. */
const HISTORY_WINDOW = 40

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
   * @param botId - bot id.
   * @returns the stored conversation, oldest first.
   */
  history(botId: string): ChatMessage[] {
    const stored = readJson(this.fileOf(botId), [])
    return Array.isArray(stored) ? stored.filter(isMessage) : []
  }

  /** @param botId - bot whose conversation is deleted. */
  clear(botId: string): void {
    this.stop(botId)
    rmSync(this.fileOf(botId), { force: true })
  }

  /** @param botId - bot whose running turn is stopped. */
  stop(botId: string): void {
    this.running.get(botId)?.abort()
  }

  /**
   * Start a turn. The answer arrives as `turn/*` events.
   * @param botId - bot to talk to.
   * @param text - the person's message.
   * @returns the turn id.
   */
  send(botId: string, text: string): { turnId: string } {
    const bot = this.ctx.bots.get(botId)
    if (bot === undefined) throw new Error('That bot no longer exists.')
    if (this.running.has(botId)) throw new Error(`${bot.name} is still answering. Stop it first or wait.`)
    const content = text.trim()
    if (content === '') throw new Error('Write a message first.')

    const turnId = randomUUID()
    const history = [...this.history(botId), { role: 'user' as const, content, at: Date.now() }]
    writeJson(this.fileOf(botId), history)
    const controller = new AbortController()
    this.running.set(botId, controller)
    void this.run(botId, turnId, history, controller).finally(() => this.running.delete(botId))
    return { turnId }
  }

  private async run(botId: string, turnId: string, history: ChatMessage[], controller: AbortController): Promise<void> {
    const emit = (event: CoreEvent): void => {
      this.ctx.emit('turn/event', event)
    }
    const bot = this.ctx.bots.get(botId)
    const runtime = bot === undefined ? undefined : this.ctx.runtimes.get(bot.runtime)
    if (bot === undefined || runtime === undefined) {
      emit({ type: 'turn/error', botId, turnId, error: 'This bot\'s runtime is not available. Check "This computer" on the right.' })
      return
    }
    const status = await runtime.status()
    if (status.state === 'unavailable' || (status.state === 'needs-setup' && status.models.length === 0)) {
      emit({ type: 'turn/error', botId, turnId, error: `${status.detail} See "This computer" on the right.` })
      return
    }
    const model = bot.model !== '' ? bot.model : status.defaultModel
    const source = model === '' ? status.label : `${status.label} · ${model}`
    emit({ type: 'turn/start', botId, turnId, source })

    let answer = ''
    let failure: string | undefined
    try {
      const chunks = runtime.chat({ bot, model, messages: history.slice(-HISTORY_WINDOW), signal: controller.signal })
      for await (const chunk of chunks) {
        if (chunk.type === 'text') {
          answer += chunk.delta
          emit({ type: 'turn/text', botId, turnId, delta: chunk.delta })
        } else {
          emit({ type: 'turn/status', botId, turnId, text: chunk.text })
        }
      }
    } catch (error) {
      failure = controller.signal.aborted ? undefined : (error instanceof Error ? error.message : String(error))
    }

    const partial = controller.signal.aborted || failure !== undefined
    if (answer !== '') {
      const message: ChatMessage = { role: 'assistant', content: answer, at: Date.now(), source, ...(partial ? { partial } : {}) }
      writeJson(this.fileOf(botId), [...this.history(botId), message])
      emit({ type: 'turn/done', botId, turnId, message })
    }
    if (failure !== undefined) emit({ type: 'turn/error', botId, turnId, error: failure })
    else if (answer === '') emit({ type: 'turn/error', botId, turnId, error: controller.signal.aborted ? 'Stopped.' : 'The bot returned an empty answer.' })
  }

  private fileOf(botId: string): string {
    if (!/^[\w-]+$/.test(botId)) throw new Error('Invalid bot id.')
    return join(this.dir, `${botId}.json`)
  }
}
