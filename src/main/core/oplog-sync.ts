/**
 * The `oplogSync` service: the shared log of each scope stays the same on
 * every node that shares it. Over each link it holds, this node syncs the
 * global scope and every project both nodes have (one project id, adopted on
 * each): first it takes what the other node has and this one has not, then it
 * sends what the other lacks. A change sent twice lands once, so a sync that
 * stops halfway starts over safely.
 *
 * It runs when a link opens, when either node takes on or drops a project, and
 * every few minutes for every shared scope, and for one scope when it changes
 * here or on the other node. What arrives from
 * one node is sent on to the others in the next sync with the author's proof intact.
 */
import { BY_ITSELF } from '../../shared/initiator'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { NodeView, Project } from '../../shared/contract'
import { ownComputerLink } from './nodes'
import { type ApplyReport, type MarkerSource, type OplogBatch, type Vector, CHECKPOINT_SYNC, cleanVector, LENDER_CATCH_UP, MAX_BATCH, OPLOG_REFUSAL_REASONS, OplogCatchUpError } from './oplog'
import { allowsOplogPush, fullShare, linkGrants, readsScope, sharesLog } from '../link-permission'
import { projectScope, scopeProject } from './board'
import { journalSync } from './sync-journal'

declare module '@deepseek-ai/cordis' {
  interface Context {
    oplogSync: OplogSync
  }
}

/** How often every online link syncs, besides the changes that start one at once. */
const EVERY_MS = 5 * 60_000
/** How long a burst of changes settles before a sync starts. */
const SETTLE_MS = 800
/** Most batches each way in one sync of one scope. */
const MAX_ROUNDS = 50

/** What a sync of one scope with one node did. */
export interface OplogSyncReport {
  scope: string
  pulled: ApplyReport
  pushed: ApplyReport
}

const none = (): ApplyReport => ({ applied: 0, known: 0, waiting: 0, refused: 0, conflicts: 0 })

function add(total: ApplyReport, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const report = value as Partial<Record<keyof ApplyReport, unknown>>
  for (const key of ['applied', 'known', 'waiting', 'refused', 'conflicts'] as const) {
    const count = report[key]
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) total[key] += count
  }
  let remaining = report.refused
  if (typeof remaining !== 'number' || !Number.isSafeInteger(remaining) || remaining <= 0) return
  const counts = total.refusedBy ??= {}
  if (typeof report.refusedBy === 'object' && report.refusedBy !== null) {
    const reasons = report.refusedBy as Record<string, unknown>
    for (const reason of OPLOG_REFUSAL_REASONS) {
      const count = reasons[reason]
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0 || count > remaining) continue
      counts[reason] = (counts[reason] ?? 0) + count
      remaining -= count
    }
  }
  // Earlier peers send a refusal total without the reasons.
  if (remaining > 0) counts.unreported = (counts.unreported ?? 0) + remaining
}

/** The scopes this node keeps a shared log for. */
export function isSharedScope(scope: string, projects: { project(id: string): Project | undefined; isLocalOnly?(id: string): boolean }): boolean {
  if (scope === 'global') return true
  const id = scopeProject(scope)
  return id !== undefined && !projects.isLocalOnly?.(id) && projects.project(id) !== undefined
}

export function sharedOps(ops: readonly unknown[]): readonly unknown[] {
  if (ops.some(op => {
    const change = op as { entity?: unknown; field?: unknown; value?: unknown } | null | undefined
    return change?.entity === 'project' && change.field === 'boardColumnsEnabled' && change.value === true
  })) throw new Error('Custom board workflows cannot be activated through shared data.')
  return ops
}

/** The entries of a checkpoint batch, or undefined for anything else. */
export function checkpointOps(value: unknown): readonly unknown[] | undefined {
  const entries = (value as { checkpoint?: unknown } | null | undefined)?.checkpoint
  return Array.isArray(entries) ? entries : undefined
}

