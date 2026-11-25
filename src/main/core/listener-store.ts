import { createHash, randomUUID } from 'node:crypto'
import type { Listener, ListenerCloudBinding, ListenerCloudEnvelope, ListenerDraft, ListenerEvent, ListenerOutcome, ListenerRun, ListenerSource } from '../../shared/contract'
import { compileListenerRule, listenerWakeNoteId, normalizeListenerEvent } from '../../shared/listeners'
import type { Db } from './db'
import type { GitHubListenerSource } from './listener-github'

export const LISTENER_LIMITS = {
  pendingPerListener: 32,
  ledgerRows: 10_000,
  pendingMs: 15 * 60_000,
  retentionMs: 7 * 24 * 60 * 60_000,
} as const

type MailState = { revision: string; cursor: string }
type StoredDraft = Pick<Listener, 'name' | 'rule' | 'action' | 'source'> & { mail?: MailState }
type BoundSource = GitHubListenerSource | Extract<ListenerSource, { kind: 'email' }>

type ListenerRow = { id: string; project_id: string; owner_node: string; draft: string; enabled: number; created_at: number }
type RunRow = {
  id: string
  project_id: string
  listener_id: string
  received_at: number
  status: ListenerOutcome['status']
  task_id: string | null
}
type Completion = { status: 'no-match' | 'destination-unavailable' | 'dispatch-failed' | 'wake-reserved' } |
  Extract<ListenerOutcome, { status: 'handed-off' }>

function readListener(row: ListenerRow): Listener {
  const { name, rule, action, source } = JSON.parse(row.draft) as StoredDraft
  return {
    name, rule, action, source, id: row.id, projectId: row.project_id, ownerNode: row.owner_node,
    enabled: row.enabled === 1, createdAt: row.created_at,
  }
}

function readRun(row: RunRow): ListenerRun {
  const outcome: ListenerOutcome = row.status === 'handed-off'
    ? { status: row.status, taskId: row.task_id! }
    : row.status === 'sparky-woke' ? { status: row.status, noteId: listenerWakeNoteId(row.id) }
      : { status: row.status }
  return { id: row.id, projectId: row.project_id, listenerId: row.listener_id, receivedAt: row.received_at, outcome }
}

export class ListenerStore {
  constructor(
    private readonly db: Pick<Db, 'database' | 'transaction'>,
    private readonly ownerNode: string,
    private readonly now: () => number = Date.now,
  ) {}

  get(projectId: string, id: string): Listener | undefined {
    const row = this.db.database.prepare('SELECT * FROM listeners WHERE project_id = ? AND id = ?')
      .get(projectId, id) as ListenerRow | undefined
    if (row) return readListener(row)
  }

  list(projectId: string): Listener[] {
    const rows = this.db.database.prepare('SELECT * FROM listeners WHERE project_id = ? ORDER BY created_at, id')
      .all(projectId) as ListenerRow[]
    return rows.map(readListener)
  }

