/**
 * The `oplog` service: shared data kept as a log of changes, so every node
 * that shares a scope (`global`, or `project:<id>`) ends up with the same
 * values without a server.
 *
 * A change sets one field of one entity. It carries the node that made it,
 * that node's sequence number in the scope, a Lamport clock, and `base`: the
 * change it replaced on that node. Nodes exchange what the other has not
 * seen (`since` and `apply`, by the last sequence number seen from each node),
 * so a change sent twice lands once, and changes arrive in clock order.
 *
 * Two changes to the same field made without seeing each other are a
 * conflict: both values are kept in `conflicts`, and every node shows the same
 * one (the later clock, then the larger node id), so nodes agree while the
 * person decides. A later write that saw the current value settles it.
 */
import { LEGACY_PROOF_MAX_CHARS } from './crypto-policy'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, statfsSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { ManualBaseMoveApproval, TaskConflict } from '../../shared/contract'
import { EXPIRED_TASK_LEASE_RULE, nextOwnerCounter, staleTaskWrite, TASK_LEASE, taskLeaseExpired } from '../../shared/routing'
import { PERSON_APPROVED } from '../../shared/review-exits'
import { dbSubject, type Transaction } from './db'
import { savedNodeLinks, verifiesOplogProof, type NodeKey } from './node-key'
import type {} from './nodes'
import { timed } from './perf'
import { systemTempRoot } from './run-temp'
import type { BoardChange } from './board-queue'
import { fullShare, linkGrants, type SharedReachChange } from '../link-permission'

declare module '@deepseek-ai/cordis' {
  interface Context {
    oplog: Oplog
  }
  interface Events {
    /** Shared data changed locally or on a linked node. An omitted field list means the scope was forgotten. */
    'oplog/changed'(scope: string, touched?: readonly ChangedField[]): void
    'oplog/reachHeld'(): void
  }
}

/** One change to one field. */
export interface Op {
  id: string
  scope: string
  node: string
  /** This change's number among the node's changes in the scope, from 1. */
  seq: number
  lamport: number
  entity: string
  entityId: string
  field: string
  /** Any JSON value; `null` clears the field. */
  value: unknown
  /** The change this one replaced where it was made; `null` for a field's first value. */
  base: string | null
  at: string
  /** Local notification for a task ownership change. */
  previousOwner?: string
  /** The author's proof. Absent on a change from a version that did not sign. */
  signature?: string
}

export type ChangedField = Pick<Op, 'entity' | 'entityId' | 'field' | 'node'> & {
  previousOwner?: string
  /** The change that landed, for a change that arrived from another computer. */
  opId?: string
}
export type RollbackOp = Pick<Op, 'id' | 'scope' | 'seq' | 'lamport' | 'at'>
/** A change kept out of the state because its author may not write that field. */
export type RefusedChange = Pick<Op, 'entity' | 'entityId' | 'field' | 'node'>
const refusedChange = ({ entity, entityId, field, node }: OpMetadata): RefusedChange => ({ entity, entityId, field, node })
interface RefusedTotal { entity: string; field: string; author: string; count: number; entityIds: string[] }
/** Most entity ids one journal line of refused changes names. */
const REFUSED_IDS = 10
interface ChangedTimes {
  entity: string
  field?: string
  dates: Map<string, string>
}

type AuthoredFields = 'all' | 'summary' | 'evidence'

/** The last sequence number seen from each node. */
export type Vector = Record<string, number>

const ROLLBACK_GAP = 'update-rollback-gap'
const RETENTION_MS = 30 * 24 * 60 * 60_000
/** Most changes moved out of the live log in one transaction. */
const COMPACT_CHUNK = 5_000
/** Most free pages returned to the disk in one step after a sweep. */
const VACUUM_PAGES = 2_048
/** Largest file rewritten in one go to switch it to incremental vacuum; a larger one keeps reusing its free pages. */
const VACUUM_LIMIT_BYTES = 512 * 1024 * 1024
/** Least room left on the database's disk after a full rewrite: this much, or 5% of the disk if that is more. */
const VACUUM_MARGIN_BYTES = 256 * 1024 * 1024
const VACUUM_MARGIN_SHARE = 0.05

/** Free and total bytes of the disk a folder is on. */
export interface DiskSpace { freeBytes: number; totalBytes: number }

/** The disk a folder is on, or undefined when it cannot be read. Linux counts blocks in `frsize` units. */
function diskSpace(folder: string): DiskSpace | undefined {
  try {
    const volume = statfsSync(folder)
    const block = volume.frsize || volume.bsize
    return { freeBytes: volume.bavail * block, totalBytes: volume.blocks * block }
  } catch {
    // Silent: unknown free space skips the rewrite, which is what the caller is told.
    return undefined
  }
}

/** Bytes the database file and its write-ahead log take on disk; a missing log counts as empty. */
function fileBytes(file: string): number {
  return [file, `${file}-wal`].reduce((sum, path) => {
    try {
      return sum + statSync(path).size
    } catch {
      // Silent: the log is absent after a clean close.
      return sum
    }
  }, 0)
}

/**
 * The folder SQLite writes a rewrite's temporary copy to with `temp_store = FILE`: on Unix the first usable of
 * SQLITE_TMPDIR, TMPDIR, /var/tmp, /usr/tmp, /tmp and the current folder. It can be another disk, or memory.
 */
export function sqliteTempFolder(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (process.platform === 'win32') return systemTempRoot()
  for (const folder of [env.SQLITE_TMPDIR, env.TMPDIR, '/var/tmp', '/usr/tmp', '/tmp', '.']) {
    if (!folder) continue
    try {
      if (!statSync(folder).isDirectory()) continue
      accessSync(folder, constants.W_OK | constants.X_OK)
      return resolve(folder)
    } catch {
      // Silent: SQLite also passes over a folder it cannot use.
      continue
    }
  }
  return undefined
}
export const CHECKPOINT_SYNC = 'checkpoint-v1'

/**
 * Who may vouch for value-less markers in a checkpoint batch: `own` for this person's own computers and
 * `lender` for the computer that lent this computer the project, saved here when it was adopted, both of
 * which may send markers for any author; `author` for any other link, which may only send its own.
 */
export type MarkerSource = 'own' | 'lender' | 'author'

/** A reader without the checkpoint protocol would get a batch with holes in the sequence. */
export class OplogCatchUpError extends Error {
  constructor(message = 'Older shared changes were folded into the current state on this computer. Update PerkOS Runtime or relink to catch up.') {
    super(message)
    this.name = 'OplogCatchUpError'
  }
}

/** Said when a link that is neither this person's own computer nor the project's lender sent markers for other authors. */
export const LENDER_CATCH_UP = 'Older shared changes of this project were folded into the current state on the linked computer. '
  + 'Adopt the project again from the computer that lent it, or sync with one of your own computers, to catch up.'


const pause = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

export const OPLOG_REFUSAL_REASONS = [
  'malformed', 'unsigned', 'badSignature', 'ownChange', 'sequenceUsed', 'baseScope', 'staleTaskWrite', 'staleClaim', 'batchLimit',
  'untrustedMarker', 'notShared', 'unauthorizedField', 'pendingReviewRequest',
] as const
type RefusalReason = typeof OPLOG_REFUSAL_REASONS[number]
type RefusalCounts = Partial<Record<RefusalReason | 'unreported', number>>

/** What `apply` did with the changes it got. */
export interface ApplyReport {
  applied: number
  /** Already here. */
  known: number
  /** A prerequisite change is missing, or the affected window has a change to decide. */
  waiting: number
  /** Unauthorized, malformed, unauthenticated, claiming to come from this node, or out of date. */
  refused: number
  refusedBy?: RefusalCounts
  conflicts: number
  staleTaskWrites?: true
}

export interface ConflictView {
  id: string
  scope: string
  entity: string
  entityId: string
  field: string
  /** The value every node shows now. */
  kept: { op: string; value: unknown }
  /** The value it was chosen over. */
  other: { op: string; value: unknown }
  at: string
}

/** Longest scope, entity, id or field name. */
const MAX_NAME = 200
/** Largest value of one change, as JSON. */
export const MAX_VALUE = 64 * 1024
/** Review evidence can fill a CLI model's reading window; other fields stay small. */
export const MAX_REVIEW_VALUE = 2 * 1024 * 1024
const valueLimit = (entity: string, field: string): number =>
  entity === 'review' && (field === 'prompt' || field === 'diff' || field === 'alternate') ? MAX_REVIEW_VALUE : MAX_VALUE
/** Most changes in one `since` or `apply`. */
export const MAX_BATCH = 1000

interface OpRow {
  id: string
  scope: string
  node: string
  seq: number
  lamport: number
  entity: string
  entity_id: string
  field: string
  value: string
  base: string | null
  at: string
  signature?: string | null
}

type OpMetadata = Omit<Op, 'value'>
type EvidenceBoundary = Pick<OpMetadata, 'scope' | 'node' | 'seq' | 'lamport'>
/** RemoteAccess owns the local switch and checks that the author's link is still eligible. */
export const sharedReachDelegation = new WeakMap<Context, (nodeId: string) => boolean>()

/** Only changes that would widen reach or replace instructions need the affected window. */
function sharedReachChange(op: Op, readCurrent: () => unknown): SharedReachChange | undefined {
  const { entity, entityId, field, scope, value } = op
  const subject = `${entity} ${JSON.stringify(entityId)}`
  if (entity === 'project' && scope === `project:${entityId}` && field === 'allow' && Array.isArray(value)) {
    const current = readCurrent()
    const before = new Set(Array.isArray(current) ? current : [])
    const commands = [...new Set(value.filter((command): command is string => typeof command === 'string' && !before.has(command)))]
    if (commands.length > 0) return { summary: 'Allow these commands for the project’s agents?', detail: commands.join('\n'), commands }
  }
  if (entity === 'project' || entity === 'chat' || entity === 'agent' || entity === 'bot') {
    if (field === 'access' && value === 'full' && readCurrent() !== value) {
      return { summary: `Give ${subject} Full access?` }
    }
    if (field === 'folder' && typeof value === 'string' && value.trim() !== '' && readCurrent() !== value) {
      return { summary: `Change the working folder of ${subject}?`, detail: value }
    }
    if ((entity === 'agent' || entity === 'bot') && field === 'instructions' && typeof value === 'string'
      && value !== (readCurrent() ?? '')) {
      return { summary: `Change instructions for ${subject}?`, detail: value || 'Clear the instructions.' }
    }
  }
}

type ReachReceipt = Pick<Op, 'id' | 'scope' | 'node' | 'entity' | 'entityId' | 'field'> & {
  peer: string
  change: SharedReachChange
}
interface ReachCheck {
  peer: string
  delegated: (author: string) => boolean
  held: ReachReceipt[]
  accepted: ReachReceipt[]
}
interface ReachRow extends OpRow {
  peer: string
  change: string
}
type CompactedRow = Omit<OpRow, 'value'> & { value: string | null }
type MarkerRow = Omit<OpRow, 'value' | 'signature'> & { current: number | null }
type CompactedOp = OpMetadata & { compacted: true }
export type OplogBatch = Op[] | { checkpoint: Array<Op | CompactedOp> }

interface OpIdentity {
  localKey(): NodeKey | undefined
  links(): ReturnType<typeof savedNodeLinks>
  ownComputer?(id: string): boolean
  projectAuthority?(id: string, projectId: string): boolean
}

/** Bind the proof to every field using a fixed tuple and the same JSON written to SQLite. */
function opDigest(op: OpMetadata, json: string): string {
  return createHash('sha256').update(JSON.stringify([
    op.id, op.scope, op.node, op.seq, op.lamport, op.entity, op.entityId, op.field, op.base, op.at,
  ])).update(json).digest('base64url')
}

interface StateRow {
  value: string
  op: string
  lamport: number
  node: string
}

interface ConflictRow {
  id: string
  scope: string
  entity: string
  entity_id: string
  field: string
  kept_op: string
  kept_value: string
  other_op: string
  other_value: string
  at: string
}

const isName = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_NAME
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const sequence = (vector: Vector, node: string): number => Object.hasOwn(vector, node) ? vector[node]! : 0

function name(value: string, label: string): string {
  if (!isName(value)) throw new Error(`${label} must be 1 to ${MAX_NAME} characters.`)
  return value
}

function fromRow(row: OpRow): Op {
  return {
    id: row.id, scope: row.scope, node: row.node, seq: Number(row.seq), lamport: Number(row.lamport),
    entity: row.entity, entityId: row.entity_id, field: row.field, value: JSON.parse(row.value) as unknown, base: row.base, at: row.at,
    ...(row.signature == null ? {} : { signature: row.signature }),
  }
}

// Use the entity index on each table. SQLite does not push this correlated filter into the op_history view.
const retainedLeaseReference = (table: 'ops' | 'op_compacted') => `
    SELECT 1 FROM ${table} claim WHERE claim.scope = o.scope AND claim.entity = o.entity
      AND claim.entity_id = o.entity_id AND claim.field = 'ownership'
      AND (json_extract(claim.value, '$.repairLease') = o.id OR json_extract(claim.value, '$.reclaimLease') = o.id)`

/** Values needed independently of the current state, including ownership replay. */
const retainedValue = (accepted: (alias: string) => string) => `(
  (o.entity = 'task' AND o.field <> '${TASK_LEASE}')
  OR (o.entity = 'project' AND o.field IN ('routingOrder', 'router', 'merger'))
  OR (o.entity = 'review' AND o.field IN ('taskId', 'nodeId'))
  OR (o.entity = 'lead' AND o.field IN ('holder', 'until'))
  OR (o.entity = 'takeover-computer' AND o.field = 'joinedAt')
  OR (o.entity = 'task' AND o.field = '${TASK_LEASE}' AND EXISTS (
    ${retainedLeaseReference('ops')} UNION ALL ${retainedLeaseReference('op_compacted')}
  ))
  OR NOT (${accepted('o')})
  OR ((o.entity = 'review' OR (o.entity = 'node' AND o.node = o.entity_id))
    AND NOT EXISTS (
      SELECT 1 FROM ops newer WHERE newer.scope = o.scope AND newer.entity = o.entity
        AND newer.entity_id = o.entity_id AND newer.node = o.node AND newer.seq > o.seq AND newer.field = o.field
        AND ${accepted('newer')}
    )
    AND NOT EXISTS (
      SELECT 1 FROM op_compacted newer LEFT JOIN state s ON s.scope = newer.scope AND s.entity = newer.entity
        AND s.entity_id = newer.entity_id AND s.field = newer.field AND s.op = newer.id
      WHERE newer.scope = o.scope AND newer.entity = o.entity AND newer.entity_id = o.entity_id
        AND newer.node = o.node AND newer.seq > o.seq AND newer.field = o.field
        AND (newer.value IS NOT NULL OR s.op IS NOT NULL)
        AND ${accepted('newer')}
    ))
  OR EXISTS (SELECT 1 FROM conflicts WHERE kept_op = o.id)
  OR EXISTS (SELECT 1 FROM conflicts WHERE other_op = o.id)
)`

const currentValue = `EXISTS (SELECT 1 FROM state s WHERE s.scope = o.scope AND s.entity = o.entity
  AND s.entity_id = o.entity_id AND s.field = o.field AND s.op = o.id)`

/** The vector a caller sent, without anything that is not a node and a count. */
export function cleanVector(value: unknown): Vector {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([node, seq]) => isName(node) && (seq === 0 || isCount(seq))))
}

export const TASK_OWNERSHIP = 'ownership'

type ProjectWriteOrigin = 'window' | 'project-default' | 'takeover'
const WINDOW_SETTINGS = new Set([
  'allow', 'checkMinutes', 'mergeAfterApproval', 'mergeMaxDiff', 'mergeMaxLines', 'mergeSensitivePaths',
  'merger', 'mergingOrder', 'review', 'router', 'routingOrder',
])
const INITIAL_SETTINGS = new Set([
  'checkMinutes', 'mergeAfterApproval', 'mergeMaxDiff', 'mergeMaxLines', 'mergeSensitivePaths',
  'mergingOrder', 'review', 'routingOrder',
])

function personApprovalField(entity: string, field: string, json: string): boolean {
  return (entity === 'task' && ((field === 'approvalBy' && json === '"person"')
    || (field === 'reviewNotice' && json === JSON.stringify(PERSON_APPROVED))))
    || (entity === 'merge-request' && ((field === 'sensitiveApprovals' && json !== '[]' && json !== 'null')
      || (field === 'resumeManualMerge' && json === 'true') || field === 'submission' || field === 'turnApproval' || field === 'baseMoveApproval'))
}

/**
 * Writers of protected fields in a project's shared log. The task's copies of the verdict (`reviewApproval`,
 * `approvedHead`, `reviewedBy`, `reviewedOn`, `reviewedAt`, `mergeApproval`, `dispatchState`) are not listed:
 * the merger computer clears them when the merged work no longer matches the review, and the router clears
 * `reviewApproval`, `approvedHead` and `dispatchState` when it moves a task.
 */
const FIELD_WRITERS = {
  taskOwner: new Set([
    'attempt', 'blockedProof', 'branch', 'changeSummary', 'cloudRunIntent', 'commandAttempt', 'diffBase', 'diffStart', 'editedAt',
    'editedFiles', 'error', 'linkedInference', 'mergeChecks', 'observedRuntime', 'ownerMergeSubmission', 'pr', 'proof', 'pushRepo', 'repairReviewOwners',
    'result', 'supportDeliveries', 'folderDeliveries', 'folderCriterionEvidence', 'reviewCriterionEvidence', 'reviewComments', 'worktree', TASK_LEASE,
  ]),
  reviewOwner: new Set(['taskId', 'nodeId', 'parts', 'expiredAt']),
  reviewer: new Set([
    'state', 'note', 'reasons', 'look', 'decision', 'scopeReason', 'startedAt', 'starts', 'finishedAt',
    'observedRuntime', 'firstLineMs', 'read', 'openRulesReceipt',
  ]),
}

const isReviewRequestField = (op: OpMetadata): boolean => op.scope.startsWith('project:') && op.entity === 'review'
  && (op.field === 'taskId' || op.field === 'nodeId')
const REVIEW_PROTECTED_FIELDS = [...FIELD_WRITERS.reviewOwner, ...FIELD_WRITERS.reviewer].map(field => `'${field}'`).join(', ')
type FieldWriter = 'allowed' | 'refused' | 'pending'

/** Assignment also clears these values when moving a build to a different computer or agent. */
const ASSIGNMENT_RESETS = new Set(['attempt', 'diffBase', 'diffStart', 'error', 'pr', 'worktree', TASK_LEASE])
/** Most fields one task write looks back over for its assignment. */
const ONE_WRITE = 128

interface TaskEpoch {
  counter: number
  cutoff?: Vector
  retiredBy?: Pick<OpRow, 'lamport' | 'node' | 'seq'>
  ownerNode: string | null
  seen: Vector
  op?: Pick<OpRow, 'base' | 'lamport' | 'node' | 'seq'>
}

interface TaskOwnership {
  counter: number
  ownerNode: string | null
  seen: Vector
  /** Keep the lease used to authorize a review repair when the log is compacted. */
  repairLease?: string
  /** The exact expired lease cleared by a router reclaim. Keep its proof in history. */
  reclaimLease?: string
  reclaimReceipt?: string
  /** Exact records needed to decide the claim, independently of unrelated entries in seen. */
  proof?: string[]
}