/** A link that does not share the whole log of this project, as opposed to a call that failed. */
class LinkDoesNotShare extends Error {
  constructor() { super('The link does not share this project.') }
}

/**
 * Markers for any author are taken from this person's own computers and from the computer that lent this
 * one the project (saved when the project was adopted); any other link vouches only for its own.
 */
export function markersFrom(ctx: Context, nodeId: string, scope: string): MarkerSource {
  const grant = linkGrants.get(ctx.root)?.(nodeId)
  if ((grant !== undefined && ownComputerLink(grant) && ctx.nodes.sharingFrom?.(nodeId)?.syncWrites !== false)
    || ctx.nodes.takesOplogCheckpointsFrom?.(nodeId) === true) return 'own'
  return lentBy(ctx, nodeId, scope) ? 'lender' : 'author'
}

function savedLender(ctx: Context, nodeId: string, scope: string): boolean {
  const project = scopeProject(scope)
  return project !== undefined && ctx.get('projects')?.lender?.(project) === nodeId
}

/**
 * Whether `nodeId` is the saved lender of the project of `scope` and still has a full grant here. Only a
 * computer with a full grant can lend a project, so a saved lender with no grant had its access removed.
 */
export function lentBy(ctx: Context, nodeId: string, scope: string): boolean {
  const grant = linkGrants.get(ctx.root)?.(nodeId)
  return grant !== undefined && fullShare(grant) && savedLender(ctx, nodeId, scope)
}

/** Whether this computer takes raw log changes of `scope` from `nodeId`, as it would if that computer pushed them. */
export function allowsOplogPull(ctx: Context, nodeId: string, scope: string): boolean {
  const projects = ctx.get('projects')
  if (projects !== undefined && !isSharedScope(scope, projects)) return false
  const grant = linkGrants.get(ctx.root)?.(nodeId)
  // A full grant covers the project's lender (see lentBy).
  if (grant !== undefined) return allowsOplogPush(ctx, grant, scope)
  // A one-way link has no incoming grant: only the person's own computers send changes over one.
  return ctx.nodes.takesOplogCheckpointsFrom?.(nodeId) === true
}

/** The catch-up problem to tell the person when a link sent markers this computer may not take from it. */
export function untrustedMarkers(report: Pick<ApplyReport, 'refusedBy'>): OplogCatchUpError | undefined {
  return (report.refusedBy?.untrustedMarker ?? 0) > 0 ? new OplogCatchUpError(LENDER_CATCH_UP) : undefined
}

export function coversVector(here: Vector, target: Vector): boolean {
  return Object.entries(target).every(([node, seq]) => (here[node] ?? 0) >= seq)
}

/**
 * Pull from the receiver's actual vector, including its own missing records during recovery. Every pull
 * offers the checkpoint protocol: a computer that compacted its log answers with a checkpoint batch, and
 * a previous version ignores the offer and answers with a plain list.
 * @param apply - takes one authorized batch, with the marker source set for checkpoint batches.
 */
export async function pullOps(
  ctx: Context,
  nodeId: string,
  scope: string,
  call: (method: string, args: unknown[]) => Promise<unknown>,
  apply: (ops: readonly unknown[], markers?: MarkerSource) => ApplyReport,
  { signal, total = none() }: { signal?: AbortSignal; total?: ApplyReport } = {},
): Promise<ApplyReport> {
  for (let round = 0; round < MAX_ROUNDS && !signal?.aborted; round++) {
    // Not asked at all, so nothing is downloaded or refused: this computer's own setting decides it.
    if (!allowsOplogPull(ctx, nodeId, scope)) break
    const before = ctx.oplog.vector(scope)
    const batch = await call('oplog.since', [scope, before, MAX_BATCH, CHECKPOINT_SYNC])
    // Finish an in-flight read even after the deadline. Recovery must apply
    // its result before reserving sequence numbers for missing changes.
    const ops = Array.isArray(batch) ? batch : checkpointOps(batch)
    if (ops === undefined) break
    // The local grant may have changed while the read was in flight.
    if (!allowsOplogPull(ctx, nodeId, scope)) {
      add(total, { refused: ops.length, refusedBy: { notShared: ops.length } })
      break
    }
    const markers = Array.isArray(batch) ? undefined : markersFrom(ctx, nodeId, scope)
    add(total, apply(sharedOps(ops), markers))
    if (ops.length < MAX_BATCH || !Object.entries(ctx.oplog.vector(scope)).some(([node, seq]) => seq > (before[node] ?? 0))) break
  }
  return total
}