  save(projectId: string, draft: ListenerDraft, bound?: BoundSource): Listener {
    const { id, name, rule, action } = draft
    const source = draft.source?.kind === 'local-webhook' ? { kind: 'local-webhook' } as const : bound
    if (typeof name !== 'string' || !name.trim() || name.length > 120 ||
      (!source || source.kind !== draft.source.kind) || (action?.kind !== 'board-task' && action?.kind !== 'wake-sparky') ||
      (action.kind === 'board-task' && (typeof action.agentId !== 'string' || !action.agentId.trim() || action.agentId.length > 256)) ||
      typeof action.prompt !== 'string' || !action.prompt.trim() || action.prompt.length > 16_384) {
      throw new Error('Enter a name, a local webhook, and valid action instructions.')
    }
    compileListenerRule(source.kind, rule)
    const config = {
      name: name.trim(), rule, source,
      action: action.kind === 'board-task'
        ? { kind: action.kind, agentId: action.agentId, prompt: action.prompt }
        : { kind: action.kind, prompt: action.prompt },
    }
    return this.db.transaction(() => {
      const github = bound?.kind === 'github' ? bound : undefined
      const listenerId = id ?? github?.binding.listenerId ?? randomUUID()
      if (github && (github.binding.projectId !== projectId || github.binding.nodeId !== this.ownerNode ||
        github.binding.listenerId !== listenerId)) throw new Error('Invalid GitHub listener binding.')
      if (id === undefined) {
        this.db.database.prepare('INSERT INTO listeners (project_id, id, owner_node, draft, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(projectId, listenerId, this.ownerNode, JSON.stringify(config), this.now())
      } else {
        const mail = source.kind === 'email' ? this.mailState(projectId, id) : undefined
        const result = this.db.database.prepare('UPDATE listeners SET draft = ? WHERE project_id = ? AND id = ?')
          .run(JSON.stringify({ ...config, mail }), projectId, id)
        if (!result.changes) throw new Error('Listener not found.')
      }
      return this.get(projectId, listenerId)!
    })
  }

  setEnabled(projectId: string, id: string, enabled: boolean, cursor?: string): boolean {
    return this.db.transaction(() => {
      const listener = this.get(projectId, id)
      if (!listener) return false
      if (listener.source.kind === 'github' && listener.enabled !== enabled) {
        const { binding } = listener.source
        binding.revision = randomUUID()
        this.save(projectId, { ...listener, source: listener.source }, listener.source)
      }
      if (listener.source.kind === 'email' && listener.enabled !== enabled) {
        if (enabled) {
          if (cursor === undefined) throw new Error('An inbox checkpoint is required.')
          const state: MailState = { cursor, revision: randomUUID() }
          this.db.database.prepare("UPDATE listeners SET draft = json_set(draft, '$.mail', json(?)) WHERE project_id = ? AND id = ?")
            .run(JSON.stringify(state), projectId, id)
        } else {
          this.db.database.prepare("UPDATE listeners SET draft = json_remove(draft, '$.mail') WHERE project_id = ? AND id = ?")
            .run(projectId, id)
        }
      }
      const changed = this.db.database.prepare('UPDATE listeners SET enabled = ? WHERE project_id = ? AND id = ?')
        .run(enabled ? 1 : 0, projectId, id)
      if (changed.changes && !enabled) {
        this.db.database.prepare(
          "UPDATE listener_runs SET status = 'paused', fields = NULL WHERE project_id = ? AND listener_id = ? AND status = 'queued'",
        ).run(projectId, id)
        this.db.database.prepare(
          "UPDATE listener_runs SET fields = NULL WHERE project_id = ? AND listener_id = ? AND status = 'cloud-received'",
        ).run(projectId, id)
      }
      return Boolean(changed.changes)
    })
  }

  remove(projectId: string, id: string): boolean {
    return Boolean(this.db.database.prepare('DELETE FROM listeners WHERE project_id = ? AND id = ?')
      .run(projectId, id).changes)
  }

  removeProject(projectId: string): void {
    this.db.database.prepare('DELETE FROM listeners WHERE project_id = ?').run(projectId)
  }

  /** Expire queued data sooner than the deduplication record. */
  prune(at = this.now()): void {
    this.db.transaction(() => {
      this.db.database.prepare('DELETE FROM listener_runs WHERE received_at <= ?')
        .run(at - LISTENER_LIMITS.retentionMs)
      this.db.database.prepare(
        "UPDATE listener_runs SET status = 'expired', fields = NULL WHERE status = 'queued' AND (received_at <= ? OR json_extract(fields, '$.expiresAt') <= ?)",
      ).run(at - LISTENER_LIMITS.pendingMs, at)
      this.db.database.prepare(
        "UPDATE listener_runs SET fields = NULL WHERE status = 'cloud-received' AND json_extract(fields, '$.expiresAt') <= ?",
      ).run(at)
    })
  }

  private hasLedgerCapacity(): boolean {
    const { count } = this.db.database.prepare('SELECT count(*) AS count FROM listener_runs').get() as { count: number }
    return count < LISTENER_LIMITS.ledgerRows
  }

  /** Commit the receipt before the adapter acknowledges the event. */
  acceptCloud(binding: ListenerCloudBinding, event: ListenerCloudEnvelope, verified?: ListenerEvent): 'accepted' | 'duplicate' | 'refused' | 'full' {
    const { database } = this.db
    const { projectId, listenerId, nodeId, accountId } = binding
    const deliveryKey = createHash('sha256').update(JSON.stringify(verified ? ['github', event.github?.deliveryId] : [accountId, nodeId, event.eventId])).digest('hex')
    return this.durableReceipt(() => {
      const listener = this.get(projectId, listenerId)
      const at = this.now()
      if (nodeId !== this.ownerNode || listener?.ownerNode !== nodeId || !listener.enabled || event.expiresAt <= at) {
        return 'refused'
      }
      if (listener.source.kind === 'github') {
        const expected = listener.source.binding
        if (verified?.source !== 'github' || !event.github ||
          expected.revision !== binding.revision || expected.accountId !== accountId ||
          expected.ingressId !== binding.ingressId) return 'refused'
      } else if (listener.source.kind !== 'local-webhook' || verified) return 'refused'
      this.prune(at)
      const existing = database.prepare(
        'SELECT 1 FROM listener_runs WHERE project_id = ? AND listener_id = ? AND delivery_key = ?',
      ).get(projectId, listenerId, deliveryKey)
      if (existing) return 'duplicate'
      if (!this.hasLedgerCapacity()) return 'full'
      if (verified && this.pendingCount(projectId, listenerId) >= LISTENER_LIMITS.pendingPerListener) return 'full'
      const receipt = verified ? { ...verified.fields, expiresAt: event.expiresAt }
        : { fields: normalizeListenerEvent('local-webhook', event.fields).fields, expiresAt: event.expiresAt }
      database.prepare(
        'INSERT INTO listener_runs (project_id, listener_id, id, delivery_key, received_at, fields, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(projectId, listenerId, randomUUID(), deliveryKey, at, JSON.stringify(receipt), verified ? 'queued' : 'cloud-received')
      return 'accepted'
    })
  }

  mailState(projectId: string, id: string): MailState | undefined {
    const row = this.db.database.prepare(
      "SELECT json_extract(draft, '$.mail') AS mail FROM listeners WHERE project_id = ? AND id = ? AND owner_node = ? AND enabled = 1",
    ).get(projectId, id, this.ownerNode) as { mail: string | null } | undefined
    if (row?.mail) return JSON.parse(row.mail) as MailState
  }

  acceptMail(projectId: string, id: string, expected: MailState, cursor: string,
    deliveries: { id: string; event: ListenerEvent }[]): void {
    const { database } = this.db
    this.durableReceipt(() => {
      const state = this.mailState(projectId, id)
      if (state?.revision !== expected.revision || state.cursor !== expected.cursor) return
      const listener = this.get(projectId, id)
      if (listener?.source.kind !== 'email') return
      const { providerId, accountId, inboxId } = listener.source.inbox
      const at = this.now()
      this.prune(at)
      const duplicate = database.prepare('SELECT 1 FROM listener_runs WHERE project_id = ? AND listener_id = ? AND delivery_key = ?')
      const insert = database.prepare(
        "INSERT INTO listener_runs (project_id, listener_id, id, delivery_key, received_at, fields, status) VALUES (?, ?, ?, ?, ?, ?, 'queued')",
      )
      let pending = this.pendingCount(projectId, id)
      for (const delivery of deliveries) {
        const key = createHash('sha256').update(JSON.stringify([providerId, accountId, inboxId, delivery.id])).digest('hex')
        if (duplicate.get(projectId, id, key)) continue
        if (pending >= LISTENER_LIMITS.pendingPerListener || !this.hasLedgerCapacity()) throw new Error('Listener ledger is full.')
        insert.run(projectId, id, randomUUID(), key, at, JSON.stringify(delivery.event.fields))
        pending++
      }
      database.prepare("UPDATE listeners SET draft = json_set(draft, '$.mail.cursor', ?) WHERE project_id = ? AND id = ?")
        .run(cursor, projectId, id)
    })
  }

  private durableReceipt<T>(handle: () => T): T {
    const { database } = this.db
    if (database.isTransaction) throw new Error('Listener receipts require a top-level transaction.')
    const { synchronous } = database.prepare('PRAGMA synchronous').get() as { synchronous: number }
    // Sync the receipt and checkpoint before the next read or acknowledgement.
    if (synchronous < 2) database.exec('PRAGMA synchronous = FULL')
    try {
      return this.db.transaction(handle)
    } finally {
      if (synchronous < 2) database.exec(synchronous === 0 ? 'PRAGMA synchronous = OFF' : 'PRAGMA synchronous = NORMAL')
    }
  }

  private pendingCount(projectId: string, id: string): number {
    const { count } = this.db.database.prepare(
      "SELECT count(*) AS count FROM listener_runs WHERE project_id = ? AND listener_id = ? AND status = 'queued'",
    ).get(projectId, id) as { count: number }
    return count
  }

  activeListeners(source: 'github' | 'email'): Listener[] {
    return (this.db.database.prepare(
      "SELECT * FROM listeners WHERE owner_node = ? AND enabled = 1 AND json_extract(draft, '$.source.kind') = ?",
    ).all(this.ownerNode, source) as ListenerRow[]).map(readListener)
  }

  accept(projectId: string, id: string, deliveryId: string, payload: unknown):
    'queued' | 'duplicate' | 'paused' | 'full' | 'missing' {
    if (typeof deliveryId !== 'string' || !deliveryId.trim() || deliveryId.length > 256) {
      throw new Error('A delivery ID of up to 256 characters is required.')
    }
    const key = createHash('sha256').update(JSON.stringify(deliveryId)).digest('hex')
    return this.db.transaction(() => {
      const listener = this.get(projectId, id)
      if (listener?.source.kind !== 'local-webhook') return 'missing'
      const at = this.now()
      this.prune(at)
      const existing = this.db.database.prepare(
        'SELECT 1 FROM listener_runs WHERE project_id = ? AND listener_id = ? AND delivery_key = ?',
      ).get(projectId, id, key)
      if (existing) return 'duplicate'
      if (!this.hasLedgerCapacity()) return 'full'
      if (this.pendingCount(projectId, id) >= LISTENER_LIMITS.pendingPerListener) return 'full'
      const status = listener.enabled ? 'queued' : 'paused'
      const fields = listener.enabled ? JSON.stringify(normalizeListenerEvent(listener.source.kind, payload).fields) : null
      this.db.database.prepare(
        'INSERT INTO listener_runs (project_id, listener_id, id, delivery_key, received_at, fields, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(projectId, id, randomUUID(), key, at, fields, status)
      return status
    })
  }

  nextPending(projectId: string, id: string): { run: ListenerRun; event: ListenerEvent; deliveryKey: string } | undefined {
    const listener = this.get(projectId, id)
    if (!listener?.enabled) return
    const at = this.now()
    const row = this.db.database.prepare(
      `SELECT * FROM listener_runs WHERE project_id = ? AND listener_id = ? AND status = 'queued'
        AND received_at > ? AND COALESCE(json_extract(fields, '$.expiresAt') > ?, 1)
        ORDER BY received_at, rowid LIMIT 1`,
    ).get(projectId, id, at - LISTENER_LIMITS.pendingMs, at) as (RunRow & { fields: string; delivery_key: string }) | undefined
    if (row) return { run: readRun(row), deliveryKey: row.delivery_key, event: normalizeListenerEvent(listener.source.kind, JSON.parse(row.fields)) }
  }

  pendingListeners(): Listener[] {
    const rows = this.db.database.prepare(
      `SELECT listeners.* FROM listeners WHERE owner_node = ? AND enabled = 1 AND EXISTS (
        SELECT 1 FROM listener_runs WHERE project_id = listeners.project_id AND listener_id = listeners.id AND status = 'queued'
      )`,
    ).all(this.ownerNode) as ListenerRow[]
    return rows.map(readListener)
  }

  complete(projectId: string, id: string, runId: string, outcome: Completion): boolean {
    const { status } = outcome
    let taskId: string | null = null
    if (status === 'handed-off') {
      if (typeof outcome.taskId !== 'string' ||
        !/^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[a-f0-9]{64})$/i.test(outcome.taskId)) {
        throw new Error('Expected a generated task ID.')
      }
      taskId = outcome.taskId
    } else if (status !== 'no-match' && status !== 'destination-unavailable' && status !== 'dispatch-failed' && status !== 'wake-reserved') {
      throw new Error('Unsupported listener outcome.')
    }
    const at = this.now()
    return Boolean(this.db.database.prepare(
      `UPDATE listener_runs SET status = ?, task_id = ?, fields = NULL
        WHERE project_id = ? AND listener_id = ? AND id = ? AND status = 'queued'
        AND received_at > ? AND COALESCE(json_extract(fields, '$.expiresAt') > ?, 1)`,
    ).run(status, taskId, projectId, id, runId, at - LISTENER_LIMITS.pendingMs, at).changes)
  }

  interruptReservedWakes(): void {
    this.db.database.prepare(
      `UPDATE listener_runs SET status = 'wake-interrupted' WHERE status = 'wake-reserved' AND EXISTS (
        SELECT 1 FROM listeners WHERE project_id = listener_runs.project_id AND id = listener_runs.listener_id AND owner_node = ?
      )`,
    ).run(this.ownerNode)
  }

  finishWake(projectId: string, id: string, runId: string, succeeded: boolean): void {
    this.db.database.prepare(
      "UPDATE listener_runs SET status = ? WHERE project_id = ? AND listener_id = ? AND id = ? AND status = 'wake-reserved'",
    ).run(succeeded ? 'sparky-woke' : 'dispatch-failed', projectId, id, runId)
  }

  recordTest(projectId: string, id: string, matched: boolean): ListenerRun | undefined {
    return this.db.transaction(() => {
      if (!this.get(projectId, id)) return
      const receivedAt = this.now()
      if (!this.hasLedgerCapacity()) throw new Error('Listener ledger is full.')
      const outcome: ListenerOutcome = { status: matched ? 'test-match' : 'test-no-match' }
      const run = { id: randomUUID(), projectId, listenerId: id, receivedAt, outcome }
      this.db.database.prepare(
        'INSERT INTO listener_runs (project_id, listener_id, id, received_at, status) VALUES (?, ?, ?, ?, ?)',
      ).run(projectId, id, run.id, receivedAt, outcome.status)
      return run
    })
  }

  log(projectId: string, id: string): ListenerRun[] {
    const at = this.now()
    const rows = this.db.database.prepare(
      `SELECT id, project_id, listener_id, received_at, task_id,
        CASE WHEN status = 'queued' AND (received_at <= ? OR json_extract(fields, '$.expiresAt') <= ?) THEN 'expired' ELSE status END AS status
      FROM listener_runs WHERE project_id = ? AND listener_id = ? AND received_at > ?
      ORDER BY received_at DESC, rowid DESC LIMIT 100`,
    ).all(at - LISTENER_LIMITS.pendingMs, at, projectId, id, at - LISTENER_LIMITS.retentionMs) as RunRow[]
    return rows.map(readRun)
  }
}