export function readTaskOwnership(value: unknown): TaskOwnership | undefined {
  const claim = value as Partial<TaskOwnership> | null | undefined
  if (!isCount(claim?.counter) || !(claim.ownerNode === null || isName(claim.ownerNode))) return undefined
  return { counter: claim.counter, ownerNode: claim.ownerNode, seen: cleanVector(claim.seen),
    ...(isName(claim.repairLease) ? { repairLease: claim.repairLease } : {}),
    ...(isName(claim.reclaimLease) ? { reclaimLease: claim.reclaimLease } : {}),
    ...(isName(claim.reclaimReceipt) ? { reclaimReceipt: claim.reclaimReceipt } : {}),
    ...(Array.isArray(claim.proof) && claim.proof.length <= 8 && claim.proof.every(isName) ? { proof: claim.proof } : {}),
  }
}

// Older peers store and relay change IDs verbatim. Carry the claim in the ID so
// fencing survives a round trip through an older peer without changing field values.
function taskWrite(id: string): { counter: number; claimId: string } | undefined {
  const match = /^task:(\d+):([\da-f-]{36}):/.exec(id)
  if (match) return { counter: Number(match[1]), claimId: match[2]! }
}

function beforeChange(a: Pick<OpRow, 'lamport' | 'node' | 'seq'>, b: Pick<OpRow, 'lamport' | 'node' | 'seq'>): boolean {
  return a.node === b.node ? a.seq < b.seq : a.lamport < b.lamport || (a.lamport === b.lamport && a.node < b.node)
}

function readReclaimMove(route: unknown) {
  const last = (route as { last?: unknown } | null | undefined)?.last
  const move = (Array.isArray(last) ? last.at(-1) : undefined) as {
    rule?: unknown; from?: unknown; to?: unknown; receipt?: unknown; reclaim?: { lease?: unknown; agentId?: unknown }
  } | null | undefined
  if (move?.rule !== EXPIRED_TASK_LEASE_RULE || !isName(move.from) || !isName(move.to)
    || typeof move.receipt !== 'string' || !/^[a-f0-9]{64}$/.test(move.receipt) || !isName(move.reclaim?.lease)
    || (move.reclaim.agentId !== undefined && !isName(move.reclaim.agentId))) return undefined
  return { from: move.from, to: move.to, receipt: move.receipt, lease: move.reclaim.lease, agentId: move.reclaim.agentId }
}

function reclaimReceiptId(scope: string, taskId: string, router: string, owner: string, claimId: string,
  leaseId: string, destination: string, agentId?: string): string {
  return createHash('sha256').update(JSON.stringify([
    'router-reclaim-v1', scope, taskId, router, owner, claimId, leaseId, destination, agentId ?? null,
  ])).digest('hex')
}

const reviewAssignment = (id: string): string | undefined => /^review:([\da-f-]{36}):/.exec(id)?.[1]

// Older computers can create tasks without a claim or assign them with a plain ownerNode write.
const legacyReviewDependency = (op: OpMetadata): boolean => !taskWrite(op.id) && (op.base === null || op.field === 'ownerNode')

