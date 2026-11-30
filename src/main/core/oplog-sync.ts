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
 * one node is sent on to the others in the next sync.
 */
import { BY_ITSELF } from '../../shared/initiator'
import { createHash } from 'node:crypto'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { NodeView, Project } from '../../shared/contract'
import type {} from './nodes'
import { type ApplyReport, type Vector, cleanVector, MAX_BATCH } from './oplog'
import { confirmPulledReach, linkGrants, readsScope, REACH_NEEDS_WINDOW, sharesLog, type LinkReachChange } from '../link-permission'
import { PROJECT, scopeProject } from './board'
import { journalSync } from './sync-journal'
import { field } from './json'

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
  for (const key of Object.keys(total) as Array<keyof ApplyReport>) {
    const count = report[key]
    if (typeof count === 'number' && Number.isFinite(count)) total[key] += count
  }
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

/** Identify new allow-list operations in the batch the log can accept. */
export function sharedReachChange(ctx: Context, scope: string, ops: readonly unknown[]): LinkReachChange | undefined {
  const projectId = scopeProject(scope)
  if (projectId === undefined) return undefined
  const vector = ctx.oplog.vector(scope)
  const changes = ops.slice(0, MAX_BATCH).filter(op => {
    if (field(op, 'entity') !== PROJECT || field(op, 'field') !== 'allow' || field(op, 'entityId') !== projectId || field(op, 'scope') !== scope) return false
    const node = field(op, 'node'), seq = field(op, 'seq')
    return typeof node === 'string' && typeof seq === 'number' && seq > (Object.hasOwn(vector, node) ? vector[node]! : 0)
  })
  if (changes.length === 0) return undefined
  const commandLists = changes.map(op => JSON.stringify(field(op, 'value')) ?? '[]')
  const digest = createHash('sha256').update(JSON.stringify([scope, changes.map(op => JSON.stringify(op)).sort()])).digest('hex')
  return {
    summary: `Change the allowed commands for ${JSON.stringify(ctx.projects.project(projectId)?.name ?? projectId)} through sync?`,
    detail: commandLists.join('\n'),
    syncKey: digest,
  }
}

/** Pull from the receiver's actual vector, including its own missing records during recovery. */
export async function pullOps(
  scope: string,
  call: (method: string, args: unknown[]) => Promise<unknown>,
  vector: () => Vector,
  apply: (ops: readonly unknown[]) => ApplyReport | Promise<ApplyReport>,
  signal?: AbortSignal,
): Promise<ApplyReport> {
  const total = none()
  for (let round = 0; round < MAX_ROUNDS && !signal?.aborted; round++) {
    const ops = await call('oplog.since', [scope, vector(), MAX_BATCH])
    // Finish an in-flight read even after the deadline. Recovery must apply
    // its result before reserving sequence numbers for missing changes.
    if (!Array.isArray(ops)) break
    const taken = await apply(ops)
    add(total, taken)
    if (ops.length < MAX_BATCH || taken.applied === 0) break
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
    const run = before.catch(() => []).then(async () => journalSync(this.ctx.get('log'), 'oplog', nodeId, () => reports.reduce((total, { pulled, pushed }) => ({
      pulled: total.pulled + pulled.applied,
      pushed: total.pushed + pushed.applied,
      merged: 0,
      refused: total.refused + pulled.refused + pushed.refused,
      conflicts: total.conflicts + pulled.conflicts + pushed.conflicts,
    }), { pulled: 0, pushed: 0, merged: 0, refused: 0, conflicts: 0 }), async () => this.syncNode(nodeId, reports, only)))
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
      await this.syncScope(nodeId, report)
    }
    return reports
  }

  private async syncScope(nodeId: string, report: OplogSyncReport): Promise<void> {
    const { scope } = report
    const call = async (method: string, args: unknown[]): Promise<unknown> => this.ctx.nodes.call(nodeId, method, args, BY_ITSELF)
    // Take first: what arrives here and the other node lacks goes back in the same sync.
    await pullOps(scope, (method, args) => {
      // The vector in a pull request also describes this computer's log.
      const grant = linkGrants.get(this.ctx.root)?.(nodeId)
      return grant !== undefined && !sharesLog(grant, scope) ? Promise.resolve([]) : call(method, args)
    }, () => this.ctx.oplog.vector(scope), async ops => {
      const changes = sharedOps(ops)
      const reach = sharedReachChange(this.ctx, scope, changes)
      if (reach !== undefined) {
        const confirm = confirmPulledReach.get(this.ctx.root)
        if (confirm === undefined) throw new Error(REACH_NEEDS_WINDOW)
        await confirm(nodeId, scope, reach)
      }
      const taken = this.ctx.oplog.apply(scope, changes)
      add(report.pulled, taken)
      return taken
    })
    const canPush = () => {
      const grant = linkGrants.get(this.ctx.root)?.(nodeId)
      return this.ctx.nodes.sharingFrom?.(nodeId)?.syncWrites !== false && (grant === undefined || sharesLog(grant, scope))
    }
    if (!canPush()) return
    let vector = cleanVector(await call('oplog.vector', [scope]))
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const ops = this.ctx.oplog.since(scope, vector, MAX_BATCH)
      if (ops.length === 0 || !canPush()) break
      const answer = await call('oplog.apply', [scope, ops]) as { report?: unknown; vector?: unknown } | undefined
      add(report.pushed, answer?.report)
      const next = cleanVector(answer?.vector)
      const moved = Object.entries(next).some(([node, seq]) => seq > (vector[node] ?? 0))
      vector = next
      if (ops.length < MAX_BATCH || !moved) break
    }
  }
}
