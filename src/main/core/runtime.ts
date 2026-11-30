/**
 * What a runtime plugin implements. A runtime is anything that can answer a
 * bot: a local model, the person's own agent CLI, or a remote agent. Each one
 * turns its native stream into the same small set of chunks.
 */
import type { AccessMode, ApprovalView, Bot, CommandOutcome, ChatMessage, Project, RuntimeIdentity, RuntimeStatus, ToolView } from '../../shared/contract'
import type { Context } from '@deepseek-ai/cordis'
import { buildAgentExclusion, BUILD_AGENT_EXCLUDED, type BuilderExclusion } from '../../shared/routing'
import { buildCandidates, buildersFor, NO_ACCESS_BUILDER, NO_BUILDER, runtimeAccess, runtimeAccessNotice } from '../../shared/setup'
import { buildAccessNotice, COMMAND_DENIED_NOTICE, commandDenialExpiresAt } from '../../shared/command-status'
import { concreteModel, modelEffort, readRuntimeIdentity } from '../../shared/model'

/** One piece of a streamed answer. */
export type RuntimeChunk =
  | { type: 'command'; outcome: CommandOutcome; input?: unknown }
  | { type: 'identity'; identity: RuntimeIdentity }
  | { type: 'text'; delta: string }
  | { type: 'status'; text: string }
  /** Tokens the answer took, when the runtime knows them. */
  | { type: 'usage'; prompt: number; output: number; cached?: number; turns?: number; route?: string }
  /** A tool the agent used while working in a folder; the same id comes again when it ends. */
  | { type: 'tool'; tool: ToolView }
  /**
   * A permission the runtime's own coding agent (such as Claude Code) is asking about.
   * The approval starts in `asking` and comes again with a settled state. On `asking`
   * the chunk carries an `answer` closure chats routes to from the API.
   */
  | { type: 'approval'; approval: ApprovalView; answer?: (allow: boolean, why?: string) => void }

export interface RuntimeChatRequest {
  bot: Bot
  /** A review disables writes and restricts tools to read-only access. */
  reviewOnly?: boolean
  /** When provided, constrain the built-in runtime's reply to this JSON schema. */
  responseSchema?: Record<string, unknown>
  /** The model to use, already resolved from the bot or the runtime default. */
  model: string
  /** CLI version already known for this turn. */
  cliVersion?: string
  /** Earlier turns plus the new user message, oldest first. */
  messages: ChatMessage[]
  signal: AbortSignal
  seatTools?: import('../plugins/tool-plugins/seat').SeatTools
  /**
   * Work in this folder with the agent's own tools, as far as `access` lets it.
   * Only runtimes with `worksInFolders` read it; others only talk.
   */
  workspace?: {
    github?: { projectFolder?: string; identity?: import('../plugins/runtime-subscriptions/github').GitHubIdentity; task?: { repo: string; branch: string; pr?: number }; record: (identity: import('../plugins/runtime-subscriptions/github').GitHubIdentity) => void }
    folder: string
    access: AccessMode
    /**
     * True when a person is on this turn to answer approvals (a chat); false
     * for background runs (board tasks), which keep the vendor's own refuse.
     */
    live?: boolean
    /** Commands the person allows in Ask first besides the build and test ones, such as `npm run e2e`. */
    allow?: string[]
  }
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
  /** Applied effort; omitted when the provider does not accept it. */
  effort?: string
  /** Explicit provider-supported levels, from least to greatest. */
  effortLevels?: string[]
  headers?: Record<string, string>
}

export interface BotRuntime {
  /** Stable id stored on bots, such as `ollama`. */
  readonly id: string
  /** Access levels supported for board tasks. Defaults to both for unrestricted runtimes. */
  readonly accessLevels?: readonly AccessMode[]
  /** What this runtime reports now. Force rechecks cached sign-ins when a person opens models. */
  status(force?: boolean): Promise<RuntimeStatus>
  /** Run one action from `status().actions`. */
  act?(actionId: string): Promise<void>
  /** Answer one turn. Throws with a sentence the person can act on. */
  chat(request: RuntimeChatRequest): AsyncIterable<RuntimeChunk>
  /** True when `chat` can work in a folder with the runtime's own agent (Claude Code, Codex), reading `workspace`. */
  readonly worksInFolders?: boolean
  readonly seatPluginCommands?: boolean
  /** The native runtime reports both command execution and permission denial. */
  readonly reportsCommandDenials?: boolean
  /** Use native chat even when route metadata is available. */
  readonly chatOnly?: boolean
  /** True when one model answers for the whole computer, whatever model an agent has written on it. */
  readonly oneModel?: boolean
  /**
   * Model route and context metadata. The agent engine can use this endpoint
   * with tools unless chatOnly is true. Runtimes without it answer through chat.
   * @param model - the model to use, already resolved.
   * @param avoid - route ids not to use this time, such as one that just failed.
   * @returns the endpoint, or throws with a sentence the person can act on.
   */
  route?(model: string, avoid?: string[]): Promise<EngineRoute>
  /** Known reading window in tokens, including runtimes that have no API route. */
  contextWindow?(model: string): number | undefined
  /**
   * Rest a route that failed, so the next turns use another one.
   * @param routeId - from `route`.
   * @param reason - a few words, such as "busy (rate limited)".
   * @param seconds - how long; the runtime's default when absent.
   */
  cool?(routeId: string, reason: string, seconds?: number): void
}

