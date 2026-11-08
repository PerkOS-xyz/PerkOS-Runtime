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

/**
 * An OpenAI-compatible endpoint the agent engine can run a model on, with
 * tools. Runtimes that serve the engine return one per turn.
 */
export interface EngineRoute {
  /** Route id, lowercase with hyphens, such as `builtin` or `free-groq`. */
  id: string
  label: string
  baseURL: string
  /** Sent as a bearer token; never written to disk or to the environment. */
  apiKey: string
  model: string
  contextWindow: number
  maxTokens: number
  headers?: Record<string, string>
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
  /**
   * Where the agent engine can run this model with tools. Runtimes without it
   * (the person's own CLIs) answer through `chat` only.
   * @param model - the model to use, already resolved.
   * @returns the endpoint, or throws with a sentence the person can act on.
   */
  route?(model: string): Promise<EngineRoute>
}