export class OplogSync extends Service {
  static readonly inject = ['oplog', 'nodes', 'projects']

  private readonly running = new Map<string, Promise<OplogSyncReport[]>>()
  private readonly timers = new Map<string, NodeJS.Timeout>()
  /** Per node, the scopes waiting for a sync; `all` for every shared scope. */
  private readonly pending = new Map<string, Set<string> | 'all'>()
  private online = new Set<string>()

  constructor(ctx: Context) {
    super(ctx, 'oplogSync')
    ctx.on('nodes/changed', nodes => this.watch(nodes))
    ctx.on('nodes/event', (nodeId, event) => {
      if (event.type === 'oplog') this.schedule(nodeId, SETTLE_MS, event.scope)
      // A project taken on there, or dropped, changes which scopes both share.
      else if (event.type === 'projects') this.schedule(nodeId, SETTLE_MS)
    })
    ctx.on('nodes/reset', (nodeId, sharingChanged) => {
      if (sharingChanged && this.online.has(nodeId)) this.schedule(nodeId, SETTLE_MS)
    })
    ctx.on('oplog/changed', scope => {
      for (const nodeId of this.online) this.schedule(nodeId, SETTLE_MS, scope)
    })
    ctx.on('projects/changed', () => {
      for (const nodeId of this.online) this.schedule(nodeId, SETTLE_MS)
    })
    ctx.effect(() => {
      const timer = setInterval(() => {
        for (const nodeId of this.online) this.schedule(nodeId, 0)
      }, EVERY_MS)
      timer.unref()
      return () => {
        clearInterval(timer)
        for (const waiting of this.timers.values()) clearTimeout(waiting)
        this.timers.clear()
      }
    })
    this.watch(ctx.nodes.list())
  }

  /** A link that just opened syncs at once. */
  private watch(nodes: NodeView[]): void {
    const now = new Set(nodes.filter(node => node.state === 'online').map(node => node.id))
    for (const nodeId of now) if (!this.online.has(nodeId)) this.schedule(nodeId, 0)
    this.online = now
  }

  private schedule(nodeId: string, delay: number, scope?: string): void {
    const before = this.pending.get(nodeId)
    if (scope === undefined || before === 'all') this.pending.set(nodeId, 'all')
    else this.pending.set(nodeId, new Set([...(before ?? []), scope]))
    const waiting = this.timers.get(nodeId)
    if (waiting !== undefined) clearTimeout(waiting)
    const timer = setTimeout(() => {
      this.timers.delete(nodeId)
      const scopes = this.pending.get(nodeId)
      this.pending.delete(nodeId)
      // Silent: the sync journals its own failure.
      void this.sync(nodeId, scopes === 'all' || scopes === undefined ? undefined : [...scopes]).catch(() => undefined)
    }, delay)
    timer.unref()
    this.timers.set(nodeId, timer)
  }

