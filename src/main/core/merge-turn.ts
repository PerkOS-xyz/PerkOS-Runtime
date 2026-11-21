import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Project, ProjectOverview, Task } from '../../shared/contract'
import { BY_ITSELF } from '../../shared/initiator'
import { DEFAULT_CHECK_MINUTES, MAX_CHECK_MINUTES } from '../../shared/review'
import { projectScope } from './board'
import type { Oplog } from './oplog'

interface Request {
  token: string
  taskId: string
  taskCode: string
  approvedAt: number
}

interface Entry extends Request {
  nodeId: string
  expiresAt: number
}

interface Queue {
  holder?: Entry
  waiting: Entry[]
}

type Approval = Pick<Task, 'approvalBy' | 'mergeApproval' | 'reviewedAt' | 'updatedAt'>

export function mergeApprovalTime(task: Approval): number {
  return (task.approvalBy === 'reviewer' ? task.reviewedAt : undefined) ?? task.mergeApproval?.at ?? task.reviewedAt ?? task.updatedAt
}

type TurnEvent =
  | { event: 'merge.turn_taken'; entry: Entry }
  | { event: 'merge.turn_waiting'; entry: Entry; position: number; ahead: string | null; notice: string }
  | { event: 'merge.turn_freed'; entry: Entry; reason: string }

interface Reply {
  leaseMs?: number
  waitingMs?: number
  electing?: true
  events: TurnEvent[]
}

type Store = (request: Request, releaseReason?: string) => Promise<Reply>

export interface MergeTurn {
  signal: AbortSignal
  assertHeld(): void
}

const WAITER_LEASE_MS = 90_000
const MARGIN_MS = 3 * 60_000
const STOP_MARGIN_MS = 5_000
const ELECTION_MARGIN_MS = 15_000
const ENTITY = 'merge-turn'
const MERGE_TURN_LOST = 'The merge turn was lost.'
const MERGE_TURN_WAITING = 'Waiting for a merge turn:'
type TurnOplog = Pick<Oplog, 'get' | 'write'> & {
  mergePolicySeedWriter?(scope: string, projectId: string): string | undefined
}
const standaloneQueues = new WeakMap<TurnOplog, Map<string, Queue>>()

type TurnProject = Pick<Project, 'id' | 'checkMinutes'>
type TurnContext = { oplog: TurnOplog; nodes: Pick<Context['nodes'], 'self' | 'list' | 'call'>; get?: Context['get'] }
const nowMs = () => performance.timeOrigin + performance.now()
const turnDuration = (project: TurnProject) => (project.checkMinutes ?? DEFAULT_CHECK_MINUTES) * 60_000 + MARGIN_MS

function seed(oplog: TurnOplog, projectId: string): string | undefined {
  const scope = projectScope(projectId)
  const saved = oplog.get(scope, 'project', projectId, 'mergeTurnAuthority')?.mergeTurnAuthority
  // Legacy projects seeded the merge policy on their original computer.
  return typeof saved === 'string' ? saved : oplog.mergePolicySeedWriter?.(scope, projectId)
}

function ordinal(position: number): string {
  const ending = position % 100
  return position + ((ending >= 11 && ending <= 13) ? 'th' : ['th', 'st', 'nd', 'rd'][position % 10] ?? 'th')
}

