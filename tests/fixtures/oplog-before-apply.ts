import { createHash } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { dbSubject, type Transaction } from '../../src/main/core/db'
import { MAX_BATCH, MAX_REVIEW_VALUE, MAX_VALUE, type ApplyReport, type Op } from '../../src/main/core/oplog'
import { timed } from '../../src/main/core/perf'

const MAX_NAME = 200
const valueLimit = (entity: string, field: string): number =>
  entity === 'review' && (field === 'prompt' || field === 'diff' || field === 'alternate') ? MAX_REVIEW_VALUE : MAX_VALUE
const ROLLBACK_GAP = 'update-rollback-gap'

interface StateRow {
  value: string
  op: string
  lamport: number
  node: string
}

const isName = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_NAME
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function name(value: string, label: string): string {
  if (!isName(value)) throw new Error(`${label} must be 1 to ${MAX_NAME} characters.`)
  return value
}

// Snapshot of the apply path before statement reuse and removal of the value parse.
export class BeforeApply {
  private readonly recordedAt: boolean
  private readonly insertOp: StatementSync
  constructor(
    private readonly database: DatabaseSync,
    /** This node's id. */
    readonly node: string,
    private readonly transaction: Transaction,
  ) {
    const { user_version } = database.prepare('PRAGMA user_version').get() as { user_version: number }
    this.recordedAt = user_version >= 4
    const extraColumn = this.recordedAt ? ', recorded_at' : ''
    const extraValue = this.recordedAt ? ', ?' : ''
    this.insertOp = database.prepare(`INSERT INTO ops (id, scope, node, seq, lamport, entity, entity_id, field, value, base, at${extraColumn})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${extraValue})`)
  }

  private seen(scope: string, node: string): number {
    const row = this.database.prepare('SELECT seq FROM versions WHERE scope = ? AND node = ?').get(scope, node) as { seq: number } | undefined
    return row === undefined ? 0 : Number(row.seq)
  }

  private current(scope: string, entity: string, entityId: string, field: string): StateRow | undefined {
    return this.database.prepare('SELECT value, op, lamport, node FROM state WHERE scope = ? AND entity = ? AND entity_id = ? AND field = ?')
      .get(scope, entity, entityId, field) as StateRow | undefined
  }

  private record(op: Op, value: string): void {
    const at = this.recordedAt ? [new Date().toISOString()] : []
    this.insertOp.run(op.id, op.scope, op.node, op.seq, op.lamport, op.entity, op.entityId, op.field, value, op.base, op.at, ...at)
    this.database.prepare('INSERT INTO versions (scope, node, seq) VALUES (?, ?, ?) ON CONFLICT (scope, node) DO UPDATE SET seq = excluded.seq')
      .run(op.scope, op.node, op.seq)
  }

  private show(op: Op, value: string): void {
    this.database.prepare(`INSERT INTO state (scope, entity, entity_id, field, value, op, lamport, node) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (scope, entity, entity_id, field) DO UPDATE SET value = excluded.value, op = excluded.op, lamport = excluded.lamport, node = excluded.node`)
      .run(op.scope, op.entity, op.entityId, op.field, value, op.id, op.lamport, op.node)
  }

  /** A write that saw the current value settles the field's open conflicts. */
  private settle(op: Op): void {
    this.database.prepare('UPDATE conflicts SET closed_at = ? WHERE scope = ? AND entity = ? AND entity_id = ? AND field = ? AND closed_at IS NULL')
      .run(op.at, op.scope, op.entity, op.entityId, op.field)
  }

  private parse(scope: string, value: unknown): { op: Op; json: string } | undefined {
    if (typeof value !== 'object' || value === null) return undefined
    const raw = value as Record<string, unknown>
    if (!isName(raw['id']) || raw['scope'] !== scope || !isName(raw['node']) || !isCount(raw['seq']) || !isCount(raw['lamport'])) return undefined
    if (!isName(raw['entity']) || !isName(raw['entityId']) || !isName(raw['field']) || typeof raw['at'] !== 'string' || raw['at'].length > 64) return undefined
    if (raw['base'] !== null && !isName(raw['base'])) return undefined
    if (!('value' in raw) || raw['value'] === undefined) return undefined
    const json = JSON.stringify(raw['value']) as string | undefined
    if (json === undefined || json.length > valueLimit(raw['entity'], raw['field'])) return undefined
    return {
      json,
      op: {
        id: raw['id'], scope, node: raw['node'], seq: raw['seq'], lamport: raw['lamport'], entity: raw['entity'],
        entityId: raw['entityId'], field: raw['field'], value: JSON.parse(json) as unknown, base: raw['base'], at: raw['at'],
      },
    }
  }

