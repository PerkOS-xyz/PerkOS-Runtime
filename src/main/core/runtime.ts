/**
 * What a runtime plugin implements. A runtime is anything that can answer a
 * bot: a local model, the person's own agent CLI, or a remote agent. Each one
 * turns its native stream into the same small set of chunks.
 */
import type { Bot, ChatMessage, RuntimeStatus } from '../../shared/contract'

/** One piece of a streamed answer. */
export type RuntimeChunk =
  | { type: 'text'; delta: string }
  | { type: 'status'; text: string }

export interface RuntimeChatRequest {
  bot: Bot
  /** The model to use, already resolved from the bot or the runtime default. */
  model: string
  /** Earlier turns plus the new user message, oldest first. */
  messages: ChatMessage[]
  signal: AbortSignal
}

export interface BotRuntime {
  /** Stable id stored on bots, such as `ollama`. */
  readonly id: string
  /** What this runtime reports now. Cheap enough to call every few seconds. */
  status(): Promise<RuntimeStatus>
  /** Run one action from `status().actions`. */
  act?(actionId: string): Promise<void>
  /** Answer one turn. Throws with a sentence the person can act on. */
  chat(request: RuntimeChatRequest): AsyncIterable<RuntimeChunk>
}