/** A leased authority reads and writes the queue in one synchronous operation. */
function updateQueue(
  oplog: TurnOplog, project: TurnProject, caller: string,
  raw: unknown, releaseReason?: string, onStandaloneWriteFailure?: (error: unknown) => void, election?: Election,
): Reply {
  const request = raw as Partial<Request> | undefined
  if (!request || typeof request.token !== 'string' || request.token.length > 64
    || typeof request.taskId !== 'string' || request.taskId.length > 128
    || typeof request.taskCode !== 'string' || request.taskCode.length > 128
    || typeof request.approvedAt !== 'number' || !Number.isFinite(request.approvedAt)) throw new Error('Invalid merge turn request.')
  const scope = projectScope(project.id)
  let overrides = standaloneQueues.get(oplog)
  const persisted = oplog.get(scope, ENTITY, project.id, 'queue')?.queue as Queue | undefined
  // A delayed sync from an earlier term must not replace this authority's active holder.
  const before = election?.queue ?? overrides?.get(project.id) ?? persisted
  const now = nowMs()
  const queue: Queue = { holder: before?.holder, waiting: (before?.waiting ?? []).filter(entry => entry.expiresAt > now) }
  const mine = (entry: Entry | undefined) => entry?.nodeId === caller && entry.token === request.token
  const events: TurnEvent[] = []
  let leaseMs: number | undefined
  let waitingMs: number | undefined
  if (queue.holder && (queue.holder.expiresAt <= now || (releaseReason !== undefined && mine(queue.holder)))) {
    events.push({ event: 'merge.turn_freed', entry: queue.holder, reason: queue.holder.expiresAt <= now ? 'lease expired' : releaseReason! })
    delete queue.holder
  }
  if (releaseReason !== undefined) {
    queue.waiting = queue.waiting.filter(entry => !mine(entry))
  } else if (mine(queue.holder)) {
    leaseMs = Math.min(queue.holder!.expiresAt, election?.until ?? Infinity) - now
  } else {
    let entry = queue.waiting.find(mine)
    if (!entry || entry.expiresAt - now <= WAITER_LEASE_MS / 2) {
      entry = { token: request.token, taskId: request.taskId, taskCode: request.taskCode,
        approvedAt: request.approvedAt, nodeId: caller, expiresAt: now + WAITER_LEASE_MS }
      queue.waiting = [...queue.waiting.filter(candidate => !mine(candidate)), entry]
      queue.waiting.sort((a, b) => a.approvedAt - b.approvedAt || a.taskId.localeCompare(b.taskId) || a.token.localeCompare(b.token))
    }
    const at = queue.waiting.indexOf(entry)
    if (!queue.holder && at === 0) {
      leaseMs = turnDuration(project)
      if (now + leaseMs > (election?.until ?? Infinity)) return { electing: true, events: [] }
      queue.holder = { ...entry, expiresAt: now + leaseMs }
      queue.waiting.shift()
      events.push({ event: 'merge.turn_taken', entry: queue.holder })
    } else {
      waitingMs = entry.expiresAt - now
      const position = at + (queue.holder ? 2 : 1)
      const ahead = (queue.waiting[at - 1] ?? queue.holder)?.taskCode ?? null
      const notice = MERGE_TURN_WAITING + ' ' + ordinal(position) + (ahead ? ', behind ' + ahead : '')
      events.push({ event: 'merge.turn_waiting', entry, position, ahead, notice })
    }
  }
  const changed = queue.holder !== before?.holder || queue.waiting.length !== (before?.waiting.length ?? 0)
    || queue.waiting.some((entry, i) => entry !== before?.waiting[i])
  if (changed) {
    try {
      if (oplog.write(scope, ENTITY, project.id, { queue }).length === 0 && JSON.stringify(queue) !== JSON.stringify(persisted)) {
        throw new Error('Merge turn write was not recorded.')
      }
      overrides?.delete(project.id)
    } catch (error) {
      if (!onStandaloneWriteFailure) throw error
      onStandaloneWriteFailure(error)
      if (!overrides) standaloneQueues.set(oplog, overrides = new Map())
      overrides.set(project.id, queue)
    }
  }
  if (election) election.queue = queue
  return { leaseMs, waitingMs, events }
}

interface Election {
  term: string
  until: number
  queue?: Queue
  pending?: Promise<void>
}

interface Vote {
  node: string
  term: string
  until: number
}

const elections = new WeakMap<TurnOplog, Map<string, Election>>()

function voters(oplog: TurnOplog, projectId: string): string[] | undefined {
  return oplog.get(projectScope(projectId), ENTITY, projectId, 'voters')?.voters as string[] | undefined
}

function persist(oplog: TurnOplog, scope: string, id: string, field: string, value: unknown): void {
  if (!oplog.write(scope, ENTITY, id, { [field]: value }).length
    && JSON.stringify(oplog.get(scope, ENTITY, id, field)?.[field]) !== JSON.stringify(value)) {
    throw new Error('Merge turn write was not recorded.')
  }
}

/** Only a voter writes its own vote. Two majorities must share at least one voter. */
export function voteMergeTurn(ctx: TurnContext, project: TurnProject, caller: string, raw: unknown): number {
  const vote = raw as { term?: unknown; duration?: unknown; voters?: unknown; renew?: unknown } | undefined
  const self = ctx.nodes.self().id
  const scope = projectScope(project.id)
  if (!vote || typeof vote.term !== 'string' || vote.term.length > 64 || typeof vote.duration !== 'number'
    || !Number.isFinite(vote.duration) || vote.duration <= 0 || vote.duration > MAX_CHECK_MINUTES * 60_000 + MARGIN_MS + ELECTION_MARGIN_MS) return 0
  let members = voters(ctx.oplog, project.id)
  // The seed establishes the electorate once. Offline voters still count toward a majority.
  if (!members && caller === seed(ctx.oplog, project.id) && Array.isArray(vote.voters)
    && vote.voters[0] === caller && vote.voters.includes(self)
    && vote.voters.every(id => typeof id === 'string') && new Set(vote.voters).size === vote.voters.length) {
    members = vote.voters as string[]
    persist(ctx.oplog, scope, project.id, 'voters', members)
  }
  if (!members?.includes(self) || !members.includes(caller) || JSON.stringify(members) !== JSON.stringify(vote.voters)) return 0
  const id = 'vote:' + self
  const previous = ctx.oplog.get(scope, ENTITY, id, 'vote')?.vote as Vote | undefined
  const now = nowMs()
  if (previous && previous.until > now) {
    if (previous.node !== caller || previous.term !== vote.term) return 0
    if (vote.renew !== true) return previous.until - now
  }
  const until = Math.max(previous?.until ?? 0, now + vote.duration)
  persist(ctx.oplog, scope, id, 'vote', { node: caller, term: vote.term, until })
  return until - now
}