  /**
   * Take changes made on other nodes. Each lands once, in clock order; a
   * change whose earlier ones from the same node are missing waits.
   * @param scope - the scope the changes belong to.
   * @param incoming - changes as another node's `since` returned them.
   * @returns what happened to them.
   */
  apply(scope: string, incoming: readonly unknown[], touched?: Array<Pick<Op, 'entity' | 'entityId' | 'field' | 'node'>>, recovering?: ReadonlyMap<string, number>): ApplyReport {
    name(scope, 'A scope')
    const report: ApplyReport = { applied: 0, known: 0, waiting: 0, refused: 0, conflicts: 0 }
    const parsed: Array<{ op: Op; json: string }> = []
    for (const value of incoming.slice(0, MAX_BATCH)) {
      const each = this.parse(scope, value)
      if (each === undefined) report.refused += 1
      else parsed.push(each)
    }
    report.refused += Math.max(0, incoming.length - MAX_BATCH)
    parsed.sort((a, b) => a.op.lamport - b.op.lamport || (a.op.node < b.op.node ? -1 : a.op.node > b.op.node ? 1 : a.op.seq - b.op.seq))
    const baseScope = this.database.prepare('SELECT scope FROM ops WHERE id = ?')
    this.transaction(() => {
      for (const { op, json } of parsed) {
        if (this.database.prepare('SELECT 1 FROM ops WHERE id = ?').get(op.id) !== undefined) {
          report.known += 1
          continue
        }
        // Only startup recovery can take back this node's own changes.
        if (op.node === this.node && recovering?.get(op.id) !== op.seq) {
          report.refused += 1
          continue
        }
        const seen = this.seen(scope, op.node)
        // Another change already holds this number: the sender's copy is not the node's own.
        if (op.seq <= seen) {
          report.refused += 1
          continue
        }
        const base = op.base === null ? undefined : baseScope.get(op.base) as { scope: string } | undefined
        if (base !== undefined && base.scope !== scope) {
          report.refused += 1
          continue
        }
        // An earlier change from the same node, or the change this one replaced, has not arrived yet.
        if (op.seq > seen + 1 || (op.base !== null && base === undefined)) {
          report.waiting += 1
          continue
        }
        timed(`db.write.${dbSubject(op.entity, op.field)}`, () => {
          this.record(op, json)
          report.applied += 1
          if (op.entity === ROLLBACK_GAP) return
          touched?.push({ entity: op.entity, entityId: op.entityId, field: op.field, node: op.node })
          const now = this.current(scope, op.entity, op.entityId, op.field)
          if (now === undefined || op.base === now.op) {
            this.show(op, json)
            if (now !== undefined) this.settle(op)
            return
          }
          // Made without seeing the value shown here: keep both, and show the same one every node shows.
          const wins = op.lamport > now.lamport || (op.lamport === now.lamport && op.node > now.node)
          // A matching value or a status timestamp needs no separate conflict decision.
          if (json === now.value || (op.entity === 'task' && op.field === 'statusAt')) {
            if (wins) this.show(op, json)
            return
          }
          const kept = wins ? { op: op.id, value: json } : { op: now.op, value: now.value }
          const other = wins ? { op: now.op, value: now.value } : { op: op.id, value: json }
          const id = createHash('sha256').update([kept.op, other.op].sort().join('\0')).digest('hex').slice(0, 32)
          this.database.prepare(`INSERT OR IGNORE INTO conflicts (id, scope, entity, entity_id, field, kept_op, kept_value, other_op, other_value, at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, scope, op.entity, op.entityId, op.field, kept.op, kept.value, other.op, other.value, new Date().toISOString())
          report.conflicts += 1
          if (wins) this.show(op, json)
        }, { thresholdMs: 100 })
      }
    })
    return report
  }
}
