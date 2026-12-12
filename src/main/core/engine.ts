/**
 * The `engine` service: agents that work in a folder with tools. A turn runs
 * on the PerkOS agent engine (`../engine/agent-engine`) when the agent's
 * runtime can serve it; every conversation with a folder is one kernel
 * session, kept across restarts in `<dataDir>/engine/conversations.json`.
 * Approvals go to the window and wait for the person.
 */
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { modelEffort } from '../../shared/model'
import type { ApprovalView, CommandOutcome, ToolView } from '../../shared/contract'
import { connectionDrop } from '../../shared/runtime-exits'
import { type Access, PerkOSAgentEngine, type TurnOutcome } from '../engine/agent-engine'
import { describeTool, shortOutput, toolFailed } from '../engine/tools'
import type { HandoffEvidenceAccess } from '../engine/linked-handoff-file-tool'
import type { BotRuntime, EngineRoute } from './runtime'
import { projectBrowserTool, type BrowserEvidence, type ProjectBrowserFactory } from './project-browser'
import { readJson, writeJson } from './store'

declare module '@deepseek-ai/cordis' {
  interface Context {
    engine: Engine
  }
}

export interface EngineConfig {
  dataDir: string
}

/** One turn on the engine. */
export interface EngineTurn {
  seatTools?: import('../plugins/tool-plugins/seat').SeatTools
  chatId: string
  /** The folder the agent works in. */
  folder: string
  runtime: BotRuntime
  model: string
  /** The initial route, when the chat used it to decide its prompt permissions. */
  route?: EngineRoute
  preview?: true | BrowserEvidence
  mediaTool?: import('@deepseek-ai/dsh-tools').ToolDefinition
  /** Global note policy that must match before an own-chat session can continue. */
  knowledgePolicy?: string
  effort?: string
  /** Who the agent is and how it works, as the start of its system prompt. */
  persona: string
  /** Session log copies of the prompt with knowledge titles in place of note text. */
  sessionPersona?: string
  sessionText?: string
  /** Read optional local context just before the first model request. */
  privateInput?: () => Promise<string | undefined>
  handoffEvidence?: HandoffEvidenceAccess
  /** How far it may reach on this computer. */
  access: Access
  text: string
  /** The conversation before the folder was set, for a session that starts now. */
  earlier: string
  signal: AbortSignal
  retryConnectionDrops?: boolean
  onIdentity?(model: string, effort?: string): void
  onStatus(text: string): void
  onText(delta: string): void
  onTool(tool: ToolView): void
  onCommand?(outcome: CommandOutcome): void
  onApproval(approval: ApprovalView): void
  /** Tokens one model call took, on the route that answered. */
  onUsage(route: EngineRoute, prompt: number, output: number, cached?: number): void
}

/** A provider error that another provider may not have. */
export function retryable(outcome: { message: string; code?: string }): boolean {
  return isBusy(outcome) || /unavailable|overload|timed? ?out|5\d\d|fetch failed|ECONN|network|could not reach/i.test(`${outcome.code ?? ''} ${outcome.message}`)
}

export function isBusy(outcome: { message: string; code?: string }): boolean {
  return outcome.code === 'RATE_LIMIT' || outcome.code === 'QUOTA' || /429|rate.?limit|too many requests|quota/i.test(outcome.message)
}

function canShareHandoffEvidence(route: EngineRoute, evidence: HandoffEvidenceAccess | undefined): boolean {
  if (evidence === undefined || route.routeClass !== 'local'
    || (evidence.route !== undefined && (evidence.route.id !== route.id || evidence.route.model !== route.model))) return false
  const endpoint = URL.parse(route.baseURL)
  return (endpoint?.protocol === 'http:' || endpoint?.protocol === 'https:')
    && (endpoint.hostname === 'localhost' || endpoint.hostname === '[::1]'
      || (isIP(endpoint.hostname) === 4 && endpoint.hostname.startsWith('127.')))
}

interface Stored {
  sessionId: string
  folder: string
  knowledgePolicy?: string
}

export class Engine extends Service {
  projectBrowser?: ProjectBrowserFactory
  private kernel: Promise<PerkOSAgentEngine> | undefined
  private readonly file: string
  private readonly live = new Map<string, Omit<Stored, 'sessionId'> & { agent: Agent }>()
  private readonly waiting = new Map<string, (allow: boolean) => void>()

  constructor(ctx: Context, private readonly config: EngineConfig) {
    super(ctx, 'engine')
    this.file = join(config.dataDir, 'engine', 'conversations.json')
    ctx.effect(() => () => {
      // Silent: the engine is stopping; a kernel that failed to start said so to its caller, and one that cannot close is gone with the app.
      void this.kernel?.then(async kernel => kernel.dispose()).catch(() => undefined)
    })
  }

  /**
   * @param runtime - an agent's runtime.
   * @returns whether it can run agents with tools.
   */
  serves(runtime: BotRuntime): boolean {
    return runtime.route !== undefined && runtime.chatOnly !== true
  }