/** Ignore slow minority responses once enough voters have answered. */
function majorityLease(members: string[], minMs: number, ask: (node: string) => Promise<unknown>, onError: (error: unknown) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    const required = Math.floor(members.length / 2) + 1
    const deadlines: number[] = []
    let received = 0
    let settled = 0
    for (const node of members) {
      const sentAt = nowMs()
      void ask(node).then(lease => {
        received++
        if (typeof lease === 'number' && Number.isFinite(lease)) {
          const until = sentAt + lease - STOP_MARGIN_MS
          if (until >= nowMs() + minMs) deadlines.push(until)
          if (deadlines.length === required) resolve(Math.min(...deadlines))
        }
      }, onError).finally(() => {
        settled++
        if (settled === members.length) {
          if (received < required) reject(new Error('A majority of merge turn voters is unreachable.'))
          else resolve(0)
        }
      })
    }
  })
}

export async function serveMergeTurn(
  ctx: TurnContext, project: TurnProject, caller: string, request: unknown,
  releaseReason?: string, onStandaloneWriteFailure?: (error: unknown) => void,
): Promise<Reply> {
  const { oplog, nodes } = ctx
  const caught = (where: string) => (error: unknown): undefined => {
    ctx.get?.('log')?.error('work.merge_check', where, error, { projectId: project.id, expected: true })
    return undefined
  }
  const self = nodes.self().id
  let members = voters(oplog, project.id)
  const scope = projectScope(project.id)
  let states = elections.get(oplog)
  if (!states) elections.set(oplog, states = new Map())
  let state = states.get(project.id)
  if (!state) states.set(project.id, state = { term: randomUUID(), until: 0 })
  const holderExpiry = () => {
    const queue = (state.queue ?? standaloneQueues.get(oplog)?.get(project.id) ?? oplog.get(scope, ENTITY, project.id, 'queue')?.queue) as Queue | undefined
    return queue?.holder?.expiresAt ?? 0
  }

  if (!members) {
    if (self !== seed(oplog, project.id)) return { electing: true, events: [] }
    const links = nodes.list()
    if (!links.length || releaseReason !== undefined || holderExpiry() > nowMs()) {
      return updateQueue(oplog, project, caller, request, releaseReason, links.length ? undefined : onStandaloneWriteFailure)
    }
    state.pending ??= (async () => {
      const sharing = await Promise.all(links.map(async ({ id }) => {
        const projects = await nodes.call(id, 'projects.overview', [], BY_ITSELF).catch(caught('merge-turn.ts voter overview')) as ProjectOverview[] | undefined
        // A missing cached overview can mean an offline member whose project was never listed here.
        return !Array.isArray(projects) || projects.some(item => item.projectId === project.id) ? id : undefined
      }))
      const peers = sharing.filter(id => id !== undefined).sort()
      if (peers.length) persist(oplog, scope, project.id, 'voters', [self, ...peers])
    })().finally(() => { state.pending = undefined })
    await state.pending
    members = voters(oplog, project.id)
    if (!members) return updateQueue(oplog, project, caller, request, releaseReason)
  }

  if (!members.includes(self)) return { electing: true, events: [] }
  if (releaseReason !== undefined && state.until <= nowMs()) return { events: [] }
  const now = nowMs()
  if (releaseReason === undefined && (state.until <= now
    || (holderExpiry() <= now && state.until < now + turnDuration(project)))) {
    const localVote = oplog.get(scope, ENTITY, 'vote:' + self, 'vote')?.vote as Vote | undefined
    if (localVote && localVote.until > now && localVote.term !== state.term) return { electing: true, events: [] }
    const duration = turnDuration(project) + ELECTION_MARGIN_MS
    const vote = { term: state.term, duration, voters: members, renew: state.until > now }
    state.pending ??= (async () => {
      // Start the clock before sending any votes. Transit can only shorten this authority's term.
      const until = await majorityLease(members, turnDuration(project), async id => id === self
        ? voteMergeTurn(ctx, project, self, vote)
        : nodes.call(id, 'oplog.mergeTurnVote', [project.id, vote], BY_ITSELF), caught('merge-turn.ts request vote'))
      if (until > state.until) {
        if (state.until <= nowMs()) state.queue = undefined
        state.until = until
      }
    })().finally(() => { state.pending = undefined })
    await state.pending
  }
  if (state.until <= nowMs()) return { electing: true, events: [] }
  return updateQueue(oplog, project, caller, request, releaseReason, undefined, state)
}

