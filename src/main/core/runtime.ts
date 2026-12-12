/**
 * What a runtime plugin implements. A runtime is anything that can answer a
 * bot: a local model, the person's own agent CLI, or a remote agent. Each one
 * turns its native stream into the same small set of chunks.
 */
import type { AccessMode, ApprovalView, Bot, CommandOutcome, ChatMessage, Project, RouteClass, RuntimeIdentity, RuntimeStatus, ToolView } from '../../shared/contract'
import type { Context } from '@deepseek-ai/cordis'
import type { TaskWorkerRun } from './work-orders'
import { buildAgentExclusion, BUILD_AGENT_EXCLUDED, type RouterStatus } from '../../shared/routing'
import { answers, buildCandidates, buildersFor, NO_ACCESS_BUILDER, NO_BUILDER, runtimeAccess } from '../../shared/setup'
import { buildAccessNotice } from '../../shared/command-status'
import { concreteModel, modelEffort, readRuntimeIdentity } from '../../shared/model'

/** One piece of a streamed answer. */
export type RuntimeChunk =
  | { type: 'command'; outcome: CommandOutcome; input?: unknown }
  | { type: 'identity'; identity: RuntimeIdentity }
  /** The endpoint about to receive a text chat attempt, including each fallback. */
  | { type: 'route'; route: string; routeClass: RouteClass }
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
  /** Maximum generated tokens for a bounded chat. Only supplied to a runtime that enforces it. */
  maxOutputTokens?: number
  /** The model to use, already resolved from the bot or the runtime default. */
  model: string
  /** CLI version already known for this turn. */
  cliVersion?: string
  /** Earlier turns plus the new user message, oldest first. */
  messages: ChatMessage[]
  signal: AbortSignal
  /** The owner-authenticated build identity, only sent to the outside session runtime. */
  taskWorkerRun?: TaskWorkerRun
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

export interface LocalEngineSlot {
  apiKey: string
  signal: AbortSignal
  release(): void
}

/**
 * An OpenAI-compatible endpoint the agent engine can run a model on, with
 * tools. Runtimes that serve the engine return one per turn.
 */
export interface EngineRoute {
  /** Route id, lowercase with hyphens, such as `builtin` or `free-groq`. */
  id: string
  /** Class of this particular endpoint, including when the engine picks a fallback. */
  routeClass?: RouteClass
  label: string
  baseURL: string
  /** Sent as a bearer token; never written to disk or to the environment. */
  apiKey: string
  /** Acquire one slot on this generation of the local model. */
  reserveSlot?(): LocalEngineSlot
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
  /** Describe an image supplied by the person in this computer’s window. */
  inspectImage?(model: string, png: Uint8Array, prompt: string, signal: AbortSignal): Promise<string>
  /** True when `chat` can work in a folder with the runtime's own agent (Claude Code, Codex), reading `workspace`. */
  readonly worksInFolders?: boolean
  readonly seatPluginCommands?: boolean
  /** The native runtime reports both command execution and permission denial. */
  readonly reportsCommandDenials?: boolean
  /** Use native chat even when route metadata is available. */
  readonly chatOnly?: boolean
  /** This runtime enforces the requested output limit in tool-free chat. */
  readonly boundedChat?: true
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
  /** Open a local inference route without replacing a different model that is in use. */
  reservationRoute?(model: string): Promise<EngineRoute>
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

export function builderModel(status: RuntimeStatus | undefined, requested: string): Pick<RouterStatus['builders'][number], 'model' | 'modelUnavailable' | 'modelState'> {
  if (status === undefined) return { model: concreteModel(requested) }
  const selection = (status.id === 'builtin' ? '' : requested) || status.defaultModel
  const model = concreteModel(status.aliasModels?.[selection] ?? selection, status.id)
  const listed = selection === status.defaultModel || status.models.includes(selection)
    || (model !== undefined && status.models.includes(model))
  const unavailable = !answers(status) || (model !== undefined && status.models.length > 0 && !listed)
  if (unavailable) {
    const catalog = status.builtin?.models
    const memory = model === undefined ? catalog?.length && catalog.every(each => each.unavailable === 'memory')
      : catalog?.some(each => each.id === model && each.unavailable === 'memory')
    return { model, modelUnavailable: true, modelState: memory ? 'memory' : answers(status) ? 'not-listed' : 'runtime-unavailable' }
  }
  return { model, ...(model !== undefined && listed ? { modelState: 'ready' } : {}) }
}

export function localBuilderModel(ctx: Context, bot: Pick<Bot, 'runtime' | 'model'>) {
  const runtimes = ctx.get('runtimes')
  const requested = runtimes?.get(bot.runtime)?.oneModel === true ? '' : bot.model
  return builderModel(runtimes?.known().find(status => status.id === bot.runtime), requested)
}

export function projectBuilders(ctx: Context, project: Project, includeExcluded = false) {
  const { sparky, candidates: builders } = buildersFor(ctx.get('bots')?.list() ?? [], project.orgId)
  const accessFailures = builders.flatMap(bot => {
    const reason = buildAccessNotice(bot, project.id)
    return reason === undefined ? [] : [{ id: bot.id, name: bot.name, reason }]
  })
  const blocked = new Set(accessFailures.map(bot => bot.id))
  const available = builders.filter(bot => !blocked.has(bot.id) && ctx.get('runtimes')?.connectionRestUntil(bot.runtime) === undefined)
  const fitting = available.filter(bot => localRuntimeAccess(ctx, bot.runtime).includes(project.access ?? 'ask'))
  const localId = includeExcluded ? undefined : ctx.get('nodes')?.self().id
  const allowed = fitting.filter(bot => buildAgentExclusion(project, localId, bot.id) === undefined)
  const load = ctx.get('nodeLoad')
  const ready = includeExcluded ? allowed : allowed.filter(bot => !localBuilderModel(ctx, bot).modelUnavailable)
  const candidates = load?.thermalPressure ? [] : buildCandidates(ready, load?.pressure)
  const pressureNotice = load?.thermalPressure
    ? 'This computer is too hot. Try again when it cools.'
    : 'This computer is short of memory. Try again when memory is available.'
  const accessWait = accessFailures.length === 0 ? undefined
    : 'Waiting for a builder. ' + accessFailures.map(({ name, reason }) => name + ': ' + reason).join(' ')
  const noCandidate = ready.length === 0 && allowed.length > 0 ? 'Waiting for a builder with a ready model.'
    : allowed.length > 0 ? pressureNotice
    : fitting.length > 0 ? BUILD_AGENT_EXCLUDED
    : available.length === 0 ? NO_BUILDER : NO_ACCESS_BUILDER
  const waitNotice = candidates.length === 0 ? accessWait ?? noCandidate : undefined
  const permissionsBlocked = fitting.length === 0 && (available.length > 0 || accessFailures.length > 0)
  return { sparky, candidates, accessFailures, accessWait, waitNotice, permissionsBlocked }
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
