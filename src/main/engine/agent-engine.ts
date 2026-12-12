/**
 * The PerkOS agent engine.
 *
 * Mounts the upstream loop, sessions, tools, sandbox, approvals, compaction and
 * model layer in a Cordis context of its own, with no dsh launcher, profile
 * or telemetry. One kernel serves every conversation: each one is a dsh
 * session whose folder is its fixed working directory and writable root.
 * Model routes are set per turn; keys stay in memory (`EngineCredentials`).
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Context, type Events } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId, createUserMessage, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { CommandOutcome } from '../../shared/contract'
import { field } from '../core/json'
import { agentWorkspaceBesideData } from '../core/git'
import type { EngineRoute } from '../core/runtime'
import { inlineToolLimit } from '../../shared/inline-tool-limit'
import { EngineCredentials } from './credentials'
import { heldSubprocess } from './held-subprocess'
import type { HandoffEvidenceAccess } from './linked-handoff-file-tool'
import { LINKED_HANDOFF_SCREENSHOT_TOOL } from './linked-handoff-screenshot-tool'
import { sessionBash } from './session-bash'

export type { EngineRoute }

/** What a turn reports while it runs. */
export type KernelEvent =
  | { type: 'text'; delta: string }
  | { type: 'thinking' }
  | { type: 'command'; outcome: CommandOutcome }
  | { type: 'tool-start'; id: string; name: string; args: string }
  | { type: 'tool-end'; id: string; ok: boolean; output: string }
  | { type: 'usage'; prompt: number; output: number; cached?: number }

/** How a turn ended. */
export type TurnOutcome = { kind: 'completed' } | { kind: 'stopped' } | { kind: 'error'; message: string; code?: string }

/**
 * How far an agent may reach: `ask` works freely in its folder and asks before
 * anything outside it; `confined` works in its folder and is refused outside it
 * without asking (work with nobody watching, such as a board task); `full` runs
 * any command on this computer without asking.
 */
export type Access = 'ask' | 'confined' | 'full'

const PRESET: Record<Access, string> = { ask: 'workspace-write', confined: 'workspace-only', full: 'danger-full-access' }

/** Answers an approval: the tool asking and the model's own reason. */
export type ApprovalAsker = (request: { tool: string; reason: string; signal: AbortSignal | undefined }) => Promise<boolean>

export interface TurnRequest {
  projectPreview?: ToolDefinition
  projectMedia?: ToolDefinition
  commands?: import('../plugins/tool-plugins/seat').SeatTools['commands']
  route: EngineRoute
  access: Access
  /** The agent's identity and instructions, as the opening of its system prompt. */
  persona: string
  text: string
  /** Copies for session storage, with knowledge sections reduced to note titles. */
  sessionPersona?: string
  sessionText?: string
  privateInput?: () => Promise<string | undefined>
  handoffEvidence?: HandoffEvidenceAccess
  signal: AbortSignal
  onEvent: (event: KernelEvent) => void
  ask: ApprovalAsker
}

/** The package of the service that starts programs for an agent: its shell, and what its other tools run. */
const SUBPROCESS = '@deepseek-ai/dsh-subprocess-local'
const JSONL = '@deepseek-ai/dsh-session-persistence-jsonl'

