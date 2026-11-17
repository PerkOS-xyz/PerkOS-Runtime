/**
 * The `db` service: one SQLite database per node, `<dataDir>/perkos.db`,
 * through Node's built-in `node:sqlite` (no native module). It runs in WAL
 * mode and brings its tables up to date with the numbered migrations below,
 * each in its own transaction, tracked by `PRAGMA user_version`.
 */
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type Context, Service } from '@deepseek-ai/cordis'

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
]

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
  readonly database: DatabaseSync
  /** Run writes together; see `transactor`. */
  readonly transaction: Transaction

  constructor(ctx: Context, config: DbConfig) {
    super(ctx, 'db')
    this.dataDir = config.dataDir
    this.database = openDatabase(config.file ?? join(config.dataDir, 'perkos.db'))
    this.transaction = transactor(this.database)
    ctx.effect(() => () => {
      if (this.database.isOpen) this.database.close()
    })
  }
}
