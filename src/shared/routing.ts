import { builderHoldText } from './builderHoldLine'
import { buildCandidates, buildPreference, runtimeAccess } from './setup'
import type { AccessMode, BuilderHold, BuilderLimit, Project, Task } from './contract'
import { waitingFor } from './tasks'

export const ROUTING_VERSION = 2
export const ROUTER_STATUS_MAX_AGE_MS = 45_000
export const OWNER_SILENCE_MS = 5 * 60_000
export const TASK_LEASE = 'ownerLease'
export const TASK_LEASE_RENEW_MS = 60_000
export const TASK_LEASE_TAKEOVER_MS = 30 * 60_000
export const EXPIRED_TASK_LEASE_RULE = 'expired task lease'

export interface TaskLease {
  ownerNode: string
  counter: number
  renewedAt: number
  expiresAt: number
}

export function taskLease(ownerNode: string, counter: number, now: number): TaskLease {
  return { ownerNode, counter, renewedAt: now, expiresAt: now + 2 * TASK_LEASE_RENEW_MS }
}

export function taskLeaseExpired(task: Pick<Task, 'status' | 'ownerNode' | 'ownerCounter'>, lease: unknown, now: number): boolean {
  if (task.status !== 'In progress' || task.ownerNode === undefined || task.ownerCounter === undefined
    || typeof lease !== 'object' || lease === null) return false
  const { ownerNode, counter, renewedAt } = lease as Partial<TaskLease>
  return ownerNode === task.ownerNode && counter === task.ownerCounter && typeof renewedAt === 'number'
    && Number.isFinite(renewedAt) && now - renewedAt >= TASK_LEASE_TAKEOVER_MS
}

interface OwnerAnswer {
  name: string
  at: number
}

export interface RouterStatus {
  version: number
  handoverReceipts?: true
  placementReceipts?: true
  at: number
  nodeId: string
  name: string
  stopped: boolean
  updating: boolean
  updatePending: boolean
  takes: boolean
  limit: number
  /** Configured ceiling before the post-hold start ramp. */
  targetLimit?: number
  builderSetting?: BuilderLimit
  builderLoad?: { load: number; cores: number }
  hold?: BuilderHold
  working: number
  queued: number
  load?: { cpuBusy: number; at: number }
  memory?: { freePercent: number; swapUsedPercent?: number; at: number }
  /** Builders with active work or multiple queued runs. */
  workAhead?: string[]
  builders: Array<{ id: string; name: string; runtime: string; model?: string; modelUnavailable?: true
    modelState?: 'ready' | 'memory' | 'not-listed' | 'runtime-unavailable'
    role?: string; accessLevels?: readonly AccessMode[]; buildAccessNotice?: string; free: boolean; idleSince?: number }>
  projects: Record<string, { folder: boolean; held: boolean; builders: string[]; accessFailures?: Record<string, string>; permissionsBlocked?: true; githubAccessBlocked?: true }>
}

export function reportedBuildAccessNotice(status: RouterStatus | undefined, projectId: string, builder: RouterStatus['builders'][number]): string | undefined {
  const failures = status?.projects[projectId]?.accessFailures
  return failures === undefined ? builder.buildAccessNotice : Object.hasOwn(failures, builder.id) ? failures[builder.id] : undefined
}

type Builder = Omit<RouterStatus['builders'][number], 'name'> & { name?: string }
type BuilderRule = 'wanted' | 'runtime' | 'free' | 'idle' | 'id'

export function pickBuilder<T extends Builder>(
  builders: readonly T[],
  want: { agentId?: string; runtime?: string } = {},
): { builder: T; rule: BuilderRule } | undefined {
  const ranked = buildCandidates(builders)
  const first = ranked.find(builder => builder.free) ?? ranked[0]
  if (first === undefined) return undefined
  builders = ranked.filter(builder => buildPreference(builder) === buildPreference(first))
  const wanted = builders.find(builder => builder.free && builder.id === want.agentId)
  if (wanted !== undefined) return { builder: wanted, rule: 'wanted' }

  let candidates = builders
  const runtime = candidates.filter(builder => builder.free && builder.runtime === want.runtime)
  if (runtime.length === 1) return { builder: runtime[0]!, rule: 'runtime' }
  if (runtime.length > 1) candidates = runtime

  const available = candidates.filter(builder => builder.free)
  if (available.length === 1 && candidates.length > 1) return { builder: available[0]!, rule: 'free' }
  if (available.length > 0) candidates = available

  const idleSince = (builder: Builder): number => builder.idleSince ?? -Infinity
  const oldest = candidates.reduce((earliest, builder) => Math.min(earliest, idleSince(builder)), Infinity)
  const idle = candidates.filter(builder => idleSince(builder) === oldest)
  if (idle.length === 1 && candidates.length > 1) return { builder: idle[0]!, rule: 'idle' }

  const builder = idle.reduce<T | undefined>((lowest, candidate) =>
    lowest === undefined || candidate.id < lowest.id ? candidate : lowest, undefined)
  return builder === undefined ? undefined : { builder, rule: 'id' }
}