export function localRuntimeAccess(ctx: Context, runtime: string): readonly AccessMode[] {
  return runtimeAccess(runtime, ctx.get('runtimes')?.get(runtime)?.accessLevels)
}

export function projectBuilders(ctx: Context, project: Project, includeExcluded = false) {
  const { sparky, candidates: builders } = buildersFor(ctx.get('bots')?.list() ?? [], project.orgId)
  const exclusions = new Map<string, BuilderExclusion>()
  const allow = (bot: Bot, reason: string | undefined, until?: number): boolean => {
    if (reason === undefined) return true
    exclusions.set(bot.id, { reason, ...(until === undefined ? {} : { until }) })
    return false
  }
  const available = builders.filter(bot => {
    const notice = buildAccessNotice(bot, project.id)
    if (notice !== undefined) {
      const deniedAt = bot.commandDeniedUntil?.[project.id]
      return allow(bot, notice, notice === COMMAND_DENIED_NOTICE && deniedAt !== undefined ? commandDenialExpiresAt(deniedAt) : undefined)
    }
    return allow(bot, ctx.get('runtimes')?.connectionRestUntil(bot.runtime) === undefined ? undefined : 'The runtime is resting after a connection failure.')
  })
  const fitting = available.filter(bot => {
    const levels = localRuntimeAccess(ctx, bot.runtime)
    if (levels.includes(project.access ?? 'ask')) return true
    const label = ctx.get('runtimes')?.known().find(runtime => runtime.id === bot.runtime)?.label
      ?? bot.runtime.charAt(0).toUpperCase() + bot.runtime.slice(1)
    return allow(bot, runtimeAccessNotice(label, levels, project.access ?? 'ask'))
  })
  const localId = includeExcluded ? undefined : ctx.get('nodes')?.self().id
  const allowed = fitting.filter(bot => allow(bot, buildAgentExclusion(project, localId, bot.id)))
  const load = ctx.get('nodeLoad')
  const candidates = load?.thermalPressure ? [] : buildCandidates(allowed, load?.pressure)
  const pressureNotice = load?.thermalPressure
    ? 'This computer is too hot. Try again when it cools.'
    : 'This computer is short of memory. Try again when memory is available.'
  for (const bot of allowed) if (!candidates.includes(bot)) allow(bot, pressureNotice)
  const headline = candidates.length > 0 ? undefined
    : allowed.length > 0 ? pressureNotice
    : fitting.length > 0 ? BUILD_AGENT_EXCLUDED
    : available.length === 0 ? NO_BUILDER : NO_ACCESS_BUILDER
  const notes = builders.flatMap(bot => {
    const reason = exclusions.get(bot.id)?.reason
    return reason === undefined ? [] : [`${bot.name}: ${reason.replace(/\.?$/, '.')}`]
  }).join(' ')
  const waitNotice = headline === undefined || notes === '' ? headline : `${headline.replace(/\.?$/, '.')} ${notes}`
  return { sparky, candidates, waitNotice, exclusions, notes }
}

const sourcePriority = { default: 0, expected: 1, flag: 2, reported: 3 }

/** Resolve identity from the explicit model argument, runtime default, and stream updates. */
export function resolveRuntimeIdentity(
  selection: { model: string; status?: RuntimeStatus; effort?: string; lastModel?: string; useDefault?: boolean },
  current?: RuntimeIdentity,
  update?: RuntimeIdentity,
): RuntimeIdentity {
  const { model: flag, status } = selection
  const advertised = status?.defaultModel ?? ''
  const aliases = status?.aliasModels
  const fallback = aliases && Object.hasOwn(aliases, advertised) ? aliases[advertised] || advertised : advertised
  const usingDefault = selection.useDefault ?? !flag
  const expected = concreteModel(flag, status?.id) ?? selection.lastModel ?? concreteModel(fallback, status?.id)
  const initial: RuntimeIdentity = !usingDefault && flag ? { model: flag, modelSource: 'flag' }
    : expected ? { model: expected, modelSource: 'expected' } : { model: '', modelSource: 'default' }
  const observed = readRuntimeIdentity(update)
  const prior = current ?? initial
  const source = observed?.modelSource ?? 'reported'
  const resolved = observed && concreteModel(observed.model, status?.id) && (!prior.modelSource || sourcePriority[source] >= sourcePriority[prior.modelSource])
    ? { model: observed.model, modelSource: source }
    : { model: prior.model, ...(prior.modelSource ? { modelSource: prior.modelSource } : {}) }
  const cliVersion = observed?.cliVersion ?? current?.cliVersion ?? status?.cliVersion
  const effort = observed?.effortUnavailable ? undefined : observed?.effort ?? (prior.effortUnavailable ? undefined : prior.effort ?? modelEffort(status, flag, selection.effort))
  return { ...resolved, ...(effort ? { effort } : selection.effort ? { effortUnavailable: true } : {}), ...(cliVersion ? { cliVersion } : {}) }
}
