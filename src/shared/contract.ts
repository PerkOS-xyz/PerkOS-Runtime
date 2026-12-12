import type { AgentAccessResult } from './agent-access'
import type { PersonalData } from './knowledge-scan'
import { isTrustedRoute } from './model-choice'
import type { ProjectTheme, ThemeTemplate } from './themes'

export interface PublishedThemeTemplate {
  id: string
  version: number
  theme: ThemeTemplate
}

export interface ThemeCatalogueResult {
  themes: PublishedThemeTemplate[]
  offlineSince?: number
}

export interface RuntimeThemeCatalogue {
  list(): Promise<ThemeCatalogueResult>
}

declare global {
  interface Window {
    runtimeThemeCatalogue?: RuntimeThemeCatalogue
  }
}
import type { ProposedReviewer } from './propose-reviewer'
import type { LogQuery, LogPage, LogResults } from './logs'
import type { BoardDelta, BoardSnapshot } from './board-events'
import type { PublicJwk } from './key'
import type { AgentAvatar } from './avatars'
import type { Asking } from './initiator'
import type { NoticePrefs } from './notice-prefs'
import type { Digest } from './reports'
import type { StatFacts } from './stats'
import type { RouterOverview } from './routing'

export type BuilderLimit = 'auto' | number
export const MAX_BUILDER_LIMIT = 25
export const DEFAULT_CLEANUP_GRACE_HOURS = 24

