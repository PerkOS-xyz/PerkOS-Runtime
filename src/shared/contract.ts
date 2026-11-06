import type { AgentAvatar } from './avatars'

/**
 * The contract between the core (Electron main) and every client (the window
 * today, a web or remote client later). Types only: no runtime code here.
 */

/** A bot the person created. Stored locally. */
export interface Bot {
  id: string
  name: string
  /**
   * Role preset id (`assistant`, `researcher`, `builder`…) or free role text.
   * A new agent's avatar starts from it.
   */
  role: string
  /**
   * The agent's look from the PerkOS avatar system: an archetype id or a small photo.
   * The core gives every agent one; a client that meets an agent without one draws the role's default.
   */
  avatar?: AgentAvatar
  /** Runtime id, such as `ollama`. */
  runtime: string
  /** Model id inside that runtime; empty means the runtime's default. */
  model: string
  /** Standing instructions sent as the system prompt. */
  instructions: string
  createdAt: number
}

/** Fields a person sets when creating or editing a bot. */
export type BotDraft = Omit<Bot, 'id' | 'createdAt'>

/** Whether a runtime can answer now. */
export type RuntimeState = 'unavailable' | 'needs-setup' | 'busy' | 'ready'

/** One thing the person can do about a runtime, shown as a button. */
export interface RuntimeAction {
  id: string
  label: string
  primary?: boolean
  /** Opens this URL in the browser instead of calling the runtime. */
  href?: string
}

/** What the screen shows about a runtime. Every runtime names itself. */
export interface RuntimeStatus {
  id: string
  label: string
  /** Where answers come from, for example "On this computer". */
  where: string
  state: RuntimeState
  /** One sentence a person can act on. */
  detail: string
  models: string[]
  /** The model new bots on this runtime use. */
  defaultModel: string
  actions: RuntimeAction[]
  progress?: { label: string; percent?: number }
}

/** One message in a bot's conversation. */
export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  at: number
  /** For assistant messages: runtime and model that answered. */
  source?: string
  /** True when the answer stopped early (stopped by the person or an error). */
  partial?: boolean
}

/** Events the core pushes to clients. */
export type CoreEvent =
  | { type: 'bots'; bots: Bot[] }
  | { type: 'runtimes'; runtimes: RuntimeStatus[] }
  | { type: 'turn/start'; botId: string; turnId: string; source: string }
  | { type: 'turn/text'; botId: string; turnId: string; delta: string }
  | { type: 'turn/status'; botId: string; turnId: string; text: string }
  | { type: 'turn/done'; botId: string; turnId: string; message: ChatMessage }
  | { type: 'turn/error'; botId: string; turnId: string; error: string }

/** The API the preload exposes as `window.perkos`. */
export interface PerkosApi {
  bots: {
    list(): Promise<Bot[]>
    create(draft: BotDraft): Promise<Bot>
    update(id: string, patch: Partial<BotDraft>): Promise<Bot>
    remove(id: string): Promise<void>
  }
  runtimes: {
    list(): Promise<RuntimeStatus[]>
    act(runtimeId: string, actionId: string): Promise<void>
    refresh(): Promise<void>
  }
  chats: {
    history(botId: string): Promise<ChatMessage[]>
    send(botId: string, text: string): Promise<{ turnId: string }>
    stop(botId: string): Promise<void>
    clear(botId: string): Promise<void>
  }
  openExternal(url: string): Promise<void>
  onEvent(listener: (event: CoreEvent) => void): () => void
}