interface Promised {
  slots: number
  agents: readonly string[]
}

type AvailabilityInput = Pick<RouteInput, 'project' | 'settings' | 'statuses' | 'now' | 'board' | 'promised'>

export interface RouteInput {
  project: { id: string; access?: AccessMode; merger?: { nodeId: string } | undefined; excludedBuildNodes?: readonly string[]; excludedBuildAgents?: readonly string[]; plainFolderHost?: string }
  board: readonly Task[]
  statuses: Readonly<Record<string, RouterStatus | undefined>>
  agents: Readonly<Record<string, readonly { id: string; runtime?: string }[] | undefined>>
  settings?: NonNullable<Project['router']>['settings']
  promised: Readonly<Record<string, Promised | undefined>>
  refused: ReadonlySet<string>
  usedDestinations?: ReadonlySet<string>
  moveLimit?: number
  ownerAnswers?: ReadonlyMap<string, OwnerAnswer>
  expiredLeases?: ReadonlySet<string>
  now: number
}

export const BUILD_AGENT_EXCLUDED = 'Kept out of building in Project settings'

export function buildAgentExclusion(project: { excludedBuildAgents?: readonly string[] }, nodeId: string | undefined, agentId: string | undefined): typeof BUILD_AGENT_EXCLUDED | undefined {
  if (nodeId !== undefined && agentId !== undefined && project.excludedBuildAgents?.includes(nodeId + ':' + agentId)) return BUILD_AGENT_EXCLUDED
}

export const BUILD_NODE_EXCLUDED = 'Left out in Project settings'

export function buildNodeExclusion(project: { excludedBuildNodes?: readonly string[] }, nodeId: string): typeof BUILD_NODE_EXCLUDED | undefined {
  return project.excludedBuildNodes?.includes(nodeId) ? BUILD_NODE_EXCLUDED : undefined
}

export const PLAIN_FOLDER_ELSEWHERE = 'This project’s folder lives only on the computer where it was set up.'

export function plainFolderReason(host: string | undefined, nodeId: string): typeof PLAIN_FOLDER_ELSEWHERE | undefined {
  if (host !== undefined && host !== nodeId) return PLAIN_FOLDER_ELSEWHERE
}

export type DestinationReason = 'not answering' | 'old status' | 'other version' | 'stopped' | 'updating'
  | 'takes none' | 'excluded' | 'merger never builds' | 'no folder' | 'held there' | 'no builder'
  | 'on trial' | 'no free slot' | 'no free builder' | 'no ready model' | 'project permissions' | typeof BUILD_NODE_EXCLUDED | typeof BUILD_AGENT_EXCLUDED
  | typeof PLAIN_FOLDER_ELSEWHERE

export interface RouterOverview {
  computer?: { id: string; name: string }
  projects: Array<{
    id: string
    name: string
    moves: boolean
    whyNot: Record<string, DestinationReason | null>
    waiting?: Array<{ taskId: string; reason: string }>
    skippedBuilders?: Record<string, string[]>
    reviewHold: { held: string[]; open: string[] }
  }>
  lastLook?: { at: number; durationMs: number; ready: number; unanswered: string[] }
  statuses: Record<string, RouterStatus>
  decisionsLastHour: number
}

type KeptReason = 'owner not answering' | 'owner can start it' | 'owner held' | 'owner low on memory' | 'pinned' | 'started before'
  | 'moved twice' | 'moved lately' | 'refused lately' | 'no computer can take it' | 'move limit reached' | typeof BUILD_NODE_EXCLUDED | typeof BUILD_AGENT_EXCLUDED

export const ELIGIBLE_BUILDER_WAIT = 'Waiting for an eligible builder.'

export function isRouterWait(line: string): boolean {
  return line.startsWith(ELIGIBLE_BUILDER_WAIT) || /^Waiting for .+ to answer\./.test(line)
}

interface KeptTask {
  taskId: string
  reason: KeptReason
  notice?: string
}

export function silentOwner(input: Pick<RouteInput, 'ownerAnswers' | 'statuses' | 'now'>, nodeId: string): OwnerAnswer | undefined {
  if (Object.hasOwn(input.statuses, nodeId) && input.statuses[nodeId] !== undefined) return undefined
  const answer = input.ownerAnswers?.get(nodeId)
  return answer !== undefined && input.now - answer.at >= OWNER_SILENCE_MS ? answer : undefined
}