  async sandbox() {
    return (await this.start(() => undefined)).ctx.get('sandbox')
  }

  private stored(): Record<string, Stored> {
    const value = readJson(this.file, {})
    return typeof value === 'object' && value !== null ? value as Record<string, Stored> : {}
  }

  private async start(onStatus: (text: string) => void): Promise<PerkOSAgentEngine> {
    if (this.kernel === undefined) {
      onStatus('Starting the agent engine…')
      this.kernel = PerkOSAgentEngine.start(this.config.dataDir)
      // Silent: the caller awaiting the kernel gets the error; this only lets the next run start it again.
      this.kernel.catch(() => {
        this.kernel = undefined
      })
    }
    return this.kernel
  }

  /**
   * Run one turn and wait for it to end.
   * @param turn - the conversation, its folder, the model and where events go.
   * @returns how it ended and the tools it used.
   */
  async turn(turn: EngineTurn): Promise<{ outcome: TurnOutcome; tools: ToolView[] }> {
    // Only an update being installed stops a turn: while one only waits, queued work and chats still run.
    if (this.ctx.get('nodes')?.updater?.applying) throw new Error('This computer is updating. Try again after it restarts.')
    const runtime = turn.runtime
    if (runtime.route === undefined || runtime.chatOnly === true) throw new Error('This agent\'s model cannot work in a folder yet.')
    const withEffort = (route: EngineRoute): EngineRoute => {
      const effort = modelEffort({ defaultModel: route.model, modelCatalog: [{ slug: route.model, displayName: route.label, contextWindow: route.contextWindow, effortLevels: route.effortLevels }] }, route.model, turn.effort)
      return { ...route, effort }
    }
    let route = withEffort(turn.route ?? await runtime.route(turn.model))
    const kernel = await this.start(turn.onStatus)
    // Local preview results may contain project data. Never resume this session on another route class.
    const browserFactory = route.routeClass === 'local' && turn.preview ? this.projectBrowser : undefined
    const knowledgePolicy = browserFactory === undefined ? turn.knowledgePolicy : JSON.stringify([turn.knowledgePolicy ?? null, 'local-preview'])

    const isolated = turn.privateInput !== undefined || turn.handoffEvidence !== undefined
    const stored = isolated ? undefined : this.stored()[turn.chatId]
    let current = this.live.get(turn.chatId)
    if (current !== undefined && (current.folder !== turn.folder || current.knowledgePolicy !== knowledgePolicy)) {
      this.live.delete(turn.chatId)
      await kernel.close(current.agent)
      current = undefined
    }
    const known = stored?.folder === turn.folder && stored.knowledgePolicy === knowledgePolicy ? stored.sessionId : undefined
    const agent = current?.agent ?? await kernel.open(known, turn.folder, route)
    const continuation = { folder: turn.folder, knowledgePolicy }
    this.live.set(turn.chatId, { agent, ...continuation })
    const sessionId = String(agent.session.id)
    const fresh = sessionId !== known
    if (fresh && !isolated) writeJson(this.file, { ...this.stored(), [turn.chatId]: { sessionId, ...continuation } })
    const earlier = fresh && turn.earlier !== '' ? `${turn.earlier}\n\n` : ''
    let text = earlier + turn.text
    let sessionText = turn.sessionText === undefined ? undefined : earlier + turn.sessionText

    const tools = new Map<string, ToolView>()
    let thinking = false
    let outcome: TurnOutcome = { kind: 'completed' }
    const avoid: string[] = []
    try {
      for (let attempt = 0; ; attempt++) {
        let produced = false
        const answering = route
        let privateInputUsed = false
        const privateInput = attempt === 0 && answering.routeClass === 'local' ? turn.privateInput : undefined
        turn.onIdentity?.(answering.model, answering.effort)
        const evidence = typeof turn.preview === 'object' ? turn.preview : undefined
        const preview = evidence === undefined ? browserFactory?.(turn.folder) : browserFactory?.(turn.folder, evidence)
        const closePreview = (): void => preview?.close()
        if (preview !== undefined) turn.signal.addEventListener('abort', closePreview, { once: true })
        outcome = await kernel.turn(agent, {
          projectPreview: preview === undefined ? undefined : projectBrowserTool(preview, turn.signal, evidence),
          projectMedia: turn.mediaTool,
          route: answering,
          commands: turn.seatTools?.commands,
          access: turn.access,
          persona: preview !== undefined && evidence !== undefined
            ? turn.persona + '\n\nFor a visual fix, gather browser evidence before editing any project files. Then edit, reopen the page, and repeat the browser check.'
            : turn.persona,
          sessionPersona: turn.sessionPersona,
          text,
          sessionText,
          privateInput: privateInput === undefined ? undefined : async () => {
            const extra = await privateInput()
            privateInputUsed = extra !== undefined
            return extra
          },
          handoffEvidence: attempt === 0 && canShareHandoffEvidence(answering, turn.handoffEvidence) ? turn.handoffEvidence : undefined,
          signal: turn.signal,
          onEvent: event => {
            switch (event.type) {
              case 'text':
                produced = true
                turn.onText(event.delta)
                return
              case 'thinking':
                if (!thinking) turn.onStatus('Thinking…')
                thinking = true
                return
              case 'command':
                turn.onCommand?.(event.outcome)
                return
              case 'tool-start': {
                produced = true
                const tool: ToolView = { id: event.id, name: event.name, title: describeTool(event.name, event.args, turn.folder), state: 'running' }
                tools.set(event.id, tool)
                turn.onTool(tool)
                return
              }
              case 'tool-end': {
                const started = tools.get(event.id)
                const tool: ToolView = { ...(started ?? { id: event.id, name: 'tool', title: 'tool' }), state: toolFailed(event.ok, event.output) ? 'failed' : 'done', output: shortOutput(event.output) }
                tools.set(event.id, tool)
                turn.onTool(tool)
                return
              }
              case 'usage':
                turn.onUsage(answering, event.prompt, event.output, event.cached)
                return
            }
          },
          ask: async request => this.ask(request, turn),
        }).finally(() => {
          turn.signal.removeEventListener('abort', closePreview)
          closePreview()
        })
        // A provider that failed before answering rests, and the turn moves to the next one.
        if (outcome.kind !== 'error' || produced || privateInputUsed || attempt >= 2 || turn.signal.aborted || runtime.cool === undefined || !retryable(outcome)) break
        if (turn.retryConnectionDrops && connectionDrop(outcome.message) !== undefined) break
        const busy = isBusy(outcome)
        runtime.cool(answering.id, busy ? 'busy (rate limited)' : 'not answering')
        avoid.push(answering.id)
        let next: EngineRoute
        try {
          next = withEffort(await runtime.route(turn.model, avoid))
        } catch {
          // No other provider is connected: the error stands.
          break
        }
        if (next.id === answering.id || (browserFactory !== undefined && next.routeClass !== 'local')) break
        turn.onStatus(`${answering.label} ${busy ? 'is busy' : 'did not answer'}. Trying ${next.label}…`)
        route = next
        // The person's message is already in the conversation.
        text = 'Please answer my last message.'
        sessionText = undefined
      }
      return { outcome, tools: [...tools.values()] }
    } finally {
      if (isolated) {
        if (this.live.get(turn.chatId)?.agent === agent) this.live.delete(turn.chatId)
        // Silent: This isolated driver is already discarded. A close error must preserve the turn outcome.
        await kernel.close(agent).catch(() => undefined)
      }
    }
  }