/** The log of one node, over its database. */
export class OpLog {
  private readonly recordedAt: boolean
  private readonly hasCheckpoints: boolean
  private readonly historyTable: string
  private readonly insertOp: StatementSync
  private readonly insertSignature?: StatementSync
  private readonly insertRefusal?: StatementSync
  private readonly saveReach?: StatementSync
  private readonly nextHeldReach?: StatementSync
  private readonly findHeldReach?: StatementSync
  private readonly approvedReach?: StatementSync
  private readonly removeReach?: StatementSync
  private readonly approveReach?: StatementSync
  private readonly hasRefusals: boolean
  private readonly refusedRequest?: StatementSync
  private readonly clearRefusal?: StatementSync
  private readonly taskReviews: StatementSync
  private readonly reviewOps: StatementSync
  private readonly reviewState: StatementSync
  private readonly clearReviewState: StatementSync
  private readonly clearReviewConflicts: StatementSync
  private readonly firstCreated: StatementSync
  private readonly legacyTaskOwners: StatementSync
  private readonly earlierClaimWrite: StatementSync
  private readonly authorChange: StatementSync
  private readonly lastSignature?: StatementSync
  private readonly lastCompactedSignature?: StatementSync
  private readonly sinceOps: StatementSync
  private readonly sinceCompacted?: StatementSync
  private readonly firstCompacted?: StatementSync
  private readonly compactedPast?: StatementSync
  private readonly compactedMarker?: StatementSync
  private readonly fillCompacted?: StatementSync
  private readonly firstOps: StatementSync
  private readonly seenVersion: StatementSync
  private readonly currentField: StatementSync
  private readonly updateVersion: StatementSync
  private readonly updateState: StatementSync
  private readonly closeConflicts: StatementSync
  private readonly knownOp: StatementSync
  private readonly opScope: StatementSync
  private readonly insertConflict: StatementSync
  private readonly ownedTaskOps: StatementSync
  private readonly claimEvidence: StatementSync
  private readonly legacyMoves: StatementSync
  private readonly pendingClaim?: StatementSync
  private readonly holdClaim?: StatementSync
  private readonly clearClaim?: StatementSync
  private readonly pendingClaims?: StatementSync
  private readonly operation: StatementSync
  private readonly authenticatedOperation: StatementSync
  private readonly skippedBase?: StatementSync
  private readonly insertCompacted?: StatementSync
  private readonly keepCompacted?: StatementSync
  private readonly authoredReads = new Map<AuthoredFields, StatementSync>()
  private readonly deferredSeq = new Map<string, number>()
  private deferredClock = 0
  constructor(
    private readonly database: DatabaseSync,
    /** This node's id. */
    readonly node: string,
    private readonly transaction: Transaction,
    private readonly identity?: OpIdentity,
    readOnly = false,
  ) {
    const { user_version } = database.prepare('PRAGMA user_version').get() as { user_version: number }
    this.recordedAt = user_version >= 4
    this.hasCheckpoints = user_version >= 6
    this.historyTable = this.hasCheckpoints ? 'op_history' : 'ops'
    const hasSignatures = database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'op_signatures' AND type = 'table'").get() !== undefined
    if (!hasSignatures && !readOnly) {
      // Keep the base log schema usable by the previous version, including after a rollback.
      transaction(() => database.exec(`CREATE TABLE IF NOT EXISTS op_signatures (
        op TEXT PRIMARY KEY REFERENCES ops(id) ON DELETE CASCADE,
        signature TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS ops_writer ON ops (node);`))
    }
    const signed = hasSignatures || !readOnly
    if (!readOnly) {
      // Keep the wire record for continuity without exposing its value to state or history readers.
      database.exec(`CREATE TABLE IF NOT EXISTS op_refusals (op TEXT PRIMARY KEY, scope TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS op_claim_wait (scope TEXT NOT NULL, op TEXT NOT NULL UNIQUE, PRIMARY KEY (scope, op)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS op_reach (
          op TEXT PRIMARY KEY, scope TEXT NOT NULL, peer TEXT NOT NULL, change TEXT NOT NULL, approved INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS op_reach_scope ON op_reach (scope, approved)`)
      this.insertRefusal = database.prepare('INSERT OR IGNORE INTO op_refusals VALUES (?, ?)')
    }
    this.hasRefusals = !readOnly || database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'op_refusals' AND type = 'table'").get() !== undefined
    if (this.hasRefusals) {
      this.clearRefusal = database.prepare('DELETE FROM op_refusals WHERE op = ?')
      this.refusedRequest = database.prepare(`SELECT 1 FROM op_refusals r JOIN ${this.historyTable} o ON o.id = r.op
        WHERE r.scope = ? AND o.entity = 'review' AND o.entity_id = ? AND o.field IN ('taskId', 'nodeId') LIMIT 1`)
    }
    this.taskReviews = database.prepare(`SELECT DISTINCT entity_id FROM ${this.historyTable}
      WHERE scope = ? AND entity = 'review' AND field = 'taskId' AND value = ?`)
    // Read request fields first so verdicts are checked against the rebuilt assignment.
    this.reviewOps = database.prepare(`SELECT o.*, NOT (${this.accepted('o')}) AS refused FROM ${this.historyTable} o
      WHERE scope = ? AND entity = 'review' AND entity_id = ? AND field IN (${REVIEW_PROTECTED_FIELDS}) AND value IS NOT NULL
      ORDER BY CASE field WHEN 'taskId' THEN 0 WHEN 'nodeId' THEN 1 ELSE 2 END, lamport, node, seq`)
    const reviewFields = `scope = ? AND entity = 'review' AND entity_id = ? AND field IN (${REVIEW_PROTECTED_FIELDS})`
    this.reviewState = database.prepare(`SELECT field, op, node FROM state WHERE ${reviewFields}`)
    this.clearReviewState = database.prepare(`DELETE FROM state WHERE ${reviewFields}`)
    this.clearReviewConflicts = database.prepare(`DELETE FROM conflicts WHERE ${reviewFields}`)
    const signature = signed ? ', proof.signature' : ''
    const proofs = signed ? 'LEFT JOIN op_signatures proof ON proof.op = o.id' : ''
    // Filter before LIMIT so relayed legacy history cannot fill a push page.
    const sendable = `($sender IS NULL OR o.node = $sender${signed ? ' OR proof.signature IS NOT NULL' : ''})`
    if (signed) {
      this.insertSignature = database.prepare('INSERT INTO op_signatures (op, signature) VALUES (?, ?)')
      this.lastSignature = database.prepare(`SELECT proof.signature FROM ops o ${proofs} WHERE o.node = ? ORDER BY o.rowid DESC LIMIT 1`)
    }
    const extraColumn = this.recordedAt ? ', recorded_at' : ''
    const extraValue = this.recordedAt ? ', ?' : ''
    this.insertOp = database.prepare(`INSERT INTO ops (id, scope, node, seq, lamport, entity, entity_id, field, value, base, at${extraColumn})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${extraValue})`)
    // Seek to the first index entry for each writer, including writers without
    // a versions row. Then read each writer's range beyond the caller's cursor.
    // Rowid preserves ties in ops_order.
    this.sinceOps = database.prepare(`WITH RECURSIVE writers(node) AS (
      SELECT (SELECT node FROM ops WHERE scope = $scope ORDER BY node LIMIT 1)
      UNION ALL
      SELECT (SELECT node FROM ops WHERE scope = $scope AND node > w.node ORDER BY node LIMIT 1)
      FROM writers w WHERE w.node IS NOT NULL
    )
    SELECT o.*${signature} FROM writers w
      LEFT JOIN json_each($cursor) v ON v.key = w.node
      CROSS JOIN ops o ON o.scope = $scope AND o.node = w.node AND o.seq > COALESCE(v.value, 0)
      ${proofs}
      WHERE w.node IS NOT NULL AND ${sendable} ORDER BY o.lamport, o.node, o.rowid LIMIT $limit`)
    this.firstOps = database.prepare(`SELECT o.*${signature} FROM ops o ${proofs}
      WHERE o.scope = $scope AND o.seq > 0 AND ${sendable} ORDER BY o.lamport, o.node LIMIT $limit`)
    this.seenVersion = database.prepare('SELECT seq FROM versions WHERE scope = ? AND node = ?')
    this.currentField = database.prepare('SELECT value, op, lamport, node FROM state WHERE scope = ? AND entity = ? AND entity_id = ? AND field = ?')
    this.updateVersion = database.prepare('INSERT INTO versions (scope, node, seq) VALUES (?, ?, ?) ON CONFLICT (scope, node) DO UPDATE SET seq = excluded.seq')
    this.updateState = database.prepare(`INSERT INTO state (scope, entity, entity_id, field, value, op, lamport, node) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (scope, entity, entity_id, field) DO UPDATE SET value = excluded.value, op = excluded.op, lamport = excluded.lamport, node = excluded.node`)
    this.closeConflicts = database.prepare('UPDATE conflicts SET closed_at = ? WHERE scope = ? AND entity = ? AND entity_id = ? AND field = ? AND closed_at IS NULL')
    const lookup = (columns: string): StatementSync => database.prepare(`SELECT ${columns} FROM ops WHERE id = $id${this.hasCheckpoints
      ? ` UNION ALL SELECT ${columns} FROM op_compacted WHERE id = $id` : ''}`)
    this.knownOp = lookup('1')
    this.opScope = lookup('scope')
    this.operation = database.prepare(`SELECT * FROM ${this.historyTable} o WHERE id = ? AND value IS NOT NULL AND ${this.accepted('o')}`)
    this.ownedTaskOps = database.prepare(`SELECT * FROM ${this.historyTable} o WHERE scope = ? AND entity = 'task' AND entity_id = ?
      AND value IS NOT NULL AND ${this.accepted('o')} ORDER BY lamport, node, seq`)
    const liveProof = signed ? '(SELECT signature FROM op_signatures WHERE op = o.id)' : 'NULL'
    const proof = this.hasCheckpoints ? `COALESCE(${liveProof}, (SELECT signature FROM op_compacted WHERE id = o.id))` : liveProof
    this.authenticatedOperation = database.prepare(`SELECT o.*, ${proof} AS signature FROM ${this.historyTable} o
      WHERE id = ? AND value IS NOT NULL AND ${this.accepted('o')}`)
    this.claimEvidence = database.prepare(`SELECT o.*, ${proof} AS signature FROM ${this.historyTable} o
      WHERE scope = ? AND entity = ? AND entity_id = ? AND field IN (SELECT value FROM json_each(?))
        AND ${this.accepted('o')} ORDER BY lamport, node, seq`)
    this.legacyMoves = database.prepare(`SELECT o.* FROM ${this.historyTable} o
      WHERE scope = ? AND entity = 'task' AND entity_id = ? AND field = 'ownerNode'
        AND id NOT GLOB 'task:*' AND value IS NOT NULL AND ${this.accepted('o')} ORDER BY lamport, node, seq`)
    if (!readOnly) {
      this.pendingClaim = database.prepare('SELECT 1 FROM op_claim_wait WHERE op = ?')
      this.holdClaim = database.prepare('INSERT INTO op_claim_wait VALUES (?, ?)')
      this.clearClaim = database.prepare('DELETE FROM op_claim_wait WHERE op = ?')
      this.pendingClaims = database.prepare(`SELECT o.*, ${proof} AS signature FROM op_claim_wait p
        JOIN ${this.historyTable} o ON o.id = p.op WHERE p.scope = ? ORDER BY o.lamport, o.node, o.seq`)
    }
    // The task's first change, which a later change written over it cannot replace. Tasks from before
    // creation times were shared have no `createdAt`.
    this.firstCreated = database.prepare(`SELECT id, node FROM ${this.historyTable} o WHERE scope = ? AND entity = 'task' AND entity_id = ?
      AND base IS NULL AND value IS NOT NULL AND ${this.accepted('o')} ORDER BY lamport, node, seq LIMIT 1`)
    this.legacyTaskOwners = database.prepare(`SELECT id, node, seq, lamport, base, field,
        CASE WHEN field = 'ownerNode' THEN value END AS owner
      FROM ${this.historyTable} o WHERE scope = ? AND entity = 'task' AND entity_id = ?
        AND (base IS NULL OR field = 'ownerNode') AND value IS NOT NULL AND ${this.accepted('o')}
      ORDER BY lamport, node, seq`)
    // Lease payloads can become checkpoint markers. Only durable task fields establish earlier work.
    this.earlierClaimWrite = database.prepare(`SELECT 1 FROM ${this.historyTable} o
      WHERE scope = ? AND entity = 'task' AND entity_id = ? AND node = ? AND seq < ?
        AND field <> '${TASK_LEASE}' AND id GLOB ? AND value IS NOT NULL AND ${this.accepted('o')} LIMIT 1`)
    this.authorChange = database.prepare(`SELECT entity, entity_id, field, lamport FROM ${this.historyTable} o WHERE scope = ? AND node = ? AND seq = ? AND ${this.accepted('o')}`)
    if (this.hasCheckpoints || this.hasRefusals) {
      this.skippedBase = database.prepare(`SELECT base FROM ${this.historyTable} o WHERE id = ? AND (value IS NULL OR NOT (${this.accepted('o')}))`)
    }
    if (this.hasCheckpoints) {
      this.insertCompacted = database.prepare(`INSERT INTO op_compacted
        (id, scope, node, seq, lamport, entity, entity_id, field, base, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      this.keepCompacted = database.prepare('UPDATE op_compacted SET value = ? WHERE id = ?')
      this.lastCompactedSignature = database.prepare(`SELECT o.unsigned FROM versions v
        JOIN op_compacted o ON o.scope = v.scope AND o.node = v.node AND o.seq = v.seq
        WHERE v.node = ? AND o.unsigned IS NOT NULL ORDER BY o.lamport DESC LIMIT 1`)
      const writers = `WITH RECURSIVE writers(node) AS (
        SELECT (SELECT node FROM op_compacted WHERE scope = $scope ORDER BY node LIMIT 1)
        UNION ALL
        SELECT (SELECT node FROM op_compacted WHERE scope = $scope AND node > w.node ORDER BY node LIMIT 1)
        FROM writers w WHERE w.node IS NOT NULL
      )`
      const current = `LEFT JOIN state s ON s.scope = o.scope AND s.entity = o.entity AND s.entity_id = o.entity_id
          AND s.field = o.field AND s.op = o.id`
      // A marker carries no value, so a push may send it for any author.
      const compactedSendable = '($sender IS NULL OR o.node = $sender OR o.signature IS NOT NULL OR (o.value IS NULL AND s.op IS NULL))'
      this.sinceCompacted = database.prepare(`${writers}
      SELECT o.*, COALESCE(o.value, s.value) AS payload FROM writers w
        LEFT JOIN json_each($cursor) v ON v.key = w.node
        CROSS JOIN op_compacted o ON o.scope = $scope AND o.node = w.node AND o.seq > COALESCE(v.value, 0)
        ${current}
        WHERE w.node IS NOT NULL AND ${compactedSendable}
        ORDER BY o.lamport, o.node, o.seq LIMIT $limit`)
      // A new computer reads the first page in index order, as `firstOps` does.
      this.firstCompacted = database.prepare(`SELECT o.*, COALESCE(o.value, s.value) AS payload FROM op_compacted o
        ${current}
        WHERE o.scope = $scope AND ${compactedSendable} ORDER BY o.lamport, o.node LIMIT $limit`)
      // One index seek per writer: is anything compacted beyond what the reader has?
      this.compactedPast = database.prepare(`${writers}
      SELECT 1 FROM writers w LEFT JOIN json_each($cursor) v ON v.key = w.node
        WHERE w.node IS NOT NULL
          AND (SELECT MAX(seq) FROM op_compacted WHERE scope = $scope AND node = w.node) > COALESCE(v.value, 0)
        LIMIT 1`)
      this.compactedMarker = database.prepare(`SELECT o.id, o.scope, o.node, o.seq, o.lamport, o.entity, o.entity_id, o.field,
        o.base, o.at, s.op IS NOT NULL AS current FROM op_compacted o ${current} WHERE o.id = ? AND o.value IS NULL`)
      this.fillCompacted = database.prepare('UPDATE op_compacted SET value = ?, signature = ?, unsigned = ? WHERE id = ? AND value IS NULL')
    }
    this.insertConflict = database.prepare(`INSERT OR IGNORE INTO conflicts (id, scope, entity, entity_id, field, kept_op, kept_value, other_op, other_value, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    if (!readOnly) {
      const held = `SELECT o.*, r.peer, r.change FROM op_reach r JOIN ${this.historyTable} o ON o.id = r.op WHERE r.approved = 0`
      this.nextHeldReach = database.prepare(`${held} AND r.op NOT IN (SELECT value FROM json_each(?))
        ORDER BY o.lamport, o.node, o.seq LIMIT 1`)
      this.findHeldReach = database.prepare(`${held} AND r.op = ?`)
      this.saveReach = database.prepare('INSERT INTO op_reach VALUES (?, ?, ?, ?, ?)')
      this.approvedReach = database.prepare('SELECT op, change FROM op_reach WHERE scope = ? AND approved = 1')
      this.removeReach = database.prepare('DELETE FROM op_reach WHERE op = ?')
      this.approveReach = database.prepare('UPDATE op_reach SET approved = 1 WHERE op = ?')
    }
  }

  private accepted(alias: string): string {
    return this.hasRefusals ? `NOT EXISTS (SELECT 1 FROM op_refusals WHERE op = ${alias}.id)` : '1'
  }

  private seen(scope: string, node: string): number {
    const row = this.seenVersion.get(scope, node) as { seq: number } | undefined
    return row === undefined ? 0 : Number(row.seq)
  }

  private clock(): number {
    const row = this.database.prepare('SELECT COALESCE(MAX(lamport), 0) AS lamport FROM ops').get() as { lamport: number }
    const compacted = this.hasCheckpoints
      ? this.database.prepare('SELECT MAX(lamport) AS lamport FROM op_compacted').get() as { lamport: number | null } : undefined
    return Math.max(Number(row.lamport), compacted?.lamport ?? 0, this.deferredClock)
  }

  private lastOwnSequence(scope: string): number {
    const seen = this.seen(scope, this.node)
    const deferred = this.deferredSeq.get(scope) ?? 0
    if (seen >= deferred) return seen
    const latest = this.database.prepare('SELECT MAX(seq) AS seq FROM ops WHERE scope = ? AND node = ?')
      .get(scope, this.node) as { seq: number | null }
    return Math.max(deferred, latest.seq ?? 0)
  }

  private current(scope: string, entity: string, entityId: string, field: string): StateRow | undefined {
    return this.currentField.get(scope, entity, entityId, field) as StateRow | undefined
  }

  private record(op: OpMetadata, value: string): void {
    const at = this.recordedAt ? [new Date().toISOString()] : []
    this.insertOp.run(op.id, op.scope, op.node, op.seq, op.lamport, op.entity, op.entityId, op.field, value, op.base, op.at, ...at)
    if (op.signature !== undefined) this.insertSignature!.run(op.id, op.signature)
    this.advance(op)
  }

  private advance(op: OpMetadata): void {
    let contiguous = op.seq
    const deferred = op.node === this.node ? this.deferredSeq.get(op.scope) : undefined
    if (deferred !== undefined) {
      const seen = this.seen(op.scope, op.node)
      if (op.seq !== seen + 1) return
      // A recovered record can make newer writes after the rollback contiguous.
      if (seen < deferred) {
        const later = this.database.prepare(`SELECT seq FROM ${this.historyTable} WHERE scope = ? AND node = ? AND seq > ? ORDER BY seq`)
        for (const row of later.iterate(op.scope, op.node, op.seq)) {
          if (row.seq !== contiguous + 1) break
          contiguous += 1
        }
      }
    }
    this.updateVersion.run(op.scope, op.node, contiguous)
  }

  private show(op: OpMetadata, value: string): void {
    this.updateState.run(op.scope, op.entity, op.entityId, op.field, value, op.id, op.lamport, op.node)
  }

  /** A write that saw the current value settles the field's open conflicts. */
  private settle(op: OpMetadata): void {
    this.closeConflicts.run(op.at, op.scope, op.entity, op.entityId, op.field)
  }

  private ownership(scope: string, id: string): { id: string; claim: TaskOwnership } | undefined {
    const field = this.current(scope, 'task', id, TASK_OWNERSHIP)
    const claim = field && readTaskOwnership(JSON.parse(field.value))
    if (field && claim) return { id: field.op, claim }
  }

  /** Each transfer preserves the writes it had seen under its predecessor. */
  private taskEpochs(scope: string, id: string): Map<string, TaskEpoch> {
    const epochs = new Map<string, TaskEpoch>()
    let claim = this.ownership(scope, id)
    if (!claim) return epochs
    const moves = this.legacyMoves.all(scope, id) as unknown as OpRow[]
    let cutoff: Vector | undefined
    while (claim && !epochs.has(claim.id)) {
      const op = this.operation.get(claim.id) as OpRow | undefined
      const { counter, ownerNode, seen } = claim.claim
      const retiredBy = op && moves.find(move => beforeChange(op, move) && JSON.parse(move.value) !== ownerNode)
      epochs.set(claim.id, { counter, cutoff, retiredBy, ownerNode, seen, op })
      cutoff = seen
      const before = op?.base ? this.operation.get(op.base) as OpRow | undefined : undefined
      const value = before?.scope === scope && before.entity === 'task' && before.entity_id === id && before.field === TASK_OWNERSHIP
        ? readTaskOwnership(JSON.parse(before.value)) : undefined
      claim = before && value ? { id: before.id, claim: value } : undefined
    }
    return epochs
  }

  private acceptsTaskWrite(epochs: Map<string, TaskEpoch>, op: Pick<Op, 'node' | 'seq' | 'lamport'>, write: NonNullable<ReturnType<typeof taskWrite>>): boolean {
    const epoch = epochs.get(write.claimId)
    if (epoch?.counter !== write.counter || (epoch.retiredBy !== undefined && !beforeChange(op, epoch.retiredBy))) return false
    const { cutoff } = epoch
    return cutoff === undefined || op.seq <= (Object.hasOwn(cutoff, op.node) ? cutoff[op.node]! : 0)
  }

  /**
   * The computer a task's claim names or, for a task nobody claimed, the one that made its first change. A later
   * rewrite of `createdAt` does not name it: any linked computer may write that.
   */
  private taskOwner(scope: string, id: string): string | undefined {
    const owner = this.current(scope, 'task', id, 'ownerNode')
    const value: unknown = owner ? JSON.parse(owner.value) : this.ownership(scope, id)?.claim.ownerNode
    return isName(value) ? value : this.taskCreator(scope, id)
  }

  /**
   * Builds from before ownership claims write a task's work without a claim, and move a task with a plain
   * `ownerNode` change, which stays shown over an earlier claim. Such a write is taken from the computer the
   * claim names (or the creator), and from the one a plain move gave the task to.
   */
  private writesWithoutClaim(scope: string, id: string, op: Pick<OpRow, 'lamport' | 'node' | 'seq'>): boolean {
    const moves = this.legacyMoves.all(scope, id) as unknown as OpRow[]
    const epoch = [...this.taskEpochs(scope, id).values()].find(each => each.op && beforeChange(each.op, op))
    const move = moves.findLast(row => beforeChange(row, op) && (!epoch?.op || beforeChange(epoch.op, row)))
    const assigned = move ? JSON.parse(move.value) : epoch?.ownerNode
    return (assigned ?? this.taskCreator(scope, id)) === op.node
  }

  private plainTaskAssignment(scope: string, id: string, node: string, before = Infinity): string | undefined {
    const shown = this.legacyTaskAssignment(scope, id)
    if (shown !== undefined && shown.lamport < before && JSON.parse(shown.value) === node) return shown.op
  }

  private legacyTaskAssignment(scope: string, id: string): StateRow | undefined {
    const shown = this.current(scope, 'task', id, 'ownerNode')
    // A claim shows its owner under its own id; only a plain `ownerNode` change is a move by an earlier build.
    if (shown !== undefined && !taskWrite(shown.op) && (this.operation.get(shown.op) as OpRow | undefined)?.field === 'ownerNode') return shown
  }

  taskLeaseCounter(scope: string, id: string): number {
    const claim = this.ownership(scope, id)?.claim
    return claim?.ownerNode === this.node && this.legacyTaskAssignment(scope, id) === undefined
      ? claim.counter : nextOwnerCounter(claim?.counter)
  }

  signedHandoverOwner(scope: string, taskId: string, counter: number): boolean {
    const current = this.ownership(scope, taskId)
    if (current?.claim.ownerNode !== this.node || current.claim.counter !== counter
      || this.legacyTaskAssignment(scope, taskId) !== undefined) return false
    return (this.authenticatedOperation.get(current.id) as OpRow | undefined)?.signature != null
  }

  routerHandoverReceipt(scope: string, taskId: string, receipt: string, counter: number, destination: string): boolean {
    const rows = this.database.prepare(`SELECT id FROM ${this.historyTable} o
      WHERE scope = ? AND entity = 'task' AND entity_id = ? AND node = ? AND field = 'route'
      AND json_extract(value, '$.last[#-1].receipt') = ? AND ${this.accepted('o')}`)
      .all(scope, taskId, this.node, receipt) as Array<{ id: string }>
    return rows.some(({ id }) => {
      const write = taskWrite(id)
      const moved = this.signedTaskClaim(scope, taskId, write?.claimId)
      const previous = this.signedTaskClaim(scope, taskId, moved?.op.base)
      // A later route may preserve an older log entry. Only its original claim proves this receipt.
      return (this.authenticatedOperation.get(id) as OpRow | undefined)?.signature != null
        && write?.counter === nextOwnerCounter(counter) && moved?.op.node === this.node
        && moved.value?.counter === write.counter && moved.value.ownerNode === destination
        && previous?.value?.counter === counter && previous.value.ownerNode === this.node
    })
  }

  /** The pending placement and whether it was written under the owner's signed claim. */
  routerPlacementRequest(scope: string, taskId: string, owner: string, counter: number | undefined):
    { generation: string; signed: boolean } | undefined {
    const placement = this.taskPlacement(scope, taskId, this.current(scope, 'task', taskId, 'placement')?.op)
    if (placement?.node !== owner) return undefined
    const legacyAssignment = this.legacyTaskAssignment(scope, taskId)
    // Placement predates task ownership claims. A complete bare placement under a plain
    // owner assignment is genuine old data. Missing proof on a claim-scoped write must wait.
    if (legacyAssignment !== undefined) {
      if (legacyAssignment.value === JSON.stringify(owner) && /^[a-f0-9-]{36}$/.test(placement.id)) {
        return { generation: placement.id, signed: false }
      }
      return undefined
    }
    if (placement.signature == null) return undefined
    const current = this.ownership(scope, taskId)
    if (current?.claim.ownerNode !== owner || current.claim.counter !== counter) return undefined
    const write = taskWrite(placement.id)
    if (write?.claimId === current.id && write.counter === counter && this.signedTaskClaim(scope, taskId, current.id)) {
      return { generation: placement.id, signed: true }
    }
  }

  routerPlacementReceipt(scope: string, taskId: string, receipt: string, counter: number, destination: string,
    generation: string): boolean {
    const previous = this.taskPlacement(scope, taskId, generation)
    const before = previous === undefined ? undefined : taskWrite(previous.id)
    if (previous?.node !== this.node || previous.signature == null || before?.counter !== counter) return false
    const originalClaim = this.signedTaskClaim(scope, taskId, before.claimId)
    if (originalClaim?.value?.counter !== counter || originalClaim.value.ownerNode !== this.node) return false
    const clears = this.database.prepare(`SELECT id FROM ${this.historyTable} o
      WHERE scope = ? AND entity = 'task' AND entity_id = ? AND node = ? AND field = 'placement'
      AND base = ? AND value = ? AND ${this.accepted('o')}`)
      .all(scope, taskId, this.node, generation, JSON.stringify({ receipt })) as Array<{ id: string }>
    return clears.some(({ id }) => {
      if ((this.authenticatedOperation.get(id) as OpRow | undefined)?.signature == null) return false
      const after = taskWrite(id)
      if (after === undefined) return false
      if (destination === this.node) return after.counter === counter && after.claimId === before.claimId
      const moved = this.signedTaskClaim(scope, taskId, after.claimId)
      return after.counter === nextOwnerCounter(counter) && moved?.op.node === this.node
        && moved.op.base === before.claimId && moved.value?.counter === after.counter
        && moved.value.ownerNode === destination && sequence(moved.value.seen, this.node) >= previous.seq
    })
  }

  private taskPlacement(scope: string, taskId: string, id: string | undefined): OpRow | undefined {
    const op = id === undefined ? undefined : this.authenticatedOperation.get(id) as OpRow | undefined
    if (op?.scope === scope && op.entity === 'task' && op.entity_id === taskId
      && op.field === 'placement' && Number.isSafeInteger(JSON.parse(op.value)?.at)) return op
  }

  private signedTaskClaim(scope: string, taskId: string, id: string | null | undefined) {
    const op = id ? this.authenticatedOperation.get(id) as OpRow | undefined : undefined
    if (op?.signature != null && op.scope === scope && op.entity === 'task'
      && op.entity_id === taskId && op.field === TASK_OWNERSHIP) return { op, value: readTaskOwnership(JSON.parse(op.value)) }
  }

  private taskCreator(scope: string, id: string): string | undefined {
    return (this.firstCreated.get(scope, id) as { node: string } | undefined)?.node
  }

  private priorEvidence(op: EvidenceBoundary, entity: string, id: string, fields: string[], seen?: Vector): OpRow[] {
    const rows = this.claimEvidence.all(op.scope, entity, id, JSON.stringify(fields)) as unknown as OpRow[]
    return rows.filter(row => row.lamport < op.lamport && (row.node === op.node
      ? row.seq < op.seq : seen === undefined || row.seq <= sequence(seen, row.node)))
  }

  private controlsProject(node: string, projectId: string): boolean {
    return this.identity?.projectAuthority?.(node, projectId) === true
  }

  private projectClaimRole(op: EvidenceBoundary, seen: Vector, at: number, routerOnly = false): boolean {
    const project = op.scope.slice('project:'.length)
    const authority = (row: OpRow) => row.signature != null && this.controlsProject(row.node, project)
    const settings = this.priorEvidence(op, 'project', project, ['routingOrder', 'router'], seen)
    let order: unknown = []
    let router: OpRow | undefined
    for (const row of settings) {
      if (row.field === 'routingOrder' && authority(row) && (row.id.endsWith(':window')
        || (row.id.endsWith(':project-default') && row.base === null && row.value === JSON.stringify([row.node])))) {
        order = JSON.parse(row.value)
      } else if (row.field === 'router' && row.signature != null) {
        if (row.id.endsWith(':window') && authority(row)) router = row
        if (row.id.endsWith(':takeover') && router && row.base === router.id && this.roleTakeover(fromRow(row), row.value)
          && ((Array.isArray(order) && order.includes(row.node)) || JSON.parse(router.value)?.nodeId === row.node
            || (this.controlsProject(row.node, project) && this.signedJoinBefore(op, row.node, seen, row.lamport)))) router = row
      }
    }
    if (!routerOnly && Array.isArray(order) && order.includes(op.node)) return true
    const configured = router && JSON.parse(router.value)
    if (configured?.nodeId === op.node && configured.moves === true) return true
    if (routerOnly) return false
    const lead = this.priorEvidence(op, 'lead', project, ['holder', 'until'], seen).filter(authority)
    const holder = lead.findLast(row => row.field === 'holder')
    const until = lead.findLast(row => row.field === 'until')
    return holder !== undefined && until !== undefined && holder.node === until.node && holder.lamport < until.lamport
      && JSON.parse(holder.value) === op.node && typeof JSON.parse(until.value) === 'number' && JSON.parse(until.value) > at
  }

  /** A join can support a trusted router takeover. By itself it grants no routing authority. */
  private signedJoinBefore(op: EvidenceBoundary, node: string, seen: Vector, before: number): boolean {
    const join = this.priorEvidence(op, 'takeover-computer', node, ['joinedAt'], seen)
      .findLast(row => row.node === node && row.lamport < before && row.signature != null)
    return join !== undefined && Number.isSafeInteger(JSON.parse(join.value))
  }

  private claimWriter(op: OpMetadata, ownerNode: string | null, claim?: TaskOwnership): FieldWriter {
    const { scope, entityId, node } = op
    if (claim && sequence(claim.seen, node) >= op.seq) return 'refused'
    const proof = [...(claim?.proof ?? []), ...(claim?.repairLease === undefined ? [] : [claim.repairLease])]
    for (const id of proof) {
      if (id === op.id) return 'refused'
      const row = this.opScope.get({ $id: id }) as { scope: string } | undefined
      if (!row) return 'pending'
      if (row.scope !== scope) return 'refused'
      if (this.pendingClaim?.get(id) || this.compactedMarker?.get(id)?.current === 0) return 'pending'
    }
    const seen = claim && Object.keys(claim.seen).length > 0 ? claim.seen : undefined
    const history = this.priorEvidence(op, 'task', entityId, ['ownership', 'ownerNode'], seen)
    const base = op.base === null ? undefined : this.operation.get(op.base) as OpRow | undefined
    const latestClaim = history.filter(row => row.field === TASK_OWNERSHIP).reduce<OpRow | undefined>((latest, row) => {
        const counter = readTaskOwnership(JSON.parse(row.value))?.counter ?? 0
        const before = latest && readTaskOwnership(JSON.parse(latest.value))
        return !before || counter > before.counter || (counter === before.counter && row.id > latest!.id) ? row : latest
    }, undefined)
    const predecessor = claim ? (base?.field === TASK_OWNERSHIP ? base : undefined) : latestClaim
    const previous = predecessor && readTaskOwnership(JSON.parse(predecessor.value))
    if (claim && (claim.counter !== nextOwnerCounter(previous?.counter) || (op.base !== null && (!previous
      || predecessor?.scope !== scope || predecessor.entity_id !== entityId || predecessor.entity !== 'task'
      || predecessor.lamport >= op.lamport)))) return 'refused'
    if (claim && latestClaim !== undefined && latestClaim.id !== predecessor?.id) return 'refused'
    const move = history.findLast(row => row.field === 'ownerNode' && !taskWrite(row.id) && row.lamport > (predecessor?.lamport ?? 0))
    const assigned = move ? JSON.parse(move.value) : previous?.ownerNode
    const owner = assigned ?? this.taskCreator(scope, entityId)
    if (claim && claim.proof === undefined && owner !== node
      && Object.entries(claim.seen).some(([author, seq]) => this.seen(scope, author) < seq)) return 'pending'
    if (owner === undefined || owner === node) return 'allowed'
    // Older owners can hand off their own work. A delegated writer must send the new proof fields.
    if (!claim || claim.proof === undefined || seen === undefined || op.signature === undefined) return 'refused'

    const at = Math.min(Date.now(), Date.parse(op.at))
    if (!Number.isFinite(at)) return 'refused'
    const status = this.priorEvidence(op, 'task', entityId, ['status'], seen).at(-1)
    if (claim.repairLease === undefined && (ownerNode !== node || status?.value !== '"Review"')) {
      return this.projectClaimRole(op, seen, at) ? 'allowed' : 'refused'
    }
    const ownLink = this.identity?.ownComputer?.(node === this.node ? owner : node) === true
    if (ownerNode !== node || !ownLink || status?.value !== '"Review"'
      || claim.repairLease === undefined || !previous || move) return 'refused'
    const lease = this.priorEvidence(op, 'task', entityId, [TASK_LEASE], seen)
      .findLast(row => row.node === owner && row.lamport > predecessor!.lamport)
    if (lease?.id !== claim.repairLease) return 'refused'
    if (lease.value === null) return 'pending'
    return this.verifiesExpiredLease(lease, predecessor!.id, owner, previous.counter, at) ? 'allowed' : 'refused'
  }

  private verifiesExpiredLease(lease: OpRow, claimId: string, ownerNode: string, ownerCounter: number, at: number): boolean {
    const value = JSON.parse(lease.value)
    const write = taskWrite(lease.id)
    return lease.node === ownerNode && lease.signature != null && write?.claimId === claimId && write.counter === ownerCounter
      && typeof value?.expiresAt === 'number' && value.expiresAt <= at
      && taskLeaseExpired({ status: 'In progress', ownerNode, ownerCounter }, value, at)
  }

  reviewRepairLeaseExpired(scope: string, taskId: string, at: number): boolean {
    const ownership = this.ownership(scope, taskId)
    if (!ownership?.claim.ownerNode || this.legacyTaskAssignment(scope, taskId) !== undefined) return false
    const leaseId = this.current(scope, 'task', taskId, TASK_LEASE)?.op
    const lease = leaseId === undefined ? undefined : this.authenticatedOperation.get(leaseId) as OpRow | undefined
    return lease !== undefined && this.verifiesExpiredLease(lease, ownership.id, ownership.claim.ownerNode, ownership.claim.counter, at)
  }

  /** Build a receipt only for an expired lease authenticated under this task's current claim. */
  routerReclaimProof(scope: string, taskId: string, owner: string, counter: number, destination: string,
    agentId: string | undefined, at: number): { receipt: string; reclaim: { lease: string; agentId?: string } } | undefined {
    const current = this.ownership(scope, taskId)
    if (current?.claim.ownerNode !== owner || current.claim.counter !== counter || owner === this.node
      || this.current(scope, 'task', taskId, 'status')?.value !== '"In progress"'
      || this.legacyTaskAssignment(scope, taskId) !== undefined || !this.signedReclaimClaim(scope, taskId, current.id)) return undefined
    const leaseId = this.current(scope, 'task', taskId, TASK_LEASE)?.op
    const lease = leaseId === undefined ? undefined : this.authenticatedOperation.get(leaseId) as OpRow | undefined
    if (lease === undefined || !this.verifiesExpiredLease(lease, current.id, owner, counter, at)) return undefined
    const boundary = { scope, node: this.node, seq: this.lastOwnSequence(scope) + 1, lamport: this.clock() + 1 }
    if (!this.projectClaimRole(boundary, this.vector(scope), at, true)) return undefined
    const receipt = reclaimReceiptId(scope, taskId, this.node, owner, current.id, lease.id, destination, agentId)
    return { receipt, reclaim: { lease: lease.id, ...(agentId === undefined ? {} : { agentId }) } }
  }

  /** Check the signed move and the accepted ownership transition that recorded it. */
  routerReclaimReceipt(scope: string, taskId: string, receipt: string): boolean {
    const routes = this.database.prepare(`SELECT id FROM ${this.historyTable} o
      WHERE scope = ? AND entity = 'task' AND entity_id = ? AND field = 'route'
      AND json_extract(value, '$.last[#-1].receipt') = ? AND ${this.accepted('o')}`)
      .all(scope, taskId, receipt) as Array<{ id: string }>
    return routes.some(({ id }) => {
      const row = this.authenticatedOperation.get(id) as OpRow | undefined
      const write = taskWrite(id)
      if (row?.signature == null || write === undefined) return false
      const move = readReclaimMove(JSON.parse(row.value))
      const after = this.signedReclaimClaim(scope, taskId, write.claimId)
      if (!move || !after || after.row.node !== row.node || after.row.seq >= row.seq || after.claim.counter !== write.counter
        || after.claim.ownerNode !== move.to || after.claim.reclaimLease !== move.lease || after.claim.reclaimReceipt !== receipt
        || after.row.base === null || move.from === row.node || move.from === move.to) return false
      const before = this.signedReclaimClaim(scope, taskId, after.row.base)
      if (!before || before.claim.ownerNode !== move.from || write.counter !== nextOwnerCounter(before.claim.counter)
        || reclaimReceiptId(scope, taskId, row.node, move.from, before.row.id, move.lease, move.to, move.agentId) !== receipt) return false
      const at = Date.parse(after.row.at)
      const seen = after.claim.seen
      const status = this.priorEvidence(after.row, 'task', taskId, ['status'], seen).at(-1)
      const lease = this.priorEvidence(after.row, 'task', taskId, [TASK_LEASE], seen).at(-1)
      return status?.value === '"In progress"' && lease?.id === move.lease && lease.value != null
        && this.verifiesExpiredLease(lease, before.row.id, move.from, before.claim.counter, at)
        && this.projectClaimRole(after.row, seen, at, true)
    })
  }

  private signedReclaimClaim(scope: string, taskId: string, id: string): { row: OpRow; claim: TaskOwnership } | undefined {
    const row = this.authenticatedOperation.get(id) as OpRow | undefined
    if (row?.signature == null || row.scope !== scope || row.entity !== 'task' || row.entity_id !== taskId
      || row.field !== TASK_OWNERSHIP) return undefined
    const claim = readTaskOwnership(JSON.parse(row.value))
    if (claim !== undefined) return { row, claim }
  }

  private retainTaskLease(scope: string, taskId: string, leaseId: string | undefined): void {
    if (leaseId === undefined || this.keepCompacted === undefined) return
    const lease = this.operation.get(leaseId) as OpRow | undefined
    if (lease?.scope === scope && lease.entity_id === taskId && lease.field === TASK_LEASE) {
      this.keepCompacted.run(lease.value, lease.id)
    }
  }

  /** The creator and plain assignments that the handoff had seen and that preceded the request. */
  private legacyReviewOwner(op: OpMetadata, taskId: string, cutoff: Vector | undefined, since: number, {
    useCreator = false, previousTenure = false, assignment,
  }: { useCreator?: boolean; previousTenure?: boolean; assignment?: string } = {}): boolean {
    const history = this.legacyTaskOwners.all(op.scope, taskId) as Array<
      Pick<OpRow, 'id' | 'node' | 'seq' | 'lamport' | 'base' | 'field'> & { owner: string | null }
    >
    const prior = history.filter(row => row.lamport < op.lamport && (cutoff === undefined || row.seq <= sequence(cutoff, row.node)))
    const moves = prior.filter(row => row.field === 'ownerNode' && row.lamport > since && !taskWrite(row.id))
    if (useCreator && (previousTenure || moves.length === 0) && prior.find(row => row.base === null)?.node === op.node) return true
    if (previousTenure) return moves.some(row => row.owner != null && JSON.parse(row.owner) === op.node)
    const move = moves.at(-1)
    return move?.owner != null && (assignment === undefined || move.id === assignment) && JSON.parse(move.owner) === op.node
  }

  private reviewRequestWriter(op: OpMetadata, taskId: string): boolean {
    const { scope, node, seq, lamport } = op
    const epochs = this.taskEpochs(scope, taskId)
    const creator = this.taskCreator(scope, taskId)
    const reference = taskWrite(op.id)
    if (reference) {
      const epoch = epochs.get(reference.claimId)
      return epoch?.op !== undefined && (epoch.ownerNode ?? creator) === node
        && epoch.op.lamport < lamport && seq > sequence(epoch.seen, node) && this.acceptsTaskWrite(epochs, op, reference)
    }
    const assignment = reviewAssignment(op.id)
    if (epochs.size === 0) return assignment === undefined ? this.writesWithoutClaim(scope, taskId, op)
      : this.plainTaskAssignment(scope, taskId, node, lamport) === assignment

    let heldEarlier = false
    const ordered = [...epochs].reverse()
    for (const [index, [id, { ownerNode, cutoff, retiredBy, seen, counter, op: claim }]] of ordered.entries()) {
      if (!claim) continue
      if (claim.base === null) {
        // Older first claims have an empty vector, but the author's own preceding changes are known.
        const preceding = { ...seen, [claim.node]: Math.max(sequence(seen, claim.node), claim.seq - 1) }
        if (seq <= sequence(preceding, node)
          && this.legacyReviewOwner(op, taskId, preceding, 0, { useCreator: assignment === undefined, assignment })) return true
        heldEarlier = this.legacyReviewOwner({ ...op, lamport: claim.lamport }, taskId, undefined, 0, { useCreator: true, previousTenure: true })
      }
      const namedOwner = (ownerNode ?? creator) === node
      if (claim.lamport < lamport && seq > sequence(seen, node) && (cutoff === undefined || seq <= sequence(cutoff, node))) {
        if (namedOwner && assignment === undefined && (retiredBy === undefined || beforeChange(op, retiredBy))) {
          // An older request carries no claim reference. For a returning owner, a prior change by that
          // author must establish it saw this claim: clock order alone cannot distinguish the two tenures.
          if (!heldEarlier || (claim.node === node && claim.seq < seq)
            || this.earlierClaimWrite.get(scope, taskId, node, seq, `task:${counter}:${id}:*`) !== undefined) return true
        } else if (assignment !== undefined || !heldEarlier) {
          if (cutoff !== undefined) {
            if (this.legacyReviewOwner(op, taskId, cutoff, claim.lamport, { assignment })) return true
          } else {
            const move = this.plainTaskAssignment(scope, taskId, node, lamport)
            if (move !== undefined && (assignment === undefined || move === assignment)) return true
          }
        }
      }
      heldEarlier ||= namedOwner
      const successor = ordered[index + 1]?.[1].op
      if (!heldEarlier && successor) {
        heldEarlier = this.legacyReviewOwner({ ...op, lamport: successor.lamport }, taskId, undefined, claim.lamport, { previousTenure: true })
      }
    }
    return false
  }

  /**
   * Whether `op` belongs to a write by its author that first changed the task's agent or computer, after
   * that author saw the value `op` clears: the changes of one write have consecutive sequence numbers.
   */
  private clearsAfterAssignment(op: OpMetadata): boolean {
    const previous = this.current(op.scope, op.entity, op.entityId, op.field)
    for (let seq = op.seq - 1; seq > 0 && seq >= op.seq - ONE_WRITE; seq--) {
      const row = this.authorChange.get(op.scope, op.node, seq) as Pick<OpRow, 'entity' | 'entity_id' | 'field' | 'lamport'> | undefined
      if (row?.entity !== op.entity || row.entity_id !== op.entityId) return false
      if (row.field === 'agentId' || row.field === 'ownerNode') return previous === undefined || previous.lamport < row.lamport
    }
    return false
  }

  private fieldWriter(op: OpMetadata, json: string): FieldWriter {
    const { scope, entity, entityId, field, node } = op
    if (!scope.startsWith('project:')) return 'allowed'
    // The author signs the id, so relays (including older peers) cannot add or remove the origin.
    const verifiedOrigin = op.signature !== undefined
    const atWindow = verifiedOrigin && op.id.endsWith(':window')
    if (entity === 'project' && WINDOW_SETTINGS.has(field)) {
      if (atWindow) return 'allowed'
      if (verifiedOrigin && op.id.endsWith(':project-default') && op.base === null && INITIAL_SETTINGS.has(field)
        && this.current(scope, entity, entityId, field) === undefined
        && (field !== 'mergeAfterApproval' || json === 'false')
        && (field !== 'review' || json === '"reviewer"')
        && (field !== 'routingOrder' && field !== 'mergingOrder' || json === JSON.stringify([node]))) return 'allowed'
      if (verifiedOrigin && op.id.endsWith(':takeover') && (field === 'router' || field === 'merger') && this.roleTakeover(op, json)) return 'allowed'
      return 'refused'
    }
    if (!atWindow && personApprovalField(entity, field, json)) return 'refused'
    if (entity === 'merge-request' && (field === 'submission' || field === 'turnApproval' || field === 'baseMoveApproval')) {
      const merger = this.current(scope, 'project', scope.slice('project:'.length), 'merger')
      return merger && (JSON.parse(merger.value) as { nodeId?: string } | null)?.nodeId === node ? 'allowed' : 'refused'
    }
    const approvesMerge = entity === 'task' && field === 'mergeApproval' && json !== 'null'
    if (approvesMerge && !atWindow) {
      const approval = this.current(scope, entity, entityId, 'approvalBy')
      if (approval?.value !== '"reviewer"' || approval.node !== node) return 'refused'
    }
    if (entity === 'task' && (field === 'ownerNode' || FIELD_WRITERS.taskOwner.has(field) || approvesMerge)) {
      const write = taskWrite(op.id)
      if (!write) {
        if (field === 'ownerNode') {
          const owner: unknown = JSON.parse(json)
          return owner === null || isName(owner) ? this.claimWriter(op, owner) : 'refused'
        }
        if (this.writesWithoutClaim(scope, entityId, op)) return 'allowed'
        return json === 'null' && ASSIGNMENT_RESETS.has(field) && this.clearsAfterAssignment(op) ? 'allowed' : 'refused'
      }
      const row = this.operation.get(write.claimId) as OpRow | undefined
      const claim = row?.scope === scope && row.entity === 'task' && row.entity_id === entityId && row.field === TASK_OWNERSHIP
        ? readTaskOwnership(JSON.parse(row.value)) : undefined
      if (claim?.counter !== write.counter) return 'refused'
      if (field === 'ownerNode') return row?.node === node && json === JSON.stringify(claim.ownerNode) ? 'allowed' : 'refused'
      const owner = claim.ownerNode ?? this.taskCreator(scope, entityId)
      if (owner === node) return 'allowed'
      // A first claim saw no earlier claim and records no vector.
      if (row?.node === node && claim && json === 'null' && ASSIGNMENT_RESETS.has(field)
        && (row.base === null || sequence(claim.seen, node) + 1 === row.seq)) {
        // The assignment may clear the previous owner's values before the new owner writes them.
        const previous = this.current(scope, entity, entityId, field)
        if (previous === undefined || previous.lamport < row.lamport) return 'allowed'
      }
      // Giving the task to another agent on the same computer makes no new claim, but clears the same values.
      if (json === 'null' && ASSIGNMENT_RESETS.has(field) && this.clearsAfterAssignment(op)) return 'allowed'
      return 'refused'
    }
    if (entity !== 'review') return 'allowed'
    if (field === 'openRulesReceipt' && (!verifiedOrigin || !/^"[a-f0-9]{64}"$/.test(json))) return 'refused'
    const controlsRequest = FIELD_WRITERS.reviewOwner.has(field)
    if (!controlsRequest && !FIELD_WRITERS.reviewer.has(field)) return 'allowed'
    const request = this.current(scope, entity, entityId, 'taskId')
    if (controlsRequest) {
      if (field !== 'taskId') {
        if (request?.node !== node) return 'refused'
        if (field !== 'nodeId') return 'allowed'
        const taskId: unknown = JSON.parse(request.value)
        return isName(taskId) && isName(JSON.parse(json)) && this.reviewRequestWriter(op, taskId) ? 'allowed' : 'refused'
      }
      const taskId: unknown = JSON.parse(json)
      if (!isName(taskId) || (request && (request.value !== json || request.node !== node))) return 'refused'
      return this.reviewRequestWriter(op, taskId) ? 'allowed' : 'refused'
    }
    const assigned = this.current(scope, entity, entityId, 'nodeId')
    // Advance the reviewer's sequence even when the request is missing. Its verdict stays hidden until replay.
    if (!request || !assigned) return 'pending'
    const reviewer: unknown = assigned.node === request.node
      ? JSON.parse(assigned.value) : this.authored(scope, entity, entityId, request.node, 'summary').nodeId
    return reviewer === node ? 'allowed' : 'refused'
  }

  /** The health watcher can execute a takeover without changing the routing policy. */
  private roleTakeover(op: OpMetadata, json: string): boolean {
    if (op.base === null) return false
    const base = this.operation.get(op.base) as OpRow | undefined
    if (!base || base.scope !== op.scope || base.entity !== op.entity || base.entity_id !== op.entityId || base.field !== op.field) return false
    const before = JSON.parse(base.value)
    const after = JSON.parse(json)
    if (!isName(before?.nodeId) || !isName(after?.nodeId) || before.nodeId === after.nodeId) return false
    if (op.field === 'router' && ((before.moves === true) !== (after.moves === true)
      || !isDeepStrictEqual(before.settings, after.settings))) return false
    if (after.takeover?.formerNodeId === before.nodeId && after.nodeId === op.node) return true
    return op.field === 'router' && before.nodeId === op.node && isName(before.takeover?.id)
      && after.handback?.id === before.takeover.id && after.nodeId === before.takeover.formerNodeId
  }

  private sign(op: OpMetadata, json: string): void {
    if (this.identity === undefined) return
    const key = this.identity.localKey()
    if (key === undefined) throw new Error('Unlock this computer’s key before changing shared data.')
    op.signature = key.signOplogProof(op.node, opDigest(op, json))
  }

  /**
   * Set fields of one entity on this node. Fields set to the value they
   * already have are skipped, so writing the same thing twice syncs nothing.
   * @param scope - `global` or `project:<id>`.
   * @param entity - the kind, such as `task`.
   * @param entityId - which one.
   * @param fields - JSON values; `undefined` is skipped and `null` clears.
   * @param origin - the trusted entry point for a protected change.
   * @param always - write a change even for a value that is already there.
   * @param touched - collects the fields written or rebuilt.
   * @returns the changes written.
   */
  write(scope: string, entity: string, entityId: string, fields: Record<string, unknown>, origin?: ProjectWriteOrigin, always = false, touched?: ChangedField[]): Op[] {
    name(scope, 'A scope'); name(entity, 'An entity'); name(entityId, 'An id')
    return this.transaction(() => {
      const ops: Op[] = []
      let seq = this.lastOwnSequence(scope)
      let lamport = this.clock()
      const task = entity === 'task' && scope.startsWith('project:')
      const review = entity === 'review' && scope.startsWith('project:')
      let ownership = task ? this.ownership(scope, entityId) : undefined
      let legacyAssignment = task && this.legacyTaskAssignment(scope, entityId) !== undefined
      let previousOwner: unknown
      let refreshLegacyOwner = false
      const owner = fields.ownerNode
      if (review && fields.taskId !== undefined) {
        // A page may end mid-request. Publish the assignment before the fields that depend on it.
        fields = { taskId: fields.taskId, nodeId: fields.nodeId, ...fields }
      }
      const reviewTask = review && (fields.taskId !== undefined || fields.nodeId !== undefined)
        ? fields.taskId ?? this.get(scope, entity, entityId, 'taskId')?.taskId : undefined
      const reviewMove = isName(reviewTask) ? this.plainTaskAssignment(scope, reviewTask, this.node) : undefined
      const reviewOwnership = isName(reviewTask) && reviewMove === undefined && this.taskOwner(scope, reviewTask) === this.node
        ? this.ownership(scope, reviewTask) : undefined
      if (task && (isName(owner) || (owner === null && ownership !== undefined))) {
        const claim = ownership?.claim
        const previous = this.current(scope, entity, entityId, 'ownerNode')
        if (claim?.ownerNode !== owner || previous?.value !== JSON.stringify(owner) || legacyAssignment) {
          previousOwner = previous && JSON.parse(previous.value)
          refreshLegacyOwner = legacyAssignment && previousOwner === owner
          const repairLease = owner === this.node && typeof previousOwner === 'string' && previousOwner !== owner
            && this.current(scope, entity, entityId, 'status')?.value === '"Review"'
            ? this.current(scope, entity, entityId, TASK_LEASE) : undefined
          const first = ownership ? undefined : this.firstCreated.get(scope, entityId) as { id: string } | undefined
          const proof = [legacyAssignment ? previous?.op : undefined, first?.id]
          const currentOwner = this.taskOwner(scope, entityId)
          if (currentOwner !== undefined && currentOwner !== this.node) {
            const projectId = scope.slice('project:'.length)
            proof.push(this.current(scope, entity, entityId, 'status')?.op)
            if (!repairLease) {
              for (const field of ['routingOrder', 'router']) proof.push(this.current(scope, 'project', projectId, field)?.op)
              for (const field of ['holder', 'until']) proof.push(this.current(scope, 'lead', projectId, field)?.op)
              if (this.current(scope, 'project', projectId, 'router')?.op.endsWith(':takeover')) {
                proof.push(this.current(scope, 'takeover-computer', this.node, 'joinedAt')?.op)
              }
            }
          }
          if (repairLease) this.keepCompacted?.run(repairLease.value, repairLease.op)
          const move = readReclaimMove(fields.route)
          const reclaim = move !== undefined && claim?.ownerNode === move.from && move.from !== this.node && owner === move.to
            && (fields.agentId ?? undefined) === move.agentId && this.current(scope, entity, entityId, TASK_LEASE)?.op === move.lease
            && ownership !== undefined && move.receipt === reclaimReceiptId(scope, entityId, this.node, move.from, ownership.id,
              move.lease, move.to, move.agentId) ? move : undefined
          this.retainTaskLease(scope, entityId, reclaim?.lease)
          fields = { [TASK_OWNERSHIP]: {
            ownerNode: owner, counter: nextOwnerCounter(claim?.counter), seen: this.vector(scope),
            proof: proof.filter(isName),
            ...(repairLease ? { repairLease: repairLease.op } : {}),
            ...(reclaim === undefined ? {} : { reclaimLease: reclaim.lease, reclaimReceipt: reclaim.receipt }),
          }, ...fields }
        }
      }
      // Decide an ownership claim before any of its accompanying task fields are written.
      if (task && Object.hasOwn(fields, TASK_OWNERSHIP)) fields = { [TASK_OWNERSHIP]: fields[TASK_OWNERSHIP], ...fields }
      for (const [field, raw] of Object.entries(fields)) {
        if (raw === undefined) continue
        name(field, 'A field')
        const value = JSON.stringify(raw) as string | undefined
        if (value === undefined) throw new Error(`${field} must be a JSON value.`)
        if (value.length > valueLimit(entity, field)) throw new Error(`${field} is larger than ${valueLimit(entity, field) / 1024} KB.`)
        const now = this.current(scope, entity, entityId, field)
        const windowField = (entity === 'project' && WINDOW_SETTINGS.has(field)) || personApprovalField(entity, field, value)
          || (entity === 'task' && field === 'mergeApproval' && value !== 'null')
        if (!always && now?.value === value && !(field === 'ownerNode' && refreshLegacyOwner)
          && !(origin === 'window' && windowField && !now.op.endsWith(':window'))) continue
        seq += 1
        lamport += 1
        const uuid = randomUUID() + (origin === undefined || !windowField ? '' : ':' + origin)
        const request = review && (field === 'taskId' || field === 'nodeId')
        const claim = request ? reviewOwnership : field === TASK_OWNERSHIP || legacyAssignment ? undefined : ownership
        // A current owner can also have been assigned by a router from before ownership claims.
        const id = claim ? `task:${claim.claim.counter}:${claim.id}:${uuid}`
          : request && reviewMove ? `review:${reviewMove}:${uuid}` : uuid
        const op: Op = { id, scope, node: this.node, seq, lamport, entity, entityId, field, value: JSON.parse(value) as unknown, base: now?.op ?? null, at: new Date().toISOString() }
        this.sign(op, value)
        if (task && field === TASK_OWNERSHIP) {
          const proposed = readTaskOwnership(op.value)
          if (!proposed || this.claimWriter(op, proposed.ownerNode, proposed) !== 'allowed') return []
        }
        const writer = entity === 'review' ? this.fieldWriter(op, value) : 'allowed'
        timed(`db.write.${dbSubject(op.entity, op.field)}`, () => {
          this.record(op, value)
          if (writer === 'allowed') {
            this.show(op, value)
            this.settle(op)
          } else this.insertRefusal!.run(op.id, scope)
        }, { thresholdMs: 100 })
        if (entity === 'task' && field === TASK_OWNERSHIP) {
          ownership = this.ownership(scope, entityId)
          legacyAssignment = false
          if (typeof previousOwner === 'string' && previousOwner !== owner) op.previousOwner = previousOwner
        }
        ops.push(op)
        touched?.push({ entity, entityId, field, node: op.node, previousOwner: op.previousOwner })
      }
      if (task && ops.some(op => op.field === TASK_OWNERSHIP || legacyReviewDependency(op))) {
        this.recheckTaskReviews(scope, entityId, touched)
      }
      if (ops.some(isReviewRequestField)) this.recheckReview(scope, entityId, touched)
      return ops
    })
  }

  has(scope: string, entity: string, entityId: string): boolean {
    return this.database.prepare('SELECT 1 FROM state WHERE scope = ? AND entity = ? AND entity_id = ? LIMIT 1').get(scope, entity, entityId) !== undefined
  }

  /** @returns an entity's fields, or undefined when nothing was ever written. */
  get(scope: string, entity: string, entityId: string, field?: string): Record<string, unknown> | undefined {
    const rows = this.database.prepare(`SELECT field, value FROM state WHERE scope = ? AND entity = ? AND entity_id = ?${field === undefined ? '' : ' AND field = ?'}`)
      .all(scope, entity, entityId, ...(field === undefined ? [] : [field])) as Array<{ field: string; value: string }>
    if (rows.length === 0) return undefined
    return Object.fromEntries(rows.map(row => [row.field, JSON.parse(row.value) as unknown]))
  }

  /** @returns every entity of one kind in a scope, with its fields. */
  list(scope: string, entity: string, field?: string): Array<{ id: string; fields: Record<string, unknown> }> {
    const rows = this.database.prepare(`SELECT entity_id, field, value FROM state WHERE scope = ? AND entity = ?${field === undefined ? '' : ' AND field = ?'} ORDER BY entity_id`)
      .all(scope, entity, ...(field === undefined ? [] : [field])) as Array<{ entity_id: string; field: string; value: string }>
    const byId = new Map<string, Record<string, unknown>>()
    for (const row of rows) {
      const fields = byId.get(row.entity_id) ?? {}
      fields[row.field] = JSON.parse(row.value) as unknown
      byId.set(row.entity_id, fields)
    }
    return [...byId].map(([id, fields]) => ({ id, fields }))
  }

  /** @returns the scope an entity lives in and its fields, or undefined when nothing was ever written. */
  find(entity: string, entityId: string): { scope: string; fields: Record<string, unknown> } | undefined {
    const rows = this.database.prepare('SELECT DISTINCT scope FROM state WHERE entity = ? AND entity_id = ? LIMIT 2').all(entity, entityId) as Array<{ scope: string }>
    if (rows.length !== 1) return undefined
    const row = rows[0]!
    const fields = this.get(row.scope, entity, entityId)
    return fields === undefined ? undefined : { scope: row.scope, fields }
  }

  /**
   * Retained values of one field of the entities of one kind, as they happened.
   * @returns the changes in clock order: which entity, the value it got, and when.
   */
  history(scope: string, entity: string, field: string): Array<{ entityId: string; value: unknown; at: number }> {
    const rows = this.database.prepare(`SELECT id, node, seq, lamport, entity_id, value, at FROM ${this.historyTable} o
      WHERE scope = ? AND entity = ? AND field = ? AND value IS NOT NULL AND ${this.accepted('o')} ORDER BY lamport, node, seq`)
      .all(scope, entity, field) as unknown as Array<Pick<OpRow, 'id' | 'node' | 'seq' | 'lamport' | 'entity_id' | 'value' | 'at'>>
    const taskEpochs = new Map<string, Map<string, TaskEpoch>>()
    return rows.flatMap(row => {
      const at = Date.parse(row.at)
      const write = entity === 'task' ? taskWrite(row.id) : undefined
      if (write) {
        let epochs = taskEpochs.get(row.entity_id)
        if (!epochs) {
          epochs = this.taskEpochs(scope, row.entity_id)
          taskEpochs.set(row.entity_id, epochs)
        }
        if (!this.acceptsTaskWrite(epochs, row, write)) return []
      }
      return Number.isFinite(at) ? [{ entityId: row.entity_id, value: JSON.parse(row.value) as unknown, at }] : []
    })
  }

  /**
   * The changes to the tasks of one scope, live and compacted: compaction keeps every task value, so unlike
   * `since`, which reads only the live log, this is the whole task history.
   * @param fields - only these fields, when given.
   * @returns the changes in clock order, without signatures.
   */
  taskHistory(scope: string, fields?: readonly string[]): Op[] {
    const filter = fields === undefined ? '' : ' AND field IN (SELECT value FROM json_each(?))'
    const rows = this.database.prepare(`SELECT id, scope, node, seq, lamport, entity, entity_id, field, value, base, at
      FROM ${this.historyTable} o WHERE scope = ? AND entity = 'task' AND value IS NOT NULL AND ${this.accepted('o')}${filter} ORDER BY lamport, node, seq`)
      .all(scope, ...(fields === undefined ? [] : [JSON.stringify(fields)])) as unknown as OpRow[]
    return rows.map(fromRow)
  }

  /** The computer that wrote the creation time of each entity. */
  creators(scope: string, entity: string): Map<string, string> {
    const rows = this.database.prepare(`SELECT s.entity_id AS id, s.node FROM state s
      WHERE s.scope = ? AND s.entity = ? AND s.field = 'createdAt'`).all(scope, entity) as Array<{ id: string; node: string }>
    return new Map(rows.map(row => [row.id, row.node]))
  }

  creatorOf(scope: string, entity: string, entityId: string): string | undefined {
    const row = this.database.prepare("SELECT node FROM state WHERE scope = ? AND entity = ? AND entity_id = ? AND field = 'createdAt'")
      .get(scope, entity, entityId) as { node: string } | undefined
    return row?.node
  }

  /** @returns when each entity of one kind in a scope last changed, by id, from the changes it shows. */
  changedAt(scope: string, entity: string, field?: string, entityId?: string): Map<string, string> {
    const original = '(SELECT at FROM ops WHERE id = s.op)'
    const time = this.hasCheckpoints ? `COALESCE(${original}, (SELECT at FROM op_compacted WHERE id = s.op))` : original
    const rows = this.database.prepare(`SELECT s.entity_id AS id, MAX(${time}) AS at FROM state s
      WHERE s.scope = ? AND s.entity = ?${field === undefined && entity === 'task' ? " AND s.field <> 'ownership'" : field === undefined ? '' : ' AND s.field = ?'}${entityId === undefined ? '' : ' AND s.entity_id = ?'}
      GROUP BY s.entity_id HAVING at IS NOT NULL`).all(scope, entity, ...(field === undefined ? [] : [field]), ...(entityId === undefined ? [] : [entityId])) as Array<{ id: string; at: string }>
    return new Map(rows.map(row => [row.id, row.at]))
  }

  /**
   * Forget a scope on this node, such as a project it no longer works on.
   * Other nodes keep theirs; taking the project on again brings it all back.
   * @param scope - `project:<id>`.
   */
  forget(scope: string): void {
    name(scope, 'A scope')
    this.transaction(() => {
      const tables = ['ops', 'state', 'versions', 'conflicts']
      if (this.hasCheckpoints) tables.push('op_compacted', 'op_acknowledgements')
      if (this.hasRefusals) tables.push('op_refusals')
      if (this.pendingClaims) tables.push('op_claim_wait')
      if (this.saveReach !== undefined) tables.push('op_reach')
      for (const table of tables) this.database.prepare(`DELETE FROM ${table} WHERE scope = ?`).run(scope)
    })
  }

  /** @returns the scopes that hold changes. */
  scopes(): string[] {
    return (this.database.prepare('SELECT DISTINCT scope FROM versions ORDER BY scope').all() as Array<{ scope: string }>).map(row => row.scope)
  }

  /** @returns the last change seen from each node in a scope. */
  vector(scope: string): Vector {
    const rows = this.database.prepare('SELECT node, seq FROM versions WHERE scope = ?').all(scope) as Array<{ node: string; seq: number }>
    return Object.fromEntries(rows.map(row => [row.node, Number(row.seq)]))
  }

  /**
   * @returns what one change wrote and what the change it replaced had written (`null` for a field's first value),
   * or undefined when either is unknown here.
   */
  replaced(id: string): { value: unknown; base: unknown } | undefined {
    const op = this.operation.get(id) as OpRow | undefined
    if (op === undefined) return undefined
    const base = op.base === null ? undefined : this.operation.get(op.base) as OpRow | undefined
    if (op.base !== null && base === undefined) return undefined
    return { value: JSON.parse(op.value), base: base === undefined ? null : JSON.parse(base.value) }
  }

  /** Return the projected, signed window decision for a manual merge retry. */
  manualMergeResumeConsent(scope: string, taskId: string, approval?: string | ManualBaseMoveApproval): string | undefined {
    const field = approval === undefined ? 'resumeManualMerge' : typeof approval === 'string' ? 'turnApproval' : 'baseMoveApproval'
    const current = this.current(scope, 'merge-request', taskId, field)
    if (current?.value !== JSON.stringify(approval ?? true) || !current.op.endsWith(':window')) return undefined
    const op = this.authenticatedOperation.get(current.op) as OpRow | undefined
    return op?.signature && (approval === undefined || op.node === this.node) ? current.op : undefined
  }

  authoredField(scope: string, entity: string, entityId: string, node: string, field: string): unknown {
    const row = this.database.prepare(`SELECT value FROM ${this.historyTable} o
      WHERE scope = ? AND entity = ? AND entity_id = ? AND node = ? AND field = ? AND ${this.accepted('o')}
      ORDER BY seq DESC LIMIT 1`).get(scope, entity, entityId, node, field) as { value: string } | undefined
    return row === undefined ? undefined : JSON.parse(row.value) as unknown
  }

  /** Read fields from the designated writer rather than the merged value. */
  authored(scope: string, entity: string, entityId: string, node: string, fields: AuthoredFields = 'all'): Record<string, unknown> {
    let statement = this.authoredReads.get(fields)
    if (statement === undefined) {
      const reviewEvidence = "('prompt', 'diff', 'promptTrims', 'alternate', 'openRulesReceipt')"
      const filter = fields === 'all' ? '' : `AND field ${fields === 'summary' ? 'NOT IN' : 'IN'} ${reviewEvidence}`
      statement = this.database.prepare(`SELECT field, value FROM ${this.historyTable} o
        WHERE scope = ? AND entity = ? AND entity_id = ? AND node = ? AND value IS NOT NULL AND ${this.accepted('o')} ${filter} ORDER BY seq`)
      this.authoredReads.set(fields, statement)
    }
    const rows = statement.all(scope, entity, entityId, node) as Array<{ field: string; value: string }>
    return Object.fromEntries(rows.map(row => [row.field, JSON.parse(row.value)]))
  }

  /**
   * The changes in a scope that a node with `vector` has not seen, in clock order.
   * @param scope - `global` or `project:<id>`.
   * @param vector - what the other node has seen.
   * @param limit - most changes to return; the rest come in the next call.
   * @param forPush - send signed changes and this computer's own legacy changes.
   * @returns the changes, the earliest first.
   */
  since(scope: string, vector: Vector, limit = MAX_BATCH, forPush = false): Op[] {
    return this.sinceRows(scope, vector, limit, forPush).map(fromRow)
  }

  /**
   * `since` for another computer that cannot take checkpoint batches.
   * @throws OplogCatchUpError when a change it lacks was compacted: the batch would have a hole that never fills.
   */
  sinceContiguous(scope: string, vector: Vector, limit = MAX_BATCH, forPush = false): Op[] {
    if (this.compactedBeyond(scope, vector)) throw new OplogCatchUpError()
    return this.since(scope, vector, limit, forPush)
  }

  /** Whether a change past `vector` is only left as a checkpoint. */
  compactedBeyond(scope: string, vector: Vector): boolean {
    return this.compactedPast?.get({ $scope: scope, $cursor: JSON.stringify(cleanVector(vector)) }) !== undefined
  }

  private sinceRows(scope: string, vector: Vector, limit: number, forPush: boolean): OpRow[] {
    const cursor = cleanVector(vector)
    const count = Math.max(1, Math.min(Math.trunc(limit) || MAX_BATCH, MAX_BATCH))
    const params = { $scope: scope, $limit: count, $sender: forPush ? this.node : null }
    // A new peer can read the first page directly in clock order.
    const rows = Object.keys(cursor).length === 0
      ? this.firstOps.all(params)
      : this.sinceOps.all({ ...params, $cursor: JSON.stringify(cursor) })
    return rows as unknown as OpRow[]
  }

  acknowledge(scope: string, peer: string, vector: Vector): void {
    if (!this.hasCheckpoints) return
    this.database.prepare(`INSERT INTO op_acknowledgements VALUES (?, ?, ?)
      ON CONFLICT (scope, peer) DO UPDATE SET vector = excluded.vector WHERE vector <> excluded.vector`)
      .run(scope, peer, JSON.stringify(cleanVector(vector)))
  }

  /**
   * Move old changes that every link acknowledged out of the live log, one chunk per transaction and
   * yielding between chunks. Versions, ancestry, current values, task history and conflicts stay, and each
   * chunk lands whole or not at all, so a stop between chunks loses nothing.
   * @param peersFor - the links that must have acknowledged a change before it moves.
   * @param options.idle - checked before every chunk: once the computer is busy, the sweep stops where it is.
   * @returns how many changes moved, or would move on a dry run.
   */
  async compact(now: number, peersFor: (scope: string) => readonly string[], dryRun = false,
    options: { chunk?: number; rest?: () => Promise<void>; idle?: () => boolean } = {}): Promise<number> {
    if (!this.hasCheckpoints || this.insertSignature === undefined) return 0
    const chunk = Math.max(1, Math.trunc(options.chunk ?? COMPACT_CHUNK))
    const rest = options.rest ?? pause
    const before = new Date(now - RETENTION_MS).toISOString()
    const candidates = 'FROM ops o JOIN json_each($vector) v ON o.scope = $scope AND o.node = v.key AND o.seq <= v.value'
    const expired = 'WHERE COALESCE(o.recorded_at, o.at) < $before AND o.at < $before AND julianday(o.at) IS NOT NULL'
    const count = this.database.prepare(`SELECT COUNT(*) AS count ${candidates} ${expired}`)
    const pick = this.database.prepare(`SELECT o.id ${candidates} ${expired} LIMIT $chunk`)
    const ids = 'SELECT value FROM json_each($ids)'
    const retained = retainedValue(alias => this.accepted(alias))
    const archive = this.database.prepare(`INSERT INTO op_compacted
      (id, scope, node, seq, lamport, entity, entity_id, field, value, base, at, signature, unsigned)
      SELECT o.id, o.scope, o.node, o.seq, o.lamport, o.entity, o.entity_id, o.field,
             CASE WHEN ${retained} THEN o.value END, o.base, o.at,
             CASE WHEN ${currentValue} OR ${retained} THEN proof.signature END,
             proof.signature IS NULL
      FROM ops o LEFT JOIN op_signatures proof ON proof.op = o.id WHERE o.id IN (${ids})`)
    const dropProofs = this.database.prepare(`DELETE FROM op_signatures WHERE op IN (${ids})`)
    const remove = this.database.prepare(`DELETE FROM ops WHERE id IN (${ids})`)
    const acknowledgements = this.database.prepare('SELECT peer, vector FROM op_acknowledgements WHERE scope = ?')
    // Read the acknowledgements again in each chunk: a link that lost its copy lowers its own.
    const floorOf = (scope: string): Vector | undefined => {
      const known = new Map((acknowledgements.all(scope) as Array<{ peer: string; vector: string }>)
        .map(row => [row.peer, cleanVector(JSON.parse(row.vector))]))
      const peers = peersFor(scope).map(peer => known.get(peer))
      if (peers.some(vector => vector === undefined)) return undefined
      return Object.fromEntries(Object.entries(this.vector(scope)).map(([node, seen]) =>
        [node, Math.min(seen, ...peers.map(vector => sequence(vector!, node)))]))
    }
    let moved = 0
    for (const scope of this.scopes()) {
      if (dryRun) {
        const floor = floorOf(scope)
        if (floor !== undefined) moved += Number((count.get({ $scope: scope, $vector: JSON.stringify(floor), $before: before }) as { count: number }).count)
        continue
      }
      for (;;) {
        if (options.idle?.() === false) return moved
        const step = this.transaction(() => {
          const floor = floorOf(scope)
          if (floor === undefined) return 0
          const picked = (pick.all({ $scope: scope, $vector: JSON.stringify(floor), $before: before, $chunk: chunk }) as Array<{ id: string }>)
            .map(row => row.id)
          if (picked.length === 0) return 0
          const $ids = JSON.stringify(picked)
          archive.run({ $ids })
          dropProofs.run({ $ids })
          return Number(remove.run({ $ids }).changes)
        })
        moved += step
        if (step < chunk) break
        await rest()
      }
    }
    return moved
  }

  /**
   * Give the pages a sweep freed back to the disk. The first time it switches the file to incremental
   * vacuum, which takes one full rewrite; afterwards it frees a few pages at a time, yielding between steps.
   * Nothing starts, and no further step runs, while `idle` says the computer is busy. The full rewrite
   * keeps its temporary copy in a file rather than in memory, which would hold the whole database.
   * A file larger than `maxBytes` is not rewritten: the rewrite would hold up the app for too long. Nor is
   * one whose disk lacks room for twice its size plus a margin (256 MB or 5% of the disk, whichever is more),
   * nor one whose size is not free in SQLite's temporary folder, nor one where either cannot be read.
   * @param options.diskSpace - free and total space of the disk a folder is on; read with statfs when absent.
   * @param options.tempFolder - where SQLite puts the temporary copy; found as SQLite finds it when absent.
   * @returns how long the full rewrite took, when it ran, the size of a file it skipped and why (with
   *   `tempFolder` when the room was missing there), or `stopped` when the computer got busy before the
   *   free pages were all given back. A pass that ran to its end checkpoints the write-ahead log and says
   *   how many bytes the file and its log shrank by; one the computer interrupted skips the checkpoint, which
   *   can wait on other connections, and reports no `freedBytes`.
   */
  async reclaim(options: {
    rest?: () => Promise<void>; idle?: () => boolean; maxBytes?: number
    diskSpace?: (folder: string) => DiskSpace | undefined; tempFolder?: string
  } = {}): Promise<{
    vacuumMs?: number; freedBytes?: number; skippedBytes?: number; limitBytes?: number; freeBytes?: number; neededBytes?: number
    tempFolder?: string; stopped?: true
  }> {
    const rest = options.rest ?? pause
    const idle = options.idle ?? (() => true)
    if (!idle()) return { stopped: true }
    const pragma = (name: string): number => Number(Object.values(this.database.prepare(`PRAGMA ${name}`).get() ?? {})[0])
    const file = this.database.location() || undefined
    const before = file === undefined ? 0 : fileBytes(file)
    // In WAL mode the file only shrinks once a checkpoint copies the log back and truncates both.
    const giveBack = <T extends object>(outcome: T): T & { freedBytes?: number } => {
      this.database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      return file === undefined ? outcome : { ...outcome, freedBytes: Math.max(0, before - fileBytes(file)) }
    }
    if (pragma('auto_vacuum') !== 2) {
      if (file === undefined) return {}
      const bytes = pragma('page_count') * pragma('page_size')
      const limitBytes = options.maxBytes ?? VACUUM_LIMIT_BYTES
      if (bytes > limitBytes) return { skippedBytes: bytes, limitBytes }
      const space = options.diskSpace ?? diskSpace
      // Beside the file the rewrite needs room for a copy of it and for the write-ahead log that grows as it copies.
      const disk = space(dirname(file))
      const neededBytes = 2 * bytes + Math.max(VACUUM_MARGIN_BYTES, Math.ceil((disk?.totalBytes ?? 0) * VACUUM_MARGIN_SHARE))
      if (disk === undefined || disk.freeBytes < neededBytes) return { skippedBytes: bytes, freeBytes: disk?.freeBytes ?? 0, neededBytes }
      // With temp_store = FILE the temporary copy goes to SQLite's temporary folder, which can be another disk.
      const tempFolder = options.tempFolder ?? sqliteTempFolder()
      const temp = tempFolder === undefined ? undefined : space(tempFolder)
      if (tempFolder === undefined || temp === undefined || temp.freeBytes < bytes) {
        return { skippedBytes: bytes, freeBytes: temp?.freeBytes ?? 0, neededBytes: bytes, ...(tempFolder === undefined ? {} : { tempFolder }) }
      }
      // The rewrite holds the main thread, up to the busy timeout while another connection writes: ask once more.
      if (!idle()) return { stopped: true }
      // Changing temp_store drops the connection's temporary tables, including the knowledge search index.
      const started = performance.now()
      {
        using rewrite = new DatabaseSync(file, { timeout: pragma('busy_timeout') })
        rewrite.exec('PRAGMA temp_store = FILE; PRAGMA auto_vacuum = INCREMENTAL; VACUUM')
      }
      // Read the rewritten header so the live connection sees the new auto_vacuum mode.
      pragma('main.schema_version')
      return giveBack({ vacuumMs: Math.round(performance.now() - started) })
    }
    let left = pragma('freelist_count')
    while (left > 0) {
      this.database.exec(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`)
      const after = pragma('freelist_count')
      if (after >= left) break
      left = after
      await rest()
      // Busy: no checkpoint, which could hold the main thread; SQLite's own checkpoints catch up later.
      if (!idle()) return after > 0 ? { stopped: true } : {}
    }
    return giveBack({})
  }

  /**
   * The changes a computer with `vector` lacks, for a reader that takes checkpoints: live changes in full,
   * compacted ones with their value and original proof when the value is still needed, and as value-less
   * markers when it was superseded. Every sequence number is present, so the reader never waits on a hole.
   * @returns a plain list when nothing compacted is past `vector`.
   */
  syncBatch(scope: string, vector: Vector, limit = MAX_BATCH, forPush = false): OplogBatch {
    const cursor = cleanVector(vector)
    const count = Math.max(1, Math.min(Math.trunc(limit) || MAX_BATCH, MAX_BATCH))
    const live = this.sinceRows(scope, cursor, count, forPush)
    if (this.sinceCompacted === undefined || this.firstCompacted === undefined) return live.map(fromRow)
    const params = { $scope: scope, $limit: count, $sender: forPush ? this.node : null }
    const compacted = (Object.keys(cursor).length === 0
      ? this.firstCompacted.all(params)
      : this.sinceCompacted.all({ ...params, $cursor: JSON.stringify(cursor) })) as unknown as Array<CompactedRow & { payload: string | null }>
    if (compacted.length === 0) return live.map(fromRow)
    const rows: CompactedRow[] = [...compacted.map(row => ({ ...row, value: row.payload })), ...live]
    rows.sort((a, b) => a.lamport - b.lamport || (a.node < b.node ? -1 : a.node > b.node ? 1 : a.seq - b.seq))
    return { checkpoint: rows.slice(0, count).map(row => {
      if (row.value !== null) return fromRow({ ...row, value: row.value })
      const { value: _, signature: __, ...op } = fromRow({ ...row, value: 'null' })
      return { ...op, compacted: true }
    }) }
  }

  /** Whether the last change received from this author arrived without a signature. */
  lastChangeUnsigned(node: string): boolean {
    const live = this.lastSignature?.get(node)
    return live === undefined ? this.lastCompactedSignature?.get(node)?.unsigned === 1 : live.signature === null
  }

  private parse(scope: string, value: unknown): { op: OpMetadata; json: string } | undefined {
    if (typeof value !== 'object' || value === null) return undefined
    const raw = value as Record<string, unknown>
    if (!isName(raw['id']) || raw['scope'] !== scope || !isName(raw['node']) || !isCount(raw['seq']) || !isCount(raw['lamport'])) return undefined
    if (!isName(raw['entity']) || !isName(raw['entityId']) || !isName(raw['field']) || typeof raw['at'] !== 'string' || raw['at'].length > 64) return undefined
    if (raw['base'] !== null && !isName(raw['base'])) return undefined
    const signature = raw['signature']
    if (signature !== undefined && (typeof signature !== 'string' || signature.length === 0 || signature.length > LEGACY_PROOF_MAX_CHARS)) return undefined
    if (!('value' in raw) || raw['value'] === undefined) return undefined
    const json = JSON.stringify(raw['value']) as string | undefined
    if (json === undefined || json.length > valueLimit(raw['entity'], raw['field'])) return undefined
    return {
      json,
      op: {
        id: raw['id'], scope, node: raw['node'], seq: raw['seq'], lamport: raw['lamport'], entity: raw['entity'],
        entityId: raw['entityId'], field: raw['field'], base: raw['base'], at: raw['at'],
        ...(signature === undefined ? {} : { signature }),
      },
    }
  }

  private projectField(op: OpMetadata, json: string): boolean {
    const { scope, entity, entityId, field } = op
    const now = this.current(scope, entity, entityId, field)
    if (now === undefined || this.follows(op.base, now.op)) {
      this.show(op, json)
      if (now !== undefined) this.settle(op)
      return false
    }
    // Made without seeing the value shown here: keep both, and show the same one every node shows.
    const wins = op.lamport > now.lamport || (op.lamport === now.lamport && op.node > now.node)
    if (json === now.value || (entity === 'task' && field === 'statusAt')) {
      if (wins) this.show(op, json)
      return false
    }
    const kept = wins ? { op: op.id, value: json } : { op: now.op, value: now.value }
    const other = wins ? { op: now.op, value: now.value } : { op: op.id, value: json }
    const id = createHash('sha256').update([kept.op, other.op].sort().join('\0')).digest('hex').slice(0, 32)
    this.insertConflict.run(id, scope, entity, entityId, field, kept.op, kept.value, other.op, other.value, new Date().toISOString())
    this.keepCompacted?.run(now.value, now.op)
    if (wins) this.show(op, json)
    return true
  }

  /** Whether `op` is the full change behind a marker kept here without its value. */
  private isMarker(op: OpMetadata): boolean {
    const row = this.compactedMarker?.get(op.id) as MarkerRow | undefined
    return row !== undefined && row.current !== 1 && row.scope === op.scope && row.node === op.node
      && Number(row.seq) === op.seq && Number(row.lamport) === op.lamport && row.entity === op.entity
      && row.entity_id === op.entityId && row.field === op.field && row.base === op.base && row.at === op.at
  }

  /**
   * Store the value of a marker. It shows only where it continues what is shown here: a marker was already
   * replaced where it came from, so a late copy of it never opens a conflict or hides a newer value.
   */
  private fill(op: OpMetadata, json: string, report: ApplyReport, touched?: ChangedField[]): void {
    this.fillCompacted!.run(json, op.signature ?? null, op.signature === undefined ? 1 : 0, op.id)
    report.applied += 1
    // Task values are never sent as markers; a lease is only a timer and stays as it is.
    if (op.entity === ROLLBACK_GAP || op.entity === 'task') return
    const now = this.current(op.scope, op.entity, op.entityId, op.field)
    if (now !== undefined && !this.follows(op.base, now.op)) return
    touched?.push({ entity: op.entity, entityId: op.entityId, field: op.field, node: op.node, opId: op.id })
    this.projectField(op, json)
  }

  /** Skip superseded and refused values while keeping the original causal reference. */
  private follows(base: string | null, current: string): boolean {
    if (base === current) return true
    if (base === null || this.skippedBase === undefined) return false
    const visited = new Set<string>()
    while (base !== null && !visited.has(base)) {
      if (base === current) return true
      visited.add(base)
      const row = this.skippedBase.get(base) as { base: string | null } | undefined
      base = row?.base ?? null
    }
    return false
  }

  private recheckTaskReviews(scope: string, taskId: string, touched?: ChangedField[]): void {
    for (const { entity_id } of this.taskReviews.all(scope, JSON.stringify(taskId)) as Array<{ entity_id: string }>) {
      this.recheckReview(scope, entity_id, touched)
    }
  }

  /** Replay protected fields from authenticated history, including changes previously refused here. */
  private recheckReview(scope: string, entityId: string, touched?: ChangedField[], incomingId?: string): { refused: boolean; conflict: boolean } {
    const rows = this.reviewOps.all(scope, entityId) as unknown as Array<OpRow & { refused: number }>
    const before = touched ? this.reviewState.all(scope, entityId) as Array<{ field: string; op: string; node: string }> : []
    // The first authorized taskId in the shared replay order binds the request on every peer.
    this.clearReviewState.run(scope, entityId)
    this.clearReviewConflicts.run(scope, entityId)
    const changed = new Map<string, ChangedField>()
    let result = { refused: false, conflict: false }
    for (const row of rows) {
      const op = { ...row, entityId, signature: row.signature ?? undefined }
      const { field, node } = op
      const refused = this.fieldWriter(op, row.value) !== 'allowed'
      if (refused !== Boolean(row.refused)) {
        if (refused) this.insertRefusal!.run(row.id, scope)
        else this.clearRefusal!.run(row.id)
        if (row.id !== incomingId) changed.set(field, { entity: 'review', entityId, field, node })
      }
      const conflict = !refused && this.projectField(op, row.value)
      if (row.id === incomingId) {
        result = { refused, conflict }
        if (!refused) changed.set(field, { entity: 'review', entityId, field, node, opId: row.id })
      }
    }
    if (touched) {
      const after = this.reviewState.all(scope, entityId) as typeof before
      const previous = new Map(before.map(row => [row.field, row]))
      for (const { field, op, node } of after) {
        if (previous.get(field)?.op !== op && !changed.has(field)) changed.set(field, { entity: 'review', entityId, field, node })
        previous.delete(field)
      }
      for (const { field, node } of previous.values()) changed.set(field, { entity: 'review', entityId, field, node })
      touched.push(...changed.values())
    }
    return result
  }

  /** Keep the authenticated record for sequence and ancestry while leaving its value out of state and history. */
  private holdReach(op: OpMetadata, json: string, reach: ReachCheck | undefined, report: ApplyReport): boolean {
    if (reach === undefined || op.node === this.node || this.saveReach === undefined) return false
    if (op.field !== 'allow' && op.field !== 'access' && op.field !== 'folder' && op.field !== 'instructions') return false
    const value: unknown = JSON.parse(json)
    const change = sharedReachChange({ ...op, value }, () => {
      const current = this.current(op.scope, op.entity, op.entityId, op.field)
      return current === undefined ? undefined : JSON.parse(current.value) as unknown
    })
    if (change === undefined) return false
    const receipt = { ...op, peer: reach.peer, change }
    if (reach.delegated(op.node) && !this.inheritsCommands(op.base, change.commands)) {
      if (change.commands !== undefined) this.saveReach.run(op.id, op.scope, reach.peer, JSON.stringify(change), 1)
      reach.accepted.push(receipt)
      return false
    }
    this.insertRefusal!.run(op.id, op.scope)
    this.saveReach.run(op.id, op.scope, reach.peer, JSON.stringify(change), 0)
    reach.held.push(receipt)
    report.waiting += 1
    return true
  }

  private inheritsCommands(base: string | null, commands?: string[]): boolean {
    if (commands === undefined || base === null) return false
    const previous = this.operation.get(base) as OpRow | undefined
    if (previous === undefined) return true
    const value: unknown = JSON.parse(previous.value)
    return Array.isArray(value) && commands.some(command => value.includes(command))
  }

  private reachReceipt(row: ReachRow): ReachReceipt {
    return { id: row.id, scope: row.scope, node: row.node, entity: row.entity, entityId: row.entity_id,
      field: row.field, peer: row.peer, change: JSON.parse(row.change) as SharedReachChange }
  }

  heldReach(later: ReadonlySet<string>): ReachReceipt | undefined {
    const row = this.nextHeldReach?.get(JSON.stringify([...later])) as ReachRow | undefined
    return row === undefined ? undefined : this.reachReceipt(row)
  }

  answerReach(id: string, approve: boolean, touched: ChangedField[]): ReachReceipt | undefined {
    return this.transaction(() => {
      const row = this.findHeldReach?.get(id) as ReachRow | undefined
      if (row === undefined) return
      const receipt = this.reachReceipt(row)
      if (approve) {
        this.clearRefusal!.run(id)
        const op = fromRow(row)
        const now = this.current(op.scope, op.entity, op.entityId, op.field)
        // A later write, including a local restriction made while the question was open, stays in effect.
        if (now === undefined || now.lamport < op.lamport || (now.lamport === op.lamport && now.node < op.node)) {
          this.projectField(op, row.value)
          touched.push({ ...refusedChange(op), opId: id })
          if (receipt.change.commands !== undefined) {
            this.approveReach!.run(id)
            return receipt
          }
        }
      }
      this.removeReach!.run(id)
      return receipt
    })
  }

  approveReachCommands(scope: string, decide: (commands: string[]) => void): void {
    const receipts = this.approvedReach?.all(scope) as Array<{ op: string; change: string }> | undefined
    if (receipts === undefined || receipts.length === 0) return
    const commands = [...new Set(receipts.flatMap(row => (JSON.parse(row.change) as SharedReachChange).commands ?? []))]
    this.transaction(() => {
      for (const row of receipts) this.removeReach!.run(row.op)
      decide(commands)
    })
  }

  private applyOwnership(op: OpMetadata, json: string, claim: TaskOwnership, touched?: ChangedField[]): boolean {
    const { scope, entity, entityId } = op
    const before = this.ownership(scope, entityId)
    if (staleTaskWrite(before?.claim.counter, claim.counter)
      || (before?.claim.counter === claim.counter && before.id >= op.id)) return false
    const previous = this.current(scope, entity, entityId, 'ownerNode')
    const previousOwner: unknown = previous && JSON.parse(previous.value)
    const previousEpochs = before && this.taskEpochs(scope, entityId)
    this.retainTaskLease(scope, entityId, claim.repairLease)
    this.retainTaskLease(scope, entityId, claim.reclaimLease)
    this.show(op, json)
    if (previousEpochs) this.reprojectTaskWrites(op, previousEpochs, touched)
    const owner = this.current(scope, entity, entityId, 'ownerNode')
    const ownerOp = owner && this.operation.get(owner.op) as OpRow | undefined
    const laterLegacyMove = ownerOp?.field === 'ownerNode' && !taskWrite(ownerOp.id) && ownerOp.lamport > op.lamport
    if (!laterLegacyMove) {
      // A page of sync can end between the claim and its legacy assignment field.
      this.show({ ...op, field: 'ownerNode' }, JSON.stringify(claim.ownerNode))
      this.settle({ ...op, field: 'ownerNode' })
      touched?.push({ entity, entityId, field: 'ownerNode', node: op.node })
    }
    this.recheckTaskReviews(scope, entityId, touched)
    touched?.push({ entity, entityId, field: TASK_OWNERSHIP, node: op.node,
      ...(typeof previousOwner === 'string' && !laterLegacyMove && (before || previousOwner !== claim.ownerNode)
        ? { previousOwner } : {}),
    })
    return true
  }

  private reprojectTaskWrites(op: OpMetadata, previousEpochs: Map<string, TaskEpoch>, touched?: ChangedField[], legacy = false): void {
    const { scope, entity, entityId } = op
    // The winning claim may change which writes belong to this task's history.
    // Rebuild affected fields with the same fence used for incoming writes.
    const epochs = this.taskEpochs(scope, entityId)
    const history = this.ownedTaskOps.all(scope, entityId) as unknown as OpRow[]
    const rejected = new Set<string>()
    const fields = new Set<string>()
    for (const row of history) {
      // The winning claim below supplies the owner, subject to any later plain move.
      if (row.field === 'ownerNode') continue
      const write = taskWrite(row.id)
      if (!write) {
        if (legacy && FIELD_WRITERS.taskOwner.has(row.field) && beforeChange(op, row)
          && !this.writesWithoutClaim(scope, entityId, row)) {
          rejected.add(row.id)
          fields.add(row.field)
        }
        continue
      }
      const accepted = this.acceptsTaskWrite(epochs, row, write)
      if (!accepted) rejected.add(row.id)
      if (accepted !== this.acceptsTaskWrite(previousEpochs, row, write)) fields.add(row.field)
    }
    for (const field of fields) {
      this.database.prepare('DELETE FROM state WHERE scope = ? AND entity = ? AND entity_id = ? AND field = ?').run(scope, entity, entityId, field)
      this.database.prepare('DELETE FROM conflicts WHERE scope = ? AND entity = ? AND entity_id = ? AND field = ?').run(scope, entity, entityId, field)
      touched?.push({ entity, entityId, field, node: op.node })
    }
    for (const row of history) {
      if (fields.has(row.field) && !rejected.has(row.id)) {
        this.projectField({ ...row, entityId, signature: row.signature ?? undefined }, row.value)
      }
    }
  }

  /**
   * Take changes made on other nodes. Each lands once, in clock order; a
   * change whose earlier ones from the same node are missing waits.
   * @param scope - the scope the changes belong to.
   * @param incoming - changes as another node's `since` returned them.
   * @param touched - collects the fields that landed.
   * @param recovering - the original ids and sequences eligible for startup recovery.
   * @param sender - the sending computer's authenticated link id, when syncing over a link.
   * @param markers - set for a checkpoint batch: who may vouch for its value-less markers.
   * @param unauthorized - collects the changes refused because their author may not write the field.
   * @returns what happened to them.
   */
  apply(scope: string, incoming: readonly unknown[], touched?: ChangedField[], recovering?: ReadonlyMap<string, number>, sender?: string,
    markers?: MarkerSource, unauthorized?: RefusedChange[], reach?: ReachCheck): ApplyReport {
    name(scope, 'A scope')
    const report: ApplyReport = { applied: 0, known: 0, waiting: 0, refused: 0, conflicts: 0 }
    const refuse = (reason: RefusalReason, count = 1) => {
      report.refused += count
      const counts = report.refusedBy ??= {}
      counts[reason] = (counts[reason] ?? 0) + count
    }
    const refuseField = (op: OpMetadata, writer: Exclude<FieldWriter, 'allowed'>) => {
      this.insertRefusal!.run(op.id, scope)
      const pending = writer === 'pending' && this.refusedRequest?.get(scope, op.entityId) === undefined
      refuse(pending ? 'pendingReviewRequest' : 'unauthorizedField')
      if (!pending) unauthorized?.push(refusedChange(op))
    }
    const projectRequest = (op: OpMetadata) => {
      const { refused, conflict } = this.recheckReview(scope, op.entityId, touched, op.id)
      if (refused) {
        refuse('unauthorizedField')
        unauthorized?.push(refusedChange(op))
      } else {
        report.applied += 1
        if (conflict) report.conflicts += 1
      }
    }
    const claimDependent = (op: OpMetadata) => op.entity === 'task' && scope.startsWith('project:')
      && (op.field === TASK_OWNERSHIP || op.field === 'ownerNode' || taskWrite(op.id) !== undefined)
    const projectIncoming = (op: OpMetadata, json: string, recorded = false): boolean => {
      const task = op.entity === 'task' && scope.startsWith('project:')
      const claiming = task && op.field === TASK_OWNERSHIP
      const write = task ? taskWrite(op.id) : undefined
      const claim = claiming ? readTaskOwnership(JSON.parse(json)) : undefined
      const missing = (id: string | null | undefined) => id != null && (!this.knownOp.get({ $id: id }) || this.pendingClaim?.get(id))
      const base = recorded && op.base !== null ? this.opScope.get({ $id: op.base }) as { scope: string } | undefined : undefined
      if (base && base.scope !== scope) {
        this.clearClaim!.run(op.id)
        refuse('baseScope')
        return true
      }
      const writer = claimDependent(op) && (missing(op.base) || missing(write?.claimId)) ? 'pending'
        : claim ? this.claimWriter(op, claim.ownerNode, claim)
        : isReviewRequestField(op) ? 'allowed' : this.fieldWriter(op, json)
      const legacyMove = task && op.field === 'ownerNode' && !write
      const before = legacyMove && writer === 'allowed' ? this.taskEpochs(scope, op.entityId) : undefined
      if (!recorded) this.record(op, json)
      if (writer === 'pending' && claimDependent(op)) {
        if (!recorded) {
          this.insertRefusal!.run(op.id, scope)
          this.holdClaim!.run(scope, op.id)
          report.waiting += 1
        }
        return false
      }
      if (recorded) {
        this.clearClaim!.run(op.id)
        this.clearRefusal!.run(op.id)
      }
      if (writer !== 'allowed') {
        refuseField(op, writer)
        return true
      }
      if (claiming) {
        if (claim && this.applyOwnership(op, json, claim, touched)) report.applied += 1
        else {
          if (!claim) this.insertRefusal!.run(op.id, scope)
          refuse(claim ? 'staleClaim' : 'malformed')
          if (claim) report.staleTaskWrites = true
        }
        return true
      }
      if (isReviewRequestField(op)) {
        projectRequest(op)
        return true
      }
      if (this.holdReach(op, json, reach, report)) return true
      if (write) {
        const owner = this.ownership(scope, op.entityId)
        if (!this.acceptsTaskWrite(this.taskEpochs(scope, op.entityId), op, write)) {
          refuse('staleTaskWrite')
          report.staleTaskWrites = true
          return true
        }
        // A tagged owner field mirrors its claim for older peers.
        if (op.field === 'ownerNode' && (owner?.id !== write.claimId
          || this.current(scope, op.entity, op.entityId, op.field)?.value !== json)) {
          report.applied += 1
          return true
        }
      }
      report.applied += 1
      if (op.entity === ROLLBACK_GAP) return true
      const previousOwner = legacyMove ? this.taskOwner(scope, op.entityId) : undefined
      if (this.projectField(op, json)) report.conflicts += 1
      touched?.push({ ...refusedChange(op), opId: op.id,
        ...(previousOwner !== undefined && previousOwner !== this.taskOwner(scope, op.entityId) ? { previousOwner } : {}),
      })
      if (before) this.reprojectTaskWrites(op, before, touched, true)
      if (task && legacyReviewDependency(op)) this.recheckTaskReviews(scope, op.entityId, touched)
      return true
    }
    const parsed: Array<{ op: OpMetadata; json: string; superseded: boolean }> = []
    for (const value of incoming.slice(0, MAX_BATCH)) {
      const marker = markers !== undefined && sender !== undefined && this.hasCheckpoints && typeof value === 'object' && value !== null
        && 'compacted' in value && value.compacted === true
      const each = this.parse(scope, marker ? { ...value, value: null } : value)
      if (each === undefined) refuse('malformed')
      else if (marker && ('value' in value || each.op.signature !== undefined
        || (each.op.entity === 'task' && each.op.field !== TASK_LEASE)
        || !Number.isFinite(Date.parse(each.op.at)))) refuse('malformed')
      else parsed.push({ ...each, superseded: marker })
    }
    if (incoming.length > MAX_BATCH) refuse('batchLimit', incoming.length - MAX_BATCH)
    parsed.sort((a, b) => a.op.lamport - b.op.lamport || (a.op.node < b.op.node ? -1 : a.op.node > b.op.node ? 1 : a.op.seq - b.op.seq))
    let links: ReturnType<typeof savedNodeLinks> | undefined
    this.transaction(() => {
      for (const { op, json, superseded } of parsed) {
        // The full change behind a value-less marker brings back its value.
        const filling = !superseded && op.node !== this.node && this.isMarker(op)
        if (!filling && this.knownOp.get({ $id: op.id }) !== undefined) {
          report.known += 1
          continue
        }
        // An unsigned change, like a marker, can only be authenticated by its author's own link. This
        // person's own computers, and the computer that lent this one the project, may also send markers for
        // other authors; any other link, such as a guest, may not.
        if (op.signature === undefined && sender !== undefined && op.node !== sender && !(superseded && (markers === 'own' || markers === 'lender'))) {
          refuse(superseded ? 'untrustedMarker' : 'unsigned')
          continue
        }
        if (op.signature !== undefined) {
          links ??= this.identity?.links()
          const pinned = op.node === this.node ? this.identity?.localKey()?.jwk : links?.get(op.node)?.key
          if (this.insertSignature === undefined || !verifiesOplogProof(op.signature, op.node, opDigest(op, json), pinned)) {
            refuse('badSignature')
            continue
          }
        }
        if (filling) {
          if (isReviewRequestField(op)) {
            this.fillCompacted!.run(json, op.signature ?? null, op.signature === undefined ? 1 : 0, op.id)
            projectRequest(op)
            continue
          }
          const writer = this.fieldWriter(op, json)
          if (writer !== 'allowed') {
            this.fillCompacted!.run(json, op.signature ?? null, op.signature === undefined ? 1 : 0, op.id)
            refuseField(op, writer)
          } else if (this.holdReach(op, json, reach, report)) {
            this.fillCompacted!.run(json, op.signature ?? null, op.signature === undefined ? 1 : 0, op.id)
          } else this.fill(op, json, report, touched)
          continue
        }
        // Only an operation reserved by rollback recovery can be taken back from this node's own history.
        if (op.node === this.node && recovering?.get(op.id) !== op.seq) {
          refuse('ownChange')
          continue
        }
        const seen = this.seen(scope, op.node)
        // Another change already holds this number: the sender's copy is not the node's own.
        if (op.seq <= seen) {
          refuse('sequenceUsed')
          continue
        }
        const base = op.base === null ? undefined : this.opScope.get({ $id: op.base }) as { scope: string } | undefined
        if (base !== undefined && base.scope !== scope) {
          refuse('baseScope')
          continue
        }
        // An earlier change from the same node, or the change this one replaced, has not arrived yet.
        if (op.seq > seen + 1 || (op.base !== null && base === undefined && (!claimDependent(op) || superseded))) {
          report.waiting += 1
          continue
        }
        if (superseded) {
          this.insertCompacted!.run(op.id, scope, op.node, op.seq, op.lamport, op.entity, op.entityId, op.field, op.base, op.at)
          this.advance(op)
          report.applied += 1
          continue
        }
        timed(`db.write.${dbSubject(op.entity, op.field)}`, () => projectIncoming(op, json), { thresholdMs: 100 })
      }
      // Pending values advance the vector and relay like refused values. Replay when the evidence arrives.
      const pending = this.pendingClaims?.all(scope) as unknown as OpRow[] | undefined
      if (pending?.length) {
        let progressed: boolean
        do {
          progressed = false
          for (const row of pending) {
            if (this.pendingClaim!.get(row.id) && projectIncoming(fromRow(row), row.value, true)) progressed = true
          }
        } while (progressed)
      }
    })
    return report
  }

  /** Keep the original sequence numbers and clocks available for recovery. */
  deferRollback(ops: readonly RollbackOp[]): void {
    for (const { scope, seq, lamport } of ops) {
      this.deferredSeq.set(scope, Math.max(this.deferredSeq.get(scope) ?? 0, seq))
      this.deferredClock = Math.max(this.deferredClock, lamport)
    }
  }

  missingRollbackOps(ops: readonly RollbackOp[]): RollbackOp[] {
    return ops.filter(op => this.knownOp.get({ $id: op.id }) === undefined)
  }

  /** Keep sequence continuity for changes that can no longer be recovered. */
  reserveLost(ops: readonly RollbackOp[], recovery: string): number {
    return this.transaction(() => {
      const previous = this.database.prepare('SELECT COUNT(*) AS count FROM ops WHERE node = ? AND entity = ? AND entity_id = ?')
        .get(this.node, ROLLBACK_GAP, recovery) as { count: number }
      let lost = previous.count
      for (const op of ops) {
        if (this.knownOp.get({ $id: op.id }) !== undefined) continue
        // Peers still need contiguous sequences. The original id also satisfies
        // references from changes that were based on the missing record.
        const gap: OpMetadata = {
          ...op, node: this.node, entity: ROLLBACK_GAP, entityId: recovery,
          field: 'lost', base: null,
        }
        this.sign(gap, 'null')
        timed(`db.write.${ROLLBACK_GAP}`, () => this.record(gap, 'null'), { thresholdMs: 100 })
        lost += 1
      }
      return lost
    })
  }

  /** @returns the open conflicts in a scope, the newest first. */
  conflicts(scope: string, entity?: string, entityId?: string): ConflictView[] {
    const rows = this.database.prepare(`SELECT * FROM conflicts WHERE scope = ? AND closed_at IS NULL${entity === undefined ? '' : ' AND entity = ?'}${entityId === undefined ? '' : ' AND entity_id = ?'} ORDER BY at DESC`)
      .all(scope, ...(entity === undefined ? [] : [entity]), ...(entityId === undefined ? [] : [entityId])) as unknown as ConflictRow[]
    return rows.map(row => ({
      id: row.id, scope: row.scope, entity: row.entity, entityId: row.entity_id, field: row.field, at: row.at,
      kept: { op: row.kept_op, value: JSON.parse(row.kept_value) as unknown },
      other: { op: row.other_op, value: JSON.parse(row.other_value) as unknown },
    }))
  }

  /**
   * Settle a conflict with one of its two values. It is written as a new
   * change, so every node that shares the scope settles it too.
   * @param scope - the conflict's scope.
   * @param conflictId - which conflict.
   * @param choice - `kept` for the value shown now, `other` for the one it was chosen over.
   * @param origin - the trusted entry point for a protected change.
   * @param touched - collects the fields written or rebuilt.
   * @returns the change written.
   */
  resolve(scope: string, conflictId: string, choice: 'kept' | 'other', origin?: ProjectWriteOrigin, touched?: ChangedField[]): Op[] {
    const conflict = this.conflicts(scope).find(each => each.id === conflictId)
    if (conflict === undefined) throw new Error('That conflict is already settled.')
    if (scope.startsWith('project:') && origin !== 'window'
      && personApprovalField(conflict.entity, conflict.field, JSON.stringify(conflict[choice].value))) {
      throw new Error('Approve in the PerkOS Runtime window.')
    }
    return this.write(scope, conflict.entity, conflict.entityId, { [conflict.field]: conflict[choice].value }, origin, true, touched)
  }
}

export class Oplog extends Service {
  private readonly windowApproval = new AsyncLocalStorage<string>()

  /** Carry a window's approval through the asynchronous work for this task. */
  approveAtWindow<T>(taskId: string, approve: () => T): T {
    return this.windowApproval.run(taskId, approve)
  }
  static readonly inject = ['db', 'nodes']

  private readonly log: OpLog
  private incomingOwnComputer?: (id: string) => boolean
  private changes = 0
  private readonly scopeChanges = new Map<string, number>()
  /** Board timestamps are kept by entity so a field write refreshes only its own row. */
  private readonly changedTimes = new Map<string, Map<string, ChangedTimes>>()
  private pendingWrites?: Map<string, ChangedField[]>
  private readonly kept = new Map<string, Map<string, unknown>>()
  /** Open sync passes by scope and sender, with what they refused so far. */
  private readonly passes = new Map<string, { depth: number; refused: Map<string, RefusedTotal> }>()

  constructor(ctx: Context) {
    super(ctx, 'oplog')
    // The statistics worker provides a read-only database without a data directory.
    const { dataDir } = ctx.db
    const ownComputer = (id: string) => dataDir !== undefined && savedNodeLinks(dataDir).get(id)?.key != null
      && this.ctx.nodes.sharingFrom?.(id)?.syncWrites !== false
      && (this.ctx.nodes.takesOplogCheckpointsFrom?.(id) === true || this.incomingOwnComputer?.(id) === true)
    this.log = new OpLog(ctx.db.database, ctx.nodes.self().id, ctx.db.transaction, dataDir === undefined ? undefined : {
      localKey: () => this.ctx.nodes.key,
      links: () => savedNodeLinks(dataDir),
      ownComputer,
      projectAuthority: (id, projectId) => {
        const projects = this.ctx.get('projects')
        const lender = projects?.lender?.(projectId)
        if (id === this.ctx.nodes.self().id) {
          return projects?.projectMadeHere?.(projectId) === true || (lender !== undefined && ownComputer(lender))
        }
        if (ownComputer(id)) return true
        const grant = linkGrants.get(this.ctx.root)?.(id)
        return grant !== undefined && fullShare(grant) && lender === id
      },
    }, dataDir === undefined)
  }

  async [Service.init](): Promise<void> {
    if (this.ctx.db.dataDir === undefined) return
    // Nodes uses the shared log through the link API. Load its incoming-link checks after both modules start.
    const { ownedListeners } = await import('./nodes')
    this.incomingOwnComputer = id => ownedListeners.get(this.ctx.root)?.peers().some(peer => peer.id === id) === true
  }

  /** A number that moves on every change to the log, so a reader can keep what it read until then. */
  get generation(): number {
    return this.changes
  }

  /** The generation of this scope only. */
  scopeGeneration(scope: string): number {
    return this.scopeChanges.get(scope) ?? 0
  }

  private changed(scope: string, touched?: readonly ChangedField[]): void {
    this.changes += 1
    this.scopeChanges.set(scope, this.scopeGeneration(scope) + 1)
    this.kept.delete(scope)
    if (touched === undefined) this.changedTimes.delete(scope)
    else this.refreshChangedTimes(scope, touched)
    this.ctx.emit('oplog/changed', scope, touched)
    if (scope === 'global') {
      const computers = new Map<string, Set<string>>()
      for (const { entity, entityId, field } of touched ?? []) {
        if (entity !== 'node') continue
        const fields = computers.get(entityId)
        if (fields === undefined) computers.set(entityId, new Set([field]))
        else fields.add(field)
      }
      const changes: BoardChange[] = touched === undefined ? [{ topic: 'computers' }]
        : Array.from(computers, ([id, fields]) => ({ topic: 'computers', id, fields: [...fields] }))
      if (changes.length > 0) this.ctx.emit('board/changed', { projectId: '', revision: this.scopeGeneration(scope), changes })
    }
  }

  private refreshChangedTimes(scope: string, touched: readonly ChangedField[]): void {
    const cached = this.changedTimes.get(scope)
    if (cached === undefined) return
    for (const [key, { entity, field, dates }] of cached) {
      const ids = new Set(touched.filter(change => change.entity === entity && (field === undefined || change.field === field))
        .map(change => change.entityId))
      if (ids.size > 1 && ids.size >= dates.size) {
        cached.delete(key)
        continue
      }
      for (const id of ids) {
        const at = this.log.changedAt(scope, entity, field, id).get(id)
        if (at === undefined) dates.delete(id)
        else dates.set(id, at)
      }
    }
  }

  private keep<T>(scope: string, key: string, read: () => T): T {
    let kept = this.kept.get(scope)
    if (kept === undefined) {
      kept = new Map()
      this.kept.set(scope, kept)
    }
    if (!kept.has(key)) kept.set(key, read())
    return kept.get(key) as T
  }

  /** Collect related writes and notify readers once the transaction commits. */
  transaction<T>(run: () => T): T {
    const outer = this.pendingWrites
    const pending = new Map<string, ChangedField[]>()
    this.pendingWrites = pending
    let result: T
    try { result = this.ctx.db.transaction(run) }
    finally { this.pendingWrites = outer }
    for (const [scope, touched] of pending) this.notifyWrites(scope, touched)
    return result
  }

  private notifyWrites(scope: string, touched: ChangedField[]): void {
    if (!this.pendingWrites) {
      this.changed(scope, touched)
      return
    }
    const changes = this.pendingWrites.get(scope)
    if (changes) changes.push(...touched)
    else this.pendingWrites.set(scope, touched)
  }

  /** See `OpLog.write`. */
  write(scope: string, entity: string, entityId: string, fields: Record<string, unknown>, origin?: ProjectWriteOrigin): Op[] {
    const writer = origin ?? this.approvalOrigin(entity, entityId)
    const touched: ChangedField[] = []
    const commit = () => this.log.write(scope, entity, entityId, fields, writer, false, touched)
    const write = entity === 'task' && typeof fields.cloudRunIntent === 'string' ? () => this.ctx.db.withFullSync(commit) : commit
    const projectId = scope.startsWith('project:') ? scope.slice('project:'.length) : undefined
    const boardEntity = entity === 'task' || entity === 'project' || entity === 'cycle' || entity === 'review' || entity === 'merge-request'
    const taskCode = typeof fields['code'] === 'string' && entity === 'task' ? fields['code'] : undefined
    const ops = projectId && boardEntity
      ? timed(entity === 'task' ? 'task.write' : 'board.write', write, { projectId, taskCode, thresholdMs: 100 })
      : write()
    if (touched.length > 0) this.windowApproval.exit(() => this.notifyWrites(scope, touched))
    return ops
  }

  /** Write related records in one transaction and notify readers after commit. */
  writeBatch(scope: string, records: readonly { entity: string; id: string; fields: Record<string, unknown> }[], origin?: ProjectWriteOrigin): void {
    const touched: ChangedField[] = []
    this.ctx.db.transaction(() => {
      for (const { entity, id, fields } of records) {
        this.log.write(scope, entity, id, fields, origin ?? this.approvalOrigin(entity, id), false, touched)
      }
    })
    if (touched.length > 0) this.windowApproval.exit(() => this.notifyWrites(scope, touched))
  }

  private approvalOrigin(entity: string, id: string): 'window' | undefined {
    if ((entity === 'task' || entity === 'merge-request') && this.windowApproval.getStore() === id) return 'window'
  }

  has(scope: string, entity: string, entityId: string): boolean {
    return this.log.has(scope, entity, entityId)
  }

  get(scope: string, entity: string, entityId: string, field?: string): Record<string, unknown> | undefined {
    return this.log.get(scope, entity, entityId, field)
  }

  list(scope: string, entity: string, field?: string): Array<{ id: string; fields: Record<string, unknown> }> {
    return this.log.list(scope, entity, field)
  }

  scopes(): string[] {
    return this.log.scopes()
  }

  /** See `OpLog.history`. */
  history(scope: string, entity: string, field: string): Array<{ entityId: string; value: unknown; at: number }> {
    return this.log.history(scope, entity, field)
  }

  vector(scope: string): Vector {
    return this.log.vector(scope)
  }

  routerReclaimProof(scope: string, taskId: string, owner: string, counter: number, destination: string,
    agentId: string | undefined, at: number) {
    return this.log.routerReclaimProof(scope, taskId, owner, counter, destination, agentId, at)
  }

  routerReclaimReceipt(scope: string, taskId: string, receipt: string): boolean {
    return this.log.routerReclaimReceipt(scope, taskId, receipt)
  }

  reviewRepairLeaseExpired(scope: string, taskId: string, at: number): boolean {
    return this.log.reviewRepairLeaseExpired(scope, taskId, at)
  }

  taskLeaseCounter(scope: string, taskId: string): number {
    return this.log.taskLeaseCounter(scope, taskId)
  }

  signedHandoverOwner(scope: string, taskId: string, counter: number): boolean {
    return this.log.signedHandoverOwner(scope, taskId, counter)
  }

  routerHandoverReceipt(scope: string, taskId: string, receipt: string, counter: number, destination: string): boolean {
    return this.log.routerHandoverReceipt(scope, taskId, receipt, counter, destination)
  }

  routerPlacementRequest(scope: string, taskId: string, owner: string, counter: number | undefined) {
    return this.log.routerPlacementRequest(scope, taskId, owner, counter)
  }

  routerPlacementReceipt(scope: string, taskId: string, receipt: string, counter: number, destination: string,
    generation: string): boolean {
    return this.log.routerPlacementReceipt(scope, taskId, receipt, counter, destination, generation)
  }

  /** See `OpLog.taskHistory`. */
  taskHistory(scope: string, fields?: readonly string[]): Op[] {
    return this.log.taskHistory(scope, fields)
  }

  manualMergeResumeConsent(scope: string, taskId: string, approval?: string | ManualBaseMoveApproval): string | undefined {
    return this.log.manualMergeResumeConsent(scope, taskId, approval)
  }

  authored(scope: string, entity: string, entityId: string, node: string, fields: AuthoredFields = 'all'): Record<string, unknown> {
    return this.log.authored(scope, entity, entityId, node, fields)
  }

  authoredField(scope: string, entity: string, entityId: string, node: string, field: string): unknown {
    return this.log.authoredField(scope, entity, entityId, node, field)
  }

  /** See `OpLog.replaced`. */
  replaced(id: string): { value: unknown; base: unknown } | undefined {
    return this.log.replaced(id)
  }

  since(scope: string, vector: Vector, limit?: number): Op[] {
    return this.log.since(scope, vector, limit)
  }

  /** Changes for a push to a computer that cannot take checkpoints. See `OpLog.sinceContiguous`. */
  sinceForPush(scope: string, vector: Vector): Op[] {
    return this.log.sinceContiguous(scope, vector, MAX_BATCH, true)
  }

  /** Changes for a linked reader without the checkpoint protocol. See `OpLog.sinceContiguous`. */
  sinceContiguous(scope: string, vector: Vector, limit?: number): Op[] {
    return this.log.sinceContiguous(scope, vector, limit)
  }

  /** See `OpLog.syncBatch`. */
  syncBatch(scope: string, vector: Vector, limit?: number, forPush = false): OplogBatch {
    return this.log.syncBatch(scope, vector, limit, forPush)
  }

  /** Record what a linked computer has, so changes it holds can be compacted here. */
  acknowledge(scope: string, peer: string, vector: Vector): void {
    this.log.acknowledge(scope, peer, vector)
  }

  /**
   * Compact old changes every linked computer has, then give the freed space back to the disk.
   * @param reads - whether a linked computer may read a scope here; one that may not holds no copy to wait for.
   * @param idle - whether the computer is idle: checked before every chunk and before the space is given back,
   *   so neither the sweep nor the one-time rewrite of the file holds up work.
   * @returns how many changes moved, or would move on a dry run.
   */
  async compact(now: number, dryRun = false, reads?: (peer: string, scope: string) => boolean, idle?: () => boolean): Promise<number> {
    const { dataDir } = this.ctx.db
    if (dataDir === undefined) return 0
    const peers = [...savedNodeLinks(dataDir).keys()].filter(peer => peer !== this.log.node)
    const moved = await this.log.compact(now, scope => {
      const project = scope.startsWith('project:') ? scope.slice('project:'.length) : undefined
      if (project !== undefined && this.ctx.get('projects')?.isLocalOnly?.(project)) return []
      return reads === undefined ? peers : peers.filter(peer => reads(peer, scope))
    }, dryRun, { idle })
    if (!dryRun && moved > 0) {
      try {
        const { vacuumMs, freedBytes, skippedBytes, limitBytes, freeBytes, neededBytes, tempFolder } = await this.log.reclaim({ idle })
        const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024)
        if (vacuumMs !== undefined) {
          this.ctx.get('log')?.write('info', 'oplog.vacuumed', {
            msg: `Gave ${mb(freedBytes ?? 0)} MB of compacted changes back to the disk in ${vacuumMs} ms`,
            data: { durationMs: vacuumMs, ...(freedBytes === undefined ? {} : { freedBytes }) },
          })
        }
        if (skippedBytes !== undefined) {
          this.ctx.get('log')?.write('info', 'oplog.vacuum_skipped', limitBytes !== undefined ? {
            msg: `Kept the database file as it is: at ${mb(skippedBytes)} MB, rewriting it would take too long; SQLite reuses the freed space`,
            data: { bytes: skippedBytes, limitBytes },
          } : {
            msg: `Kept the database file as it is: rewriting its ${mb(skippedBytes)} MB needs ${mb(neededBytes ?? 0)} MB free ${tempFolder === undefined ? 'on its disk' : `in the temporary folder ${tempFolder}`}, and ${mb(freeBytes ?? 0)} MB is free; SQLite reuses the freed space`,
            data: { bytes: skippedBytes, freeBytes, neededBytes, ...(tempFolder === undefined ? {} : { tempFolder }) },
          })
        }
      } catch (error) {
        // Silent: the space comes back on the next sweep; the compacted log is already consistent.
        this.ctx.get('log')?.error('sync.oplog', 'oplog.ts reclaim', error, { expected: true })
      }
    }
    return moved
  }

  /**
   * Give free pages back to the disk even when no compaction moved anything: the housekeeping's weekly pass.
   * Same limits as after a compaction: no full rewrite of a large file or on a full disk, and small steps that
   * stop once `idle` says the computer is busy. Errors reach the caller.
   */
  reclaim(idle: () => boolean): ReturnType<OpLog['reclaim']> {
    return this.log.reclaim({ idle })
  }

  unsignedComputers(): Array<{ id: string; name: string }> {
    const { dataDir } = this.ctx.db
    if (dataDir === undefined) return []
    return [...savedNodeLinks(dataDir)].flatMap(([id, { name }]) =>
      id !== this.log.node && this.log.lastChangeUnsigned(id) ? [{ id, name: name ?? id }] : [])
  }

  /** See `OpLog.apply`. */
  apply(scope: string, incoming: readonly unknown[], sender?: string, markers?: MarkerSource): ApplyReport {
    const touched: ChangedField[] = []
    const unauthorized: RefusedChange[] = []
    const reach = this.reachCheck(sender)
    const report = this.log.apply(scope, incoming, touched, undefined, sender, markers, unauthorized, reach)
    this.refused(scope, unauthorized, sender)
    this.journalReachCheck(reach)
    if (report.applied > 0 || touched.length > 0) this.changed(scope, touched)
    return report
  }

  /**
   * Restore reserved operations; incoming links can answer after startup.
   * @param source - the computer that sent it, and who may vouch for any checkpoint markers.
   */
  recover(scope: string, incoming: readonly unknown[], own: ReadonlyMap<string, number>,
    source: { sender: string; markers?: MarkerSource }): ApplyReport {
    const touched: ChangedField[] = []
    const unauthorized: RefusedChange[] = []
    const reach = this.reachCheck(source.sender)
    const sender = source.markers === undefined ? undefined : source.sender
    const report = this.log.apply(scope, incoming, touched, own, sender, source.markers, unauthorized, reach)
    this.refused(scope, unauthorized, source.sender)
    this.journalReachCheck(reach)
    if (report.applied > 0 || touched.length > 0) this.changed(scope, touched)
    return report
  }

  private reachCheck(peer: string | undefined): ReachCheck | undefined {
    if (peer === undefined) return
    return { peer, delegated: author => author === peer && sharedReachDelegation.get(this.ctx.root)?.(peer) === true,
      held: [], accepted: [] }
  }

  private journalReachCheck(reach?: ReachCheck): void {
    if (reach === undefined) return
    for (const op of reach.held) this.journalReach(op, 'held')
    for (const op of reach.accepted) this.journalReach(op, 'accepted')
    if (reach.held.length > 0) this.ctx.emit('oplog/reachHeld')
  }

  heldReach(later: ReadonlySet<string>): ReachReceipt | undefined {
    return this.log.heldReach(later)
  }

  answerReach(id: string, approve: boolean): void {
    const touched: ChangedField[] = []
    const receipt = this.log.answerReach(id, approve, touched)
    if (receipt === undefined) return
    this.journalReach(receipt, approve ? 'accepted' : 'refused')
    if (touched.length > 0) this.changed(receipt.scope, touched)
  }

  approveReachCommands(scope: string, decide: (commands: string[]) => void): void {
    this.log.approveReachCommands(scope, decide)
  }

  private journalReach(op: ReachReceipt, outcome: 'held' | 'accepted' | 'refused'): void {
    const projectId = op.scope.startsWith('project:') ? op.scope.slice('project:'.length) : undefined
    this.ctx.get('log')?.write('info', `sync.reach_${outcome}`, {
      projectId, data: { peerNodeId: op.peer, author: op.node, field: op.field, opId: op.id },
    })
  }

  /**
   * Run one sync pass of `scope` with `sender`, which may apply several pages: the changes refused in all of
   * them are journaled together at the end, one line per author and field.
   */
  async syncPass<T>(scope: string, sender: string, run: () => Promise<T>): Promise<T> {
    const key = `${scope}\0${sender}`
    let pass = this.passes.get(key)
    if (pass === undefined) this.passes.set(key, pass = { depth: 0, refused: new Map() })
    pass.depth += 1
    try {
      return await run()
    } finally {
      pass.depth -= 1
      if (pass.depth === 0) {
        this.passes.delete(key)
        this.journalRefused(scope, pass.refused, sender)
      }
    }
  }

  private refused(scope: string, changes: readonly RefusedChange[], sender?: string): void {
    if (changes.length === 0) return
    const pass = sender === undefined ? undefined : this.passes.get(`${scope}\0${sender}`)
    const refused = pass?.refused ?? new Map<string, RefusedTotal>()
    for (const { entity, entityId, field, node } of changes) {
      const key = JSON.stringify([node, entity, field])
      const total = refused.get(key) ?? { entity, field, author: node, count: 0, entityIds: [] }
      total.count += 1
      if (total.entityIds.length < REFUSED_IDS && !total.entityIds.includes(entityId)) total.entityIds.push(entityId)
      refused.set(key, total)
    }
    // Outside a sync pass, such as a page another computer pushed, the page is the pass.
    if (pass === undefined) this.journalRefused(scope, refused, sender)
  }

  /** One line per author and field; the sync pass journals the totals. */
  private journalRefused(scope: string, refused: ReadonlyMap<string, RefusedTotal>, sender?: string): void {
    const log = this.ctx.get('log')
    const projectId = scope.startsWith('project:') ? scope.slice('project:'.length) : undefined
    for (const { entity, field, author, count, entityIds } of refused.values()) {
      log?.write('warn', 'sync.refused_change', {
        ...(projectId === undefined ? {} : { projectId }),
        msg: `Kept ${count === 1 ? 'a change' : `${count} changes`} to ${field} of ${entity} out of the shared data: ${author} may not write it.`,
        data: { entity, field, author, count, entityIds, ...(sender === undefined ? {} : { peerNodeId: sender }) },
      })
    }
  }

  deferRollback(ops: readonly RollbackOp[]): void {
    this.log.deferRollback(ops)
  }

  missingRollbackOps(ops: readonly RollbackOp[]): RollbackOp[] {
    return this.log.missingRollbackOps(ops)
  }

  reserveLost(ops: readonly RollbackOp[], recovery: string): number {
    return this.log.reserveLost(ops, recovery)
  }

  conflicts(scope: string, entity?: string, fresh = false): ConflictView[] {
    if (fresh) return this.log.conflicts(scope, entity)
    return [...this.keep(scope, `conflicts\0${entity ?? ''}`, () => this.log.conflicts(scope, entity))]
  }

  conflictsOf(scope: string, entity: string, entityId: string): ConflictView[] {
    return this.log.conflicts(scope, entity, entityId)
  }

  /** Open project settings conflicts in the same format as task conflicts. */
  projectConflicts(projectId: string): TaskConflict[] {
    return this.conflictsOf(`project:${projectId}`, 'project', projectId)
      .map(({ id, field, kept, other }) => ({ id, field, kept: kept.value, other: other.value }))
  }

  find(entity: string, entityId: string): { scope: string; fields: Record<string, unknown> } | undefined {
    return this.log.find(entity, entityId)
  }

  creators(scope: string, entity: string): Map<string, string> {
    return this.log.creators(scope, entity)
  }

  creatorOf(scope: string, entity: string, entityId: string): string | undefined {
    return this.log.creatorOf(scope, entity, entityId)
  }

  changedAt(scope: string, entity: string, field?: string, fresh = false): Map<string, string> {
    return new Map(this.changeDates(scope, entity, field, fresh))
  }

  changedAtOf(scope: string, entity: string, entityId: string, field?: string): string | undefined {
    const cached = this.changedTimes.get(scope)?.get(JSON.stringify([entity, field]))
    return cached ? cached.dates.get(entityId) : this.log.changedAt(scope, entity, field, entityId).get(entityId)
  }

  private changeDates(scope: string, entity: string, field?: string, fresh = false): ReadonlyMap<string, string> {
    let cached = this.changedTimes.get(scope)
    if (cached === undefined) {
      cached = new Map()
      this.changedTimes.set(scope, cached)
    }
    const key = JSON.stringify([entity, field])
    let times = cached.get(key)
    if (times === undefined || fresh) {
      times = { entity, field, dates: this.log.changedAt(scope, entity, field) }
      cached.set(key, times)
    }
    return times.dates
  }

  /** See `OpLog.forget`. */
  forget(scope: string): void {
    this.log.forget(scope)
    this.changed(scope)
  }

  /** See `OpLog.resolve`. */
  resolve(scope: string, conflictId: string, choice: 'kept' | 'other', origin?: ProjectWriteOrigin): Op[] {
    const touched: ChangedField[] = []
    const ops = this.log.resolve(scope, conflictId, choice, origin, touched)
    if (touched.length > 0) this.notifyWrites(scope, touched)
    return ops
  }
}