export function silentOwnerNotice(name: string, reason: string): string {
  return `Waiting for ${name} to answer. ${reason}`
}

function offlineReason(reason: KeptReason): string {
  switch (reason) {
    case 'pinned': return 'This task is pinned.'
    case 'started before': return 'This task already started.'
    case 'no computer can take it': return 'No other computer can take this task.'
    case 'move limit reached': return 'The router reached its move limit for this look.'
    case 'moved twice': return 'This task has already moved twice.'
    case 'moved lately': return 'This task moved recently.'
    case 'refused lately': return 'A recent move attempt failed.'
    default: return reason + '.'
  }
}

interface Destination {
  nodeId: string
  name: string
  agentId: string
  agentName: string
}

type CapacityBlock = 'held' | 'memory'
type Rule = 'only candidate' | 'runtime' | 'not merger' | 'update pending' | 'capacity' | 'chain' | 'cpu' | 'id' | 'builder role' | 'model' | CapacityBlock
  | typeof EXPIRED_TASK_LEASE_RULE

export function routingDecisionText(rule: string, text: string): string {
  return `Routing rule (${rule}). ${text}`
}

interface RouteMove {
  taskId: string
  from: string
  to: Destination
  rule: Rule
  text: string
  candidates: Destination[]
  silentOwner?: OwnerAnswer
}

const priority = { High: 0, Medium: 1, Low: 2 }
const byId = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0

function projectBuilders(input: Pick<RouteInput, 'project' | 'settings'>, status: RouterStatus) {
  const builders = status.projects[input.project.id]?.builders
  const allowed = input.settings?.builders
  return buildCandidates(status.builders, status.limit === 0).filter(builder => builders?.includes(builder.id)
    && reportedBuildAccessNotice(status, input.project.id, builder) === undefined
    && runtimeAccess(builder.runtime, builder.accessLevels).includes(input.project.access ?? 'ask')
    && (allowed === undefined || allowed.includes(`${status.nodeId}:${builder.id}`)))
}

export function skippedBuilders(project: RouteInput['project'], status: RouterStatus | undefined): RouterStatus['builders'] {
  return status?.builders.filter(builder => status.projects[project.id]?.builders.includes(builder.id)
    && buildAgentExclusion(project, status.nodeId, builder.id) !== undefined) ?? []
}

function allowedBuilders(input: Pick<RouteInput, 'project' | 'settings'>, status: RouterStatus, builders = projectBuilders(input, status)) {
  return builders.filter(builder => buildAgentExclusion(input.project, status.nodeId, builder.id) === undefined)
}

function eligibleBuilders(input: Pick<RouteInput, 'project' | 'settings'>, status: RouterStatus) {
  return allowedBuilders(input, status).filter(builder => !builder.modelUnavailable)
}

export function unavailableBuilderModels(input: Pick<RouteInput, 'project' | 'settings'>, status: RouterStatus) {
  return allowedBuilders(input, status).filter(builder => builder.modelUnavailable)
}

function freeSlots(status: RouterStatus, promised?: Promised, limit = status.limit): number {
  return limit - status.working - status.queued - (promised?.slots ?? 0)
}

function capacityBlock(status: RouterStatus, now: number): CapacityBlock | undefined {
  const { builderLoad, hold, memory } = status
  if (hold !== undefined || (builderLoad !== undefined && builderLoad.load > Math.max(1, builderLoad.cores))) return 'held'
  if (memory !== undefined && Math.abs(now - memory.at) < 60_000
    && (memory.freePercent < 20 || (memory.swapUsedPercent ?? 0) > 80)) return 'memory'
}

export function capacityBlockText(status: RouterStatus, block: CapacityBlock): string {
  if (block === 'memory') {
    const { freePercent, swapUsedPercent } = status.memory!
    return freePercent < 20 ? `${status.name} had ${freePercent}% free memory, below the 20% routing minimum.`
      : `${status.name} had ${swapUsedPercent}% swap in use, above the 80% routing limit.`
  }
  if (status.hold !== undefined) {
    const words = builderHoldText(status.hold)
    return `${status.name} was held. ${words}${words.endsWith('.') ? '' : '.'}`
  }
  const { load, cores } = status.builderLoad!
  return `${status.name} was held. Load ${Math.round(load)} on ${cores} cores is above one per core.`
}

function capacityPerSlot(status: RouterStatus, now: number): number {
  if (capacityBlock(status, now) !== undefined) return 0
  const { builderLoad, memory } = status
  const cores = Math.max(1, builderLoad?.cores ?? 1)
  if (memory === undefined || Math.abs(now - memory.at) >= 60_000) return cores
  const swap = Math.max(0, memory.swapUsedPercent ?? 0)
  const free = Math.min(1, memory.freePercent / 25)
  return cores * free * (1 - swap / 200)
}