  /**
   * Read a project through a live link before the scheduler uses local ownership again.
   * @returns the link that caught the project up; `false` when every online link refuses because it
   * does not share this project's log; `undefined` when no link confirmed the refresh (a failed or slow call).
   */
  async refreshProject(projectId: string): Promise<string | false | undefined> {
    const scope = projectScope(projectId)
    if (!isSharedScope(scope, this.ctx.projects)) return
    const online = this.ctx.nodes.list().filter(node => node.state === 'online')
    return Promise.any(online.map(async ({ id }) => {
      const call = async (method: string, args: unknown[]) => {
        const share = this.ctx.nodes.sharingFrom(id)
        if (!readsScope(share, scope) || (share !== undefined && share.agents !== 'all')
          || !allowsOplogPull(this.ctx, id, scope)) {
          throw new LinkDoesNotShare()
        }
        return this.ctx.nodes.call(id, method, args, BY_ITSELF)
      }
      const target = cleanVector(await call('oplog.vector', [scope]))
      if (Object.keys(target).length === 0) throw new Error('The link has no record of this project.')
      // A peer that compacted its log answers with checkpoints, which cover its compacted ranges.
      const taken = await this.ctx.oplog.syncPass(scope, id, () => pullOps(this.ctx, id, scope, async (method, args) => {
        const batch = await call(method, args)
        if (!Array.isArray(batch) && checkpointOps(batch) === undefined) throw new Error('The link did not return a project log.')
        return batch
      }, (ops, markers) => this.ctx.oplog.apply(scope, ops, id, markers)))
      if (taken.refusedBy?.notShared || !allowsOplogPull(this.ctx, id, scope)) throw new LinkDoesNotShare()
      if (!coversVector(this.ctx.oplog.vector(scope), target) || !this.ctx.nodes.onlineIds().includes(id)) {
        throw untrustedMarkers(taken) ?? new Error('The project log did not catch up over this link.')
      }
      return id
    }))
      // Silent: if no link confirms the refresh, the scheduler keeps starts held and retries;
      // when every online link refuses to share this project, it stops waiting for one.
      .catch((error: unknown) => error instanceof AggregateError && error.errors.length > 0
        && error.errors.every(each => each instanceof LinkDoesNotShare) ? false : undefined)
  }

  /**
   * Sync the shared log with one linked node.
   * @param nodeId - a linked node, online.
   * @param only - these scopes, when they are shared; every shared scope when absent.
   * @returns what happened in each scope.
   */
  async sync(nodeId: string, only?: string[]): Promise<OplogSyncReport[]> {
    // One sync per node at a time; a sync asked for during one runs right after it, so it sees every change.
    const before = this.running.get(nodeId) ?? Promise.resolve([])
    // Silent: the earlier sync says its own error; this one only waits for it to end.
    const reports: OplogSyncReport[] = []
    const run = before.catch(() => []).then(async () => journalSync(this.ctx.get('log'), 'oplog', nodeId, () => {
      const total = none()
      let pulled = 0, pushed = 0
      for (const report of reports) {
        pulled += report.pulled.applied
        pushed += report.pushed.applied
        add(total, report.pulled)
        add(total, report.pushed)
      }
      const { known, refused, refusedBy, conflicts } = total
      return { pulled, pushed, merged: 0, known, refused, ...(refusedBy === undefined ? {} : { refusedBy }), conflicts }
    }, async () => this.syncNode(nodeId, reports, only)))
    this.running.set(nodeId, run)
    // Silent: this handler only clears the running entry. The pass journals the failure and the caller receives it.
    void run.catch(() => undefined).finally(() => {
      if (this.running.get(nodeId) === run) this.running.delete(nodeId)
    })
    return run
  }