export function isCleanupGraceHours(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export type BuilderHold =
  | { kind: 'pressure'; reason?: 'temperature'; memoryFreePercent?: number; swapUsedPercent?: number }
  | { kind: 'load'; load: number; cores: number }
  | { kind: 'memory'; freePercent: number }
  | { kind: 'merge' }
  | { kind: 'work-folder'; reason: string }
  | { kind: 'disk'; reason: string }
  | { kind: 'limit'; limit: number }
  | { kind: 'installing' }

export interface BuilderStatus {
  cores: number
  load?: number
  limit: number
  running: number
  queued: number
  setting?: BuilderLimit
  hold?: BuilderHold
}

export interface WorkDisk {
  path: string
  name: string
  internal: boolean
  freeBytes: number
  totalBytes: number
}

export interface WorkFolderStatus {
  path: string
  defaultPath: string
  available: boolean
  disks: WorkDisk[]
}

/**
 * The contract between the core (Electron main) and every client (the window
 * today, a web or remote client later). Types only: no runtime code here.
 */

/** The model used or expected for a turn, with the evidence for that name. */
export interface RuntimeIdentity { model: string; modelSource?: 'reported' | 'flag' | 'default' | 'expected'; effort?: string; effortUnavailable?: boolean; cliVersion?: string }

/** A runtime report about a command. */
export type CommandOutcome = 'ran' | 'denied'

/** A bot the person created. Stored locally. */
export interface Bot {
  accessCheck?: AgentAccessResult
  /** Its latest build or chat reported a command ran. */
  commandOutcome?: 'ran'
  /** Stored command-denial evidence by project. Cleared when this agent runs a command. */
  commandDeniedUntil?: Record<string, number>
  id: string
  name: string
  /**
   * Role preset id (`assistant`, `researcher`, `builder`…) or free role text.
   * A new agent's avatar starts from it.
   */
  role: string
  /**
   * The agent's look from the PerkOS avatar system: an archetype id or a small photo.
   * The core gives every agent one; a client that meets an agent without one draws the role's default.
   */
  avatar?: AgentAvatar
  /**
   * The business this agent works for. Sparky has none: it coordinates every business.
   * A client that meets an agent without one shows it in every business.
   */
  orgId?: string
  /** Runtime id, such as `ollama`. */
  runtime: string
  /** Model id inside that runtime; empty means the runtime's default. */
  model: string
  /** Computed for the agent list on the computer that owns this agent. */
  routeClass?: RouteClass
  /** Preferred reasoning level; applied only when the selected model advertises levels. */
  effort?: string
  /** Let Runtime choose native reasoning effort for Codex builds. */
  codexAutoEffort?: boolean
  observedRuntime?: RuntimeIdentity
  /** Positive revision of the saved agent definition. Older linked computers may omit it. */
  profileVersion?: number
  /** Standing instructions sent as the system prompt. */
  instructions: string
  /** The most tokens the agent may use in a day, counted from midnight; none means no limit. */
  dailyTokens?: number
  createdAt: number
}

/** A business (an organization in PerkOS Cloud): its agents and its projects. */
export interface Org {
  id: string
  name: string
  /** The business created at first start; it cannot be removed. */
  isDefault: boolean
  createdAt: number
}

/** A project inside a business. Its tasks live on the project's board. */
export interface Cycle { id: string; number: number; startedAt: number; closedAt?: number }

export interface RouterSettings {
  excluded?: readonly string[]
  /** Computer and agent IDs joined by a colon. Omit to allow every builder. */
  builders?: readonly string[]
  mergerBuilds?: 'last' | 'never' | 'any'
}

export interface ProjectDecisions {
  at: number
  /** Project-level decisions have no task ID. */
  items: Array<Pick<import('./sparky-status').StatusItem, 'taskId' | 'name' | 'reason' | 'since' | 'causeCode'> & {
    personAction: string
  }>
}

/** The canonical GitHub repository approved for this project. */
export interface ProjectRepository {
  owner: string
  name: string
  revision: number
}

export type ProjectFolderStatus = 'ready' | 'missing' | 'moved' | 'mismatched' | 'unusable' | 'stale'

/** A live check by the computer that owns the folder. Paths stay on that computer. */
export interface ProjectFolderReadiness {
  version: 1
  projectId: string
  nodeId: string
  repository: ProjectRepository
  status: ProjectFolderStatus
}

export interface ProjectFolderProposal {
  version: 1
  projectId: string
  nodeId: string
  repository: ProjectRepository
  destination: string
  action: 'clone' | 'reuse'
}

export interface ProjectFolderVolume {
  kind: 'destination' | 'worktrees' | 'shared'
  path: string
  availableBytes: number
  requiredBytes: number
}

export interface ProjectFolderJob {
  id: string
  destination: string
  state: 'checking' | 'cloning' | 'verifying' | 'ready' | 'canceled' | 'failed' | 'interrupted'
  phase?: string
  percent?: number
  error?: string
}

export type ProjectFolderPreview =
  | { status: 'ready'; destination: string }
  | { status: 'confirm'; proposal: ProjectFolderProposal; volumes?: ProjectFolderVolume[]; consent?: string }
  | { status: 'blocked'; destination: string; reason: 'occupied' }
  | {
    status: 'blocked'
    destination: string
    reason: 'space'
    volumes: ProjectFolderVolume[]
  }

export interface Project {
  repository?: ProjectRepository
  /** The palette shared with other computers that work on this project. */
  theme?: ProjectTheme
  /** Business name retained in the shared project log. */
  sharedBusiness?: string
  cycles?: Cycle[]
  currentCycleId?: string
  key?: string
  id: string
  orgId: string
  name: string
  /** What the project is for, in one or two sentences. */
  goal: string
  /**
   * The folder on this computer its agents work in: their chats in the project
   * and its tasks read and change files there and run commands. None means they only talk.
   */
  folder?: string
  /** How far its agents may reach in that folder; `ask` when absent. */
  access?: AccessMode
  /** Each computer's agents start the board's ready tasks on their own; shared by every computer on the project. */
  rebalanceWaiting?: boolean
  /** Computer IDs left out of new builds for this project. */
  excludedBuildNodes?: string[]
  /** Computer and agent IDs joined by a colon. Applies only to build work. */
  excludedBuildAgents?: string[]
  excludedReviewAgents?: string[]
  autoRun?: boolean
  /**
   * Commands the person lets the project's agents run in Ask first besides
   * the build and test ones, such as `npm run e2e`; shared by every computer.
   * Only the commands in effect on this computer: approved here, or written here.
   */
  allow?: string[]
  /** Commands another computer allowed that wait for this computer's person. */
  allowWaiting?: string[]
  /** Commands another computer allowed that this computer's person declined; kept out of effect here. */
  allowDeclined?: string[]
  mergeSensitivePaths?: string[]
  mergeAfterApproval?: boolean
  mergeTrain?: boolean
  mergeMaxLines?: number
  /** Maximum diff size in characters for automatic merge after reviewer approval. */
  mergeMaxDiff?: number
  checkMinutes?: number
  /** Reclaim finished task folders on the computers that built them. On by default. */
  cleanupFinishedTasks?: boolean
  /** Hours to keep a merged task's checkout and local branch after it reaches Done. */
  cleanupGraceHours?: number
  /** Mask personal values in knowledge sent on Trusted online routes. Off by default. */
  sanitizeKnowledge?: boolean
  /** With cleanup of finished tasks off: the open offer to clean up the whole finished project. */
  cleanupOffer?: ProjectCleanupOffer
  merger?: { nodeId: string; agentId: string; name: string }
  router?: {
    nodeId: string
    name: string
    moves?: boolean
    settings?: RouterSettings
  }
  /** Computer IDs in routing and merging takeover order, as saved or defaulted by the project. */
  routingOrder?: string[]
  mergingOrder?: string[]
  takeoverComputerNames?: Record<string, string>
  review?: 'person' | 'reviewer'
  /** False when the person turned off Sparky moving stuck work on its own. */
  selfRepair?: boolean
  /** Let Sparky apply a scope or wait fix and send a stopped task back. Off by default. */
  fixStoppedTasks?: boolean
  learnAlone?: boolean
  /** Cap on tasks needing review. The merge queue cap is twice this value. Zero disables both. */
  reviewLimit?: number
  /** Default reviewer rounds per task before the project asks for help. */
  reviewRoundLimit?: number
  /** The desk it was made from; none for a project made by hand, which is its own custom desk. Shared by every computer. */
  desk?: import('./desks').DeskOrigin
  /** Who sits in each seat of its desk; shared by every computer on the project. */
  team?: import('./desks').ProjectSeat[]
  createdAt: number
  updatedAt: number
}

/** Board columns, as PerkOS Cloud names them. */
/** One shared board entity per review round. The reviewer writes progress; the owner applies it. */
/** A review as a task carries it to windows and other computers: without the review evidence. */
export type TaskReview = Omit<ReviewRecord, 'prompt' | 'diff' | 'promptTrims' | 'alternate'>

/** The decisions a reviewer may hand to the person. */
export type ReviewDecision = 'money' | 'security' | 'direction' | 'data' | 'scope'

export interface TaskAttempt {
  attemptId: string
  runId: string
  runNumber: number
  agentId: string
  /** Agent definition selected for this execution, when the executing computer supplies it. */
  agentProfileVersion?: number
}

export interface ContextTrim { window: number; budget: number; cut: Array<{ name: string; characters: number }> }

export interface ReviewRecord {
  /** Requests in one multipart review share its first request id. */
  part?: { group: string; index: number; total: number; files: string[]; retry?: boolean }
  /** Final results of a multipart review, retained on its first request. */
  parts?: Array<{ files: string[]; state: ReviewRecord['state']; reviewer: string; node: string; durationMs: number; note: string }>
  alternate?: { agentId: string; agentName: string; nodeId: string; nodeName: string; prompt: string; runtime?: string; deadlineMs?: number }
  /** Owner deadline, authoritative even if a disconnected reviewer answers later. */
  expiredAt?: number
  attempt?: TaskAttempt
  taskCode?: string
  observedRuntime?: RuntimeIdentity
  id: string
  projectId: string
  /** Reviewed task and ordinal in its history. */
  taskId: string
  round: number
  /** Reviewer identity and the computer that executes this round. */
  agentId: string
  agentName: string
  nodeId: string
  nodeName: string
  /** Runtime of the reviewing agent when the review was queued; absent on older records. */
  runtime?: string
  /** Milliseconds from start to the first line of output; absent when none came. */
  firstLineMs?: number
  /** Progress and verdict, written only by the reviewing computer. */
  /** `asked the person`: the reviewer asks the person for a decision of that kind (see `decision`). */
  state: 'queued' | 'reviewing' | 'approved' | 'sent back' | 'asked the person' | 'failed' | 'cancelled' | 'not started'
  /** Feedback, or the actual failure reason for the person. */
  note: string
  /** On a send-back: reason categories, main reason first. Absent on older records. */
  reasons?: string[]
  /** On an approval: what the person may look at after the merge, at most 600 characters. */
  look?: string
  /** On `asked the person`: the kind of decision only a person can make. Absent on records written under the old rules. */
  decision?: ReviewDecision
  /** The owner's file scope and the additional paths this review was asked to consider. */
  scopeBasis?: string
  scopeFiles?: string[]
  /** The reviewer's explanation of why all the additional paths are needed. */
  scopeReason?: string
  /** Queue, start and completion times in milliseconds since the epoch. */
  createdAt: number
  startedAt?: number
  /** Every execution start, oldest first; absent on older records. */
  starts?: number[]
  finishedAt?: number
  /** Fingerprint of source task fields; a changed task invalidates the verdict. */
  source: string
  /** Work tree captured when review was requested; absent on older or folder-less reviews. */
  tree?: string
  /** Allowed duration in milliseconds; absent on older records. */
  deadlineMs?: number
  /** Bounded evidence supplied by the owner computer. */
  prompt: string
  /** Reductions made to the queued review evidence before delivery. */
  promptTrims?: ContextTrim[]
  /** Added and deleted lines in the reviewed diff; used to size the deadline. */
  changedLines?: number
  /** Owner-selected reader budget, kept only for review records without covers. */
  diffLimit?: number
  /** A review of only the files the builder resolved after main conflicted with the approved change `from`. */
  resolves?: { from: string; files: string[] }
  /** Owner’s digest of the requested diff. Null represents an invalid stored value. */
  covers?: { chars: number; sha: string } | null
  /** Reviewer’s digest of the diff supplied to its model. */
  read?: { chars: number; sha: string }
  /** Full diff stored when the reviewer's context window was unknown at scheduling time. */
  diff?: string
}

/** Read on demand only; never saved in audit records. */
export interface TaskDiffVersion {
  reviewPatch?: { id: string; revision: string }
  name: string
  comparedWith: string
  tree?: string
  reason?: string
  files: TaskDiffFile[]
  omitted: string[]
}

export type TaskStatus = 'Backlog' | 'In progress' | 'Review' | 'Done'

export type TaskPriority = 'High' | 'Medium' | 'Low'

/** A check run on a task's work, or a link that shows it, such as its pull request. */
export interface ProofImage { id: string; name: string; width: number; height: number }

export interface BlockedProof {
  command: string
  reason: string
  path: 'app' | 'person'
}

export interface ProofShot {
  size: string
  view: string
  chat?: 'open' | 'closed'
  team?: 'open' | 'closed' | 'minimized'
  density?: 'full' | 'compact'
}

export interface ProofCaptureRun {
  taskId: string
  runId?: string
  taskCode?: string
  attemptId: string
  runNumber: number
  computer: string
}

export interface MediaSettings {
  image: 'off' | 'local'
  render: 'off' | 'ffmpeg'
  origin: string
  model: string
}

export interface TaskMedia {
  path: string
  recipe: string
  recipeHash: string
  mime: 'image/png' | 'video/mp4'
  hash: string
  bytes: number
  engine: string
  captionsHash?: string
}

export interface TaskProof {
  /** The owner journal's receipt for a completed local command. */
  executionReceipt?: string
  media?: TaskMedia
  /** Computer that executed this suite. */
  computer?: string
  timedOut?: true
  reusedFrom?: number
  savedMs?: number
  /** Reason the capture tool could not produce proof. */
  captureToolFailure?: string
  ownFailedFiles?: string[]
  untouchedFailedFiles?: string[]
  image?: ProofImage
  capture?: ProofCaptureRun & (
    | { shot: ProofShot; browserPhase?: never }
    | { browserPhase: 'before' | 'after'; runId: string; shot?: never }
  )
  status: 'passed' | 'failed' | 'skipped'
  label: string
  /** Git tree verified by this passing project check. */
  tree?: string
  /** The command that ran, such as `npm test`. */
  command?: string
  note?: string
  at: number
}

/** One field of a task changed on two computers at once: both values are kept until the person picks one. */
export interface TaskConflict {
  id: string
  field: string
  /** The value every computer shows now. */
  kept: unknown
  /** The value it was chosen over. */
  other: unknown
}

/**
 * Where the run of a task is, on the computer that does it: `awaiting_merge`
 * once its approved work is a pull request, `held` when the person stopped it,
 * `failed` after two failed runs in a row. A board that runs on its own does
 * not start held or failed tasks again; the person does.
 */
/** Who sent a task's work back to its builder. */
export type FeedbackBy = 'person' | 'reviewer' | 'sparky'

export type DispatchState = 'prerequisite_wait' | 'command_retry' | 'after_update' | 'queued' | 'working' | 'awaiting_merge' | 'held' | 'failed'

export interface TaskDiffFile {
  path: string
  oldPath?: string
  state: 'added' | 'changed' | 'renamed' | 'deleted' | 'in conflict'
  diff: string
}

export interface TaskFolderEntry {
  name: string
  path: string
  kind: 'file' | 'folder'
  size: number
  state?: TaskDiffFile['state']
  reason?: string
}
export interface TaskFileRead {
  path: string
  text?: string
  hash?: string
  reason?: 'protected' | 'size-limit' | 'binary' | 'unsupported'
  changedLines?: number[]
}

export interface TaskDiff {
  versions?: TaskDiffVersion[]
  reviewedAndMerged?: 'same' | 'different'
  computer: { id: string; name: string }
  agent?: { id: string; name: string }
  branch?: string
  base?: string
  head?: string
  uncommitted?: boolean
  /** Unix milliseconds, on the computer that attempted the read. */
  readAt: number
  pr?: string
  files: TaskDiffFile[]
  reason?: 'empty' | 'no-folder' | 'missing-folder' | 'unreachable' | 'failed' | 'size-limit'
    | 'access-denied' | 'owner-required' | 'sync-required' | 'review-changed'
  message?: string
  omitted: string[]
}

/**
 * One card on a project's board, optionally assigned to one of the business's
 * agents. Every computer that works on the project shows the same board; the
 * computer whose agent does a task is its owner, and only it records the run.
 */
export interface TaskNote {
  id: string
  text: string
  author: string
  at: number
  state: 'queued' | 'delivered' | 'recorded'
  kind?: 'send-back'
  reviewRevision?: string
  reviewAnchor?: import('./review-feedback').ReviewFeedbackAnchor
}

export interface MergeTurnOverruns {
  nodeId: string
  head: string
  base?: string
  count: number
  checkMinutes: number
}

export interface MergeGroup {
  base: string
  heads: string[]
  tree: string
  passed: boolean
  at: number
  nodeId: string
}

export interface Routine {
  id: string
  projectId: string
  name: string
  prompt: string
  acceptance?: string
  files?: string[]
  agentId: string
  ownerNode: string
  every: { kind: 'hours'; hours: number } | { kind: 'daily'; hour: number; minute: number }
  enabled: boolean
  createdAt: number
  lastRunAt?: number
  lastTaskId?: string
}

export type RoutineDraft = Omit<Routine, 'id' | 'projectId' | 'createdAt' | 'lastRunAt' | 'lastTaskId'> & { id?: string }

export interface TaskPlanBrief {
  prompt: string
  acceptance: string
  files: string[]
}

export type TaskPlanning = {
  attemptId: string
  revision: string
  request: string
} & (
  | { state: 'running' }
  | { state: 'accepted'; brief: TaskPlanBrief }
  | { state: 'clarification' | 'failed'; notice: string }
  | { state: 'split'; slices: Array<TaskPlanBrief & { name: string }> }
)

/** The reviewer's approval of a submission, pending the person's decision. */
export interface TaskReviewApproval {
  reviewId: string
  source: string
  tree?: string
  at: number
}

export type ListenerSource = { kind: 'local-webhook' } | {
  kind: 'github'
  repository: string
  repositoryId: number
  binding: ListenerCloudBinding
} | { kind: 'email'; inbox: ListenerMailInbox }

/** Opaque identifiers for a provisioned, read-only connection. */
export interface ListenerMailInbox {
  providerId: string
  accountId: string
  inboxId: string
}

/** Runtime adapter v1. IDs are opaque strings of at most 256 characters. */
export interface ListenerCloudBinding {
  accountId: string
  projectId: string
  nodeId: string
  listenerId: string
  /** Never reuse a revision after configuration changes, including pause or resume. */
  revision: string
  /** Changes when the ingress endpoint or its sender credentials are rotated. */
  ingressId: string
}

export interface ListenerCloudEnvelope {
  version: 1
  binding: ListenerCloudBinding
  /** Stable across retries and rotation for the same event on this listener. */
  eventId: string
  /** Unix milliseconds set by the ingress when it accepts the event. */
  receivedAt: number
  expiresAt: number
  fields: Partial<Record<ListenerField, string>>
  /** Original GitHub headers and base64 body, carried by the authenticated transport. */
  github?: { event: string; deliveryId: string; signature: string; body: string }
}

export type ListenerCloudAvailability =
  | { state: 'available' }
  | { state: 'unavailable'; reason: string }
export type ListenerAction =
  | { kind: 'board-task'; agentId: string; prompt: string }
  | { kind: 'wake-sparky'; prompt: string }
export type ListenerField = 'event' | 'environment' | 'action' | 'number' | 'sender' | 'verifiedsender' | 'subject' | 'received'

export interface Listener {
  id: string
  projectId: string
  ownerNode: string
  name: string
  source: ListenerSource
  rule: string
  action: ListenerAction
  enabled: boolean
  createdAt: number
}

/** The address on the owning computer and whether a signing key has been issued. */
export interface ListenerWebhookEndpoint {
  url: string
  keyIssued: boolean
}

/**
 * The key is returned only when issued or rotated. Use it as a UTF-8 string
 * for HMAC-SHA256 over the exact bytes of timestamp + LF + delivery ID + LF + body.
 * Send the Unix timestamp in seconds in X-PerkOS-Timestamp, the stable delivery ID
 * in X-PerkOS-Delivery, and sha256=<lowercase hex digest> in X-PerkOS-Signature.
 */
export interface ListenerWebhookKey extends ListenerWebhookEndpoint {
  keyIssued: true
  key: string
}

export type ListenerDraft = Pick<Listener, 'name' | 'rule' | 'action'> & {
  id?: string
  source: { kind: 'local-webhook' | 'github' } | { kind: 'email'; inboxId: string }
}

export interface ListenerEvent {
  source: ListenerSource['kind']
  fields: Partial<Record<ListenerField, string>>
}

export type ListenerOutcome =
  | { status: 'queued' | 'paused' | 'expired' | 'no-match' | 'destination-unavailable' | 'dispatch-failed' }
  | { status: 'cloud-received' }
  | { status: 'test-match' | 'test-no-match' | 'wake-reserved' | 'wake-interrupted' }
  | { status: 'sparky-woke'; noteId: string }
  | { status: 'handed-off'; taskId: string }

export interface ListenerRun {
  id: string
  projectId: string
  listenerId: string
  receivedAt: number
  outcome: ListenerOutcome
}

export interface ListenerTestResult {
  run: ListenerRun
  preview?: { name: string } & (
    | Extract<ListenerAction, { kind: 'board-task' }>
    | (Extract<ListenerAction, { kind: 'wake-sparky' }> & { fields: ListenerEvent['fields'] })
  )
}

/** Evidence checked when work with a Git branch or pull request is closed. */
export type TaskCompletion =
  | { kind: 'pull-request'; pr: string }
  | { kind: 'branch-in-main'; branch: string; head: string }
  | { kind: 'closed-without-merge' }

export interface RepairedMergeChecks {
  consent: string
  approval: string
  failedKey: string
  failedBase: string
  failedAt: number
  labels: string[]
  checkedBase: string
  checkedAt: number
}

export type MergeBaseMove = { baseRef: string; previousBase: string; observedBase: string }
export type ManualBaseMoveApproval = MergeBaseMove & { approval: string }

type ManualMergeResume = { repository: string; branch: string; base: string; approvalAt?: number; approvalBy?: string; runId?: string }
  & (
    | { retryAt: number; repairedChecks?: never; turn?: never; baseMove?: never }
    | { retryAt?: never; repairedChecks: RepairedMergeChecks; turn?: never; baseMove?: never }
    | { retryAt?: never; repairedChecks?: never; turn: { approval: string; consent: string; tree: string }; baseMove?: never }
    | { retryAt?: never; repairedChecks?: never; turn?: never; baseMove: ManualBaseMoveApproval & { consent: string; tree: string } }
  )

/** The selected merger recorded the exact request before sending it to the provider. */
export interface MergeSubmission {
  receiptId: string
  requestId: string
  pr: string
  head: string
  baseRef: string
  actor: string
  at: number
  automatic?: { approvalAt: number; repository: string; branch: string }
  /** The protected manual wait that permitted resumption. Base is the tip checked before sending. */
  resumedManual?: ManualMergeResume
  train?: {
    repository: string
    base: string
    commit: string
    tree: string
    groupBase: string
    groupHeads: string[]
    groupTree: string
  }
}

export type OwnerMergeSubmission = Pick<MergeSubmission, 'receiptId' | 'pr' | 'head' | 'baseRef' | 'at' | 'train'> & {
  approval: string
  repository: string
  branch: string
  /** Base tip observed in the checked merge turn before submission. */
  base: string
  commit?: string
}

export interface Task {
  /** The owner's durable intent to run this card at its enrolled Cloud authority. */
  cloudRunIntent?: string
  /** This build requires its explicitly approved linked inference reservation. */
  linkedInference?: true
  /** Identity of the notice left when no builder can take this task. */
  commandBlockId?: string
  /** Automatic retries after a refused shell edit in the current build. */
  editRetries?: number
  /** The most recent build's command reports, keyed by its attempt run ID. */
  commandAttempt?: { id: string; denied: boolean; ran: boolean }
  attempt?: TaskAttempt
  /** Consecutive model connection drops in this build. A null time means retries are exhausted. */
  connectionRetry?: { drops: number; at: number | null }
  waitNotice?: string
  notes?: TaskNote[]
  observedRuntime?: RuntimeIdentity
  cycleId?: string
  code?: string
  id: string
  projectId: string
  name: string
  /** What the agent should do. */
  prompt: string
  /** Project-relative paths this task expects to change. */
  files?: string[]
  status: TaskStatus
  completion?: TaskCompletion
  planning?: TaskPlanning
  reviewApproval?: TaskReviewApproval
  /** The current Done status came from closing a replaced review. */
  reviewClosed?: true
  /** When the task entered its current column, in milliseconds. */
  statusAt?: number
  /** Used to attribute an unassigned task to one computer. */
  createdOn?: string
  priority: TaskPriority
  /** The agent, on the owner computer. */
  agentId?: string
  /** The agent's name, for computers that cannot see that agent. */
  agentName?: string
  /** The computer whose agent does the task, and its name as last known. */
  ownerNode?: string
  ownerName?: string
  /** Increases when the task gets a new owner. */
  ownerCounter?: number
  /** Assignment explicitly pinned by a person or program. */
  pin?: { nodeId: string; agentId?: string }
  placement?: { at: number }
  route?: {
    moves: number
    at: number
    runtime?: string
    last: Array<{
      at: number
      from: string
      fromName: string
      to: string
      toName: string
      agentName?: string
      rule: string
      text: string
      receipt?: string
    }>
  }
  /** Tasks that must be Done before this one starts. */
  parents?: string[]
  /** The tasks whose waits the person kept when deleting them. */
  deletedParents?: Array<Pick<Task, 'id' | 'name' | 'code'>>
  /** Tasks in other projects, with their last known status. */
  outsideWaits?: { projectId: string; taskId: string; label: string; status: TaskStatus | 'unknown'; blockedBy?: 'closed-without-merge' | 'deleted' }[]
  /** The smaller tasks Sparky split it into: it is done when they are. */
  splitInto?: string[]
  /** Automatic size recovery already attempted for this change. */
  changeSize?: { chars: number; lines: number; files: number }
  scopeRetried?: true
  sizeRepair?: 'retried' | 'split' | 'handed' | 'sized'
  /** The original task when this task continues as its first part. */
  splitFrom?: { name: string; prompt: string; acceptance?: string }
  /** What must be true for the work to count as done. */
  acceptance?: string
  /** The checks run on the work, and links that show it. */
  proof?: TaskProof[]
  blockedProof?: BlockedProof[]
  /** While the owner computer runs it. */
  dispatchState?: DispatchState
  /** The pull request the work went to. */
  pr?: string
  /** Plain summary written for the pull request, at most 600 characters. */
  changeSummary?: string
  /** Commit shipped by Approve, shared with the merger computer. */
  approvalBy?: string
  approvedHead?: string
  /** After main conflicted with the approved change: what the approval covered, until the resolution is reviewed. */
  catchUp?: { from: string; tree: string; main: string; files: string[]; reviewer: string; reviewedAt: number; diffLimit?: number }
  /** Builder run and time captured when this head was approved. */
  mergeApproval?: { at: number; attempt?: TaskAttempt }
  diffStart?: string
  diffBase?: string
  /** What the checks that failed before the merge printed, for the builder who has to fix them. */
  mergeCheckOutput?: string
  /** Passing checks verified for the pull request this task’s owner merged. */
  mergeChecks?: { pr: string; passed: number }
  mergeCheckReuse?: string
  /** Runs in a row that failed. */
  failures?: number
  /** Shared review rounds, written by the reviewing computer, displayed on this task. */
  mergeTurn?: { startedAt: number; expiresAt: number; computer: string }
  mergeTurnWait?: { since: number; holder?: string; holderSince?: number }
  mergeTurnOverruns?: MergeTurnOverruns
  mergeGroup?: MergeGroup
  mergeTrain?: { computer: string; position: number; size: number; state: 'checking' | 'passed' | 'failed' | 'unavailable'; expiresAt: number }
  mergeRequest?: { submission?: MergeSubmission; sensitiveApprovals?: string[]; mergeTurnOverruns?: MergeTurnOverruns; id: string; head: string; pr: string; summary: string; state: string; reason: string; mergeCheckOutput?: string; mergeCheckReuse?: string; checksPassed?: number; mergedBy?: string; mergedAt?: number; mergeAttemptRecorded?: boolean; tries?: number; blockedAt?: number; retryAt?: number; checksWithout?: Task['checksWithout']; resumeManualMerge?: boolean }
  /** The owner recorded the reviewer-approved submission before contacting the provider. */
  ownerMergeSubmission?: OwnerMergeSubmission
  reviews?: TaskReview[]
  /** Merge checks that also failed on the default branch. */
  checksWithout?: { key: string; base: string; checks: string[]; firstError: string; at: number; since?: number }
  /** Times the owner merged this reviewer-approved task again by itself, and when last. Clears with the approval. */
  mergeAgain?: { tries: number; at: number }
  /** Number of reviewer send-backs; approvals do not consume a round. */
  reviewRounds?: number
  /** Times main conflicted with a reviewed task and its builder resolved it; separate from reviewRounds. */
  catchUps?: number
  conflictFiles?: string[]
  conflictCardRepair?: string
  reviewRoundLimit?: number
  /** What Sparky did when it granted one more round. */
  reviewRoundLimitNote?: string
  /** Last review before the rounds restarted. */
  reviewRoundsResetAfter?: string
  /** Stable failure reason covered by this health task. */
  healthCause?: string
  uncountedReviews?: string[]
  /** Why a person is needed. */
  reviewRetry?: { source: string; attempts: number; version: string; reviewer: string; invalidReviewers?: string[]; timeoutReviewers?: string[]; timeoutRuntimes?: string[]; model?: string; contextWindow?: number; failed?: boolean }
  /** What Sparky did to move the task when it was stuck, written by the owner computer. */
  repair?: TaskRepair
  firstStartedAt?: number
  rebalanceNotice?: string
  reviewNotice?: string
  /** When the current retryable merge notice was recorded. */
  reviewNoticeAt?: number
  /** Deterministic id of the pending review record. */
  reviewAttempt?: string
  /** Captured diff size displayed while waiting for review. */
  reviewDiffSize?: string
  reviewDiffCut?: boolean
  reviewTree?: string
  /** Display name of the approving reviewer. */
  reviewedBy?: string
  /** Computer that ran the approving review. */
  reviewedOn?: string
  /** Approval time in Unix milliseconds. */
  reviewedAt?: number
  editedAt?: number
  editedFiles?: string[]
  /** What the approving reviewer said to look at after the merge: a report for the person, never a question. */
  lookAfterMerge?: { note: string; reviewer: string; at: number }
  /** Fields changed on two computers at once, waiting for the person. */
  conflicts?: TaskConflict[]
  /** The agent's finished work from its last run, waiting in Review or kept once Done. */
  result?: string
  supportDeliveries?: import('./support').SupportDelivery[]
  /** File metadata captured at hand-in for recent attempts in a plain folder. */
  folderDeliveries?: import('./folder-delivery').FolderDelivery[]
  /** Acceptance evidence recorded by the reviewer against saved deliveries. */
  folderCriterionEvidence?: import('./folder-delivery').FolderDeliveryEvidence[]
  reviewCriterionEvidence?: import('./review-criterion-evidence').ReviewCriterionEvidence[]
  /** Comments are tied to a delivery and are never instructions for the agent. */
  reviewComments?: import('./review-comments').ReviewComment[]
  /** Why the last run stopped without a result. */
  error?: string
  /** Up to eight recent send-back notes; emptied once a rule is proposed or matched. */
  sendBackNotes?: string[]
  /** The latest send-back note and its author. */
  feedback?: string
  feedbackBy?: FeedbackBy
  /**
   * Who added the task and who had it started last, as the journal writes them: `person`, `person:<device>`,
   * `reviewer`, `sparky`, or for a linked computer `computer:<node id>` followed, when that computer said who was
   * behind it there, by `/` and one of the others (`computer:<node id>/person:<device>`). A device's name is free
   * text and always last. Absent when nobody is known, never guessed. Every computer that works on the project
   * reads the same, so each can tell work a person set going from work that runs on its own.
   */
  createdBy?: string
  startedBy?: string
  /** Keep resumed builds of a guest-started task on project knowledge. */
  projectOnlyKnowledge?: true
  /** GitHub owner/repo recorded by the host before the task's agent starts. */
  pushRepo?: string
  /** The branch and working copy kept for this task's runs. */
  branch?: string
  worktree?: string
  createdAt: number
  updatedAt: number
}

/** A task an agent is on now, or waiting for its turn. Gone once the run ends. */
export interface WorkState {
  attemptId?: string
  runId?: string
  taskId: string
  projectId: string
  agentId: string
  state: 'queued' | 'working'
  /** The task code, or its name for older tasks. */
  taskLabel?: string
  /** The kind of work, independent of the latest tool action. */
  phase?: 'review' | 'checks'
  /** The answer so far. */
  text: string
  /** When the current run began working, in milliseconds since the Unix epoch. */
  startedAt?: number
  /** When the agent last moved, including streamed prose. Never refreshed on replay. */
  activityAt?: number
  /** Sanitized latest tool action, or Thinking between tools. */
  activity?: string
}

/**
 * Where knowledge lives: `global` is what Sparky and every agent know across the
 * businesses; a project's scope is what its team knows and decided.
 */
export interface KnowledgeScope {
  /** `global`, or `project:<projectId>`. */
  id: string
  kind: 'global' | 'project'
  label: string
  orgId?: string
  projectId?: string
  /** Effective label when requested by a linked Knowledge view. */
  privacyLabel?: KnowledgePrivacyLabel
  /** Its folder inside the knowledge folder, such as `My business/Launch day`. */
  folder: string
  notes: number
  /** How many notes each category has, most first. */
  categories: Array<{ category: string; count: number }>
}

/** One note, as a list shows it. */
export interface KnowledgeNoteView {
  id: string
  scopeId: string
  title: string
  category: string
  /** Effective label when requested by a linked Knowledge view. */
  privacyLabel?: KnowledgePrivacyLabel
  /** Its file inside the knowledge folder. */
  path: string
  updatedAt: number
  /** Where it came from: `person`, `task:<id>`, `agent:<id>`… */
  source?: string
  /** Local review of a synced note. Older sync records may lack the computer's identity. */
  review?: {
    computer?: { id: string; name?: string }
    /** The version the person must review before accepting it. */
    pendingRevision?: string
  }
  excerpt: string
  links?: { scopeId: string; id: string }[]
  backlinks?: { scopeId: string; id: string }[]
  related?: { scopeId: string; id: string }[]
}

/** One note with its text. */
export interface KnowledgeNote extends KnowledgeNoteView {
  body: string
}

/**
 * Where a note may go, least strict first: Open goes to any model route, Trusted to this computer's trusted routes
 * (`runtimes.trustedRoutes`), Private to local routes only. The strictest of a note's own label and its scopes' wins.
 */
export const KNOWLEDGE_PRIVACY_LABELS = ['open', 'trusted', 'private'] as const
export type KnowledgePrivacyLabel = typeof KNOWLEDGE_PRIVACY_LABELS[number]
/** The label of a scope or note nobody labelled: existing knowledge stays Open until the person labels it. */
export const DEFAULT_KNOWLEDGE_PRIVACY: KnowledgePrivacyLabel = 'open'

/** Whether notes with this label may go to the route under the computer's trust settings. */
export function labelAllows(label: KnowledgePrivacyLabel, routeClass: RouteClass | undefined, trusted: readonly RouteClass[]): boolean {
  if (label === 'private') return routeClass === 'local'
  if (label === 'trusted') return isTrustedRoute(routeClass, trusted)
  return true
}

/** What a privacy label is set on. */
export interface KnowledgePrivacyTarget {
  kind: 'scope' | 'note'
  /** A note id, or a scope id: `global`, `business:<orgId>` or `project:<projectId>`. */
  id: string
}

/** This computer's own privacy labels. They are kept in its data folder, never in the notes, and never synced. */
export interface KnowledgePrivacy {
  /** By scope id. A scope with no entry has `DEFAULT_KNOWLEDGE_PRIVACY`. */
  scopes: Record<string, KnowledgePrivacyLabel>
  /** By note id. A note with no entry has only its scopes' labels. */
  notes: Record<string, KnowledgePrivacyLabel>
  /** The labels could not be read: every note counts as Private until the file is fixed or replaced. */
  unreadable?: true
}

export interface NodeUnlinkCleanup {
  notes: Array<{ id: string; scopeId: string; scope: string; title: string }>
  syncHistory: boolean
  revision: string
  /** The list could not be read. Retry with the empty revision to request a fresh offer. */
  unavailable?: true
}

/** A note to write: a new one, or the one with this id. */
export interface KnowledgeDraft {
  id?: string
  title: string
  category?: string
  body: string
}

/** A file that changed in a project's repository. */
export interface GitFile {
  path: string
  /** Original path of a rename. */
  oldPath?: string
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflict'
  /** Already staged for the next commit. */
  staged: boolean
}

/** Where a project's folder stands in git. */
export interface GitStatus {
  /** False when the folder is not a git repository. */
  repo: boolean
  branch?: string
  /** The branch work starts from and pull requests go to, such as main. */
  base?: string
  /** The branch it tracks on origin, once pushed. */
  upstream?: string
  /** Commits here that origin does not have, and the other way round. */
  ahead: number
  behind: number
  files: GitFile[]
  /** `owner/repo` when origin is on GitHub. */
  github?: string
}

/** A pull request on GitHub. */
export interface GitPullRequest {
  baseRefName?: string
  headRefOid?: string
  mergedAt?: string | null
  mergedBy?: string | null
  number: number
  url: string
  /** `OPEN`, `MERGED` or `CLOSED`. */
  state: string
  title: string
}

/** A conversation inside a project, as a list of projects shows it. */
export interface ProjectThread {
  chatId: string
  /** The agent whose own chat it is in the project; none for the project chat. */
  botId?: string
  /** "Project chat", or the agent's name. */
  title: string
  /** The last message, or when an answer started. */
  at: number
  /** `working`: an answer is running now; `waiting`: it asks the person to approve something. */
  state?: 'working' | 'waiting'
}

/** A project at a glance: who works on it now and what waits for the person, on this computer or a linked one. */
export interface ProjectOverview {
  folderProvisioning?: true
  folderReady?: boolean
  projectId: string
  orgId: string
  name: string
  folder?: string
  /** Agents answering in its chats or working its tasks now. */
  working: number
  /** What waits for the person: approvals its agents asked for, and finished work in Review. */
  waiting: number
  waitingSince?: number
  /** Its conversations, the ones with something happening first, then the newest. */
  threads: ProjectThread[]
  updatedAt: number
}

/** Where a project's plan is, with PerkOS Cloud's names: the person approves it, then it becomes tasks. */
export type PlanState = 'plan_proposed' | 'approved' | 'materialized'

/** One task of a plan. On approval it becomes a task on the board under the same id. */
export interface PlanTask {
  id: string
  name: string
  prompt: string
  /** What must be true for the work to count as done. */
  acceptance: string
  priority: TaskPriority
  /** Repository-relative files this task expects to change. */
  files?: string[]
  /** Plan tasks this one starts after. */
  deps: string[]
  waitReasons?: Record<string, string>
  /** The computer that does it, and its agent; with no agent, Sparky there picks one. */
  ownerNode?: string
  ownerName?: string
  agentId?: string
  agentName?: string
}

/**
 * A project's plan, shared by every computer on the project: Sparky drafts
 * it from the goal and the agents on each computer, the person edits and
 * approves it, and then it becomes the board's tasks, once.
 */
export interface ProjectPlan {
  id: string
  projectId: string
  state: PlanState
  tasks: PlanTask[]
  /** Changes Sparky made when reading the draft. */
  notes?: string[]
  /** The computer whose Sparky drafted it. */
  byName: string
  createdAt: number
}

/** Who leads a project now: the computer whose Sparky plans it and decides what to do with a task that keeps failing. */
export interface ProjectLead {
  holder: string
  holderName: string
  /** The turn ends then unless the lead plans or decides again. */
  until: number
}

/**
 * One message between the computers of a project and the person, as PerkOS
 * Cloud names them: a computer escalates a task that failed twice to the
 * lead; the lead's Sparky gives it to another agent, or asks the person.
 */
/** The emergency stop: when it holds, nothing starts on its own on any linked computer. */
export interface EmergencyStop {
  stopped: boolean
  /** The computer that pressed it last. */
  by?: string
  at?: number
}

/** Sparky's repairs of one task, counted per app version. */
export interface TaskRepair {
  version: string
  /** Repairs in this version. */
  count: number
  /** Signatures already acted on, newest last. */
  done: string[]
  /** When each recent repair happened, for the project's daily budget. */
  times: number[]
  /** Files already sent back after a commit secret check refused them. */
  secretFiles?: string[]
  /** What Sparky did last, in one sentence, shown on the card. */
  note: string
  /** The reviewer to ask last on the next review, as `nodeId:agentId`. */
  avoid?: string
  /** The reviewer to ask first, as `nodeId:agentId`. */
  prefer?: string
  /** This repair must run on the task owner’s computer. */
  localReviewNotice?: string
}

/** A button on a message for the person, which Sparky carries out. */
export type CoordinationAction =
  | { kind: 'keep-latest'; label: string; nodeId: string }
  | { kind: 'add-reviewer'; label: string; nodeId: string; agent: ProposedReviewer }
  | { kind: 'drop-wait'; label: string; parentId: string; blockerId?: string }
  | { kind: 'review-again'; label: string }
  | { kind: 'accept-rule'; label: string; rule: string }
  | { kind: 'add-builder-files'; label: string; files: string[]; revision: string }

export interface CoordinationMessage {
  id: string
  kind: 'escalation' | 'question'
  from: string
  fromName: string
  /** `lead` for whoever leads, `person` for the person. */
  to: 'lead' | 'person'
  taskId?: string
  key?: string
  text: string
  /** Settled: the lead decided, or the person dealt with it. */
  ok?: boolean
  /** What was decided, in one sentence. */
  answer?: string
  settledBy?: string
  /** One action Sparky can take when the person presses it. */
  action?: CoordinationAction
  /** The long part (a reviewer's note, a notice), folded under the headline in `text`. */
  detail?: string
  /** Asked while the task sat in Review: it settles itself once the task leaves Review. */
  review?: boolean
  ts: number
}

/** The agents of one computer as it announces them to the others, and how busy it is. */
export interface RosterNode {
  version?: string
  /** Forced update drain; relayed so indirect peers do not assign new reviews. */
  updateDraining?: boolean
  diskHeld?: boolean
  /** Online neighbors; shared-log review requests can travel through these nodes. */
  reachable?: string[]
  nodeId: string
  name: string
  /** `business` is the business an agent works for, none for every business; `sparky` marks the coordinator. */
  agents: Array<{ id: string; name: string; role: string; runtime?: string; business?: string; sparky?: boolean; contextWindow?: number; accessLevels?: readonly AccessMode[]; commandDeniedUntil?: Record<string, number>; accessCheck?: AgentAccessResult }>
  /** Projects configured for Full access on this computer. */
  fullAccessProjects?: string[]
  /** Tasks its agents work on now or wait to. */
  busy: number
}

/** Bound the extra task hints carried by an existing project-folder readiness read. */
export const FOLDER_READY_ACCESS_CHECK_LIMIT = 50

export interface FolderReadyAccessChecks {
  ready: true
  projectId: string
  ownerNode: string
  checks: Array<{ taskId: string; ownerCounter: number; notice: string; retryAt: number }>
}

export interface BuildWait {
  ownerNode: string
  notice: string
  /** Future access check scheduled by the owner for this project. */
  accessCheckRetryAt?: number | undefined
  move?: { ownerNode: string; ownerName: string; agentId: string; agentName: string } | undefined
}

/** A task Sparky proposes for a project; nothing is added until the person accepts it. */
export interface PlannedTask {
  name: string
  prompt: string
  priority: TaskPriority
  files?: string[]
  agentId?: string
}

/** A new task, or changes to one. With `agentId`, `ownerNode` says which computer that agent is on; this one when absent. */
export type TaskDraft = Pick<Task, 'projectId' | 'name'> & Partial<Pick<Task, 'prompt' | 'status' | 'priority' | 'agentId' | 'ownerNode' | 'parents' | 'acceptance' | 'healthCause' | 'files'>> & {
  waitNote?: string
  pin?: boolean
  outsideWaits?: { projectId: string; task: string }[]
}

/** A node of the local knowledge graph: the system's businesses, agents, projects, tasks and models. */
export interface GraphNode {
  id: string
  /** `chat`: a conversation the system keeps, with an agent or about a project. */
  type: 'sparky' | 'business' | 'agent' | 'project' | 'task' | 'model' | 'chat'
  label: string
  /** The business it belongs to, so a click can open it there. */
  orgId?: string
  /** For agents and models: whether they can answer now. For tasks: the column. */
  state?: string
  /** For tasks: the team finished work on it, which the system now keeps. */
  learned?: boolean
  /** A line to show on hover: the finished work, or how long a conversation is. */
  detail?: string
}

export interface GraphLink {
  source: string
  target: string
  kind: 'works for' | 'belongs to' | 'on' | 'assigned to' | 'thinks with' | 'coordinates' | 'talked with' | 'about'
}

/** A conversation to pick up, from any business. */
export interface RecentChat {
  botId: string
  orgId?: string
  at: number
  /** The last message, shortened. */
  snippet: string
  fromAgent: boolean
}

type WorkloadResult = Awaited<ReturnType<typeof import('../coordinator/workload').workload>>
export interface HomeWorkload {
  load: WorkloadResult['charts'][0]
  openTasks: WorkloadResult['charts'][4]
  openTaskGroups: NonNullable<WorkloadResult['openTaskGroups']>
  computers: WorkloadResult['computers']
  tasks: WorkloadResult['tasks']
  idleReason?: string
  waitingGroups?: import('./builder-idle').WaitingGroup[]
  idleNotice?: string
}

export interface ProjectHome {
  components: import('./desks').HomeComponent[]
  /** Board task names by column, supplied for the development flow. */
  flow?: Record<TaskStatus, Pick<Task, 'id' | 'name'>[]>
  repository: boolean
  problems: { failed: number; sentBack: number; mergeBlocked: number }
  pullRequests: number
  merges: number
  mergedToday?: number
}

/** A project to pick up, from any business. */
export interface ProjectProgress {
  projectId: string
  orgId: string
  name: string
  total: number
  done: number
  doneToday: number
  review: number
  working: number
  building?: Array<Pick<Task, 'id' | 'code' | 'name' | 'ownerNode' | 'ownerName' | 'agentName'>>
  home?: ProjectHome
  /** The agents with tasks on the board. */
  agentIds: string[]
  at: number
}

/** An agent's share of the work, across every project. */
export interface AgentLoad {
  botId: string
  backlog: number
  working: number
  review: number
  done: number
  /** The task the agent is on now. */
  current?: string
}

/** What Home shows: where to pick up, and the system as a graph. */
export interface HomeSummary {
  pausedReviewers?: { nodeId: string; agentId: string; nodeName: string; agentName: string }[]
  chats: RecentChat[]
  /** Every project, the most recently active first. */
  projects: ProjectProgress[]
  agents: AgentLoad[]
  /** Work waiting for the person's review, from any business. */
  review: Array<import('./needs-you').NeedsYouItem & { orgId: string; agentId?: string }>
  rulesToReview?: { projectId: string; id: string; rule: string; since: number; tasks: string[] }[]
  graph: { nodes: GraphNode[]; links: GraphLink[] }
}

/** One check the app runs as it starts, shown on the welcome screen. */
export interface StartupCheck {
  id: string
  label: string
  state: 'waiting' | 'running' | 'ok' | 'warn'
  /** What the check found, in one sentence. */
  detail: string
}

/** The person using the app. There is no account; the name labels them in the window and is what Sparky calls them. */
export interface Profile {
  name: string
  /** False until the person has been asked, the first time the app opens, what to call themselves and this computer. */
  introduced: boolean
}

/** Fields a person sets when creating or editing a bot. */
export type BotDraft = Omit<Bot, 'id' | 'createdAt' | 'observedRuntime' | 'commandOutcome' | 'commandDeniedUntil' | 'accessCheck' | 'routeClass' | 'profileVersion'>

/** Whether a runtime can answer now. */
export type RuntimeState = 'unavailable' | 'needs-setup' | 'busy' | 'ready'

/** One thing the person can do about a runtime, shown as a button. */
export interface RuntimeAction {
  id: string
  label: string
  primary?: boolean
  /** Opens this URL in the browser instead of calling the runtime. */
  href?: string
  /** For an action that removes something: the button asks once more before it acts, and this is what it says then. */
  confirm?: string
}

/**
 * What the built-in runtime reports for the screen where a person chooses a local model: what this computer has,
 * and where each model the app offers stands on it. Sizes are in GB, ready to show: a file in the GB it is sold
 * in, memory in the GB the system reports. The screen formats them and decides nothing.
 */
export type LocalMemoryProfile = 'balanced' | 'low-memory'

export interface BuiltinView {
  /** The limits for the next model start. Older nodes may omit these. */
  execution?: { profile: LocalMemoryProfile; slots: number; context: number; pending: boolean }
  computer: {
    /** The chip's name as the system gives it, such as "Apple M2 Max". */
    chip?: string
    /** "macOS", "Windows", "Linux", or what the system calls itself. */
    system: string
    arch: string
    /** True on Apple Silicon, where the larger models are offered. */
    appleSilicon: boolean
    memoryGb: number
    /** How much of the memory a local model may use. */
    budgetGb: number
    /** Snapshot from the computer's load sampler. Older nodes may omit it. */
    freeMemory?: { gb: number; at: number }
    /** Free disk where the models are kept; absent when it could not be read. */
    freeDiskGb?: number
    /** Why no local model can run on it, when none can. */
    blocked?: string
  }
  /** A download is running. One runs at a time. */
  busy: boolean
  sections: { id: 'heretic' | 'uncensored'; accepted: boolean; acceptedAt?: number; models: number }[]
  /** The visible catalog models, largest first. */
  models: BuiltinModelView[]
  vision?: 'missing' | 'downloading' | 'next-start' | 'ready'
}

/** One local model as the screen lists it. */
export interface BuiltinModelView {
  id: string
  label: string
  section: 'regular' | 'heretic' | 'uncensored' | 'custom'
  /** The publisher's repository. */
  source: string
  /** The model this variant was made from, when applicable. */
  base?: string
  /** Format reported by the catalog filename, when recognizable. */
  quantization?: string
  /** Seen to load and answer on the pinned engine. */
  tested: boolean
  sizeGb: number
  /** It always reasons before it answers, so its answers start a moment later. */
  thinks: boolean
  /** The memory it was seen to take while running, on a computer that gives it the context it was measured with. */
  usesGb?: number
  /** What the rule counts for it: its file plus the reserve. */
  needMemoryGb: number
  /** The free disk it still needs: what is left to download, plus the margin. */
  needDiskGb: number
  /** What is on disk of it: the whole file, or what a download that stopped left. */
  haveGb: number
  /** The whole file is here and verified. */
  onDisk: boolean
  /** It answers for this computer. */
  inUse: boolean
  /** The one the app recommends for this computer: the largest tested model that fits. */
  recommended: boolean
  fitsMemory: boolean
  fitsDisk: boolean
  /** Set while it is loaded in memory. */
  loaded?: { context: number }
  download?: { state: 'running' | 'paused' | 'failed'; percent?: number; failure?: string }
  /** Why this computer cannot run it at all: too little memory, or a system the larger models are not offered on. */
  unavailable?: 'memory' | 'system'
}

/** A model advertised by a runtime’s CLI. */
export interface RuntimeModel {
  slug: string
  displayName: string
  contextWindow: number
  effortLevels?: string[]
}

/** User-key providers and PerkOS LLM belong to paid-api, including user-key providers with a free tier. */
export type RouteClass = 'local' | 'own-vendor' | 'paid-api' | 'free'

/** What the screen shows about a runtime. Every runtime names itself. */
export type LocalInferenceProtocol = 'chat' | 'responses' | 'messages'

export interface LocalInferenceConnection {
  origin: string
  key: string
}

export const LOCAL_INFERENCE_RESERVATION = {
  durationMs: 5 * 60_000,
  requests: 8,
  maxOutputTokens: 512,
  maxBodyBytes: 32 * 1024,
  requestTimeoutMs: 30_000,
} as const

export interface LocalInferenceReservation {
  id: string
  model: string
  expiresAt: number
  requestsLeft: number
  linkedClient?: { name: string; fingerprint: string; requestLimit: number }
}

export type LocalInferenceReservedConnection = LocalInferenceReservation & LocalInferenceConnection

export interface LocalInferenceReservationUsage {
  id: string
  model: string
  state: 'active' | 'ended' | 'restarted'
  admitted: number
  completed: number
  failed: number
  cancelled: number
  upstreamRequests: number
  upstreamElapsedMs: number
  /** Engine-reported usage for completed generations in this reservation. */
  tokenUsage?: { counted: number; unreported: number; input: number; output: number }
}

/** The hash covers the UTF-8 bytes of JSON.stringify(receipt) as exported. */
export interface LocalInferenceReceiptExport {
  receipt: {
    version: 1
    usage: LocalInferenceReservationUsage
    pendingRequests: number
  }
  sha256: string
}

export interface LinkedInferenceDeskView {
  enabled: boolean
  seats: Array<{ id: string; name: string; agentName: string }>
  providers: Array<{ id: string; name: string }>
  tasks?: Array<{ id: string; name: string; code?: string; selection: string }>
  reservation?: { nodeId: string; seatId: string; model: string; expiresAt: number; requestsLeft: number; contextWindow: number; releasePending?: true; inUse?: true }
}

export const LOCAL_INFERENCE_RESERVATION_CHANGED = 'perkos:inference-reservation-changed'

export interface LocalInferenceApi {
  status(): Promise<LocalInferenceConnection | null>
  start(): Promise<LocalInferenceConnection>
  stop(): Promise<null>
  test(protocol: LocalInferenceProtocol): Promise<string>
  reservation(): Promise<LocalInferenceReservation | null>
  onReservationChanged?(listener: () => void): () => void
  reservationUsage(): Promise<LocalInferenceReceiptExport | null>
  exportReservationUsage(sha256: string): Promise<boolean>
  reserve(): Promise<LocalInferenceReservedConnection>
  revokeReservation(id: string): Promise<boolean>
  linkedDesk(projectId: string): Promise<LinkedInferenceDeskView>
  requestLinkedDesk(projectId: string, seatId: string, nodeId: string): Promise<LinkedInferenceDeskView>
  checkLinkedDesk(projectId: string): Promise<LinkedInferenceDeskView>
  releaseLinkedDesk(projectId: string): Promise<LinkedInferenceDeskView>
  startLinkedDeskTask(projectId: string, taskId: string, selection: string): Promise<LinkedInferenceDeskView>
}

export interface RuntimeStatus {
  /** The only class the default choice can route to, including fallbacks. Omitted when unknown. */
  routeClass?: RouteClass
  /** The only class each provider/model choice can route to, including fallbacks when disconnected. */
  providerRouteClasses?: Record<string, RouteClass>
  /** Advertised classes for individual models, when an endpoint serves a mix of deployments. */
  modelRouteClasses?: Record<string, RouteClass>
  /** Project access levels this runtime supports for builds. */
  accessLevels?: readonly AccessMode[]
  /** Agents on this runtime can work in a folder with tools. */
  tools?: boolean
  /** How to set it up, in order, while it is not installed. */
  steps?: Array<{ text: string; command?: string }>
  /** Providers of this runtime resting after they failed, and why. */
  cooling?: Array<{ label: string; until: number; reason: string }>
  id: string
  label: string
  /** Where answers come from, for example "On this computer". */
  where: string
  /** True when answers are produced on this computer and never leave it. */
  local: boolean
  /** True when answers come through the person's own subscription CLI, such as Claude Code. */
  subscription?: boolean
  state: RuntimeState
  /** One sentence a person can act on. */
  detail: string
  models: string[]
  cliVersion?: string
  /** Levels accepted by the installed CLI for explicit and alias model ids. */
  effortLevels?: string[]
  aliasModels?: Record<string, string>
  modelCatalog?: RuntimeModel[]
  /** The runtime’s advertised default model. */
  defaultModel: string
  actions: RuntimeAction[]
  progress?: { label: string; percent?: number }
  /** For the built-in model: this computer and its local models, for the screen that lists them. */
  builtin?: BuiltinView
  /** For a subscription: its CLI's state, the vendor's login command, and the last connection test. */
  cli?: { installed: boolean; signedIn: boolean; connected: boolean; login: string; tested?: { ok: boolean; text: string } }
}

/** A group on the Connections screen. Free providers come first; subscriptions and agents follow. */
export type ConnectionSection = 'free'

/** What the Connections screen shows about one provider. Keys never leave the core. */
export interface ConnectionView {
  providerId: string
  label: string
  section: ConnectionSection
  /** `none` connects with one click; `key` asks the person to paste a key. */
  method: 'none' | 'key'
  /** One sentence on what the provider offers. */
  summary: string
  /** Where the person gets a key, for `key` providers. */
  keyUrl?: string
  /** How a key from this provider starts, shown in the empty field. */
  keyPlaceholder?: string
  /** What to know before connecting, such as how the provider uses messages. */
  caveat?: string
  /** `on`: connected and checked. `error`: connected once, and `detail` says what to do now. */
  state: 'off' | 'on' | 'error'
  detail?: string
  /** Models the last check listed. */
  models: string[]
}

/** One message in a bot's conversation. */
/**
 * How far an agent that works in a folder may reach: `ask` runs anything in
 * its folder and asks before writing outside it; `full` runs any command on
 * this computer without asking.
 */
export type AccessMode = 'ask' | 'full'

/** Tokens over a period, for one agent or one model. */
export interface UsageRow {
  key: string
  label: string
  prompt: number
  output: number
  /** Model calls; a turn that uses tools makes several. */
  turns: number
}

/** How one of the person's computers is doing, as Activity shows it under Health. */
export interface HealthComputer {
  nodeId: string
  name: string
  /** This computer, the one the window runs on. */
  local: boolean
  online: boolean
  version?: string
  versionCommit?: string
  /** The version it is updating to, while it does. */
  updatingTo?: string
  updateError?: string
  updateBlocked?: 'not on main' | 'uncommitted changes'
  /** Why it cannot be used now, such as when it no longer knows this computer. */
  problem?: string
  disk?: DiskAlert
  /** How many agents it announced, and the names of its reviewer agents. */
  agents: number
  reviewers: string[]
}

/** A failure that kept coming back on a computer, which no single task shows. */
export interface HealthProblem {
  id: string
  nodeId: string
  computer: string
  /** What happened, in one sentence. */
  text: string
  /** What to do about it. */
  fix: string
  /** The latest app version it happened in, when it was last seen, and in how many versions it was told. */
  version: string
  at: number
  times: number
  /** It has not come back for an hour. */
  over: boolean
  /** The projects it was told in. */
  projects: string[]
}

/** What happened on this computer in the last day, counted from its event log. */
export interface HealthDay {
  /** Tasks its agents finished, tasks approved, and tasks sent back to their builder. */
  finished: number
  approved: number
  sentBack: number
  /** Reviews that could not finish, and merges that stopped. */
  reviewsFailed: number
  reviewsNotStarted?: number
  reviewsCancelled?: number
  mergesStopped: number
  /** Times Sparky moved stuck work by itself, and times it asked the person. */
  moved: number
  asked: number
  /** Why reviews and merges stopped, the most frequent first, with how many tasks each touched. */
  causes: Array<{ text: string; count: number; tasks: number }>
}

/**
 * A crash of this computer's app: a window or helper process that went, or an error the main process did not
 * expect. The same crash in other versions is one cause, shown with the latest time it happened.
 */
export interface HealthCrash {
  id: string
  kind: 'window_gone' | 'child_gone' | 'main_error' | 'hung' | 'ended' | 'gave_up'
  /** What happened, in one sentence. */
  text: string
  /** The latest time, and the app version and commit it happened in. */
  at: number
  version: string
  commit: string
  times: number
  /** How many app versions it happened in. */
  versions: number
}

/** An error the app survived (`error.caught` in the last 24 hours), one row per code and place. */
export interface HealthError {
  code: string
  where: string
  /** Times it happened, repeats counted. */
  count: number
  /** Codes of the tasks it touched. */
  tasks: string[]
  firstAt: number
  lastAt: number
  /** The last message, already redacted and cut. */
  message: string
}

/** What the window tells the core about an error it showed or survived. Only the app's own window may send it. */
export interface WindowLongTaskReport {
  code: 'window.long_tasks'
  view: string
  count: number
  totalMs: number
  maxMs: number
}

export interface WindowErrorReport {
  code: 'window.render' | 'window.uncaught' | 'window.rejection'
  /** The main view it happened in, such as `board`. */
  view: string
  message: string
  /** Names of the components, with no props. */
  components: string[]
}

/** Activity, Health: every computer, what kept failing on them lately, and this computer's last day. */
/** The last sweep of leftover folders, branches and temporary copies on this computer. */
export interface HealthHousekeeping {
  at: number
  /** True when it only reported what it would remove. */
  dryRun: boolean
  tasks: number
  worktrees: number
  branches: number
  tempFolders: number
  proofImages: number
}

export interface HealthReport {
  computers: HealthComputer[]
  problems: HealthProblem[]
  /** Where this computer puts new task folders, and how many older folders still sit inside app data. */
  taskFolders?: { root: string; data: string; insideData: number }
  mainThreadWarnings?: import('./main-thread').MainThreadWarning[]
  /** This computer's survived errors of the last 24 hours, the latest first. */
  errors?: HealthError[]
  day?: HealthDay
  /** This computer's crashes, the latest first. A computer from before it kept them sends none. */
  crashes?: HealthCrash[]
  watchdogEnabled?: boolean
  updateRollback?: { text: string; at: number }
  housekeeping?: HealthHousekeeping
}

/** What agents used: today against each one's daily limit, and the last seven days. */
export interface UsageReport {
  today: Array<{ botId: string; tokens: number; turns: number; limit?: number }>
  week: {
    agents: UsageRow[]
    models: UsageRow[]
    /** Oldest first, one entry per day, today last. */
    days: Array<{ day: string; tokens: number }>
  }
  /** Providers resting after they failed, and why. */
  cooling: Array<{ label: string; until: number; reason: string }>
}

/**
 * What a paired phone or browser may do on this computer. `view`: look at the agents, the boards and the chats.
 * `act`: also talk to the agents, approve or send back their work, and make tasks. Neither changes who the agents
 * are, what they can reach, or opens a terminal: that is done on a computer.
 */
export type DeviceScope = 'view' | 'act' | 'coordinate'

export const LINK_ACTIONS = ['see state', 'assign tasks', 'talk to agents', 'approve and merge', 'create and edit agents', 'change folders and settings'] as const
export type LinkAction = typeof LINK_ACTIONS[number]

export interface LinkInvitation {
  id: string
  code: string
  fingerprint: string
  expiresAt: number
  permission: LinkPermission
  text: string
}

export interface LinkWaiting {
  id: string
  check: string
  expiresAt: number
  name: string
  fingerprint: string
}

export interface LinkRequest {
  id: string
  expiresAt: number
  network: 'Same network' | 'Private overlay network' | 'Outside your network'
  nodeId: string
  name: string
  system: string
  version: string
  address: string
  requestedAt: number
  fingerprint: string
  permission: LinkPermission
  permissionSource: 'invitation' | 'account link' | 'introduction'
  invitationId?: string
  /** One of the person's linked computers that asks to link this one with the computer the request names. */
  introducedBy?: { id: string; name: string }
}

export interface LinkPermissionDraft {
  agents: 'all' | string[]
  projects: 'all' | string[]
  may: LinkAction[]
  until?: number
  taskLimit?: number
}

export interface LinkPermission extends LinkPermissionDraft {
  givenAt: number
  givenBy: string
  completed: number
  endedAt?: number
}

export const LENDING_ACTIONS = ['submit', 'status', 'events', 'ask', 'cancel', 'result'] as const
export const LENDING_ROUTE_NOTICE = 'A vendor’s terms may not allow serving other people with a personal subscription.'
export type LendingAction = typeof LENDING_ACTIONS[number]

export interface LendingSandboxLimits {
  cpus: number
  memoryMiB: number
  diskMiB: number
}

export interface LendingGrantDraft {
  seat: { id: string; modelRoute: string }
  may: LendingAction[]
  limits: {
    until: number
    taskLimit: number
    tokenBudget: number
    minuteBudget: number
    concurrent: 1
    maxBundleBytes: number
    maxPatchBytes: number
    maxTaskMinutes: number
  }
  /** Grants issued before sandbox execution was available omit these signed caps. */
  sandbox?: LendingSandboxLimits
  network: { egress: string[] }
  terms: { outputOwner: 'borrower' | 'lender'; deletionPromise: string }
}

export type LendingLimits = LendingGrantDraft['limits']

export type LendingNoteRef = Pick<KnowledgeNoteView, 'scopeId' | 'id'>
export type LendingNoteOption = LendingNoteRef & { title: string; scope: string }
export interface LendingSeatDraft {
  name: string
  role: string
  instructions: string
  runtime: string
  model: string
  pack: LendingNoteRef[]
}

export interface LendingRoute {
  modelRoute: string
  routeClass: RouteClass
  modelRouteNotice?: string
}

export interface LendingSeatView extends LendingSeatDraft {
  id: string
  route?: LendingRoute
}

export type LendingOfferDraft = Pick<LendingOffer, 'limits' | 'terms'> & { seatId: string }

export interface LendingOffer {
  agent: { name: string; role: string }
  modelRoute: string
  /** Older saved offers predate configured seats. */
  seatId?: string
  routeClass?: RouteClass
  modelRouteNotice?: string
  packLabels?: string[]
  limits: LendingLimits
  terms: LendingGrantDraft['terms']
}

export interface LendingRequest {
  purpose: string
  projectName: string
  expectedTasks: number
  limits: LendingLimits
  keepMemory?: boolean
}

export interface LendingRequestView extends LendingRequest {
  deviceId: string
  borrower: string
  network: LinkRequest['network']
  offer: LendingOffer
}

export interface LendingTaskRef {
  grantId: string
  taskId: string
  counter: number
}

export type LendingBundlePayload = { bundleHash: string; bundleBytes: number; bundle: string }
export type LendingSubmission = LendingTaskRef & { text: string; acceptance: string; notes?: string } &
  (LendingBundlePayload | Omit<LendingBundlePayload, 'bundle'> | { files: string[] })
export type LendingOutcome = 'accepted' | 'sent back' | 'rejected'
export type LendingReceipt = LendingTaskRef & {
  bundleHash: string
  patchHash: string
  tokens: number
  minutes: number
  modelRoute: string
  startedAt: number
  endedAt: number
  deletion: 'sandbox and bundle deleted'
  signature: string
}
export type SettledLendingReceipt = LendingReceipt & { outcome: LendingOutcome; countersignature: string }
export type LendingPatchPayload = { patch: string; unfinished: boolean; receipt?: LendingReceipt }
/** Exact measured use after ending a grant, with no result or delivery claim. */
export type LendingRevokedUsage = { task: LendingTaskRef; bundleHash: string; endedAt: number; tokens: number; minutes: number; signature: string }

export type LendingTaskJournalEvent =
  | { kind: 'submitted'; task: LendingTaskRef; textHash: string; bundleHash: string }
  | { kind: 'started' | 'delivered'; task: LendingTaskRef }
  | { kind: 'asked' | 'answered'; task: LendingTaskRef; questionId: string }
  | { kind: 'finished'; task: LendingTaskRef; tokens: number; minutes: number }

export type LendingJournalEvent =
  | { kind: 'issued' | 'changed'; usage: LendingUsage }
  | { kind: 'ended'; endedAt: number }
  | LendingTaskJournalEvent
  | { kind: 'receipt'; receipt: LendingReceipt }
  | { kind: LendingOutcome; receipt: SettledLendingReceipt }

export type LendingJournalEntry = {
  grantId: string; author: string; at: number; previous: string | null; event: LendingJournalEvent; signature: string
}
export type LendingJournal = { entries: LendingJournalEntry[]; head: string | null }
export interface LendingAuditSummary {
  direction: LendingGrantView['direction']
  /** One accepted task per task ID, even when several attempts were accepted. */
  acceptedTasks: number
  /** Unique issuer-signed receipts and how many also carry the borrower's signed outcome. */
  signedReceipts: number
  countersignedReceipts: number
  /** Known task/claim counters with journal activity but no signed usage evidence. */
  claimsWithoutReceipt: number
  /** Signed usage of receipts and authenticated revocation closures. */
  receiptUsage: Pick<LendingUsage, 'tokens' | 'minutes'>
  hasRevokedUsage?: true
  meteredUsage?: LendingUsage
  /** Comparison on this computer, independent of delivery to the other computer. */
  reconciliation: 'no-activity' | 'pending' | 'difference' | 'matched' | 'unavailable'
  access: { state: 'active' | 'expired' | 'grant-ended' | 'link-ended'; at?: number; journalSigned: boolean }
}
export type LendingReconciliation =
  | { state: 'invalid'; invalid: 'lender' | 'borrower' | 'contract' | 'usage' }
  | {
      state: 'no-activity' | 'pending' | 'matched' | 'divergent'
      matchedReceipts: number
      /** Revoked attempts authenticated by both supplied journals. Never counts as an accepted task. */
      matchedRevocations?: number
      /** Explicit grant revocation recorded in both copies’ signed journals. */
      agreedGrantEndAt?: number
      pendingClaims: number
      divergentClaims: number
      observedUsage: LendingUsage
      /** Agreement between signed meter snapshots and the receipts for these exact journal heads. */
      metering?: 'agreed' | 'different' | 'unverified'
    }

export type LendingAudit = {
  grant: LendingGrant; issuerKey: PublicJwk; journal: LendingJournal; receiptHashes: string[]; summary: LendingAuditSummary
  meteringProof?: string
  /** The author’s signed confirmation of explicit revocation for this journal head. */
  grantEndProof?: string
  revokedUsage?: LendingRevokedUsage
}

export const LENDING_TASK_STATES = ['queued', 'running', 'waiting for an answer', 'done', 'failed', 'cancelled', 'rejected'] as const
export type LendingTaskState = typeof LENDING_TASK_STATES[number]
export type LendingQuestionEvent = { id: string; kind: 'asked' | 'answered' }
export type LendingTaskStatus = LendingTaskRef & { state: LendingTaskState; renewedAt?: number; questions?: LendingQuestionEvent[] }
export type LendingQuestion = { id: string; text: string }
export type LendingTaskEvent = { state: LendingTaskState; at: number; question?: LendingQuestionEvent }

export interface LendingDeskCalls {
  'lend.offer': { args: { invitation: string }; result: LendingOffer }
  'lend.request': { args: LendingRequest; result: { received: true } }
  'lend.submit': { args: LendingSubmission; result: LendingTaskStatus }
  'lend.status': { args: LendingTaskRef; result: LendingTaskStatus }
  'lend.events': { args: LendingTaskRef; result: LendingTaskEvent[] }
  'lend.ask': { args: LendingTaskRef; result: LendingQuestion | null }
  'lend.answer': { args: LendingTaskRef & { questionId: string; text: string }; result: LendingTaskStatus }
  'lend.cancel': { args: LendingTaskRef; result: LendingTaskStatus }
  'lend.result': { args: LendingTaskRef; result: LendingPatchPayload | null }
  'lend.outcome': { args: LendingTaskRef & { receipt: SettledLendingReceipt }; result: { receiptHash: string } }
  'lend.end': { args: { grantId: string; keepMemory?: boolean }; result: { ended: true } }
}

export interface LendingGrant extends LendingGrantDraft {
  id: string
  issuedAt: number
  /** Full RFC 7638 fingerprints of the signing and receiving node keys. */
  issuer: string
  holder: string
  signature: string
}

export interface LendingUsage { tasks: number; tokens: number; minutes: number }

export interface LendingGrantView {
  grant: LendingGrant
  peerName: string
  direction: 'lent' | 'borrowed'
  usage: LendingUsage
  endedAt?: number
}

/** Private to the authenticated lender-to-holder link. */
export interface LendingGrantUpdate {
  grant: LendingGrant
  usage: LendingUsage
  endedAt?: number
  endProof?: string
  revokedUsage?: LendingRevokedUsage
}

/** A device paired to reach this computer's agents, such as the person's phone. */
export interface DeviceView {
  encrypted?: boolean
  renewal?: 'pending' | 'renewed'
  fingerprint?: string
  problem?: string
  id: string
  name: string
  /** Paired from Connect your agent, with coordination as its highest scope. */
  mcp?: boolean
  /** What it may do; absent for a linked computer, which is not a device the person holds. */
  scope?: DeviceScope
  /** For a device that coordinates: the person let it create agents and edit their name, role, model and limits. */
  manageAgents?: boolean
  /** For a device that coordinates: the person let it delete projects on this computer. */
  removeProjects?: boolean
  /** For a device that coordinates: the person let it build tasks. */
  buildTasks?: boolean
  /** For a device that coordinates: the person let it link computers and choose the router. */
  linkRouter?: boolean
  /** For a device that coordinates: the person let it request updates on linked computers. */
  updateComputers?: boolean
  pairedAt: number
  lastSeenAt?: number
  /** Connected right now. */
  online: boolean
  /** Another computer with PerkOS Runtime, linked to use this computer's agents. */
  computer?: boolean
  invitationId?: string
  linkedByAccount?: boolean
  permission?: LinkPermission
}

/** A message written for an agent on a linked computer, kept on this computer until that one has it. */
export interface QueuedMessage {
  id: string
  botId: string
  text: string
  at: number
  /** `waiting`: it goes once the computer is reachable and the agent is free. `failed`: the computer refused it, and `error` says why. */
  state: 'waiting' | 'failed'
  error?: string
  /** Who wrote it, said to the other computer when it goes. A message that waited since before this was kept has none. */
  asking?: Asking
}

/** "Checks at once on this computer": Auto, or a fixed number of slots. */
export type CheckSlotSetting = 'auto' | 1 | 2 | 3 | 4

/** The setting and what it means on this computer now. */
export interface CheckSlots {
  setting: CheckSlotSetting
  /** The slots now; Auto follows the cores and the load. */
  slots: number
  cores: number
  /** The test workers each check is given. */
  workers: number
}

export interface UpdateRelease {
  repository: string
  commit: string
}

export type UpdateAnswer = 'updating' | 'after-runs' | 'unsupported' | 'no-answer' | 'up-to-date' | 'unavailable'

export type IdleUpdateAnswer =
  | { answer: Exclude<UpdateAnswer, 'after-runs'> }
  | { answer: 'busy'; reason: string }

export interface ComputerUpdateAnswer {
  id: string
  name: string
  answer: UpdateAnswer
}

/** The public half of a computer's X25519 key, advertised on its authenticated links. */
export interface EncryptionPublicJwk { kty: 'OKP'; crv: 'X25519'; x: string }

/** A linked computer's encryption key was replaced: when, and the short fingerprints of the old and new key. */
export interface EncryptionKeyChange { at: number; from: string; to: string }

/** Another computer with PerkOS Runtime, linked from this one so its agents can be used here. */
export interface ComputerVersion {
  fingerprint?: string
  pressure?: boolean
  thermalPressure?: true
  updateBlocked?: 'not on main' | 'uncommitted changes'
  largeReviewDiffs?: boolean
  versionCommit?: string
  versionDate?: string
  version?: string
  /** First-parent build count last fetched from the upstream default branch. */
  latestBuild?: number
  /** Pending upstream commit, including when automatic updates are off. */
  updateTarget?: string
  /** The exact GitHub main revision currently awaiting installation. */
  updateRelease?: UpdateRelease
  updateFailedCommit?: string
  updatesSupported?: boolean
  updateRequestsSupported?: true
  updateEvenWhenBusy?: boolean
  updateWhenIdle?: boolean
  updateNotice?: string
  keepLatest?: boolean
  updateDraining?: boolean
  updatePending?: boolean
  updateForcedUntil?: number
  updatePendingSince?: number
  updatePlannedAt?: number
  mergeUpdateWaitSince?: number
  updateWaitReason?: 'settling' | 'merge check' | 'merge gap' | 'current work' | 'sparky' | 'retry' | 'installing' | 'preparing' | 'ready' | 'approval'
  updatingTo?: string
  updateError?: string
}

export interface QueuedLinkedCall {
  status: 'queued'
  id: string
  computer: string
  message: string
}

export interface NodeView extends ComputerVersion {
  canApproveUpdateRelease?: boolean
  encrypted?: boolean
  id: string
  name: string
  /** Its address, such as http://100.64.0.2:3170. */
  url: string
  /** `online`: connected now. `offline`: unreachable; it reconnects by itself, and reads show what was saved. */
  state: 'online' | 'offline'
  linkedAt: number
  /** The last time it was connected. */
  lastSeenAt?: number
  /** Why it cannot be used now, such as when it no longer knows this computer. */
  problem?: string
  /** The last time its encryption key was replaced. */
  encryptionKeyChanged?: EncryptionKeyChange
  permissionEnded?: number
  /** Omitted when the connected computer does not advertise remote builder-limit changes. */
  builderLimitEditable?: boolean
  /** Messages written for its agents that it does not have yet, oldest first. */
  queued: QueuedMessage[]
  /** Send-backs waiting for this computer, or refused by it. */
  taskChanges?: Array<{ taskId: string; error?: string }>
}

/** Whether other devices can reach this computer, and how. */
export type RemoteReach = 'local' | 'network'

export interface RemoteStatus {
  fingerprint?: string
  reach?: RemoteReach
  enabled: boolean
  port: number
  /** Addresses other devices on this network (or the person's Tailscale network) can open. */
  urls: string[]
  /** The same addresses with network labels, ordered for display. */
  networks?: { url: string; label: string }[]
  /** A one-time code to pair a new device, while one is open. */
  pairing?: { code: string; expiresAt: number }
  devices: DeviceView[]
  /** Signed grants kept on this computer, visible at its own window. */
  lendingGrants?: LendingGrantView[]
  /** Pending requests, visible only in this computer's own window. */
  lendingRequests?: LendingRequestView[]
  lendingExecutionUnavailable?: string
  /** Why other devices cannot reach it, when they cannot. */
  problem?: string
}

/** A turn running now, as far as it got: what a window that reloads or a device that reconnects draws. */
export interface LiveTurnView {
  chatId: string
  botId: string
  turnId: string
  source: string
  text: string
  status?: string
  tools: ToolView[]
  approvals: ApprovalView[]
}

/** A tool an agent used in a turn, as the chat shows it. */
export interface ToolView {
  /** The call's id, unique in its turn. */
  id: string
  /** The tool, such as `bash`, `read` or `edit`. */
  name: string
  /** One line: the command, the file or the pattern. */
  title: string
  command?: string
  state: 'running' | 'done' | 'failed'
  /** The end of what the tool returned, kept short. */
  output?: string
}

/** A question the agent engine puts to the person before a tool may go further. */
export interface ApprovalView {
  id: string
  tool: string
  /** The agent's own reason for asking. */
  reason: string
  /** When LiveTurns first saw this request asking. Older snapshots may omit it. */
  askedAt?: number
  state: 'asking' | 'allowed' | 'refused' | 'withdrawn'
}

export interface ChatMessage {
  /** For the person's messages sent from another computer: its id there, so a message that arrives twice (a retry after a dropped link) is kept once. */
  id?: string
  role: 'user' | 'assistant'
  content: string
  at: number
  /** Whether this Sparky request came from the local window and can produce proposals. */
  sparkyRequest?: { canPropose: boolean }
  replyTo?: string
  sparkyFailure?: import('./sparky-recovery').SparkyFailure
  /** For assistant messages from the agent engine: the tools used on the way. */
  tools?: ToolView[]
  /** For assistant messages: runtime and model that answered. */
  source?: string
  /** True when the answer stopped early (stopped by the person or an error). */
  partial?: boolean
  /** In Home chat: the project whose Sparky PM sent this report. */
  sparkyProjectName?: string
  /** In a chat where several agents speak: the agent who wrote it. */
  botId?: string
  /** In a project's Sparky chat: what the app drew as cards. The model never reads these. */
  card?: import('./sparky-status').SparkyCard
  /** Full actions on a project proposal card, and per-action outcomes on its result. */
  sparkyProposal?: import('./sparky-proposal').RememberedAction[]
  sparkyProposalResult?: { proposalId: string; outcomes: import('./sparky-proposal').ProposalOutcome[] }
  sparkyFolderJob?: { projectId: string; jobId: string }
}

/** Events the core pushes to clients. */
/** The wallet families a person signs in with. Only an EVM address ignores case; the others are kept as written. */
export type WalletChain = 'evm' | 'solana' | 'stellar'

/** Who is signed in to PerkOS on this computer. */
export interface AccountView {
  /** The wallet address, exactly as the sign-in service wrote it. */
  wallet: string
  chain: WalletChain
  signedInAt: number
}

/** The code a computer with no window shows, so the person can sign it in from a phone or another computer. */
export interface AccountCode {
  /** What the person types, such as `KDWP-RTXN`. */
  userCode: string
  /** The page they type it on. */
  page: string
  /**
   * The page's address with the code in it, to draw as a QR code. Only when the sign-in service gave one that is
   * exactly the page, `#` and the code: this app never builds one.
   */
  link?: string
  /** What this computer called itself when it asked: the name the page shows before the person approves. */
  computer?: string
  /** When the code stops working, in milliseconds since 1970. */
  expiresAt: number
}

/** A computer of the person's account, as the sign-in service lists it. */
export interface AccountComputer {
  /** Its id in the account. */
  id: string
  /** What the computer called itself when it signed in. Text to show, never to trust. */
  name: string
  /** When it first signed in to the account, in milliseconds since 1970. */
  firstSeenAt: number
  /** When it last signed in or renewed its session. */
  lastSeenAt?: number
  /** True for the computer that asked. */
  current: boolean
}

export interface AccountStatus {
  /** Who is signed in; absent when nobody is. */
  account?: AccountView
  /** True when this computer can sign in now: it can open a browser, and PerkOS offers its sign-in page. */
  canSignIn: boolean
  /** True when PerkOS offers signing in with a code, for a computer with no window. */
  canSignInWithCode: boolean
  /** True while a sign-in waits for the person, in the browser or with a code. */
  signingIn: boolean
  /**
   * The page where the person sees their sessions and computers and takes one out, with their wallet. Only when
   * the sign-in service names one on the same site as the page a person signs in on.
   */
  accountPage?: string
  /** The code this computer is showing while it waits to be approved. */
  code?: AccountCode
  /**
   * The wallet that approved the code, while this computer waits for the person at it to say the wallet is
   * theirs. Nobody is signed in until they do.
   */
  asked?: AccountView
  /** Until when their answer is waited for, in milliseconds since 1970. With `asked`. */
  answerBy?: number
  /**
   * True from their answer, or from a failure that leaves a session to end, until the session is kept here or
   * ended at the service: nothing is left to cancel.
   */
  finishing?: true
}

export const NODE_LOAD_INTERVAL_MS = 2_000
export const NODE_LOAD_HISTORY_MS = 10 * 60_000

export interface NodeWorkLoad {
  agents: number
  checks: number
  reviews: number
  merges: number
  queued: number
}

export interface NodeDiskUsage {
  worktreesBytes: number
  /** Older computers report the size only. */
  worktrees?: number
  databaseBytes: number
  backupsBytes: number
  temporaryBytes: number
}

export interface NodeDiskReading {
  /** Space available to the app and total capacity on its data volume. */
  diskFreeBytes?: number
  diskTotalBytes?: number
  /** Latest measured local footprint of the app's data and copies. */
  diskUsage?: NodeDiskUsage
}

export type NodeCleanup =
  | { status: 'running' }
  | { status: 'failed' }
  | { status: 'done' | 'busy'; freedBytes?: number }

/** Space the project's own cleanup would free once all its tasks are Done, summed over the computers that hold it. */
export interface ProjectCleanupOffer {
  id: string
  bytes: number
  computers: string[]
}

export interface DiskAlert {
  nodeId: string
  level: 'warning' | 'critical'
  text: string
}

export interface NodeLoadSample extends NodeDiskReading {
  at: number
  cpuBusy: number
  loadAverage: [number, number, number]
  cores: number
  memoryUsedBytes: number
  swapUsedPercent?: number
  tempC?: number
  tempCriticalC?: number
  memoryFreePercent: number
  /** Unallocated physical memory. The pressure percentage may use a different measure. */
  memoryFreeBytes?: number
  /** Aggregate Electron CPU and working-set memory. Older peers report CPU as a share of all cores. */
  app?: { cpuPercent: number; memoryBytes: number; cpuUnit?: 'percentOfOneCore' }
  work: NodeWorkLoad
  limits?: { builders?: number; builderSetting?: BuilderLimit; checks: number }
}

export interface NodeLoad {
  memoryPressure?: boolean
  latest: NodeLoadSample | null
  series: NodeLoadSample[]
}

/** A sharing computer replaces its previous view of this link with this one. */
export interface LinkShare {
  agents: LinkPermission['agents']
  projects: LinkPermission['projects']
  roster?: RosterNode
  syncWrites: boolean
  builderLimitEditable?: boolean
  /** False when denied, null when allowed without a deadline. Absent on older peers. */
  deskDecisionReadUntil?: false | number | null
}

export interface MergeStall {
  since: number
  at: number
  text: string
}

export type CoreEvent =
  | { type: 'health/disk'; alerts: DiskAlert[] }
  // A question names its coordination message, so one that is not a task's can be told from another.
  | { type: 'task/milestone'; projectId: string; taskId?: string; code?: string; name?: string; pr?: string; summary?: string; reason?: string; stopKey?: string; digest?: Digest; milestone: 'started' | 'finished' | 'needs-you' | 'approved' | 'merged' | 'done' | 'sent-back' | 'failed' | 'question' | 'digest' | 'review-cancelled'; at: number; by?: string; messageId?: string }
  | { type: 'merge/stall'; projectId: string; alert?: MergeStall }
  | { type: 'work/notice'; projectId: string; text?: string | undefined; reason?: string | undefined; announce: boolean }
  /** A system notice was clicked: open the project, and the task when it is one (several are marked on the board). */
  | { type: 'work/open'; projectId: string; taskIds: string[] }
  | { type: 'bots'; bots: Bot[] }
  // Someone signed in to PerkOS or out of it on this computer.
  | { type: 'account'; account?: AccountView }
  // A sign-in to PerkOS started waiting in the browser on this computer, or stopped waiting.
  | { type: 'account/waiting'; signingIn: boolean }
  | { type: 'runtimes'; runtimes: RuntimeStatus[] }
  | { type: 'connections'; connections: ConnectionView[] }
  | { type: 'orgs'; orgs: Org[]; activeOrgId: string }
  | { type: 'projects'; projects: Project[] }
  | BoardSnapshot
  | BoardDelta
  | { type: 'plan'; projectId: string; plan?: ProjectPlan }
  | { type: 'coordination'; projectId: string; lead?: ProjectLead; messages: CoordinationMessage[] }
  | { type: 'brakes'; brakes: EmergencyStop }
  | { type: 'work'; work: WorkState[]; assignmentsChanged?: boolean }
  | { type: 'checks'; checks: StartupCheck[] }
  // Turns name the agent answering and the conversation: the agent's id for its own chat, `project-<id>` for a project's chat.
  | { type: 'turn/start'; botId: string; chatId: string; turnId: string; source: string }
  | { type: 'turn/text'; botId: string; chatId: string; turnId: string; delta: string }
  | { type: 'turn/status'; botId: string; chatId: string; turnId: string; text: string }
  | { type: 'turn/message'; botId: string; chatId: string; turnId: string; message: ChatMessage }
  | { type: 'turn/done'; botId: string; chatId: string; turnId: string; message: ChatMessage }
  | { type: 'turn/revised'; botId: string; chatId: string; turnId: string; message: ChatMessage & { id: string } }
  | { type: 'turn/error'; botId: string; chatId: string; turnId: string; error: string }
  // A tool started or finished; the same id comes again with its result.
  | { type: 'turn/tool'; botId: string; chatId: string; turnId: string; tool: ToolView }
  // An approval was asked or settled; the same id comes again when it settles.
  | { type: 'turn/approval'; botId: string; chatId: string; turnId: string; approval: ApprovalView }
  | { type: 'remote'; remote: RemoteStatus }
  | { type: 'link/requests'; count: number }
  | { type: 'link/open' }
  | { type: 'link/joined'; id: string; name: string; recipients?: string[] }
  // Output from a terminal the window opened, and its end.
  | { type: 'terminal/data'; terminalId: string; data: string }
  | { type: 'terminal/exit'; terminalId: string; code: number }
  | { type: 'computer'; computer: ComputerVersion }
  /** This computer was given another name. */
  | { type: 'computer-name'; name: string }
  | { type: 'nodes'; nodes: NodeView[] }
  | { type: 'nodes/load'; local: NodeLoad; linked: Record<string, NodeLoad> }
  // Notes in a knowledge scope changed, here or in the folder.
  | { type: 'knowledge'; scopeId: string }
  /** Desktop-only notice. Run details require a separate authorized read. */
  | { type: 'kernel-execution/view-changed'; projectId: string; cloudReview?: true }
  | { type: 'knowledge/personal'; scopeId: string; noteId: string; found: PersonalData[]; at: number }
  // The person changed a privacy label in this computer's window: all of this computer's labels.
  | { type: 'knowledge/privacy'; privacy: KnowledgePrivacy }
  // Shared data in a scope (`global` or `project:<id>`) changed, here or from a linked computer.
  | { type: 'oplog'; scope: string }
  // An event from a linked computer, as that computer sent it.
  | { type: 'activity'; taskId: string; text?: string; at?: number; ageMs?: number }
  | { type: 'activity/link'; online: boolean }
  | { type: 'node/event'; nodeId: string; event: CoreEvent }
  // A linked computer came back after more happened than it keeps: reload what shows from it.
  | { type: 'node/reset'; nodeId: string; sharingChanged?: true }
  | { type: 'link/share'; share: LinkShare }

/** How a device chooses a folder on the computer that owns it. */
export interface FolderInfo {
  /** True for the computer's own window, which has the native folder picker; a linked computer types a path. */
  picker: boolean
  /** The computer's home folder. */
  home: string
  /** A full path to show as an example in the path field. */
  example: string
}

/** Pending on the computer that answered the read. Only its own window receives the card. */
export type InboxProposal = {
  proposalId: string
  chatId: string
  /** Runtime-authored project cards can reach their desktop Inbox without a Sparky agent. */
  botId?: string
  projectId?: string
  at: number
  label: 'Sparky proposal pending'
  card?: Extract<import('./sparky-status').SparkyCard, { kind: 'proposal' }>
}

/** The destination is available when this client can configure outgoing notices. */
export type NoticeSettings = NoticePrefs & { webhookUrl?: string | null }

/** The API the preload exposes as `window.perkos`. */
export interface PerkosApi {
  support: import('./support').SupportSubmitter
  inbox: {
    proposals(): Promise<InboxProposal[]>
    pullRequestState(url: string): Promise<GitPullRequest['state'] | undefined>
  }
  /** System notice diagnostics on this computer. */
  reports: { digest(projectId?: string, sinceMs?: number): Promise<Digest[]>; dailyHour(): Promise<number | null>; setDailyHour(hour: number | null): Promise<number | null> }
  windows: { open(projectId: string): Promise<void> }
  notices: { test(): Promise<void>; prefs(): Promise<NoticeSettings>; setPrefs(patch: Partial<NoticeSettings>): Promise<NoticeSettings> }
  bots: {
    list(): Promise<Bot[]>
    checkAccess(id: string, projectId?: string): Promise<void>
    create(draft: BotDraft): Promise<Bot>
    update(id: string, patch: Partial<BotDraft>): Promise<Bot>
    remove(id: string): Promise<void>
  }
  runtimes: {
    list(): Promise<RuntimeStatus[]>
    act(runtimeId: string, actionId: string): Promise<void>
    refresh(): Promise<void>
    trustedRoutes(): Promise<RouteClass[]>
    /** Only this computer's own window can change its trust settings. */
    setTrustedRoute(route: RouteClass, trusted: boolean): Promise<RouteClass[]>
  }
  orgs: {
    list(): Promise<{ orgs: Org[]; activeOrgId: string }>
    create(name: string): Promise<Org>
    rename(id: string, name: string): Promise<Org>
    /** Switch to another business; its agents and projects show. */
    setActive(id: string): Promise<void>
  }
  /** Desks: the templates a project starts from. Each is a file of data; the core reads it and applies the answers. */
  desks: {
    list(): Promise<import('./desks').DeskCard[]>
    picker(): Promise<import('./desks').DeskPickerCatalogue>
    reusableProfiles(projectId: string): Promise<import('./desks').DeskProfileSeat[]>
    profilePreview(projectId: string, seatId: string, agentId: string): Promise<import('./desks').DeskProfilePreview>
    assignProfile(projectId: string, seatId: string, agentId: string, revision: string): Promise<import('./desks').ProjectSeat>
    pluginReviews(projectId: string, lock: string, action?: import('./plugin-api').PluginReviewAction): Promise<import('./plugin-api').PluginReviews>
    get(id: string, version?: number): Promise<import('./desks').Desk>
    /** Choose a standalone Desk file on this computer and return its preview ID. */
    importFile(): Promise<string | undefined>
    updateFromFile(projectId: string, preview: string, approvedVersion?: number): Promise<import('./desks').DeskUpdatePreview>
    /** Choose a folder with this computer's own picker and say what is in it; nothing is changed. */
    pickFolder(): Promise<import('./desks').DeskLook | undefined>
    /** Say what is in a folder typed by its path; nothing is changed. */
    look(path: string): Promise<import('./desks').DeskLook>
    /** Make a project from a desk and the person's answers. Everything is checked first; nothing is made when a check fails. */
    create(input: { deskId: string; version?: number; release?: import('./desks').DeskRelease; orgId: string; answers: import('./desks').DeskAnswers; firstTask?: import('./desk-wizard').DeskFirstTask }): Promise<{ project: Project; agents: Bot[]; firstTask?: Task }>
    activationSummary(): Promise<import('./desks').DeskActivationSummary[]>
  }
  listeners: {
    list(projectId: string): Promise<Listener[]>
    save(projectId: string, draft: ListenerDraft): Promise<Listener>
    pause(projectId: string, id: string, paused: boolean): Promise<Listener>
    test(projectId: string, id: string, sample: unknown): Promise<ListenerTestResult>
    log(projectId: string, id: string): Promise<ListenerRun[]>
    remove(projectId: string, id: string): Promise<void>
    endpoint(projectId: string, id: string): Promise<ListenerWebhookEndpoint>
    rotateKey(projectId: string, id: string): Promise<ListenerWebhookKey>
  }
  routines: {
    list(projectId: string): Promise<Routine[]>
    save(projectId: string, routine: RoutineDraft): Promise<Routine>
    remove(projectId: string, routineId: string): Promise<void>
  }
  kernelExecution: {
    cloudBoard(projectId: string, taskId: string): Promise<import('./kernel-execution').KernelCloudBoardView | undefined>
    startCloudBoard(projectId: string, taskId: string, revision: string): Promise<import('./kernel-execution').KernelCloudBoardView>
    openCloudReviewPlan(projectId: string, taskId: string, selection?: import('./kernel-execution').KernelCloudReviewSelection): Promise<import('./kernel-execution').KernelCloudReviewPlan | undefined>
    view(projectId: string): Promise<import('./kernel-execution').KernelExecutionView>
    start(projectId: string, taskId: string, taskRevision: number): Promise<import('./kernel-execution').KernelAdmissionView>
    retryDetails(projectId: string, originalRunId: string): Promise<import('./kernel-execution').KernelRetryDetails | null>
    retry(projectId: string, originalRunId: string, taskId: string, taskRevision: number): Promise<import('./kernel-execution').KernelAdmissionView>
    follow(projectId: string, runId: string, replay?: boolean): Promise<void>
    previewCloudTransfer(projectId: string): Promise<import('./kernel-execution').KernelCloudTransferPreview>
    confirmCloudTransferPreview(projectId: string, revision: string): Promise<import('./kernel-execution').KernelCloudTransferReceipt | null>
    reserveCloudTransfer(projectId: string, revision: string): Promise<import('./kernel-execution').KernelCloudReservationReceipt | null>
    selectCloudTransferTask(projectId: string, revision: string): Promise<import('./kernel-execution').KernelCloudTransferTaskSelection | null>
    openCloudArchiveApproval(projectId: string, revision: string): Promise<boolean>
    loadCloudTransferArchive(projectId: string, revision: string): Promise<boolean>
    cloudStagingApproval(projectId: string, revision: string, action: 'open' | 'check'): Promise<import('./kernel-execution').KernelCloudStagingApproval>
    cancelCloudTransferApproval(projectId: string, revision: string): Promise<boolean>
    provisionCloudReservationKey(projectId: string): Promise<boolean>
  }
  projects: {
    exportAudit(id: string): Promise<boolean>
    exportDesk(projectId: string): Promise<boolean>
    previewDeskExport(projectId: string, options: import('./desks').DeskExportOptions): Promise<import('./desks').DeskExportPreview>
    saveDeskExport(projectId: string, options: import('./desks').DeskExportOptions, sha256: string): Promise<boolean>
    list(): Promise<Project[]>
    create(draft: Pick<Project, 'orgId' | 'name'> & Partial<Pick<Project, 'goal'>>): Promise<Project>
    update(id: string, patch: Partial<Pick<Project, 'name' | 'goal' | 'key' | 'excludedBuildNodes' | 'excludedBuildAgents' | 'excludedReviewAgents' | 'fixStoppedTasks' | 'routingOrder' | 'mergingOrder' | 'cleanupFinishedTasks' | 'cleanupGraceHours' | 'sanitizeKnowledge' | 'mergeTrain'>> & { theme?: ProjectTheme | null }): Promise<Project>
    /** Clean up or Keep a finished project's open cleanup offer. Only from a window on this computer. */
    decideCleanup(id: string, offer: string, decision: 'clean' | 'keep'): Promise<void>
    /** Delete the project and its board. */
    remove(id: string): Promise<void>
    /** Ask Sparky to propose tasks for the project's team. Adds nothing. */
    plan(id: string): Promise<PlannedTask[]>
    /** Every project at a glance: its conversations, who works now, what waits for the person. */
    overview(): Promise<ProjectOverview[]>
    /**
     * Take on a project another computer works on, under the same id, so both computers' work
     * shows as one project. Called on this computer by a linked one; its folder here is chosen here.
     */
    adopt(shared: { id: string; name: string; goal?: string; business?: string; repository?: ProjectRepository }): Promise<Project>
    /** Use the local checkout's origin, confirming the currently shared revision when replacing it. */
    shareRepository(id: string, replaceRevision?: number): Promise<Project>
    folderReadiness(id: string): Promise<ProjectFolderReadiness | undefined>
    folderPreview(id: string, destination?: string): Promise<ProjectFolderPreview>
    folderStart(id: string, consent: string): Promise<ProjectFolderJob>
    folderJob(id: string): Promise<ProjectFolderJob | undefined>
    folderCancel(id: string, jobId: string): void
    /** Choose a project folder on this computer. With preview, return the path without saving it. */
    pickFolder(id: string, preview?: boolean): Promise<string | undefined>
    /** Save a typed path, or save a path exactly as returned by this computer's native picker. */
    setFolderPath(id: string, path: string, picked?: boolean): Promise<string>
    /** Stop working in a folder: the project's agents only talk again. */
    clearFolder(id: string): Promise<void>
    setAccess(id: string, access: AccessMode): Promise<void>
    /** Let each computer's agents start the board's ready tasks on their own, or not. */
    closeCycle(id: string, cycleId: string): Promise<Project>
    setRebalanceWaiting(id: string, on: boolean): Promise<Project>
    setAutoRun(id: string, on: boolean): Promise<Project>
    /** The commands the project's agents may also run in Ask first; refused with a sentence when one is not a single plain command. */
    setMergePolicy(id: string, paths: string[], maxLines: number, maxDiff?: number, checkMinutes?: number): Promise<Project>
    setMergeAfterApproval(id: string, on: boolean): Promise<Project>
    /** Let Sparky move stuck work on its own (on by default). */
    setLearnAlone(id: string, on: boolean): Promise<Project>
    setSelfRepair(id: string, on: boolean): Promise<Project>
    /** Cap on tasks needing review. The merge queue cap is twice this value. Zero disables both. */
    setReviewLimit(id: string, limit: number): Promise<Project>
    setReviewRoundLimit(id: string, limit: number): Promise<Project>
    setMerger(id: string, merger: Project['merger']): Promise<Project>
    /** With here, select this computer. Otherwise an options object updates the current router. */
    setRouter(id: string, router: true | { here?: true; moves?: boolean; settings?: RouterSettings } | null): Promise<Project>
    setReview(id: string, review: 'person' | 'reviewer'): Promise<Project>
    setAllowed(id: string, commands: string[]): Promise<Project>
    /** Put commands another computer allowed in effect on this computer, or keep them out. From this computer's window. */
    decideAllowed(id: string, commands: string[], approved: boolean): Promise<Project>
    /** Take commands off the shared list, on every computer. From this computer's window. */
    removeAllowed(id: string, commands: string[]): Promise<Project>
    /**
     * Git for the project's folder. Each step is the person's: work goes on a
     * branch, and the base branch (main) is never pushed from here.
     */
    git: {
      status(id: string): Promise<GitStatus>
      /** The diff against the last commit, new files included; one file, or all. */
      diff(id: string, path?: string): Promise<string>
      branch(id: string, name: string): Promise<GitStatus>
      /** Commit the listed paths with this message, or every change when no list is given. */
      commit(id: string, message: string, paths?: string[]): Promise<GitStatus>
      push(id: string): Promise<GitStatus>
      /** Bring the branch up to date from origin, when it can move forward without a merge. */
      pull(id: string): Promise<GitStatus>
      /** The pull request open for the branch, if any. */
      pullRequest(id: string): Promise<GitPullRequest | undefined>
      /** Push if needed and open a pull request to the base branch with the GitHub CLI signed in on this computer. */
      openPullRequest(id: string, title: string, body: string): Promise<GitPullRequest>
    }
    /**
     * The project chat, coordinated by Sparky, where teammates answer when Sparky
     * or the person brings them in with @Name; or, with `botId`, that agent's own
     * chat about its work in the project. Turns carry the `chatId` from `projectChatId`.
     */
    chat: {
      history(id: string, botId?: string): Promise<ChatMessage[]>
      send(id: string, text: string, botId?: string): Promise<{ turnId: string }>
      stop(id: string, botId?: string): Promise<void>
      clear(id: string, botId?: string): Promise<void>
    }
    /**
     * The person's own chat with Sparky about the project, apart from the team's. Turns carry the `chatId` from
     * `sparkyChatId`. Sparky's model only answers: every button on its cards is a call the window makes itself.
     */
    sparky: {
      history(id: string): Promise<ChatMessage[]>
      /** Ask Sparky; the app shows where the project stands first when it changed. */
      send(id: string, text: string, spokenProposalId?: string): Promise<{ turnId: string }>
      /** Show where the project stands now, without asking the model. */
      status(id: string): Promise<void>
      /** Read current decisions for a desktop window without posting to Sparky's chat. */
      decisions(id: string): Promise<ProjectDecisions>
      workload(id: string): Promise<import('./sparky-workload').WorkloadCharts>
      decideProposal(id: string, proposalId: string, accept: boolean, via: 'button' | 'voice'): Promise<void>
      /** Say in the chat what the person's button did, and for which tasks. */
      did(id: string, action: import('./sparky-status').DeskAction, taskIds: string[], failed?: Array<{ taskId: string; reason: string }>, note?: string): Promise<void>
      /** The person read the chat. */
      read(id: string): Promise<void>
      /** How many of Sparky's messages each project's chat has that the person did not read. */
      unread(): Promise<Record<string, number>>
      stop(id: string): Promise<void>
      clear(id: string): Promise<void>
    }
    /** Read the project's folder on this computer: nothing is changed, and nothing outside it is read. */
    folder(id: string, path: string): Promise<TaskFolderEntry[]>
    file(id: string, path: string): Promise<TaskFileRead>
  }
  /** The project's shared plan: Sparky drafts it, the person edits and approves it. */
  plans: {
    /** The plan waiting for the person, if any. */
    get(projectId: string): Promise<ProjectPlan | undefined>
    /**
     * Have the lead's Sparky draft a new plan from the goal, the board and every
     * computer's agents; `brief` says what the person asks it to plan.
     */
    draft(projectId: string, brief?: string): Promise<ProjectPlan>
    /** Change the plan's tasks before approving it. */
    update(projectId: string, planId: string, tasks: PlanTask[]): Promise<ProjectPlan>
    /** Turn the plan into the board's tasks, once; `autoRun` lets each computer start them as they get ready. */
    approve(projectId: string, planId: string, autoRun: boolean): Promise<ProjectPlan>
    /** Drop the plan; nothing is added. */
    discard(projectId: string, planId: string): Promise<void>
  }
  /** Who leads a project, and the messages between its computers and the person. */
  /** The emergency stop for every linked computer. */
  brakes: {
    get(): Promise<EmergencyStop>
    stop(): Promise<EmergencyStop>
    resume(): Promise<EmergencyStop>
  }
  coordination: {
    get(projectId: string): Promise<{ lead?: ProjectLead; messages: CoordinationMessage[] }>
    /** The person dealt with a message for them. */
    done(projectId: string, messageId: string): Promise<void>
    /** The person pressed the message's action button. */
    act(projectId: string, messageId: string): Promise<void>
  }
  work: {
    next(): Promise<{ agent: Pick<Bot, 'id' | 'name'>; folder: string; instructions: string; assignmentId?: string } | null>
    handIn(summary: string): Promise<void>
    release(reason: string): Promise<void>
  }
  proof: { image(taskId: string, id: string): Promise<string> }
  media: { settings(): Promise<MediaSettings>; save(settings: MediaSettings): Promise<MediaSettings> }
  tasks: {
    knowledgeEvidence(projectId: string, taskId: string): Promise<import('./knowledge-evidence').KnowledgeEvidence | undefined>
    buildWaits(projectId: string): Promise<Record<string, BuildWait>>
    /** The exact returned task and borrowed grant pairs available to the desktop picker. */
    returnedLendingChoices(projectId: string): Promise<Record<string, string>>
    moveWaitingBuild(taskId: string, ownerNode: string, agentId: string): Promise<void>
    list(projectId: string): Promise<Task[]>
    snapshot(projectId: string): Promise<BoardSnapshot>
    create(draft: TaskDraft, requestId?: string): Promise<Task>
    confirmSplit(id: string, attemptId: string, revision: string): Promise<Task>
    update(id: string, patch: Partial<Omit<TaskDraft, 'projectId'>>): Promise<Task>
    remove(id: string, freeWaiters?: boolean): Promise<void>
    /** The tasks agents are on now. */
    work(): Promise<WorkState[]>
    /** Have the assigned agent do the task; the work arrives in Review. */
    start(id: string): Promise<void>
    stop(id: string): Promise<void>
    stopExactBuild(id: string, revision: string): Promise<import('./build-stop').BuildStopReceipt>
    stopExactBuildReceipt(id: string, revision: string): Promise<import('./build-stop').BuildStopLookup>
    requestBuildStop(id: string, revision: string): Promise<import('./build-stop').BuildStopReceipt>
    pendingBuildStop(id: string): Promise<import('./build-stop').PendingBuildStop | undefined>
    recoverBuildStop(id: string, requestId: string): Promise<import('./build-stop').BuildStopLookup>
    dismissBuildStop(id: string, requestId: string): Promise<void>
    /**
     * Accept the work in Review. Work in a repository is committed, pushed and
     * opened as a pull request, and the task moves to Done once it is merged;
     * other work moves to Done at once.
     */
    mergeDecision(id: string, requestId: string, accept: boolean): Promise<void>
    approveFolderDelivery(id: string, revision: string): Promise<Task>
    approve(id: string, supportRevision?: number): Promise<Task>
    /** Read the task’s own working copy on its owner computer, including uncommitted files. */
    diff(id: string): Promise<TaskDiff>
    folderDeliveryFile(id: string, runId: string, path: string): Promise<string>
    linkFolderCriterionEvidence(id: string, revision: string, criterion: import('./review-feedback').ReviewFeedbackAnchor,
      file: import('./review-feedback').ReviewFeedbackAnchor): Promise<Task>
    reviewCriterionCapture(id: string, projectId: string, ref: import('./review-criterion-evidence').ReviewCaptureRef): Promise<string>
    reviewCriterionCheck(id: string, projectId: string, ref: import('./review-criterion-evidence').ReviewCheckRef): Promise<import('./review-criterion-evidence').ReviewCheckReceipt>
    reviewCriterionDiff(id: string, projectId: string, ref: import('./review-criterion-evidence').ReviewDiffRef): Promise<string>
    linkReviewCriterionEvidence(id: string, revision: string, criterion: import('./review-feedback').ReviewFeedbackAnchor,
      artifact: import('./review-criterion-evidence').ReviewArtifact): Promise<Task>
    reviewChecks(id: string, revision: string): Promise<Array<import('./review-criterion-evidence').ReviewCheckState | null> | undefined>
    reviewEvidence(id: string, reviewId: string): Promise<Pick<ReviewRecord, 'prompt' | 'diff'>>
    folder(id: string, path: string): Promise<TaskFolderEntry[]>
    file(id: string, path: string): Promise<TaskFileRead>
    media(id: string, path: string, hash: string): Promise<{ base64: string; recipe: string; captions?: string }>
    writeFile(id: string, path: string, hash: string, contents: string): Promise<TaskFileRead>
    finishEditing(id: string): Promise<void>
    runFreshChecks(id: string): Promise<void>
    /** Return the work with a note; the agent does it again. */
    note(id: string, note: string, restart?: boolean): Promise<void>
    noteExact(id: string, note: string, revision: string, requestId: string): Promise<import('./task-note').TaskNoteReceipt>
    sendNoteExactDraft(id: string, note: string, revision: string, requestId: string): Promise<import('./task-note').TaskNoteReceipt>
    pendingNoteExact(id: string): Promise<import('./task-note').PendingTaskNote | undefined>
    discardNoteExact(id: string, requestId: string): Promise<void>
    deskHandoffs(projectId: string, taskId: string): Promise<import('./desk-handoff').DeskHandoffView | undefined>
    offerDeskHandoff(projectId: string, taskId: string, draft: import('./desk-handoff').DeskHandoffDraft): Promise<import('./desk-handoff').DeskHandoff>
    decideDeskHandoff(projectId: string, taskId: string, requestId: string, decision: import('./desk-handoff').DeskHandoffDecision): Promise<import('./desk-handoff').DeskHandoff>
    createDeskHandoffFollowUp(projectId: string, taskId: string, requestId: string): Promise<Task>
    askDeskHandoffRecipient(projectId: string, taskId: string, requestId: string): Promise<import('./desk-handoff').DeskHandoffRecipientReceipt>
    previewLinkedDeskHandoff(projectId: string, taskId: string, runId: string, nodeId: string, seatId: string, agentId: string): Promise<import('./desk-handoff').LinkedDeskHandoffPreview>
    sendLinkedDeskOffer(projectId: string, taskId: string, runId: string, nodeId: string, seatId: string, agentId: string,
      key: string, draft: import('./desk-handoff').LinkedDeskOfferDraft): Promise<import('./desk-handoff').LinkedDeskOfferReceipt>
    decideLinkedDeskOffer(projectId: string, taskId: string, offerId: string, decision: import('./desk-handoff').LinkedDeskOfferDecision):
      Promise<import('./desk-handoff').LinkedDeskOfferDecisionReceipt>
    linkedDeskOfferCheck(projectId: string, taskId: string, offerId: string): Promise<import('./review-criterion-evidence').ReviewCheckReceipt>
    linkedDeskOfferFile(projectId: string, taskId: string, offerId: string): Promise<string>
    linkedDeskOfferDiff(projectId: string, taskId: string, offerId: string): Promise<string>
    linkedDeskOfferCapture(projectId: string, taskId: string, offerId: string): Promise<string>
    prepareLinkedDeskFollowUp(projectId: string, taskId: string, offerId: string, target?: import('./desk-handoff').LinkedDeskFollowUpTarget):
      Promise<import('./desk-handoff').LinkedDeskOfferDecisionReceipt>
    getLinkedDeskOfferResult(projectId: string, taskId: string, runId: string, nodeId: string, seatId: string, agentId: string,
      key: string, offerId: string): Promise<import('./desk-handoff').LinkedDeskOfferResult>
    sendBack(id: string, note: string, requestId?: string): Promise<void | QueuedLinkedCall>
    commentOnReview(id: string, text: string, revision: string, anchor?: import('./review-feedback').ReviewFeedbackAnchor): Promise<import('./review').ReviewNoteReceipt>
    sendBackReview(id: string, note: string, revision: string): Promise<import('./review').ReviewSendBackReceipt | QueuedLinkedCall | void>
    sendBackReviewAnchor(id: string, note: string, revision: string, anchor: import('./review-feedback').ReviewFeedbackAnchor): Promise<import('./review').ReviewSendBackReceipt | QueuedLinkedCall | void>
    /** Have a task stuck in Review reviewed again, with fresh rounds. */
    reviewAgain(id: string): Promise<void>
    reviewAgainExact(id: string, revision: string): Promise<import('./review').ReviewAgainReceipt | null | void>
    requestReviewAgain(id: string, revision: string): Promise<import('./review').ReviewAgainReceipt>
    pendingReviewAgain(id: string): Promise<import('./review').PendingReviewAgain | undefined>
    recoverReviewAgain(id: string, requestId: string): Promise<import('./review').ReviewAgainLookup>
    discardReviewAgain(id: string, requestId: string): Promise<void>
    /** Settle a field changed on two computers at once: `kept` for the value shown, `other` for the one it was chosen over. */
    resolve(id: string, conflictId: string, choice: 'kept' | 'other'): Promise<Task>
  }
  home: {
    retrySparky(chatId: string, requestId: string): Promise<void>
    retryProject(proposalId: string, projectId: string): Promise<void>
    stageDeskConfirmation(input: Parameters<PerkosApi['desks']['create']>[0]): Promise<void>
    send(text: string, spokenProposalId?: string): Promise<{ turnId: string }>
    decideProposal(proposalId: string, accept: boolean, via: 'button' | 'voice'): Promise<void | import('./desk-wizard').DeskSetupOutcome>
    summary(): Promise<HomeSummary>
    workload(projectId?: string): Promise<HomeWorkload>
  }
  /** The checks the app runs as it starts. */
  checks: {
    list(): Promise<StartupCheck[]>
    /** How many tasks' checks this computer runs at once. */
    slots(): Promise<CheckSlots>
    /** Change it, at the computer itself. */
    setSlots(setting: CheckSlotSetting): Promise<CheckSlots>
  }
  profile: {
    get(): Promise<Profile>
    update(patch: Partial<Profile>): Promise<Profile>
  }
  /** The person's PerkOS account on this computer. Optional: the app works the same without one. */
  account: {
    status(): Promise<AccountStatus>
    /** Sign in through the system browser, from the computer's own window. Resolves once the person finished there. */
    signIn(): Promise<AccountView>
    /** Give up a sign-in that is still waiting in the browser. */
    cancelSignIn(): Promise<void>
    /** The computers of the account this computer is signed in to, the one seen last first. */
    computers(): Promise<AccountComputer[]>
    /** Forget the session on this computer. Nothing else the app keeps is removed. */
    signOut(): Promise<void>
  }
  connections: {
    list(): Promise<ConnectionView[]>
    /** Check the provider (with the key, when it needs one) and keep it. Rejects with a sentence to show. */
    connect(providerId: string, key?: string): Promise<ConnectionView>
    /** Forget the provider and delete its key. */
    disconnect(providerId: string): Promise<void>
  }
  chats: {
    history(botId: string): Promise<ChatMessage[]>
    knowledgeEvidence(chatId: string, ids: string[]): Promise<Record<string, import('./knowledge-evidence').KnowledgeEvidenceSource[]>>
    /**
     * @param messageId - the sender's id for the message; a message whose id the chat already has is not sent again.
     * @returns the turn id, or `duplicate` when the chat already had the message.
     */
    send(botId: string, text: string, messageId?: string): Promise<{ turnId: string; duplicate?: boolean }>
    stop(botId: string): Promise<void>
    clear(botId: string): Promise<void>
    /** The folder an agent works in, or undefined when it only chats. */
    folder(botId: string): Promise<string | undefined>
    /** Ask the person for a folder and let the agent work in it. Undefined when they cancel. */
    pickFolder(botId: string): Promise<string | undefined>
    /** Open an HTML page chosen from this agent’s work folder in a local preview. */
    preview(botId: string): Promise<void>
    /** Choose an image and inspect it locally. Undefined when the picker is cancelled. */
    inspectImage(botId: string, question: string, fromPreview?: boolean): Promise<string | undefined>
    /** Set the agent's folder from its typed path, for a device with no folder picker. Refused with a sentence when it is not a folder there. */
    setFolderPath(botId: string, path: string): Promise<string>
    /** Stop working in a folder; the agent only chats again. */
    clearFolder(botId: string): Promise<void>
    /** The turns running now, to draw after a reload or a reconnect. */
    live(): Promise<LiveTurnView[]>
    /** Answer an approval the agent engine asked for. */
    answer(approvalId: string, allow: boolean): Promise<void>
    /** How far the agent may reach on this computer. */
    access(botId: string): Promise<AccessMode>
    setAccess(botId: string, access: AccessMode): Promise<void>
  }
  usage: {
    report(): Promise<UsageReport>
  }
  logs: {
    query(filter?: LogQuery): Promise<LogPage>
    queryAll(filter?: LogQuery, computers?: 'all' | string[]): Promise<LogResults>
    export(filter?: LogQuery, computers?: 'all' | string[]): Promise<boolean>
  }
  stats: {
    /** This computer's own numbers for a range of at most 31 days, in milliseconds; the table is built from the answers of the computers. */
    get(range: { from: number; to: number; projectId?: string; todayFrom?: number }): Promise<StatFacts>
  }
  /** Renderer errors and long-task samples, journalled on the computer hosting the window. */
  diagnostics: {
    report(report: WindowErrorReport | WindowLongTaskReport): Promise<void>
  }
  health: {
    disk(): Promise<DiskAlert[]>
    /** Every computer of the person and what kept failing on them lately. */
    report(): Promise<HealthReport>
    setWatchdog(enabled: boolean): Promise<void>
    /**
     * Save one file with this computer's journal, its crash list and its versions, where the person picks, to
     * share by hand. Crash dumps stay out: they can hold memory contents. Only this computer's own window can.
     * @returns false when the person cancelled.
     */
    saveReport(): Promise<boolean>
  }
  /** Other devices (the person's phone, another computer) reaching this computer's agents. Only this computer can change it. */
  remote: {
    status(): Promise<RemoteStatus>
    lendingSeats(): Promise<LendingSeatView[]>
    lendingNotes(): Promise<LendingNoteOption[]>
    lendingAudit(grantId: string): Promise<LendingAudit>
    exportLendingAudit(grantId: string): Promise<boolean>
    reconcileLendingAudit(grantId: string): Promise<LendingReconciliation | null>
    saveLendingSeat(id: string | undefined, draft: LendingSeatDraft): Promise<void>
    inviteForLending(address: string, offer?: LendingOfferDraft): Promise<void>
    issueLendingGrant(deviceId: string, draft: LendingGrantDraft): Promise<void>
    endLendingGrant(grantId: string): Promise<void>
    setReach(reach: RemoteReach): Promise<RemoteStatus>
    enable(): Promise<RemoteStatus>
    disable(): Promise<RemoteStatus>
    /** Open a one-time pairing code for a new device. */
    pair(): Promise<RemoteStatus>
    invite(address: string, permission?: LinkPermissionDraft): Promise<LinkInvitation>
    currentInvitation(): Promise<LinkInvitation | undefined>
    cancelInvitation(id: string): Promise<boolean>
    linkRequests(): Promise<LinkRequest[]>
    approveLink(id: string, check: string): Promise<boolean>
    denyLink(id: string): Promise<boolean>
    renewLink(deviceId: string, retry?: boolean): Promise<RemoteStatus>
    revoke(deviceId: string): Promise<RemoteStatus>
    /** Change what a paired phone or browser may do. Only this computer's own window can. */
    setScope(deviceId: string, scope: DeviceScope): Promise<RemoteStatus>
    /** Let a device that coordinates create and edit agents, or stop it. Only this computer's own window can. */
    setManageAgents(deviceId: string, on: boolean): Promise<RemoteStatus>
    setRemoveProjects(deviceId: string, on: boolean): Promise<RemoteStatus>
    setBuildTasks(deviceId: string, on: boolean): Promise<RemoteStatus>
    /** Let a device that coordinates link computers and choose the router, or stop it. Only this computer's own window can. */
    setLinkRouter(deviceId: string, on: boolean): Promise<RemoteStatus>
    setUpdateComputers(deviceId: string, on: boolean): Promise<RemoteStatus>
    setLinkPermission(deviceId: string, permission: LinkPermissionDraft): Promise<RemoteStatus>
    endLinkPermission(deviceId: string): Promise<RemoteStatus>
    /** What the device asking may do here; undefined for this computer's own window and for a linked computer. */
    me(): Promise<{ scope: DeviceScope } | undefined>
  }
  /** Other computers with PerkOS Runtime, linked from this one to use their agents. Only this computer can link or unlink them. */
  nodes: {
    /** This computer, as linked computers know it. */
    self(): Promise<{ id: string; name: string } & ComputerVersion>
    /** Give this computer another name, at the computer itself. Empty takes the system's own name again. */
    rename(name: string): Promise<{ id: string; name: string } & ComputerVersion>
    updateNow(): Promise<void>
    updateAll(): Promise<ComputerUpdateAnswer[]>
    approveUpdateRelease(release: UpdateRelease, computers: string[]): Promise<ComputerUpdateAnswer[] | null>
    updateComputer(nodeId: string): Promise<IdleUpdateAnswer>
    /** Desktop call retained under its original name. Saves the idle-only restart preference. */
    updateEvenWhenBusy(enabled: boolean): Promise<void>
    keepLatest(enabled: boolean): Promise<void>
    builderStatus(): Promise<BuilderStatus>
    builderLimit(): Promise<BuilderLimit>
    setBuilderLimit(limit: BuilderLimit): Promise<BuilderLimit>
    cleanUp(): Promise<NodeCleanup>
    cleanupStatus(): Promise<NodeCleanup | null>
    workFolder(): Promise<WorkFolderStatus>
    chooseWorkFolder(disk: string | null): Promise<WorkFolderStatus>
    list(): Promise<NodeView[]>
    /** The latest sample and up to ten minutes of this computer’s load. */
    load(): Promise<NodeLoad>
    /** Start or stop load events for this window. Returns false when the monitor is unavailable. */
    watchLoad(open: boolean): Promise<void | false>
    /** Join by invitation or ask a computer on the same account to approve. */
    link(address: string, code: string, accountComputerId?: string): Promise<LinkWaiting>
    finishLink(id: string): Promise<NodeView | undefined>
    cancelLink(id: string): Promise<boolean>
    unlink(nodeId: string): Promise<NodeUnlinkCleanup | undefined>
    /** Remove the displayed local copies and sync history, or return a fresh offer if they changed. */
    cleanUnlinkedKnowledge(nodeId: string, revision: string): Promise<NodeUnlinkCleanup | undefined>
    /** Call a linked computer's API. While it is unreachable, reads answer from what was saved. */
    call<T>(nodeId: string, method: string, args?: unknown[]): Promise<T>
    /** Write to one of its agents: the message is kept here and goes once, as soon as that computer can take it. */
    send(nodeId: string, botId: string, text: string): Promise<QueuedMessage>
    /** Drop a message that has not gone yet, or one the computer refused. */
    cancel(nodeId: string, messageId: string): Promise<void>
  }
  router: {
    overview(): Promise<RouterOverview>
    takes(): Promise<boolean>
    setTakes(takes: boolean): Promise<boolean>
  }
  /**
   * What the system knows, as Markdown notes in this node's knowledge folder: a
   * global scope, and one per project. The files are the truth; this reads and writes them.
   */
  knowledge: {
    /** The knowledge folder on this computer. */
    folder(): Promise<string>
    scopes(): Promise<KnowledgeScope[]>
    notes(scopeId: string): Promise<KnowledgeNoteView[]>
    read(scopeId: string, noteId: string): Promise<KnowledgeNote>
    /** The scope's overview: its `_index.md` text. */
    overview(scopeId: string): Promise<string>
    write(scopeId: string, draft: KnowledgeDraft): Promise<KnowledgeNoteView>
    /** This computer's privacy labels, by scope and by note. */
    privacy(): Promise<KnowledgePrivacy>
    /** Label a scope or note. Only this computer's own window may. @returns the labels as saved. */
    setPrivacy(target: KnowledgePrivacyTarget, label: KnowledgePrivacyLabel): Promise<KnowledgePrivacy>
    /** Accept the version of a synced note shown in this computer's window. */
    accept(scopeId: string, noteId: string, revision: string): Promise<KnowledgeNote>
    /** The whole scope as one Markdown document, to give to an agent anywhere. */
    export(scopeId: string): Promise<string>
    /** Move a note to the folder's trash. */
    remove(scopeId: string, noteId: string): Promise<void>
    /** Show the scope's folder in the file manager. Only on the computer itself. */
    open(scopeId: string): Promise<void>
  }
  /** The recap on Home: when the person last pressed "Got it", shared by all their computers. */
  recap: {
    /** When the person last looked, in milliseconds, or undefined when they never pressed "Got it". */
    seen(): Promise<number | undefined>
    /** Write the mark now; every computer then shows the same range. @returns the time written. */
    markSeen(): Promise<number>
  }
  /** How this device chooses folders on the computer. */
  folders: {
    info(): Promise<FolderInfo>
  }
  /** A real terminal on this computer for the person. */
  terminal: {
    open(botId: string, cols: number, rows: number): Promise<string>
    /** In the project's folder, or the home folder while it has none. */
    openProject(projectId: string, cols: number, rows: number): Promise<string>
    /** In an existing task worktree on the computer that owns it. */
    openTask(taskId: string, cols: number, rows: number): Promise<string>
    write(terminalId: string, data: string): Promise<void>
    resize(terminalId: string, cols: number, rows: number): Promise<void>
    close(terminalId: string): Promise<void>
  }
  openExternal(url: string): Promise<void>
  onEvent(listener: (event: CoreEvent) => void): () => void
}