function freeCapacity(status: RouterStatus, promised: Promised | undefined, now: number): number {
  const room = freeSlots(status, promised, status.targetLimit)
  return Math.max(0, room) * capacityPerSlot(status, now)
}

export function hasFreshRouterStatus(status: RouterStatus | undefined, nodeId: string, now: number): status is RouterStatus {
  // Bound clock skew as well as age so a clock set far ahead cannot keep a report fresh.
  return status?.nodeId === nodeId && status.version === ROUTING_VERSION && status.projects != null
    && Math.abs(now - status.at) <= ROUTER_STATUS_MAX_AGE_MS
}

/** Start at the selected router and wrap through the order to this computer. */
export function routerPredecessors(order: readonly string[], routerId: string, selfId: string): string[] | undefined {
  const end = order.indexOf(selfId)
  if (end < 0 || routerId === selfId) return undefined
  const start = order.indexOf(routerId)
  // A router can be selected before it appears in the saved order.
  if (start < 0) return [routerId, ...order.slice(0, end)]
  return start < end ? order.slice(start, end) : [...order.slice(start), ...order.slice(0, end)]
}

/** Only the local computer can take over, once it has checked every predecessor. */
export function electRouter(
  projectId: string,
  selfId: string,
  status: RouterStatus | undefined,
  now: number,
  ahead: readonly string[] | undefined,
  isSilent: (id: string) => boolean,
  board: readonly Task[],
  canReach: (id: string) => boolean,
): RouterStatus | undefined {
  if (!hasFreshRouterStatus(status, selfId, now) || !Object.hasOwn(status.projects, projectId)
    || status.stopped || status.updating || ahead === undefined || !ahead.every(isSilent)) return undefined
  if (readyToRoute(board).some(({ ownerNode }) => ownerNode !== undefined && ownerNode !== selfId && !canReach(ownerNode))) return undefined
  return status
}

function freeBuilders(builders: ReturnType<typeof projectBuilders>, promised?: Promised) {
  return builders.filter(builder => builder.free && !promised?.agents.includes(builder.id))
}

function statusBlock(status: RouterStatus | undefined, now: number): DestinationReason | undefined {
  if (status === undefined) return 'not answering'
  if (now - status.at > ROUTER_STATUS_MAX_AGE_MS) return 'old status'
  if (status.version !== ROUTING_VERSION) return 'other version'
  if (status.stopped) return 'stopped'
  if (status.updating) return 'updating'
  if (!status.takes) return 'takes none'
  return undefined
}

export function whyNotComputer(status: RouterStatus, now: number): DestinationReason | undefined {
  return statusBlock(status, now) ?? (freeSlots(status) <= 0 ? 'no free slot'
    : status.builders.some(builder => builder.free) ? undefined
    : status.builders.length === 0 ? 'no builder' : 'no free builder')
}

export function isMergingComputer(project: { merger?: { nodeId: string } }, nodeId: string): boolean {
  return nodeId === project.merger?.nodeId
}

function destinationBlock(nodeId: string, { statuses, now, settings, project, board }: AvailabilityInput): DestinationReason | undefined {
  const exclusion = plainFolderReason(project.plainFolderHost, nodeId) ?? buildNodeExclusion(project, nodeId)
  if (exclusion !== undefined) return exclusion
  const status = Object.hasOwn(statuses, nodeId) ? statuses[nodeId] : undefined
  const blocked = statusBlock(status, now)
  if (status === undefined || blocked !== undefined) return blocked
  if (settings?.excluded?.includes(nodeId)) return 'excluded'
  if (isMergingComputer(project, nodeId) && settings?.mergerBuilds === 'never') return 'merger never builds'
  const local = status.projects[project.id]
  if (local?.githubAccessBlocked) return 'held there'
  if (!local?.folder) return 'no folder'
  if (local.held) return 'held there'
  if (status.limit === 0) return 'no free slot'
  const builders = projectBuilders({ project, settings }, status)
  if (builders.length === 0) return local.permissionsBlocked || Object.keys(local.accessFailures ?? {}).length > 0 ? 'project permissions' : 'no builder'
  const allowed = allowedBuilders({ project, settings }, status, builders)
  if (allowed.length === 0) return BUILD_AGENT_EXCLUDED
  if (allowed.every(builder => builder.modelUnavailable)) return 'no ready model'
  const owned = board.filter(task => task.ownerNode === nodeId)
  if (!owned.some(task => task.status === 'Done') && owned.some(task => (task.route?.moves ?? 0) > 0)) return 'on trial'
  return undefined
}