  /** Accept steering only while this conversation has a running driver. */
  async steer(chatId: string, text: string, stillCurrent?: () => boolean): Promise<boolean> {
    const kernel = await this.kernel
    const current = this.live.get(chatId)
    if (kernel === undefined || current === undefined || current.agent.status !== 'running' || stillCurrent?.() === false) return false
    kernel.steer(current.agent, text)
    return true
  }

  private async ask(request: { tool: string; reason: string; signal: AbortSignal | undefined }, turn: EngineTurn): Promise<boolean> {
    const approval: ApprovalView = { id: randomUUID(), tool: request.tool, reason: request.reason, state: 'asking' }
    turn.onApproval(approval)
    const signals = [turn.signal, ...(request.signal === undefined ? [] : [request.signal])]
    const allow = await new Promise<boolean | undefined>(resolve => {
      const withdraw = (): void => resolve(undefined)
      for (const signal of signals) signal.addEventListener('abort', withdraw, { once: true })
      this.waiting.set(approval.id, resolve)
    }).finally(() => this.waiting.delete(approval.id))
    turn.onApproval({ ...approval, state: allow === undefined ? 'withdrawn' : allow ? 'allowed' : 'refused' })
    return allow === true
  }

  /**
   * Change how far a conversation's agent may reach, from its next tool call.
   * @param chatId - the conversation.
   * @param access - the new reach.
   */
  async setAccess(chatId: string, access: Access): Promise<void> {
    const current = this.live.get(chatId)
    if (current !== undefined) (await this.kernel)?.setAccess(current.agent, access)
  }

  /**
   * Answer an approval the window showed.
   * @param approvalId - from the approval event.
   * @param allow - true lets the tool go further once.
   */
  answer(approvalId: string, allow: boolean): void {
    this.waiting.get(approvalId)?.(allow)
  }

  /** @returns true while this approval still waits for an answer. */
  asks(approvalId: string): boolean {
    return this.waiting.has(approvalId)
  }

  /**
   * Start the conversation's next turn in a new session, such as after the chat is cleared or its folder changes.
   * @param chatId - the conversation.
   */
  async forget(chatId: string): Promise<void> {
    const current = this.live.get(chatId)
    this.live.delete(chatId)
    const { [chatId]: _dropped, ...rest } = this.stored()
    writeJson(this.file, rest)
    if (current !== undefined) await (await this.kernel)?.close(current.agent)
  }
}
