/**
 * The `db` service: one SQLite database per node, `<dataDir>/perkos.db`,
 * through Node's built-in `node:sqlite` (no native module). It runs in WAL
 * mode and brings its tables up to date with the numbered migrations below,
 * each in its own transaction, tracked by `PRAGMA user_version`.
 */
import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type Context, Service } from '@deepseek-ai/cordis'
import { MINUTE_MS, timed } from './perf'

declare module '@deepseek-ai/cordis' {
  interface Context {
    db: Db
  }
}

export interface DbConfig {
  dataDir: string
  /** A database file, or `:memory:`; `<dataDir>/perkos.db` when absent. */
  file?: string
}

/** One step of the schema. Steps run once, in order, and are never edited after release. */
export interface Migration {
  version: number
  sql: string
}

/** The schema, step by step. */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      -- Every change to shared data, as it was written on the node that made it.
      CREATE TABLE ops (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        node TEXT NOT NULL,
        seq INTEGER NOT NULL,
        lamport INTEGER NOT NULL,
        entity TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        field TEXT NOT NULL,
        value TEXT NOT NULL,
        base TEXT,
        at TEXT NOT NULL,
        UNIQUE (scope, node, seq)
      );
      CREATE INDEX ops_order ON ops (scope, lamport, node);
      CREATE INDEX ops_lamport ON ops (lamport);
      -- The current value of each field, and the change it came from.
      CREATE TABLE state (
        scope TEXT NOT NULL,
        entity TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        field TEXT NOT NULL,
        value TEXT NOT NULL,
        op TEXT NOT NULL,
        lamport INTEGER NOT NULL,
        node TEXT NOT NULL,
        PRIMARY KEY (scope, entity, entity_id, field)
      );
      -- The last change seen from each node, per scope.
      CREATE TABLE versions (
        scope TEXT NOT NULL,
        node TEXT NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (scope, node)
      );
      -- Two changes to one field made without seeing each other: both values are kept.
      CREATE TABLE conflicts (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        entity TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        field TEXT NOT NULL,
        kept_op TEXT NOT NULL,
        kept_value TEXT NOT NULL,
        other_op TEXT NOT NULL,
        other_value TEXT NOT NULL,
        at TEXT NOT NULL,
        closed_at TEXT
      );
      CREATE INDEX conflicts_open ON conflicts (scope, entity, entity_id, field) WHERE closed_at IS NULL;
    `,
  },
  {
    version: 2,
    sql: `
      -- Finding a task by its id alone, without its project.
      CREATE INDEX state_entity ON state (entity, entity_id);
    `,
  },
  {
    version: 3,
    sql: `
      -- Reading what one node wrote to one entity without walking all of that node's changes.
      CREATE INDEX ops_entity ON ops (scope, entity, entity_id, node, seq);
    `,
  },
  {
    version: 4,
    sql: `
      ALTER TABLE ops ADD COLUMN recorded_at TEXT;
      CREATE INDEX ops_recorded_at ON ops (COALESCE(recorded_at, at), entity, field);
    `,
  },
  {
    version: 5,
    sql: `
      CREATE TABLE listeners (
        project_id TEXT NOT NULL,
        id TEXT NOT NULL,
        owner_node TEXT NOT NULL,
        draft TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, id)
      );
      CREATE TABLE listener_runs (
        project_id TEXT NOT NULL,
        listener_id TEXT NOT NULL,
        id TEXT NOT NULL,
        delivery_key TEXT,
        received_at INTEGER NOT NULL,
        fields TEXT,
        status TEXT NOT NULL,
        task_id TEXT,
        PRIMARY KEY (project_id, listener_id, id),
        UNIQUE (project_id, listener_id, delivery_key),
        FOREIGN KEY (project_id, listener_id) REFERENCES listeners (project_id, id) ON DELETE CASCADE
      );
      CREATE INDEX listener_runs_received ON listener_runs (received_at);
      CREATE INDEX listener_runs_log ON listener_runs (project_id, listener_id, received_at);
      CREATE INDEX listener_runs_queued ON listener_runs (project_id, listener_id, received_at)
        WHERE status = 'queued';
    `,
  },
  {
    version: 6,
    sql: `
      CREATE TABLE op_acknowledgements (
        scope TEXT NOT NULL,
        peer TEXT NOT NULL,
        vector TEXT NOT NULL,
        PRIMARY KEY (scope, peer)
      ) WITHOUT ROWID;
      -- NULL value means the payload lives in state or was superseded.
      CREATE TABLE op_compacted (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        node TEXT NOT NULL,
        seq INTEGER NOT NULL,
        lamport INTEGER NOT NULL,
        entity TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        field TEXT NOT NULL,
        value TEXT,
        base TEXT,
        at TEXT NOT NULL,
        signature TEXT,
        unsigned INTEGER,
        UNIQUE (scope, node, seq)
      );
      CREATE INDEX op_compacted_lamport ON op_compacted (lamport);
      CREATE INDEX op_compacted_order ON op_compacted (scope, lamport, node);
      CREATE INDEX op_compacted_entity ON op_compacted (scope, entity, entity_id, node, seq);
      CREATE INDEX conflicts_kept_op ON conflicts (kept_op);
      CREATE INDEX conflicts_other_op ON conflicts (other_op);
      CREATE VIEW op_history AS
        SELECT id, scope, node, seq, lamport, entity, entity_id, field, value, base, at FROM ops
        UNION ALL
        SELECT o.id, o.scope, o.node, o.seq, o.lamport, o.entity, o.entity_id, o.field,
               COALESCE(o.value, s.value), o.base, o.at
          FROM op_compacted o LEFT JOIN state s ON s.scope = o.scope AND s.entity = o.entity
            AND s.entity_id = o.entity_id AND s.field = o.field AND s.op = o.id;
    `,
  },
  {
    version: 7,
    sql: `
      CREATE TABLE support_reporters (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        revoked_at INTEGER
      );
      CREATE TABLE support_reports (
        id TEXT PRIMARY KEY,
        reporter_id TEXT NOT NULL,
        reporter_name TEXT NOT NULL,
        channel TEXT NOT NULL,
        request_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        draft TEXT NOT NULL,
        project_id TEXT,
        UNIQUE (reporter_id, request_id)
      );
      CREATE INDEX support_reports_recent ON support_reports (created_at DESC, id DESC);
    `,
  },
  {
    version: 8,
    sql: `
      CREATE TABLE desk_first_task_requests (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        project_id TEXT,
        task_id TEXT,
        agent_ids TEXT
      );
    `,
  },
  {
    version: 9,
    sql: `
      ALTER TABLE desk_first_task_requests ADD COLUMN org_id TEXT;
      ALTER TABLE desk_first_task_requests ADD COLUMN desk_id TEXT;
      ALTER TABLE desk_first_task_requests ADD COLUMN desk_version INTEGER;
      ALTER TABLE desk_first_task_requests ADD COLUMN activated_at INTEGER;
      ALTER TABLE desk_first_task_requests ADD COLUMN repeated_at INTEGER;
      CREATE INDEX desk_first_task_project ON desk_first_task_requests(project_id);
    `,
  },
  {
    version: 10,
    sql: `
      CREATE TABLE folder_delivery_approvals (
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        caller TEXT NOT NULL,
        revision_hash TEXT NOT NULL,
        outcome_hash TEXT NOT NULL,
        PRIMARY KEY (project_id, task_id)
      );
    `,
  },
  {
    version: 11,
    sql: `
      CREATE TABLE task_worker_hand_ins (
        id TEXT NOT NULL PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        owner_node TEXT NOT NULL,
        owner_counter INTEGER NOT NULL,
        device_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        folder_hash TEXT NOT NULL,
        summary_hash TEXT NOT NULL,
        recorded INTEGER NOT NULL CHECK (recorded IN (0, 1)),
        UNIQUE (project_id, task_id)
      );
    `,
  },
  {
    version: 12,
    sql: `
      CREATE TABLE review_again_receipts (
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        owner_node TEXT NOT NULL,
        owner_counter INTEGER NOT NULL,
        revision_hash TEXT NOT NULL,
        caller TEXT NOT NULL,
        requested_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, task_id, owner_node, owner_counter, revision_hash)
      );
    `,
  },
  {
    version: 13,
    sql: `
      CREATE TABLE pending_review_again (
        org_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        owner_node TEXT NOT NULL,
        owner_counter INTEGER NOT NULL,
        revision_hash TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        delivery TEXT,
        PRIMARY KEY (org_id, project_id, task_id)
      );
    `,
  },
  {
    version: 14,
    sql: `
      CREATE TABLE local_build_stops (
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        caller TEXT NOT NULL,
        revision_hash TEXT NOT NULL,
        PRIMARY KEY (project_id, task_id)
      );
    `,
  },
  {
    version: 15,
    sql: `
      ALTER TABLE local_build_stops RENAME TO local_build_stops_v14;
      CREATE TABLE local_build_stops (
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        caller TEXT NOT NULL,
        revision_hash TEXT NOT NULL,
        PRIMARY KEY (project_id, task_id, revision_hash)
      );
      INSERT INTO local_build_stops (project_id, task_id, caller, revision_hash)
        SELECT project_id, task_id, caller, revision_hash FROM local_build_stops_v14;
      DROP TABLE local_build_stops_v14;
    `,
  },
  {
    version: 16,
    sql: `
      CREATE TABLE pending_build_stop (
        org_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        revision TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        PRIMARY KEY (org_id, project_id, task_id)
      );
    `,
  },
]

const subjects = new Set([
  'node', 'task', 'project', 'review', 'merge-request', 'cycle', 'plan', 'lead',
  'coordination', 'rethink', 'chat-note', 'control', 'health', 'computer-watch', 'update-rollback-gap',
])

/** Keep journal labels independent of arbitrary entity and field names from peers. */
export function dbSubject(entity: string, field: string): string {
  if (entity === 'node' && field === 'agents') return 'node/agents'
  return subjects.has(entity) ? entity : 'other'
}

/**
 * Open a database and bring it up to date.
 * @param file - the database file, or `:memory:`.
 * @param migrations - the schema steps, in order.
 * @returns the open database.
 */
export function openDatabase(file: string, migrations: readonly Migration[] = MIGRATIONS): DatabaseSync {
  const memory = file === ':memory:'
  if (!memory) mkdirSync(dirname(file), { recursive: true })
  const fresh = !memory && !existsSync(file)
  const database = new DatabaseSync(file)
  if (fresh) chmodSync(file, 0o600)
  // A new file can give pages back to the disk in steps; an existing one switches on its first compaction.
  if (fresh) database.exec('PRAGMA auto_vacuum = INCREMENTAL')
  // Keep temporary data, including the knowledge search index, in memory.
  database.exec('PRAGMA temp_store = MEMORY')
  database.exec('PRAGMA journal_mode = WAL')
  database.exec('PRAGMA synchronous = NORMAL')
  database.exec('PRAGMA foreign_keys = ON')
  database.exec('PRAGMA busy_timeout = 5000')
  const current = Number((database.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
  const latest = migrations.reduce((max, step) => Math.max(max, step.version), 0)
  if (current > latest) {
    database.close()
    throw new Error(`The database was made by a newer PerkOS Runtime (schema ${current}, this one knows ${latest}).`)
  }
  for (const step of [...migrations].sort((a, b) => a.version - b.version)) {
    if (step.version <= current) continue
    database.exec('BEGIN IMMEDIATE')
    try {
      database.exec(step.sql)
      database.exec(`PRAGMA user_version = ${step.version}`)
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      database.close()
      throw error
    }
  }
  return database
}

/** Runs writes together: all of them land, or none do. */
export type Transaction = <T>(run: () => T) => T

/**
 * The transactions of one database. Use one per database: a call inside
 * another transaction joins it through a savepoint.
 * @param database - an open database.
 * @returns the function that runs writes together.
 */
export function transactor(database: DatabaseSync): Transaction {
  let depth = 0
  return <T>(run: () => T): T => {
    const name = `perkos_${depth}`
    database.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`)
    depth += 1
    try {
      const result = run()
      depth -= 1
      database.exec(depth === 0 ? 'COMMIT' : `RELEASE ${name}`)
      return result
    } catch (error) {
      depth -= 1
      database.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`)
      throw error
    }
  }
}

export class Db extends Service {
  readonly dataDir: string
  private readonly file: string
  readonly database: DatabaseSync
  /** Run writes together; see `transactor`. */
  readonly transaction: Transaction

  constructor(ctx: Context, config: DbConfig) {
    super(ctx, 'db')
    this.dataDir = config.dataDir
    this.file = config.file ?? join(config.dataDir, 'perkos.db')
    this.database = openDatabase(this.file)
    const transact = transactor(this.database)
    this.transaction = run => timed('db.write', () => transact(run), { thresholdMs: 100 })
    ctx.effect(() => () => {
      if (this.database.isOpen) this.database.close()
    })
  }

  /** Flush a fence that must survive power loss before the caller sends externally. */
  withFullSync<T>(write: () => T): T {
    const mode = Number((this.database.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous)
    if (mode >= 2) return write()
    this.database.exec('PRAGMA synchronous = FULL')
    try { return write() }
    finally { this.database.exec('PRAGMA synchronous = ' + mode) }
  }

  loadMetrics(now: number) {
    const size = (file: string): number => this.file === ':memory:' ? 0 : (statSync(file, { throwIfNoEntry: false })?.size ?? 0)
    const total = this.database.prepare('SELECT COUNT(*) AS count FROM ops').get() as { count: number }
    // Use local receipt time when available and the original timestamp for pre-migration rows.
    // The index serves the range and the grouping columns without loading op values.
    const rows = this.database.prepare(`
      SELECT entity, field, COUNT(*) AS count FROM ops
      WHERE COALESCE(recorded_at, at) > ? AND COALESCE(recorded_at, at) <= ?
      GROUP BY entity, field
    `).all(new Date(now - 60 * MINUTE_MS).toISOString(), new Date(now).toISOString()) as Array<{ entity: string; field: string; count: number }>
    const opsWrittenLastHour: Record<string, number> = {}
    for (const { entity, field, count } of rows) {
      const subject = dbSubject(entity, field)
      opsWrittenLastHour[subject] = (opsWrittenLastHour[subject] ?? 0) + count
    }
    return { bytes: size(this.file), walBytes: size(this.file + '-wal'), opsRows: total.count, opsWrittenLastHour }
  }
}