export function buildAvailability(nodeId: string, input: AvailabilityInput):
  { reason: DestinationReason; builders?: undefined } | { reason?: undefined; builders: RouterStatus['builders'] } {
  const blocked = destinationBlock(nodeId, input)
  if (blocked !== undefined) return { reason: blocked }
  const status = input.statuses[nodeId]!
  const promised = input.promised[nodeId]
  if (freeSlots(status, promised) <= 0) return { reason: 'no free slot' }
  const builders = freeBuilders(eligibleBuilders(input, status), promised)
  return builders.length === 0 ? { reason: 'no free builder' } : { builders }
}

export function moveAvailability(nodeId: string, input: AvailabilityInput) {
  const { reason, builders } = buildAvailability(nodeId, input)
  const status = input.statuses[nodeId]!
  if (builders === undefined) {
    const blocked = reason === 'no free slot' || (reason === 'updating' && status.hold?.kind === 'installing')
      ? capacityBlock(status, input.now) : undefined
    return { reason, blocked }
  }
  const capacity = freeCapacity(status, input.promised[nodeId], input.now)
  return capacity > 0 ? { builders, capacity } : { reason: 'no free slot' as const, blocked: capacityBlock(status, input.now) }
}

function waitDetails(nodeIds: readonly string[], input: AvailabilityInput): string | undefined {
  const descriptions: Partial<Record<DestinationReason, string>> = {
    'project permissions': 'no builder has the project’s required access',
    'no ready model': 'no eligible builder has a ready model',
    'no free slot': 'no free builder slot',
    'no free builder': 'builders are busy',
    'held there': 'this project is held there',
  }
  const lines = nodeIds.slice(0, 6).flatMap(id => {
    const status = input.statuses[id]
    const { reason, blocked } = moveAvailability(id, input)
    if (status === undefined || reason === undefined || reason === BUILD_NODE_EXCLUDED || reason === 'excluded') return []
    if (blocked !== undefined) return [capacityBlockText(status, blocked)]
    return [`${status.name}: ${descriptions[reason] ?? reason}.`]
  })
  return lines.length ? `${ELIGIBLE_BUILDER_WAIT} ${lines.join(' ')}` : undefined
}

export function whyNot(nodeId: string, input: RouteInput): DestinationReason | undefined {
  return moveAvailability(nodeId, input).reason
}

export function nextOwnerCounter(counter = 0): number {
  return counter + 1
}

/** A previous version's writes have no counter. */
export function staleTaskWrite(current: number | undefined, written: number | undefined): boolean {
  return current !== undefined && written !== undefined && written < current
}

export function neverStarted(task: Task): boolean {
  return task.cloudRunIntent === undefined && task.firstStartedAt === undefined && (task.statusAt ?? task.createdAt) <= task.createdAt
    && task.startedBy === undefined && task.branch === undefined && task.worktree === undefined
    && task.attempt === undefined && task.pr === undefined && !task.reviews?.length && !task.reviewRounds
    && task.result === undefined && task.failures === undefined
}

export function canMoveBeforeBuild(task: Task): boolean {
  if (task.linkedInference || task.cloudRunIntent !== undefined || task.attempt !== undefined || task.worktree !== undefined || task.branch !== undefined
    || task.diffStart !== undefined || task.diffBase !== undefined || task.changeSize !== undefined
    || task.editedAt !== undefined || task.editedFiles?.length || task.pr !== undefined
    || task.result !== undefined || task.failures !== undefined) return false

  // Start puts the task in progress before branch setup. Only a builder run records an attempt.
  return (task.status === 'Backlog' && (task.dispatchState === 'failed' || neverStarted(task)))
    || (task.status === 'In progress' && (task.dispatchState === 'queued' || task.dispatchState === 'after_update'))
}

export function isQueuedForRouting(task: Task): boolean {
  return task.status === 'In progress' && (task.dispatchState === 'queued' || task.dispatchState === 'after_update')
}

export function queuedWorkRecorded(task: Task): boolean {
  return task.pr !== undefined || task.approvedHead !== undefined || !!task.reviews?.length || !!task.reviewRounds
    || task.editedAt !== undefined || !!task.editedFiles?.length || (task.changeSize?.files ?? 0) > 0
}