/** The plugins of the kernel, by package, with their configuration. */
function composition(home: string, scratch: string): Array<[string, Record<string, unknown>]> {
  return [
    ['@deepseek-ai/dsh-llm', {}],
    // Dormant until the first turn sets its route.
    ['@deepseek-ai/dsh-llm-pi-ai', { providers: {} }],
    ['@deepseek-ai/dsh-llm-retry', {}],
    ['@deepseek-ai/dsh-session', {}],
    [JSONL, { root: join(home, 'sessions'), compression: 'none' }],
    ['@deepseek-ai/dsh-session-projection', {}],
    ['@deepseek-ai/dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' }],
    ['@deepseek-ai/dsh-session-checkpoint-policy', {}],
    ['@deepseek-ai/dsh-agent', {}],
    ['@deepseek-ai/dsh-system-prompt', { includeHarnessIdentity: false, personaPrefix: '' }],
    ['@deepseek-ai/dsh-tools', {}],
    ['@deepseek-ai/dsh-tool-executor-native', {}],
    ['@deepseek-ai/dsh-working-directory', {}],
    [SUBPROCESS, {}],
    ['@deepseek-ai/dsh-sandbox-local', {}],
    // Each session's own folder is its writable root; this one covers calls with no session.
    ['@deepseek-ai/dsh-sandbox-policy', { mode: 'workspace-write', workspaceRoot: scratch }],
    ['@deepseek-ai/dsh-fs-sandbox', { cwd: scratch }],
    ['@deepseek-ai/dsh-bash-sandbox', { timeoutMs: 120000 }],
    ['@deepseek-ai/dsh-user-approval', { policy: 'ask' }],
    ['@deepseek-ai/dsh-permission-presets', { defaultPreset: 'workspace-write', presets: {
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'workspace-only': { sandbox: 'workspace-write', approval: 'never' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    } }],
    ['@deepseek-ai/dsh-shell-env', { dshHome: home }],
    ['@deepseek-ai/dsh-tool-bash', {}],
    ['@deepseek-ai/dsh-tool-fs', { applyPatch: false }],
    ['@deepseek-ai/dsh-tool-fs-search', { sampleOverCapGlobResults: false }],
    ['@deepseek-ai/dsh-agent-instructions', { maxBytes: 65536 }],
    ['@deepseek-ai/dsh-token-meter', {}],
    ['@deepseek-ai/dsh-compaction-tool-result-pruner', { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }],
    ['@deepseek-ai/dsh-compaction-basic', { modelPolicies: [] }],
    ['@deepseek-ai/dsh-spill-local', { root: join(home, 'spill') }],
    ['@deepseek-ai/dsh-spill-policy', { maxInlineTokens: 12500 }],
    ['@deepseek-ai/dsh-tool-call-timeout-policy', {}],
    ['@deepseek-ai/dsh-repeat-tool-reminder', { thresholds: [3, 5, 8], argumentsPreviewChars: 500 }],
    ['@deepseek-ai/dsh-agent-loop', { agents: [] }],
  ]
}