export function oplogMergeTurnStore(ctx: TurnContext, project: TurnProject, onStorageError: (error: unknown) => void): Store {
  let route: string | undefined
  return async (request, releaseReason) => {
    const self = ctx.nodes.self().id
    const original = seed(ctx.oplog, project.id)
    const members = voters(ctx.oplog, project.id) ?? (original ? [original] : [])
    const localVote = ctx.oplog.get(projectScope(project.id), ENTITY, 'vote:' + self, 'vote')?.vote as Vote | undefined
    const preferred = route ?? (localVote && localVote.until > nowMs() ? localVote.node : undefined)
    const candidates = releaseReason !== undefined ? (route ? [route] : []) : [...new Set([...(preferred ? [preferred] : []), ...members])]
    let failure: unknown
    let electing: Reply | undefined
    for (const node of candidates) {
      try {
        const reply = node === self
          ? await serveMergeTurn(ctx, project, self, request, releaseReason, onStorageError)
          : await ctx.nodes.call(node, 'oplog.mergeTurn', releaseReason === undefined
            ? [project.id, request] : [project.id, request, releaseReason], BY_ITSELF) as Reply
        if (reply.electing) {
          electing = reply
          continue
        }
        route = node
        return reply
      } catch (error) {
        failure = error
      }
    }
    if (releaseReason !== undefined) {
      if (failure) throw failure
      return { events: [] }
    }
    if (electing) return electing
    onStorageError(failure ?? new Error('Project merge electorate has not synced.'))
    throw new Error(MERGE_TURN_LOST)
  }
}

export async function withMergeTurn(
  store: Store, task: Pick<Task, 'id' | 'code'> & Approval,
  stop: AbortSignal, report: (event: TurnEvent) => void, run: (turn: MergeTurn) => Promise<string>,
  onReleaseError: (error: unknown) => void, poll = 2_000,
): Promise<string> {
  const request = { token: randomUUID(), taskId: task.id, taskCode: task.code ?? task.id, approvedAt: mergeApprovalTime(task) }
  const leaseStop = new AbortController()
  const signal = AbortSignal.any([stop, leaseStop.signal])
  const lose = () => leaseStop.abort(new Error(MERGE_TURN_LOST))
  let deadline = Infinity
  let expiry: ReturnType<typeof setTimeout> | undefined
  let notice = ''
  let reason = 'stopped'
  let requested = false
  let waitingUntil = 0
  const guard = () => {
    if (performance.now() >= deadline) lose()
    signal.throwIfAborted()
  }
  try {
    for (;;) {
      stop.throwIfAborted()
      const sentAt = performance.now()
      requested = true
      let reply: Reply
      try {
        reply = await store(request)
      } catch (error) {
        const remaining = waitingUntil - performance.now()
        if (remaining <= 0) throw error
        await delay(Math.min(poll, remaining), undefined, { signal: stop })
        continue
      }
      const { leaseMs, waitingMs, events } = reply
      if (waitingMs !== undefined) waitingUntil = sentAt + waitingMs
      for (const event of events) {
        if (event.event === 'merge.turn_waiting') {
          if (notice === event.notice) continue
          notice = event.notice
        }
        report(event)
      }
      if (leaseMs !== undefined) {
        // Transit and the shutdown margin can only shorten the time this holder runs.
        deadline = sentAt + leaseMs - STOP_MARGIN_MS
        expiry = setTimeout(lose, Math.max(0, deadline - performance.now()))
        break
      }
      await delay(poll, undefined, { signal: stop })
    }
    guard()
    const result = await run({ signal, assertHeld: guard })
    reason = result === 'Already merged' ? 'already merged' : result.startsWith('Merged by') ? 'merged' : result
    return result
  } catch (error) {
    reason = stop.aborted ? 'stopped' : leaseStop.signal.aborted ? 'timed out' : error instanceof Error ? error.message : String(error)
    throw error
  } finally {
    clearTimeout(expiry)
    if (requested) {
      try {
        const { events } = await store(request, reason)
        for (const event of events) report(event)
      } catch (error) {
        onReleaseError(error)
      }
    }
  }
}