export function placeNew(input: RouteInput): Array<{
  taskId: string
  from: string
  to: Pick<Destination, 'nodeId' | 'name'>
  reason: 'parent' | 'capacity'
}> {
  const available = Object.keys(input.statuses).filter(id => destinationBlock(id, input) === undefined
    && capacityPerSlot(input.statuses[id]!, input.now) > 0)
  const others = available.filter(id => id !== input.project.merger?.nodeId)
  const eligible = (input.settings?.mergerBuilds ?? 'last') === 'last' && others.length > 0 ? others : available
  if (eligible.length === 0) return []
  const counts = new Map<string, number>()
  const add = (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1)
  for (const task of input.board) {
    if (task.ownerNode !== undefined && task.status === 'Backlog' && task.placement === undefined && neverStarted(task)) {
      add(task.ownerNode)
    }
  }
  const room = new Map(eligible.map(id => [id, freeCapacity(input.statuses[id]!, input.promised[id], input.now)]))
  const withRoom = eligible.filter(id => room.get(id)! > 0)
  const choices = withRoom.length > 0 ? withRoom : eligible
  const share = (id: string) => {
    const status = input.statuses[id]!
    const capacity = room.get(id)! || (status.targetLimit ?? status.limit) * capacityPerSlot(status, input.now)
    return ((counts.get(id) ?? 0) + 1) / capacity
  }
  const owners = new Map(input.board.map(task => [task.id, task.ownerNode]))
  const pending = input.board.filter(task => task.ownerNode !== undefined && task.placement !== undefined && task.status === 'Backlog'
    && task.dispatchState === undefined && task.pin === undefined && task.agentId === undefined && neverStarted(task))
  return byWaiters(pending, waitingFor(input.board, input.board.filter(task => task.status !== 'Done'))).map(({ task }) => {
    const parentOwner = owners.get(task.parents?.[0] ?? '')
    const parent = parentOwner !== undefined && eligible.includes(parentOwner)
    const nodeId = parent ? parentOwner : choices.sort((a, b) => share(a) - share(b) || byId(a, b))[0]!
    add(nodeId)
    return { taskId: task.id, from: task.ownerNode!, to: { nodeId, name: input.statuses[nodeId]!.name },
      reason: parent ? 'parent' : 'capacity' }
  })
}

function immovable(task: Task, input: RouteInput, owner: RouterStatus | undefined): KeptReason | undefined {
  if (task.linkedInference) return 'pinned'
  if (!input.expiredLeases?.has(task.id)) {
    if (task.pin !== undefined) return 'pinned'
    if (isQueuedForRouting(task) ? owner === undefined || queuedWorkRecorded(task) : !neverStarted(task)) return 'started before'
    if ((task.route?.moves ?? 0) >= 2) return 'moved twice'
    if (task.route !== undefined && input.now - task.route.at <= 300_000) return 'moved lately'
  }
  if (input.refused.has(task.id)) return 'refused lately'
  return undefined
}

interface Candidate {
  to: Destination
  preference: number
  runtimeMatch: boolean
  modelMatch: boolean
  merger: boolean
  updatePending: boolean
  capacity: number
  cpuBusy: number | undefined
}

function compare(left: Candidate, right: Candidate): [number, Rule] {
  const mergerOrder = Number(left.merger) - Number(right.merger)
  if (mergerOrder !== 0) return [mergerOrder, 'not merger']
  if (left.modelMatch !== right.modelMatch) return [Number(right.modelMatch) - Number(left.modelMatch), 'model']
  if (left.capacity !== right.capacity) return [right.capacity - left.capacity, 'capacity']
  if (left.preference !== right.preference) return [left.preference - right.preference, 'builder role']
  if (left.runtimeMatch !== right.runtimeMatch) return [Number(right.runtimeMatch) - Number(left.runtimeMatch), 'runtime']
  if (left.updatePending !== right.updatePending) return [Number(left.updatePending) - Number(right.updatePending), 'update pending']
  if (left.cpuBusy !== undefined && right.cpuBusy !== undefined && left.cpuBusy !== right.cpuBusy) {
    return [left.cpuBusy - right.cpuBusy, 'cpu']
  }
  return [byId(left.to.nodeId, right.to.nodeId), 'id']
}

export function readyToRoute(board: readonly Task[], waiting = waitingFor(board)): Task[] {
  return board.filter(task => !task.linkedInference && task.cloudRunIntent === undefined
    && (task.status === 'Backlog' && task.dispatchState === undefined || isQueuedForRouting(task)) && task.placement === undefined
    && waiting.get(task.id)?.length === 0)
}

function byWaiters(tasks: readonly Task[], waiting: ReturnType<typeof waitingFor>): Array<{ task: Task; waiters: number }> {
  const dependents = new Map<string, string[]>()
  for (const [id, parents] of waiting) for (const parent of parents) {
    const direct = dependents.get(parent.id)
    if (direct === undefined) dependents.set(parent.id, [id])
    else direct.push(id)
  }
  return tasks.map(task => {
    const seen = new Set([task.id])
    const next = [...(dependents.get(task.id) ?? [])]
    while (next.length > 0) {
      const id = next.pop()!
      if (seen.has(id)) continue
      seen.add(id)
      for (const child of dependents.get(id) ?? []) next.push(child)
    }
    return { task, waiters: seen.size - 1 }
  }).sort((left, right) => right.waiters - left.waiters || priority[left.task.priority] - priority[right.task.priority]
    || left.task.createdAt - right.task.createdAt || byId(left.task.id, right.task.id))
}