function keyRef(route: EngineRoute): string {
  return `PERKOS_ROUTE_${route.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
}

/** A route as pi-ai's provider profile. */
function profileOf(route: EngineRoute): Record<string, unknown> {
  return {
    displayName: route.label,
    api: 'openai-completions',
    baseURL: route.baseURL,
    apiKeyEnv: keyRef(route),
    ...(route.headers === undefined ? {} : { headers: route.headers }),
    ...(route.id === 'free-openrouter' ? { compat: { thinkingFormat: 'openrouter' } } : {}),
    models: [{ id: route.model, name: route.model, contextWindow: route.contextWindow, maxTokens: route.maxTokens, ...(route.effortLevels?.length ? { reasoningEfforts: Object.fromEntries(route.effortLevels.map(level => [level === 'none' ? 'off' : level, level])) } : {}) }],
  }
}

type Fiber = ReturnType<Context['plugin']>

type PrivateHandoff = {
  calls: Set<SessionEvent<'tool/call'>['data']['callId']>
  read: boolean
  route: Pick<EngineRoute, 'id' | 'model'>
  access: HandoffEvidenceAccess
}

async function* stoppedHandoffEvidence(): AsyncGenerator<StreamChunk> {
  yield { type: 'finish', reason: { kind: 'error', failure: {
    code: 'HANDOFF_EVIDENCE_ACCESS_CHANGED', message: 'Access to the saved handoff evidence changed during this run.',
  } } }
}

class SessionLog {
  readonly personas = new WeakMap<Session, { live: string; stored: string }>()
  readonly messages = new Map<UserMessage['id'], string>()
  readonly handoffs = new Map<string, PrivateHandoff>()

  // JSONL buffers a copy of each event as it is published. Give only that
  // listener the title-only copies, before its background writer can run.
  readonly plugin = {
    name: jsonl.name,
    apply: (ctx: Context, config: jsonl.Config) => {
      const log = this
      const on: Context['on'] = (name, listener, options) => {
        if (name !== 'session/event') return ctx.on(name, listener, options)
        const write = listener as Events['session/event']
        return ctx.on('session/event', function (session, event) {
          write.call(this, session, log.event(session, event))
        }, options)
      }
      return jsonl.apply(new Proxy(ctx, {
        get: (target, key) => key === 'on' ? on : Reflect.get(target, key, target),
      }), config)
    },
  }

  private user(message: UserMessage): UserMessage {
    const text = this.messages.get(message.id)
    return text === undefined ? message : { ...message, content: [{ type: 'text', text }] }
  }

  /** Keep the evidence in the local model turn and omit it from session logs and activity. */
  handoffToolEvent(session: Session, event: SessionEvent): SessionEvent {
    const handoff = this.handoffs.get(String(session.id))
    if (handoff === undefined) return event
    const screenshot = handoff.access.tool.name === LINKED_HANDOFF_SCREENSHOT_TOOL
    if (event.type === 'tool/call' && event.data.name === handoff.access.tool.name) handoff.calls.add(event.data.callId)
    if (event.type === 'tool/result' && handoff.calls.has(event.data.message.toolCallId)) {
      const { turn, step, message, error } = event.data
      if (message.isError !== true) handoff.read = true
      const text = screenshot
        ? (message.isError === true ? 'This saved screenshot is unavailable.' : 'Saved Review screenshot inspected.')
        : (message.isError === true ? 'This saved delivery file is unavailable.' : 'Saved delivery file read.')
      return { ...event, data: { turn, step, message: { ...message, content: [{ type: 'text' as const, text }] },
        ...(error === undefined ? {} : { error: { name: error.name, code: error.code } }) } }
    }
    return event
  }

  private event(session: Session, event: SessionEvent): SessionEvent {
    if (event.type === 'agent/inbox/spliced' && event.data.inserted.some(message => this.messages.has(message.id))) {
      return { ...event, data: { ...event.data, inserted: event.data.inserted.map(message => this.user(message)) } }
    }
    if (event.type === 'user/message' && this.messages.has(event.data.id)) return { ...event, data: this.user(event.data) }
    if (event.type === 'system/message') {
      const persona = this.personas.get(session)
      const message = event.data.message
      const content = message.content[0]
      if (persona !== undefined && content?.type === 'text' && content.text.includes(persona.live)) {
        const text = content.text.replace(persona.live, () => persona.stored)
        const stored = { ...message, content: text === '' ? [] : [{ type: 'text' as const, text }] }
        return { ...event, data: { ...event.data, message: stored } }
      }
    }
    return this.handoffToolEvent(session, event)
  }
}

export class PerkOSAgentEngine {
  private readonly routes = new Map<string, EngineRoute>()
  private readonly personas = new Map<Agent, { text: string; dispose: () => void }>()
  private readonly askers = new Map<Agent, ApprovalAsker>()
  private readonly handles = new Map<Agent, { dispose(): Promise<void> }>()

  private constructor(
    readonly ctx: Context,
    private readonly credentials: EngineCredentials,
    private readonly llm: Fiber,
    private readonly compaction: Fiber,
    private readonly spill: Fiber,
    private readonly sessionLog: SessionLog,
  ) {
    ctx.on('llm/stream', (request, next) => {
      const evidence = sessionLog.handoffs.get(String(request.sessionId))
      // Later model requests can still contain the evidence, so check at the adapter boundary too.
      return evidence?.read && (request.provider !== evidence.route.id || request.model !== evidence.route.model || !evidence.access.hasAccess())
        ? stoppedHandoffEvidence() : next()
    })
    ctx.on('approval/request', async req => {
      const ask = this.askers.get(req.agent)
      if (ask === undefined) return 'unavailable'
      return (await ask({ tool: req.toolName, reason: req.reason ?? '', signal: req.signal })) ? 'allowed-once' : 'rejected'
    })
  }

  /**
   * Mount the kernel.
   * @param dataDir - the folder that holds `engine/` (sessions, spilled output).
   * @returns the running kernel.
   */
  static async start(dataDir: string): Promise<PerkOSAgentEngine> {
    const home = join(dataDir, 'engine')
    const scratch = agentWorkspaceBesideData(dataDir, 'scratch')
    const ctx = new Context()
    await ctx.plugin(EngineCredentials)
    const credentials = ctx.get('credentials') as EngineCredentials
    const fibers = new Map<string, Fiber>()
    const sessionLog = new SessionLog()
    // Where `gh` in an agent's shell looks for a sign-in: an empty folder, so it finds none.
    const noGitHub = join(home, 'no-github')
    mkdirSync(noGitHub, { recursive: true })
    for (const [name, config] of composition(home, scratch)) {
      const module = name === JSONL ? sessionLog.plugin : await import(name) as { default?: unknown }
      // The subprocess service is the engine's own with the app's rule for the environment put on every spawn.
      const plugin = (name === SUBPROCESS ? heldSubprocess(noGitHub)
        : name === '@deepseek-ai/dsh-bash-sandbox' ? sessionBash(scratch)
        : 'default' in module ? module.default ?? module : module) as Parameters<Context['plugin']>[0]
      fibers.set(name, ctx.plugin(plugin, config))
    }
    const timeout = new Promise<never>((_, reject) => setTimeout(() => {
      reject(new Error('The agent engine did not start in time.'))
    }, 30000).unref())
    await Promise.race([Promise.all([...fibers.values()].map(async fiber => fiber.await())), timeout])
    const llm = fibers.get('@deepseek-ai/dsh-llm-pi-ai')
    const compaction = fibers.get('@deepseek-ai/dsh-compaction-basic')
    const spill = fibers.get('@deepseek-ai/dsh-spill-policy')
    if (llm === undefined || compaction === undefined || spill === undefined) throw new Error('The agent engine is missing its model layer or spill policy.')
    return new PerkOSAgentEngine(ctx, credentials, llm, compaction, spill, sessionLog)
  }

  /** Register or refresh a route before a turn uses it. */
  private async useRoute(route: EngineRoute): Promise<void> {
    this.credentials.hold(keyRef(route), route.apiKey)
    const known = this.routes.get(route.id)
    const same = known !== undefined && JSON.stringify({ ...known, apiKey: '' }) === JSON.stringify({ ...route, apiKey: '' })
    if (same) return
    this.routes.set(route.id, route)
    // Cordis reapplies this plugin with the new limit and awaits its readiness.
    await this.spill.update({ maxInlineTokens: inlineToolLimit([...this.routes.values()].map(each => each.contextWindow)) })
    const providers = Object.fromEntries([...this.routes.values()].map(each => [each.id, profileOf(each)]))
    await this.llm.update({ providers })
    // Small windows need headroom that fits them, or compaction refuses the model.
    const modelPolicies = [...this.routes.values()]
      .filter(each => each.contextWindow <= 131072)
      .map(each => ({ provider: each.id, model: each.model, headroomTokens: Math.floor(each.contextWindow / 8) }))
    await this.compaction.update({ modelPolicies })
  }

  private options(): AgentOptions {
    const first = this.routes.values().next().value
    return first === undefined ? {} : { provider: first.id, model: first.model }
  }

  /**
   * The live agent for a stored session, or a new session in a folder.
   * @param sessionId - the stored session, if there is one.
   * @param folder - the folder the session works in.
   * @param route - the model the session starts on.
   * @returns the agent, idle.
   */
  async open(sessionId: string | undefined, folder: string, route: EngineRoute): Promise<Agent> {
    await this.useRoute(route)
    const agents = this.ctx.get('agents')
    if (agents === undefined) throw new Error('The agent engine is not running.')
    const setup = (agentCtx: Context): void => {
      installModelSelection(agentCtx)
    }
    if (sessionId !== undefined) {
      const live = agents.get(sessionId as SessionId)
      if (live !== undefined) return live
      try {
        const handle = await agents.resume({ resumeSessionId: sessionId as SessionId, agentOptions: this.options(), setup })
        this.handles.set(handle.agent, handle)
        await handle.agent.whenIdle()
        return handle.agent
      } catch {
        // A session that cannot be reopened (deleted, or from a newer format) starts over below.
      }
    }
    const handle = await agents.create({ sessionId: `session-${randomUUID()}` as SessionId, meta: { cwd: folder }, agentOptions: this.options(), setup })
    this.handles.set(handle.agent, handle)
    await handle.agent.whenIdle()
    return handle.agent
  }

  /** Deliver a person's note at the agent's next step boundary. */
  steer(agent: Agent, text: string): void {
    agent.steer(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  }

  /**
   * Run one turn: the message, every step and tool call it leads to, until the agent is idle.
   * @param agent - from `open`.
   * @param request - route, persona, message, and where events and approvals go.
   * @returns how the turn ended.
   */
  async turn(agent: Agent, request: TurnRequest): Promise<TurnOutcome> {
    await this.useRoute(request.route)
    agent.model.select({ provider: request.route.id, model: request.route.model, ...(request.route.effort ? { reasoningEffort: ReasoningEffortId(request.route.effort === 'none' ? 'off' : request.route.effort) } : {}) })
    if (request.persona !== '' && request.sessionPersona !== undefined && request.sessionPersona !== request.persona) {
      this.sessionLog.personas.set(agent.session, { live: request.persona, stored: request.sessionPersona })
    } else {
      this.sessionLog.personas.delete(agent.session)
    }
    const persona = this.personas.get(agent)
    if (persona?.text !== request.persona) {
      persona?.dispose()
      const dispose = agent.ctx.get('systemPrompt')?.section({ name: 'perkos:persona', order: -100, text: request.persona, interpolate: false }) ?? (() => {})
      this.personas.set(agent, { text: request.persona, dispose })
    }
    this.setAccess(agent, request.access)
    this.askers.set(agent, request.ask)

    const { onEvent } = request
    let outcome: TurnOutcome = { kind: 'completed' }
    const offStream = this.ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject !== agent || frame.type !== 'chunk') return
      const chunk = frame.chunk
      if (chunk.type === 'text-delta' && chunk.text !== '') onEvent({ type: 'text', delta: chunk.text })
      else if (chunk.type === 'reasoning-delta') onEvent({ type: 'thinking' })
      else if (chunk.type === 'usage') onEvent({ type: 'usage', prompt: chunk.usage.inputTokens + (chunk.usage.cacheReadTokens ?? 0), output: chunk.usage.outputTokens, cached: chunk.usage.cacheReadTokens })
    })
    const offCommands = this.ctx.on('tools/result', (exec, result) => {
      if (exec.agent !== agent || exec.name !== 'bash' || result.isError) return
      const sandbox = field(result.value, 'sandbox')
      if (field(sandbox, 'runnerFailed') === true) return
      // The sandbox denial flag can be inferred from stderr. Only report the process exit.
      if (typeof field(result.value, 'exitCode') === 'number') onEvent({ type: 'command', outcome: 'ran' })
    })
    const offEvents = this.ctx.on('session/event', (session, live) => {
      if (session !== agent.session) return
      const event = this.sessionLog.handoffToolEvent(session, live)
      if (event.type === 'tool/call') {
        onEvent({ type: 'tool-start', id: event.data.callId, name: event.data.name, args: event.data.arguments })
      } else if (event.type === 'tool/result') {
        const message = event.data.message
        const output = message.content.map(block => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n')
        onEvent({ type: 'tool-end', id: message.toolCallId, ok: message.isError !== true, output })
      } else if (event.type === 'turn/end') {
        const reason = event.data.reason
        outcome = reason.kind === 'completed' ? { kind: 'completed' }
          : reason.kind === 'aborted' ? { kind: 'stopped' }
          : reason.kind === 'error' ? { kind: 'error', message: reason.error.message, ...(typeof reason.error.code === 'string' ? { code: reason.error.code } : {}) }
          : { kind: 'error', message: `The turn ended: ${reason.kind}.` }
      }
    })
    const stop = (): void => agent.cancel({ kind: 'user' })
    request.signal.addEventListener('abort', stop, { once: true })
    const unregister: (() => void)[] = []
    let message: ReturnType<typeof createUserMessage> | undefined
    try {
      if (request.projectPreview !== undefined) unregister.push(agent.ctx.tools.register(request.projectPreview))
      if (request.projectMedia !== undefined) unregister.push(agent.ctx.tools.register(request.projectMedia))
      for (const [name, execute] of Object.entries(request.commands ?? {})) {
        if (name === request.handoffEvidence?.tool.name) continue
        unregister.push(agent.ctx.tools.register({
          name, description: `Run desk plugin command ${name}.`, parameters: {},
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
          execute: (_args, call) => execute(call.signal),
        }))
      }
      if (request.handoffEvidence !== undefined) {
        const access = request.handoffEvidence
        this.sessionLog.handoffs.set(String(agent.session.id), { calls: new Set(), read: false, route: request.route, access })
        unregister.push(agent.ctx.tools.register(access.tool, {
          when: ({ modelSelection }) => modelSelection.provider === request.route.id
            && modelSelection.model === request.route.model && access.hasAccess(),
        }))
      }
      if (request.signal.aborted) return { kind: 'stopped' }
      const extra = request.privateInput === undefined ? undefined : await request.privateInput()
      if (request.signal.aborted) return { kind: 'stopped' }
      const text = extra === undefined ? request.text : `${request.text}\n\n${extra}`
      const stored = request.sessionText ?? request.text
      message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
      if (stored !== text) this.sessionLog.messages.set(message.id, stored)
      agent.followup(message)
      await agent.whenIdle()
      await this.ctx.get('sessions')?.flush(agent.session)
    } finally {
      if (message !== undefined) this.sessionLog.messages.delete(message.id)
      this.sessionLog.handoffs.delete(String(agent.session.id))
      unregister.forEach(dispose => dispose())
      request.signal.removeEventListener('abort', stop)
      offStream()
      offEvents()
      offCommands()
      this.askers.delete(agent)
    }
    return request.signal.aborted ? { kind: 'stopped' } : outcome
  }

  /**
   * Change how far the agent may reach; it applies from its next tool call, even mid-turn.
   * @param agent - the session's agent.
   * @param access - the new reach.
   */
  setAccess(agent: Agent, access: Access): void {
    const presets = this.ctx.get('permissionPresets')
    if (presets !== undefined && presets.current(agent.session) !== PRESET[access]) presets.set(agent.session, PRESET[access])
  }

  /** @param agent - the session's agent; its live state is dropped, its log stays on disk. */
  async close(agent: Agent): Promise<void> {
    this.personas.get(agent)?.dispose()
    this.personas.delete(agent)
    const handle = this.handles.get(agent)
    this.handles.delete(agent)
    await handle?.dispose()
    this.sessionLog.personas.delete(agent.session)
  }

  async dispose(): Promise<void> {
    await this.ctx.fiber.dispose()
  }
}