  private async syncNode(nodeId: string, reports: OplogSyncReport[], only?: string[]): Promise<OplogSyncReport[]> {
    const theirs = await this.ctx.nodes.call(nodeId, 'projects.list', [], BY_ITSELF) as Project[]
    const shared = new Set((Array.isArray(theirs) ? theirs : []).map(project => project.id))
    const share = this.ctx.nodes.sharingFrom?.(nodeId)
    const grant = linkGrants.get(this.ctx.root)?.(nodeId)
    const scopes = ['global', ...this.ctx.projects.list().filter(project => shared.has(project.id) && !this.ctx.projects.isLocalOnly?.(project.id)).map(project => `project:${project.id}`)]
    for (const scope of scopes) {
      if (!readsScope(share, scope) || (share !== undefined && share.agents !== 'all')) continue
      if (only !== undefined && !only.includes(scope)) continue
      if (grant !== undefined && !sharesLog(grant, scope)) continue
      const report = { scope, pulled: none(), pushed: none() }
      reports.push(report)
      await this.ctx.oplog.syncPass(scope, nodeId, () => this.syncScope(nodeId, report))
    }
    return reports
  }

  private async syncScope(nodeId: string, report: OplogSyncReport): Promise<void> {
    const { scope } = report
    const call = async (method: string, args: unknown[]): Promise<unknown> => this.ctx.nodes.call(nodeId, method, args, BY_ITSELF)
    // Take first: what arrives here and the other node lacks goes back in the same sync.
    const pull = () => pullOps(this.ctx, nodeId, scope, (method, args) => {
      // The vector in a pull request also describes this computer's log.
      const grant = linkGrants.get(this.ctx.root)?.(nodeId)
      return grant !== undefined && !sharesLog(grant, scope) ? Promise.resolve([]) : call(method, args)
    }, (ops, markers) => this.ctx.oplog.apply(scope, ops, nodeId, markers), { total: report.pulled })
    await pull()
    // Expected: the person catches up by adopting the project again from its lender, or through an own computer.
    const untrusted = untrustedMarkers(report.pulled)
    if (untrusted !== undefined) this.ctx.get('log')?.error('sync.oplog', 'oplog-sync.ts pull', untrusted, { expected: true })
    const canPush = () => {
      const grant = linkGrants.get(this.ctx.root)?.(nodeId)
      return this.ctx.nodes.sharingFrom?.(nodeId)?.syncWrites !== false && (grant === undefined || sharesLog(grant, scope))
    }
    if (!canPush()) return
    // A previous version ignores the protocol and the vector sent with it, and answers with a plain vector.
    const remote = await call('oplog.vector', [scope, CHECKPOINT_SYNC, this.ctx.oplog.vector(scope)])
    const version = remote as { protocol?: unknown; vector?: unknown } | null | undefined
    const canCheckpoint = version?.protocol === CHECKPOINT_SYNC
    let vector = cleanVector(canCheckpoint ? version?.vector : remote)
    if (canCheckpoint) this.ctx.oplog.acknowledge(scope, nodeId, vector)
    for (let round = 0; round < MAX_ROUNDS; round++) {
      let batch: OplogBatch
      try {
        batch = canCheckpoint ? this.ctx.oplog.syncBatch(scope, vector, MAX_BATCH, true) : this.ctx.oplog.sinceForPush(scope, vector)
      } catch (error) {
        if (!(error instanceof OplogCatchUpError)) throw error
        // Never a batch with holes: that computer gets the same answer when it reads from this one.
        this.ctx.get('log')?.error('sync.oplog', 'oplog-sync.ts push', error, { expected: true })
        return
      }
      const count = Array.isArray(batch) ? batch.length : batch.checkpoint.length
      if (count === 0 || !canPush()) break
      const answer = await call('oplog.apply', [scope, batch]) as { report?: Partial<ApplyReport>; vector?: unknown } | undefined
      add(report.pushed, answer?.report)
      // Ownership can change between the pull and push. Fetch the claim so the
      // former owner hears about the loss as part of this sync.
      if (answer?.report?.staleTaskWrites === true) await pull()
      const next = cleanVector(answer?.vector)
      if (canCheckpoint && answer?.vector !== undefined) this.ctx.oplog.acknowledge(scope, nodeId, next)
      const moved = Object.entries(next).some(([node, seq]) => seq > (vector[node] ?? 0))
      vector = next
      if (count < MAX_BATCH || !moved) break
    }
  }
}