export function routeMoves(input: RouteInput): { moves: RouteMove[]; kept: KeptTask[] } {
  const moves: RouteMove[] = []
  const kept: KeptTask[] = []
  const promised = { ...input.promised }
  const current = { ...input, promised }
  const used = new Set(input.usedDestinations)
  const waiting = waitingFor(input.board, input.board.filter(task => task.status !== 'Done'))
  const ready = new Map(readyToRoute(input.board, waiting).map(task => [task.id, task]))
  if (input.expiredLeases?.size) for (const task of input.board) if (input.expiredLeases.has(task.id)) ready.set(task.id, task)
  // Start from a fixed order even when only some computers have fresh load samples.
  const nodes = Object.keys(input.statuses).sort(byId)
  const merger = input.project.merger?.nodeId
  const mergerBuilds = input.settings?.mergerBuilds ?? 'last'

  for (const { task, waiters } of byWaiters([...ready.values()], waiting)) {
    const from = task.ownerNode
    if (from === undefined) {
      kept.push({ taskId: task.id, reason: 'owner not answering' })
      continue
    }
    const owner = Object.hasOwn(input.statuses, from) ? input.statuses[from] : undefined
    const expired = input.expiredLeases?.has(task.id) === true
    const offline = expired ? undefined : silentOwner(input, from)
    const keep = (reason: KeptReason, detail?: string) => {
      const notice = offline === undefined ? detail : silentOwnerNotice(offline.name, offlineReason(reason))
      kept.push({ taskId: task.id, reason, ...(notice === undefined ? {} : { notice }) })
    }
    if (!expired && owner === undefined && offline === undefined) {
      keep('owner not answering')
      continue
    }

    const agentExclusion = expired ? undefined : buildAgentExclusion(input.project, from, task.agentId)
    if (owner !== undefined && agentExclusion !== undefined) {
      keep(agentExclusion)
      continue
    }
    const destinations = nodes.filter(nodeId => nodeId !== from && !used.has(nodeId))
      .map(nodeId => ({ nodeId, ...moveAvailability(nodeId, current) }))
    const eligible = destinations.flatMap(({ nodeId, builders, capacity }) =>
      builders === undefined ? [] : [{ nodeId, builders, capacity }])
    const reservation = promised[from]
    const suggested = owner?.builders.find(builder => builder.id === task.agentId)
    const assignedRuntime = suggested?.runtime ?? input.agents[from]?.find(agent => agent.id === task.agentId)?.runtime
    const incompatible = !runtimeAccess(assignedRuntime, suggested?.accessLevels).includes(input.project.access ?? 'ask')
    const githubBlocked = owner?.projects[input.project.id]?.githubAccessBlocked === true
    const queued = isQueuedForRouting(task)
    const workAhead = suggested === undefined ? undefined : owner?.workAhead?.includes(suggested.id)
    const busy = suggested !== undefined && ((queued ? workAhead ?? !suggested.free : !suggested.free)
      || reservation?.agents.includes(suggested.id)
      || suggested.modelUnavailable === true || reportedBuildAccessNotice(owner, input.project.id, suggested) !== undefined)
    const exclusion = buildNodeExclusion(input.project, from)
    const ownerBlock = owner === undefined || owner.stopped || exclusion !== undefined ? undefined : capacityBlock(owner, input.now)
    if (!expired && queued && owner !== undefined && !busy && ownerBlock === undefined && !owner.updating && !owner.stopped) {
      keep('owner can start it')
      continue
    }
    const full = owner !== undefined && freeSlots(owner, reservation) <= 0
    const localBuilders = owner === undefined || (suggested !== undefined && !incompatible) ? [] : eligibleBuilders(input, owner)
    const noFreeBuilder = localBuilders.length > 0 && freeBuilders(localBuilders, reservation).length === 0
    const noCompatibleReplacement = incompatible && freeBuilders(localBuilders, reservation).length === 0
    const noReadyModel = suggested?.modelUnavailable === true || (suggested === undefined && owner !== undefined
      && destinationBlock(from, current) === 'no ready model')
    const freeMerger = from === merger && mergerBuilds !== 'any' && eligible.length > 0
    const ownerCanStart = !expired && owner !== undefined && exclusion === undefined && ownerBlock === undefined
      && !owner.updating && !owner.stopped && !full
      && !noReadyModel && (!busy || (!queued && incompatible)) && !noFreeBuilder && !noCompatibleReplacement && !githubBlocked && !freeMerger
    const ownerCapacity = ownerCanStart ? freeCapacity(owner, reservation, input.now) : 0
    if (ownerCanStart && !eligible.some(({ nodeId, capacity }) => (mergerBuilds !== 'last' || nodeId !== merger)
      && capacity >= 1.5 * ownerCapacity)) {
      keep('owner can start it')
      continue
    }
    const reason = immovable(task, input, owner) ?? agentExclusion
    if (reason !== undefined) {
      keep(reason)
      continue
    }
    if (moves.length >= (input.moveLimit ?? 3) || eligible.length === 0) {
      const ownerHeld = ownerBlock === 'held' ? 'owner held' : ownerBlock === 'memory' ? 'owner low on memory' : undefined
      keep(eligible.length === 0 ? (owner === undefined ? undefined : exclusion ?? ownerHeld) ?? 'no computer can take it' : 'move limit reached',
        eligible.length === 0 ? waitDetails([from, ...destinations.map(each => each.nodeId)], current) : undefined)
      continue
    }

    const runtime = task.route?.runtime ?? assignedRuntime
    const candidates: Candidate[] = eligible.map(({ nodeId, builders, capacity }) => {
      const status = input.statuses[nodeId]!
      const matching = suggested?.model === undefined ? [] : builders.filter(builder => builder.model === suggested.model)
      const builder = pickBuilder(matching.length > 0 ? matching : builders, runtime === undefined ? {} : { runtime })!.builder
      return {
        to: { nodeId, name: status.name, agentId: builder.id, agentName: builder.name },
        preference: buildPreference(builder),
        runtimeMatch: runtime !== undefined && builder.runtime === runtime,
        modelMatch: suggested?.model !== undefined && suggested.model === builder.model,
        merger: mergerBuilds === 'last' && nodeId === merger,
        updatePending: status.updatePending,
        capacity,
        cpuBusy: status.load !== undefined && input.now - status.load.at < 60_000 ? status.load.cpuBusy : undefined,
      }
    })
    candidates.sort((left, right) => compare(left, right)[0])
    const winner = candidates[0]!
    const runnerUp = candidates[1]
    const rankingRule = runnerUp === undefined ? 'only candidate' : compare(winner, runnerUp)[1]
    const blockedDestination = runnerUp === undefined ? destinations.find(({ blocked }) => blocked !== undefined) : undefined
    const rule = expired ? EXPIRED_TASK_LEASE_RULE : waiters > 0 ? 'chain' : ownerCanStart ? 'capacity'
      : ownerBlock ?? rankingRule
    const reasonText = expired ? 'The task lease was last renewed at least 30 minutes ago.'
      : owner === undefined ? `${offline!.name} has not answered for at least five minutes.`
      : exclusion !== undefined ? `${owner.name}: ${exclusion}.`
      : ownerBlock !== undefined ? capacityBlockText(owner, ownerBlock)
      : owner.updating ? `${owner.name} was updating.`
      : owner.stopped ? `${owner.name} was stopped.`
      : githubBlocked ? `${owner.name} could not read the project repository on GitHub.`
      : noReadyModel ? `${owner.name} had no eligible builder with a ready model.`
      : noCompatibleReplacement ? `${owner.name} had no free builder that supports the project’s access level.`
      : full ? `${owner.name} had no free slot (${owner.working} of ${owner.limit} working, ${owner.queued} queued${reservation ? ', ' + reservation.slots + ' reserved' : ''}).`
      : ownerCanStart ? `${winner.to.name} had more builder capacity than ${owner.name}.`
      : busy ? `${suggested.name} on ${owner.name} was unavailable.`
      : noFreeBuilder ? `${owner.name} had no free builder for the project.`
      : `${owner.name} was reserved for merging while another computer could build.`
    const capacityText = !expired && !ownerCanStart && rankingRule === 'capacity' && runnerUp !== undefined
      ? ` ${winner.to.name} had more available builder capacity than ${runnerUp.to.name}.` : ''
    const blockedText = !expired && blockedDestination?.blocked !== undefined
      ? ` ${capacityBlockText(input.statuses[blockedDestination.nodeId]!, blockedDestination.blocked)}` : ''
    const chainText = rule === 'chain' ? ` ${waiters === 1 ? '1 task waits' : `${waiters} tasks wait`} on this task.` : ''
    const modelText = winner.modelMatch ? ` ${winner.to.agentName} can use ${suggested!.model}.` : ''
    const text = reasonText + capacityText + blockedText + chainText + modelText
    moves.push({ taskId: task.id, from, to: winner.to, rule, text, candidates: candidates.slice(0, 3).map(candidate => candidate.to),
      ...(offline === undefined ? {} : { silentOwner: offline }),
    })
    const prior = promised[winner.to.nodeId]
    promised[winner.to.nodeId] = { slots: (prior?.slots ?? 0) + 1, agents: [...(prior?.agents ?? []), winner.to.agentId] }
    used.add(winner.to.nodeId)
  }
  return { moves, kept }
}
