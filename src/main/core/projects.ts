import { taskScope } from './task-scope'
import { recordHandIn } from './task-worker-receipts'
import type { TaskWorkerRun } from './work-orders'
import { borrowedSeatGrant } from '../plugins/lending/borrower'
import { mapThemeImages, validateProjectTheme } from '../../renderer/public/theme-palette.js'
import { readThemeTemplate } from '../../shared/theme-template-file'
import { waitNote } from '../../shared/file-waits'
import type { StoredThemeTemplate, ThemeTemplate, ThemeTemplateImage } from '../../shared/themes'
import { TaskJournal, type Decision, type MergePath } from './task-journal'
import { journalIdentity } from './run-journal'
import { invalidReviewerVerdict } from '../../shared/review-exits'
import { wasMerged } from '../../shared/leftover'
import { reviewResult, reviewTiming, type VerdictMetadata } from './review-journal'
import { isJournalEvent, type JournalEvent } from '../../shared/journal-events'
import type {} from './log'
import { reviewJournal, mergeJournal, mergeSummary, type MergeSummary } from './attempt-journal'
/**
 * The `projects` service: each business's projects, kept in
 * `<dataDir>/projects.json`, and every project's task board, kept in the
 * shared change log so every computer that works on the project shows the
 * same board (see `board.ts`). A task can be assigned to one of the business's
 * agents on this computer or a linked one, or to Sparky, who works for every
 * business.
 */
import { type DeskOrigin, type DeskUpdatePreview, readDesk } from '../../shared/desks'
import { cycleId } from '../../shared/cycles'
import { isDeepStrictEqual } from 'node:util'
import { currentReviewApproval, resolveBoardColumn, type BoardColumn } from '../../shared/board-columns'
import { BOARD_VERSION, type BoardDelta, type BoardSnapshot } from '../../shared/board-events'
import { concreteModel, readRuntimeIdentity } from '../../shared/model'
import { buildAccessNotice } from '../../shared/command-status'
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { accessSync, constants, existsSync, lstatSync, readdirSync, realpathSync, rmSync, renameSync, statSync } from 'node:fs'
import { cpus } from 'node:os'
import { isAbsolute, join, dirname, resolve } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import { hasPendingMergeRequest, hasPendingMergeSubmission, MERGE_RESULT_UNCONFIRMED } from '../../shared/merges'
import type { AccessMode, BuilderLimit, DispatchState, FeedbackBy, ManualBaseMoveApproval, MergeSubmission, Project, ProjectCleanupOffer, ProjectFolderJob, ProjectFolderPreview, ProjectFolderReadiness, ProjectFolderStatus, ProjectRepository, ReviewRecord, Routine, Task, TaskCompletion, TaskDraft, TaskPlanning, TaskProof, TaskReview, TaskStatus } from '../../shared/contract'
import { DEFAULT_CLEANUP_GRACE_HOURS, isCleanupGraceHours } from '../../shared/contract'
import { CLOSED_WITHOUT_MERGE, taskHasMergeTarget, taskSatisfiesWait } from '../../shared/tasks'
import { SUPPORT_DELIVERY_HISTORY, SUPPORT_DELIVERY_LIMIT, SUPPORT_TRIAGE_DESK_ID } from '../../shared/support'
import { outsideWaitState } from './outside-waits'
import { readRoutine } from '../../shared/routines'
import { canMoveBeforeBuild, hasFreshRouterStatus, neverStarted, nextOwnerCounter, PLAIN_FOLDER_ELSEWHERE, plainFolderReason, reportedBuildAccessNotice, staleTaskWrite, TASK_LEASE, taskLease, type RouterStatus } from '../../shared/routing'
import { REVIEW_LIMIT, REVIEW_LIMIT_MAX } from '../../shared/review-limit'
import { DEFAULT_CHECK_MINUTES, isCheckMinutes, MIN_CHECK_MINUTES, MAX_CHECK_MINUTES, DEFAULT_MERGE_MAX_LINES, DEFAULT_MERGE_MAX_DIFF, isMergeMaxDiff, MAX_MERGE_MAX_DIFF, MAX_MERGE_MAX_LINES, MIN_MERGE_MAX_DIFF, waitingForReviewer, isReviewRoundLimit, MAX_REVIEW_ROUND_LIMIT, REVIEW_ROUND_CAP } from '../../shared/review'
import { isReviewReason } from '../../shared/review-reasons'
import { coverage, validDigest } from '../../shared/review-coverage'
import { CHECKS_OUTSIDE_TEST, isMergeTurnWaiting, isReviewDecision, MERGE_CHECK_TIMEOUT, PERSON_APPROVED, PERSON_STOPPED, UNTOUCHED_FAILURES } from '../../shared/review-exits'
import { BY_ITSELF, type Asking, type Initiator, initiatorText } from '../../shared/initiator'
import { BUILD_MOVE, fit, PROJECT, projectScope, readMergeTurnOverruns, readSavedTasks, readTask, readTaskFiles, readTaskPlanning, readTaskReviewApproval, ROUTINE, scopeProject, TASK, TASK_PRIORITIES, TASK_STATUSES, type BuildMove } from './board'
import { BOARD_CHECK_MS, BoardHub, type BoardFields, type BoardRow, type BoardView, type TaskFilter } from './board-hub'
import type { BoardChange, BoardTopic } from './board-queue'
import type {} from './db'
import { field } from './json'
import type {} from './nodes'
import type { ChangedField } from './oplog'
import { AllowDecisions } from './allow-decisions'
import { readTaskOwnership, TASK_OWNERSHIP } from './oplog'
import { codeAssignments, legacyProjectKey, projectKey } from '../../shared/task-codes'
import { readJson, writeJson } from './store'
import { timed, timedBoardRead } from './perf'
import { checkFolderOrigin, folderRepository, gitFresh, notItsOwn, originAddress } from './git'
import { ProjectFolderJobs } from './project-folder-jobs'
import { RUNTIME_ACCESS_ACTION, runtimeAccess, runtimeAccessNotice } from '../../shared/setup'
import { localRuntimeAccess, projectBuilders } from './runtime'
import { builderCapacity } from './capacity'
import { previewNewProjectFolder } from './project-folder-preview'
import type { KnowledgeSourceSpan } from './knowledge/receipts'
import type {} from './knowledge'
import { outsideTaskStep } from './run-temp'

import { FOLDER_WAIT_SUFFIX } from '../../shared/projects-across-nodes'

const PUBLISHED_TEXT_MAX = 8 * 1024
const PUBLISHED_TEXT_CUT = '\n[cut]'
const publishedTaskCopies = new WeakMap<Task, Task>()

function publishedTask(task: Task): Task {
  const cached = publishedTaskCopies.get(task)
  if (cached !== undefined) return cached
  let published = task
  for (const key of ['waitNotice', 'reviewNotice', 'rebalanceNotice', 'error'] as const) {
    const text = task[key]
    if (typeof text !== 'string' || text.length <= PUBLISHED_TEXT_MAX) continue
    if (published === task) published = { ...task }
    published[key] = text.slice(0, PUBLISHED_TEXT_MAX - PUBLISHED_TEXT_CUT.length) + PUBLISHED_TEXT_CUT
  }
  if (published !== task) publishedTaskCopies.set(task, published)
  return published
}

export function isFolderWait(notice: string | undefined): boolean {
  return notice === PLAIN_FOLDER_ELSEWHERE || notice?.endsWith(FOLDER_WAIT_SUFFIX) === true
}

export { TASK_PRIORITIES, TASK_STATUSES }

interface RoutineOccurrence {
  routineId: string
  scheduledAt: number
  firedAt: number
}

type TaskCreationIdentity = string | { taskId: string; fingerprint: string } | { taskId: string; occurrence: RoutineOccurrence }

/** One change to a project's allowed commands from another computer, and what that computer added in it. */
export interface AllowWriter {
  node: string
  added: string[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    projects: Projects
  }
  interface Events {
    'projects/folder'(projectId: string): void
    'task/ownership-lost'(projectId: string, taskId: string): void
  }
  interface Events {
    /** A project was added, edited or deleted. */
    'projects/changed'(projects: BoardProject[]): void
    /** A new project's settings are ready. */
    'projects/initialized'(projectId: string): void
    /**
     * Another computer allowed commands that wait for this computer's person. `writers` are the changes that came
     * in, each with the commands its own computer added to the list; empty when not known.
     */
    'projects/allowPending'(projectId: string, writers: readonly AllowWriter[]): void
    'tasks/published'(delta: BoardDelta, snapshot: BoardSnapshot): void
  }
}

export interface ProjectsConfig {
  dataDir: string
  /** Read the project snapshot without imports, writes or event listeners. */
  readOnly?: boolean
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

type ProjectWithFolderHost = Project & { plainFolderHost?: string }
type TakeoverSettings = Required<Pick<Project, 'routingOrder' | 'mergingOrder' | 'takeoverComputerNames'>>
type BoardProject = ProjectWithFolderHost & TakeoverSettings
export type ProjectBoard = BoardView & { project: BoardProject; revision: number }
export type BoardPass = ReadonlyMap<string, ProjectBoard>
export type PassWrite = { scope: string; entity: string; id: string; fields: BoardFields; current?: () => boolean }

/** Capture views from a board provider, including standalone callers that provide boards directly. */
export function readBoardPass(projects: Pick<Projects, 'list' | 'board'> & Partial<Pick<Projects, 'boardSnapshot'>>): BoardPass {
  return projects.boardSnapshot?.() ?? new Map(projects.list().map(project => {
    const tasks = projects.board(project.id)
    return [project.id, { project, revision: 0, tasks, byId: new Map(tasks.map(task => [task.id, task])) }]
  }))
}
const TAKEOVER_COMPUTER = 'takeover-computer'
const CLEANUP_REPORT = 'cleanup-report'
export const CLEANUP_DECISION = 'cleanup-decision'
type CleanupCompletion = { id: string; at: number }
// Use the log entity names here because board.ts can still be loading.
const BOARD_TOPICS = new Map<string, BoardTopic>([
  ['task', 'tasks'], ['review', 'reviews'], ['merge-request', 'merge-requests'],
  ['coordination', 'messages'], ['lead', 'messages'], ['plan', 'plans'], [TAKEOVER_COMPUTER, 'computers'],
])

function boardChanges(touched: readonly ChangedField[] | undefined): BoardChange[] {
  if (touched === undefined) return [...new Set(BOARD_TOPICS.values())].map(topic => ({ topic }))
  const groups = new Map<BoardTopic, Map<string, Set<string>>>()
  for (const { entity, entityId, field } of touched) {
    const topic = entity === PROJECT && field === 'planId' ? 'plans' : BOARD_TOPICS.get(entity)
    if (topic === undefined) continue
    let entries = groups.get(topic)
    if (entries === undefined) groups.set(topic, entries = new Map())
    const fields = entries.get(entityId)
    if (fields === undefined) entries.set(entityId, new Set([field]))
    else fields.add(field)
  }
  return Array.from(groups, ([topic, entries]) => Array.from(entries, ([id, fields]) => ({ topic, id, fields: [...fields] }))).flat()
}
const takeoverOrders = ['routingOrder', 'mergingOrder'] as const

function readTakeoverOrder(value: unknown): string[] | undefined {
  if (Array.isArray(value) && new Set(value).size === value.length
    && Array.from(value).every(id => typeof id === 'string' && /^[^:\s]+$/.test(id))) return value
  return undefined
}

function takeoverJoins(reports: ReturnType<Context['oplog']['list']>): Array<{ id: string; joinedAt: number }> {
  return reports.flatMap(({ id, fields }) => typeof fields.joinedAt === 'number' && Number.isSafeInteger(fields.joinedAt)
    ? [{ id, joinedAt: fields.joinedAt }] : [])
}

function plainFolderPath(folder: string): string | undefined {
  try {
    const path = realpathSync(folder)
    // A checkout at this path has its own Git entry. Bare repositories also stay on the Git path.
    if (statSync(path).isDirectory() && lstatSync(join(path, '.git'), { throwIfNoEntry: false }) === undefined
      && !['HEAD', 'objects', 'refs'].every(entry => existsSync(join(path, entry)))) return path
  } catch { // Silent: a folder that cannot be inspected is unready.
    return undefined
  }
}

function readRepository(value: unknown): ProjectRepository | undefined {
  const owner = text(field(value, 'owner'))
  const name = text(field(value, 'name'))
  const revision = field(value, 'revision')
  if (!owner || /[^\w-]/.test(owner) || !name
    || /[^\w.-]/.test(name) || name === '.' || name === '..'
    || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return undefined
  return { owner: owner.toLowerCase(), name: name.toLowerCase(), revision }
}

const FOLDER_CHECK_MS = 5_000
const FOLDER_REPORT_MS = 10_000
const folderStatuses: readonly ProjectFolderStatus[] = ['ready', 'missing', 'moved', 'mismatched', 'unusable', 'stale']

async function checkoutStatus(folder: string | undefined, repository: ProjectRepository): Promise<ProjectFolderStatus> {
  if (folder === undefined) return 'missing'
  try {
    const before = lstatSync(folder, { bigint: true, throwIfNoEntry: false })
    if (before === undefined) return 'missing'
    if (!before.isDirectory()) return 'unusable'
    const path = realpathSync(folder)
    // Git can discover a parent repository. A configured checkout must have its own Git entry.
    const entry = lstatSync(join(path, '.git'), { throwIfNoEntry: false })
    if (entry === undefined || (!entry.isDirectory() && !entry.isFile())) return 'unusable'
    const signal = AbortSignal.timeout(FOLDER_CHECK_MS)
    const check = (args: string[]) => gitFresh(folder, args, FOLDER_CHECK_MS, signal)
    const root = await check(['rev-parse', '--show-toplevel'])
    if (notItsOwn(root)) return 'moved'
    if (root.code !== 0) return 'unusable'
    if (realpathSync(root.stdout.replace(/\r?\n$/, '')) !== path) return 'moved'
    const [head, worktrees, common] = await Promise.all([
      check(['rev-parse', '--verify', 'HEAD^{commit}']),
      check(['worktree', 'list', '--porcelain']),
      check(['rev-parse', '--git-common-dir']),
    ])
    if (head.code !== 0 || worktrees.code !== 0 || common.code !== 0) return 'unusable'
    accessSync(resolve(folder, common.stdout.replace(/\r?\n$/, '')), constants.W_OK | constants.X_OK)
    const origin = await check(['config', '--local', '--includes', '--null', '--get-all', 'remote.origin.url'])
    if (notItsOwn(origin)) return 'moved'
    if (signal.aborted || (origin.code !== 0 && origin.code !== 1)) return 'unusable'
    const after = lstatSync(folder, { bigint: true, throwIfNoEntry: false })
    if (after === undefined) return 'missing'
    if (before.dev !== after.dev || before.ino !== after.ino || realpathSync(folder) !== path) return 'stale'
    const url = origin.code === 0 ? origin.stdout.split('\0', 1)[0] : undefined
    const repo = url ? originAddress(url, folder)?.repo?.toLowerCase() : undefined
    return repo === `${repository.owner}/${repository.name}` ? 'ready' : 'mismatched'
  } catch {
    // Files can disappear during the check. Raw Git errors can include local paths or credentials.
    return existsSync(folder) ? 'unusable' : 'missing'
  }
}

/** Match the source format used by work.ts when it records a review. */
function reviewSource(task: Task): string {
  const work = createHash('sha256').update(JSON.stringify([task.result, task.proof, task.worktree, task.reviewTree])).digest('hex')
  const text = createHash('sha256').update(JSON.stringify([task.name, task.prompt, task.acceptance, task.splitFrom])).digest('hex')
  return `${work}:${text}`
}

// Persist the sharing restriction before any project or board change is published.
/** `lender`: the linked computer an adopted project came from, kept on this computer only, never in the shared log. */
type SavedProject = Project & { localWorkflow?: true; adopted?: true; lender?: string }

const isNodeId = (value: unknown): value is string => typeof value === 'string' && /^[\w.:-]{1,128}$/.test(value)

function readProject(value: unknown): SavedProject | undefined {
  const [id, orgId, name, goal] = ['id', 'orgId', 'name', 'goal'].map(key => text(field(value, key)))
  const createdAt = field(value, 'createdAt')
  const updatedAt = field(value, 'updatedAt')
  if (id === undefined || orgId === undefined || name === undefined || typeof createdAt !== 'number') return undefined
  const folder = text(field(value, 'folder'))
  return {
    id,
    orgId,
    name,
    goal: goal ?? '',
    ...(folder === undefined || folder === '' ? {} : { folder }),
    ...(field(value, 'localWorkflow') === true ? { localWorkflow: true as const } : {}),
    ...(field(value, 'adopted') === true ? { adopted: true as const } : {}),
    ...(isNodeId(field(value, 'lender')) ? { lender: field(value, 'lender') as string } : {}),
    ...(field(value, 'access') === 'full' ? { access: 'full' as const } : {}),
    createdAt,
    updatedAt: typeof updatedAt === 'number' ? updatedAt : createdAt,
  }
}

/** What a run of the task's agent records, on the computer that does it. `null` clears a field. */
export type WorkRecord = Partial<{
  cloudRunIntent: string
  journalDecision: Decision
  commandAttempt: Task['commandAttempt']
  blockedProof: NonNullable<Task['blockedProof']> | null
  commandBlockId: string | null
  editRetries: number | null
  attempt: Task['attempt']
  folderDeliveries: Task['folderDeliveries']
  folderCriterionEvidence: Task['folderCriterionEvidence']
  reviewCriterionEvidence: Task['reviewCriterionEvidence']
  reviewComments: Task['reviewComments']
  waitNotice: string | null
  connectionRetry: Task['connectionRetry'] | null
  sendBackNotes: string[]
  notes: Task['notes']
  observedRuntime: Task['observedRuntime'] | null
  linkedInference: true
  healthCause: string | null
  checksWithout: Task['checksWithout'] | null
  mergeAgain: Task['mergeAgain'] | null
  ownerMergeSubmission: Task['ownerMergeSubmission'] | null
  mergeTurnOverruns: Task['mergeTurnOverruns'] | null
  mergeTurnWait: Task['mergeTurnWait'] | null
  mergeGroup: Task['mergeGroup'] | null
  reviewRounds: number | null
  catchUps: number | null
  reviewRoundLimit: number | null
  reviewRoundLimitNote: string | null
  uncountedReviews: string[] | null
  reviewRetry: Task['reviewRetry'] | null
  catchUp: Task['catchUp'] | null
  repair: Task['repair'] | null
  splitInto: string[] | null
  changeSize: Task['changeSize'] | null
  files: string[]
  parents: string[]
  scopeRetried: true
  sizeRepair: Task['sizeRepair'] | null
  splitFrom: Task['splitFrom'] | null
  reviewNotice: string | null
  reviewAttempt: string | null
  reviewDiffSize: string | null
  reviewDiffCut: boolean | null
  reviewTree: string | null
  reviewedBy: string | null
  reviewedOn: string | null
  reviewedAt: number | null
  editedAt: number
  editedFiles: string[]
  lookAfterMerge: Task['lookAfterMerge'] | null
  status: TaskStatus
  completion: TaskCompletion | null
  reviewClosed: true
  result: string | null
  changeSummary: string | null
  error: string | null
  feedback: string | null
  feedbackBy: FeedbackBy | null
  pushRepo: string | null
  branch: string | null
  worktree: string | null
  approvalBy: string | null
  /** Who had the task started (see `initiatorText`); null when nobody is known. */
  startedBy: string | null
  projectOnlyKnowledge: true | null
  approvedHead: string | null
  mergeApproval: Task['mergeApproval'] | null
  conflictFiles: string[]
  conflictCardRepair: string
  diffStart: string | null
  diffBase: string | null
  mergeCheckOutput: string | null
  mergeChecks: Task['mergeChecks'] | null
  mergeCheckReuse: string | null
  pr: string | null
  dispatchState: DispatchState | null
  proof: TaskProof[] | null
  /** Runs in a row that failed; cleared when one succeeds. */
  failures: number | null
  /** The agent this computer picked for a task that had none. */
  agentId: string | null
  agentName: string | null
}>

/** Who does a task: an agent and the computer it is on. */
type Assignee = { agentId: string | null; agentName: string | null; ownerNode: string | null; ownerName: string | null }
type RouterChoice = NonNullable<Project['router']>
interface RouterTakeover { id: string; formerNodeId: string; formerName: string }
type RoutingTakeover = RouterTakeover & { formerMerger?: true }

function pinFields(choice: boolean | undefined, changed: boolean, assignment: { ownerNode?: string | null; agentId?: string | null }, by?: Initiator): Record<string, unknown> {
  if (choice === undefined && !changed) return {}
  const person = by?.kind === 'person' || (by?.kind === 'computer' && by.for?.kind === 'person')
  if (!(choice ?? person)) return { pin: null }
  if (!assignment.ownerNode) {
    if (choice === true) throw new Error('Give the task an agent or a computer before pinning it.')
    return { pin: null }
  }
  return { pin: { nodeId: assignment.ownerNode, ...(assignment.agentId ? { agentId: assignment.agentId } : {}) } }
}

const NOBODY: Assignee = { agentId: null, agentName: null, ownerNode: null, ownerName: null }

function cleanName(name: string, what: string): string {
  const trimmed = name.trim().slice(0, 120)
  if (trimmed === '') throw new Error(`A ${what} needs a name.`)
  return trimmed
}

/** The plan fields of a draft: dependencies, acceptance criteria, and expected file changes. */
function plan(draft: Partial<Pick<TaskDraft, 'parents' | 'acceptance' | 'files'>>): Record<string, unknown> {
  const files = readTaskFiles(draft.files)
  return {
    ...(draft.parents === undefined ? {} : { parents: [...new Set(draft.parents)].slice(0, 50) }),
    ...(draft.acceptance === undefined ? {} : { acceptance: draft.acceptance.trim().slice(0, 4000) }),
    ...(files === undefined ? {} : { files: files.length === 0 ? null : files }),
  }
}

interface CachedReview {
  taskId?: string
  owner?: string
  summary?: TaskReview
}

interface ReviewIndex {
  records: Map<string, CachedReview>
  summaries?: { sorted: TaskReview[]; byTask: Map<string, TaskReview[]> }
}

type ReviewerVerdicts = ReadonlyMap<string, { invalid: number; lastValid: number; reviewer: TaskReview }>
type ReviewMissEvidence = { mainChecksFailed: true } | { fixTaskId: string }
const REVIEW_MISS = 'review-miss'
type BoardRepair = { entity: string; id: string; fields: Record<string, unknown> }

const THEME_IMAGE_PART_SIZE = 48 * 1024 // Base64 characters, with room for the JSON wrapper.
const THEME_IMAGE_PART_COUNT = 4 // A 128 KiB image needs at most four parts.
const REPAIR_REVIEW_OWNERS = 'repairReviewOwners'
type ReviewOwners = { current?: string; former?: unknown }

function themeImageHash(image: ThemeTemplateImage): string {
  return createHash('sha256').update(Buffer.from(image.base64, 'base64')).digest('hex')
}

export class Projects extends Service {
  static readonly inject = ['orgs', 'bots', 'nodes', 'db', 'oplog']

  private readonly projectsFile: string
  private readonly readOnly: boolean
  private readonly folderJobs: ProjectFolderJobs
  private readonly allowDecisions: AllowDecisions
  private journal?: TaskJournal
  private readonly journalPending = new Map<string, Set<string>>()
  private items: SavedProject[]
  private readonly reviewsRead = new Map<string, ReviewIndex>()
  private verdictCache?: { snapshots: TaskReview[][]; history: ReviewerVerdicts }
  /** Each board's shared settings (runs on its own, allowed commands) as last told, so a change reaches the window. */
  private readonly settings = new Map<string, { project: BoardProject; folderOrigin: string | undefined }>()
  private readonly projectReads = new Map<string, { saved: SavedProject; project: BoardProject }>()
  private readonly projectSettings = new Map<string, BoardFields | undefined>()
  private readonly cycleReads = new Map<string, ReturnType<Projects['cycles']>>()
  private readonly themeImages = new Map<string, Map<string, ThemeTemplateImage>>()

  private readonly boardTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly boardEpoch = randomUUID()
  private readonly published = new Map<string, BoardSnapshot>()
  private readonly boards = new Map<string, BoardHub>()
  private readonly boardRepairs = new Map<string, ChangedField[]>()
  private readonly passChanges = new AsyncLocalStorage<{
    boards: Map<string, BoardChange[]>
    journal: Map<string, Set<string>>
    finished: boolean
  }>()

  constructor(ctx: Context, config: ProjectsConfig) {
    super(ctx, 'projects')
    this.projectsFile = join(config.dataDir, 'projects.json')
    this.readOnly = config.readOnly === true
    this.folderJobs = new ProjectFolderJobs(config.dataDir, {
      preview: (id, destination) => this.folderPreview(id, destination),
      verify: async (folder, proposal) => await checkoutStatus(folder, proposal.repository) === 'ready',
      current: (proposal, folder) => {
        const project = this.items.find(item => item.id === proposal.projectId)
        return !config.readOnly && project !== undefined && project.folder === folder && !this.isLocalOnly(project.id)
          && proposal.nodeId === this.ctx.nodes.self().id && isDeepStrictEqual(proposal.repository, this.sharedRepository(project.id))
      },
      save: (id, folder) => this.setFolder(id, folder),
      computer: () => this.ctx.nodes.self().name,
    })
    if (!config.readOnly) this.journal = new TaskJournal(ctx, join(config.dataDir, 'task-journal.json'))
    const projects = readJson(this.projectsFile, [])
    this.items = Array.isArray(projects) ? projects.map(readProject).filter((project): project is SavedProject => project !== undefined) : []
    this.allowDecisions = new AllowDecisions(join(config.dataDir, 'allowed-commands.json'), this.readOnly)
    if (this.allowDecisions.fresh) {
      // Every command in effect before decisions were kept stays in effect: the version before applied the whole
      // shared list. Only changes after the update wait for this computer's person.
      for (const project of this.items) this.allowDecisions.decide(project.id, this.sharedAllowed(project.id), 'approved')
      this.allowDecisions.save()
    }
    if (config.readOnly) return
    this.importTasks(join(config.dataDir, 'tasks.json'))
    // Existing selected folders supply their identity for boards created before it was shared.
    for (const project of this.items) this.rememberFolder(project.id, project.folder)
    // Refresh the board and its dependencies before other listeners read them.
    ctx.on('oplog/changed', (scope, touched) => {
      const projectId = scopeProject(scope)
      if (projectId === undefined) return
      if (!touched || touched.some(change => change.entity === REVIEW_MISS)) this.verdictCache = undefined
      const projectChanged = !touched || touched.some(change => change.entity === PROJECT && change.entityId === projectId)
      const cyclesChanged = !touched || touched.some(change => change.entity === 'cycle')
      if (projectChanged) this.projectSettings.delete(projectId)
      if (cyclesChanged) this.cycleReads.delete(projectId)
      if (!touched || touched.some(({ entity, field }) => entity === PROJECT && (field === 'theme' || field === 'desk'))) {
        this.themeImages.delete(projectId)
      } else {
        const images = this.themeImages.get(projectId)
        for (const { entity, entityId } of touched) if (entity === 'theme-image') images?.delete(entityId)
      }
      const cached = this.projectReads.get(projectId)?.project
      const cleanupChanged = cached?.cleanupFinishedTasks === false && touched?.some(({ entity, field }) =>
        entity === CLEANUP_REPORT || entity === CLEANUP_DECISION || entity === TASK && ['status', 'statusAt', 'createdAt', 'deleted'].includes(field))
      if (projectChanged || cyclesChanged || cleanupChanged || touched?.some(({ entity, node }) =>
        entity === TAKEOVER_COMPUTER || entity === 'theme-image' ||
        (cached && (!cached.routingOrder.includes(node) || !cached.mergingOrder.includes(node))
          && (!this.projectSettings.get(projectId)?.routingOrder || !this.projectSettings.get(projectId)?.mergingOrder)))) {
        this.projectReads.delete(projectId)
      }
      if (touched === undefined) {
        this.reviewsRead.delete(projectId)
        this.boards.get(projectId)?.clear()
        return
      }
      const changedReviews = this.refreshBoardReviews(projectId, scope, touched)
      const board = this.boards.get(projectId)
      if (board) {
        this.patchBoard(projectId, scope, board, touched, changedReviews)
        board.markPatched()
      } else if (touched.some(({ entity }) => entity === TASK || entity === 'review' || entity === 'merge-request')
        || this.items.some(item => item.id === projectId)) this.hub(projectId).advance()
    }, { prepend: true })
    // Publish changed fields after the board and its local repairs are ready.
    ctx.on('oplog/changed', (scope, incoming) => {
      const projectId = scopeProject(scope)
      if (projectId === undefined) return
      const self = ctx.nodes.self().id
      const lost = new Set(incoming?.filter(change => change.entity === TASK && change.previousOwner === self)
        .map(change => change.entityId))
      for (const taskId of lost) this.lostTask(projectId, taskId)
      const repair = this.boardRepairs.get(projectId)
      if (repair && incoming) {
        repair.push(...incoming)
        return
      }
      let touched = incoming
      if (incoming !== undefined) {
        // Publish one settled board after the incoming changes and their local repairs.
        const repaired: ChangedField[] = []
        this.boardRepairs.set(projectId, repaired)
        try { this.ensureCodes(projectId, incoming) }
        finally { this.boardRepairs.delete(projectId) }
        if (repaired.length > 0) touched = [...incoming, ...repaired]
      }
      this.scheduleBoard(projectId)
      this.scheduleJournal(projectId, (touched ?? []).flatMap(field =>
        field.entity === TASK && field.field === 'status' ? [field.entityId] : []))
      const changes = boardChanges(touched)
      if (changes.length > 0) this.announceBoard(projectId, changes)
      // Pulled or pushed alike, commands another computer allowed wait here for this computer's person. Each change
      // in the batch is read on its own, so one computer is never taken for the writer of another's commands.
      const allowed = touched?.filter(field => field.entity === PROJECT && field.entityId === projectId && field.field === 'allow' && field.node !== self) ?? []
      if ((touched === undefined || allowed.length > 0) && this.pendingAllowed(projectId).length > 0) {
        ctx.emit('projects/allowPending', projectId, allowed.map(field => ({ node: field.node, added: this.addedAllowed(field.opId) })))
      }
      this.announceSettings(projectId)
      if (touched?.some(field => field.entity === PROJECT && ['folderOrigin', 'repository', 'plainFolderHost'].includes(field.field))) ctx.emit('projects/folder', projectId)
    })
    for (const id of new Set([...this.items.map(project => project.id), ...ctx.oplog.scopes().flatMap(scope => scopeProject(scope) ?? [])])) {
      this.hub(id)
    }
    for (const project of this.items) {
      const org = ctx.orgs.list().find(org => org.id === project.orgId)
      // Older adoptions fell into the default business. An original business supplies the shared name.
      if (org !== undefined && (!org.isDefault || org.name !== 'My business') && this.sharedBusiness(project.id) === undefined) {
        ctx.oplog.write(projectScope(project.id), PROJECT, project.id, { business: org.name })
      }
      this.ensureCodes(project.id)
      const hub = this.hub(project.id)
      this.published.set(project.id, { ...this.publishedBoard(project.id), revision: hub.revision, tasks: hub.tasks().map(publishedTask) })
      this.withBoard(project)
    }
    ctx.inject(['work'], () => this.publishTakeoverCapacity())
    ctx.effect(() => {
      const check = setInterval(() => this.checkBoards(), BOARD_CHECK_MS).unref()
      return () => {
        clearInterval(check)
        this.folderJobs.stop()
        this.journalPending.clear()
        for (const timer of this.boardTimers.values()) clearTimeout(timer)
      }
    })
  }

  private refreshBoardReviews(projectId: string, scope: string, touched: readonly ChangedField[]): Set<string> {
    const changed = new Set<string>()
    const index = this.reviewsRead.get(projectId)
    if (index === undefined) return changed
    const { records } = index
    const reviewIds = new Set<string>()
    const ownerChanges = new Set<string>()
    for (const change of touched) {
      if (change.entity === 'review') reviewIds.add(change.entityId)
      if (change.entity === TASK && (change.field === 'ownerNode' || change.field === REPAIR_REVIEW_OWNERS)) ownerChanges.add(change.entityId)
    }
    const owners = new Map<string, ReviewOwners>()
    if (ownerChanges.size > 0) {
      for (const [id, record] of records) {
        if (record.taskId === undefined || !ownerChanges.has(record.taskId)) continue
        reviewIds.add(id)
      }
    }
    if (reviewIds.size > 0) index.summaries = undefined
    for (const id of reviewIds) {
      const previous = records.get(id)?.taskId
      if (previous !== undefined) changed.add(previous)
      const taskId = this.ctx.oplog.get(scope, 'review', id, 'taskId')?.taskId
      if (typeof taskId === 'string') changed.add(taskId)
      records.set(id, this.readReview(projectId, id, taskId, owners))
    }
    return changed
  }

  private get taskJournal(): TaskJournal {
    if (this.journal === undefined) throw new Error('The project snapshot is read-only.')
    return this.journal
  }

  /** The full board at the latest published revision, also used to start a delta stream. */
  publishedBoard(projectId: string): BoardSnapshot {
    return this.published.get(projectId) ?? { type: 'tasks', projectId, tasks: [], version: BOARD_VERSION, epoch: this.boardEpoch, revision: 0 }
  }

  private scheduleBoard(projectId: string): void {
    if (this.boardTimers.has(projectId)) return
    this.boardTimers.set(projectId, setTimeout(() => {
      this.boardTimers.delete(projectId)
      const before = this.publishedBoard(projectId)
      const hub = this.hub(projectId)
      const revision = hub.revision
      if (revision === before.revision) return
      const tasks = hub.tasks().map(publishedTask)
      const previous = new Map(before.tasks.map(task => [task.id, task]))
      const delta: BoardDelta = { type: 'tasks/delta', projectId, version: BOARD_VERSION, epoch: this.boardEpoch, revision,
        ...(before.revision === revision - 1 ? {} : { baseRevision: before.revision ?? 0 }),
        added: [], removed: [], changed: [] }
      for (const task of tasks) {
        const old = previous.get(task.id)
        if (old === undefined) {
          delta.added.push(task)
          continue
        }
        previous.delete(task.id)
        if (old === task) continue
        const keys = new Set([...Object.keys(old), ...Object.keys(task)] as Array<keyof Task>)
        const fields: Partial<Task> = {}
        const unset: Array<keyof Task> = []
        for (const key of keys) {
          if (isDeepStrictEqual(old[key], task[key])) continue
          if (task[key] === undefined) unset.push(key)
          else Object.assign(fields, { [key]: task[key] })
        }
        if (unset.length > 0 || Object.keys(fields).length > 0) delta.changed.push({ id: task.id, fields, unset })
      }
      delta.removed = [...previous.keys()]
      if (delta.added.length + delta.changed.length + delta.removed.length === 0) return
      const snapshot: BoardSnapshot = { ...before, revision, tasks }
      this.published.set(projectId, snapshot)
      this.ctx.emit('tasks/published', delta, snapshot)
    }, 250).unref())
  }

  /**
   * Move the boards kept in `tasks.json`, from before boards were shared, into
   * the change log, once. The file stays beside it as `tasks.imported.json`.
   */
  private importTasks(file: string): void {
    if (!existsSync(file)) return
    const saved = readSavedTasks(readJson(file, []), this.ctx.nodes.self(), id => this.ctx.bots.get(id)?.name)
    this.ctx.db.transaction(() => {
      for (const task of saved) {
        try {
          this.ctx.db.transaction(() => this.ctx.oplog.write(projectScope(task.projectId), TASK, task.id, task.fields))
        } catch {
          // A task that cannot be written stays in the copy of the file.
        }
      }
    })
    renameSync(file, file.replace(/tasks\.json$/, 'tasks.imported.json'))
  }

  /** @returns every project in every business, oldest first. */
  list(): BoardProject[] {
    return this.items.map(project => this.withBoard(project))
  }

  /** All projects and their published task views as of the start of a pass. */
  boardSnapshot(): BoardPass {
    return new Map(this.items.map(saved => {
      const hub = this.hub(saved.id)
      return [saved.id, { project: this.withBoard(saved), revision: hub.revision, ...hub.snapshot() }]
    }))
  }

  /** Revalidate a selected task before acting on a decision that crossed an await. */
  currentBoardTask(projectId: string, id: string): Task | undefined {
    return this.boards.get(projectId)?.row(id)?.task
  }

  private readonly cleanupCompletions = new WeakMap<readonly Task[], CleanupCompletion>()

  /**
   * The moment every task of the project became Done, the same on every computer, even after a task's checkout
   * or branch fields are cleared. Undefined while any task is open or the board is empty.
   */
  cleanupCompletion(projectId: string, tasks: readonly Task[] = this.board(projectId)): CleanupCompletion | undefined {
    if (tasks.length === 0 || tasks.some(task => task.status !== 'Done')) return
    const cached = this.cleanupCompletions.get(tasks)
    if (cached) return cached
    const scope = projectScope(projectId)
    const statuses = this.ctx.oplog.changedAt(scope, TASK, 'status')
    const deleted = [...this.ctx.oplog.changedAt(scope, TASK, 'deleted')].sort(([a], [b]) => a < b ? -1 : 1)
    const finished = tasks.map(task => [task.id, task.statusAt ?? (Date.parse(statuses.get(task.id) ?? '') || task.createdAt)] as const)
      .sort(([a], [b]) => a < b ? -1 : 1)
    const at = finished.reduce((latest, [, at]) => Math.max(latest, at),
      deleted.reduce((latest, [, at]) => Math.max(latest, Date.parse(at) || 0), 0))
    const completion = { id: createHash('sha256').update(JSON.stringify([finished, deleted])).digest('hex'), at }
    this.cleanupCompletions.set(tasks, completion)
    return completion
  }

  private cleanupChoices(scope: string, completion: string) {
    return this.ctx.oplog.list(scope, CLEANUP_DECISION).flatMap(({ id, fields }) => {
      const offer = id.split(':', 1)[0]!
      const choice = id === offer ? fields : fields.choice
      const nodes = field(choice, 'nodes')
      const decision = field(choice, 'decision')
      return field(choice, 'completion') === completion && Array.isArray(nodes) && (decision === 'clean' || decision === 'keep')
        ? [{ offer, nodes, decision }] : []
    })
  }

  /**
   * The person's Clean up or Keep for this computer's share of one completion, made in a window. A choice covers
   * only the computers whose reports the offer counted: a computer that had not reported yet measures and reports
   * first, so the person sees its space in a new offer before it removes anything. Keep wins over any Clean up
   * that covers the same computer.
   */
  cleanupDecision(projectId: string, completion: string, nodeId = this.ctx.nodes.self().id): 'clean' | 'keep' | undefined {
    const scope = projectScope(projectId)
    const report = this.ctx.oplog.get(scope, CLEANUP_REPORT, nodeId, 'report')?.report
    if (field(report, 'completion') !== completion) return
    let result: 'clean' | undefined
    for (const { nodes, decision } of this.cleanupChoices(scope, completion)) {
      if (!nodes.includes(nodeId)) continue
      if (decision === 'keep') return 'keep'
      result = 'clean'
    }
    return result
  }

  /** This computer's share of an open offer: what its own cleanup would free. */
  reportCleanup(projectId: string, completion: string, bytes: number, count: number): void {
    const self = this.ctx.nodes.self()
    const scope = projectScope(projectId)
    const report = { completion, name: self.name, bytes, count }
    const previous = this.ctx.oplog.get(scope, CLEANUP_REPORT, self.id, 'report')?.report
    if (!isDeepStrictEqual(previous, report) && (count > 0 || field(previous, 'completion') === completion)) {
      this.ctx.oplog.write(scope, CLEANUP_REPORT, self.id, { report })
    }
  }

  /** The reports of the computers the person has not decided for yet, as one offer. */
  private openCleanup(projectId: string): (ProjectCleanupOffer & { completion: string; nodes: string[] }) | undefined {
    const completion = this.cleanupCompletion(projectId)
    if (!completion) return
    const scope = projectScope(projectId)
    const choices = this.cleanupChoices(scope, completion.id)
    const decided = new Set(choices.flatMap(({ nodes }) => nodes))
    const reports = this.ctx.oplog.list(scope, CLEANUP_REPORT).flatMap(({ id: node, fields }) => {
      const { completion: id, bytes, count, name } = fields.report as Partial<{ completion: string; bytes: number; count: number; name: string }> ?? {}
      return id === completion.id && typeof name === 'string' && typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0
        && typeof count === 'number' && count > 0 && !decided.has(node) ? [{ node, name, bytes }] : []
    })
    if (reports.length === 0) return
    // The first offer of a completion keeps its id; each later one gets its own.
    const previousOffers = new Set(choices.map(({ offer }) => offer)).size
    const id = previousOffers === 0 ? completion.id : createHash('sha256').update(JSON.stringify([completion.id, previousOffers])).digest('hex')
    return { id, completion: completion.id, nodes: reports.map(report => report.node).sort(),
      bytes: reports.reduce((sum, report) => sum + report.bytes, 0), computers: reports.map(report => report.name).sort() }
  }

  private cleanupOffer(projectId: string): ProjectCleanupOffer | undefined {
    const open = this.openCleanup(projectId)
    return open && { id: open.id, bytes: open.bytes, computers: open.computers }
  }

  /** Record the person's choice for the open offer. Each computer it counted then cleans, or keeps, its own folders. */
  decideCleanup(projectId: string, offer: string, decision: 'clean' | 'keep'): void {
    const open = this.openCleanup(projectId)
    if (open?.id !== offer) throw new Error('This project cleanup offer is no longer open.')
    const id = `${offer}:${this.ctx.nodes.self().id}`
    const choice = { decision, completion: open.completion, nodes: open.nodes }
    // Older readers see only the top-level fields: a Keep carries them too so those computers keep their folders,
    // while a Clean stays nested so they never act on it against a Keep they cannot tell apart from it.
    this.ctx.oplog.write(projectScope(projectId), CLEANUP_DECISION, id, decision === 'keep' ? { ...choice, choice } : { choice })
  }

  /** Commit the pass's field updates together, skipping decisions invalidated in the meantime. */
  writePass(writes: readonly PassWrite[]): void {
    const byScope = new Map<string, BoardRepair[]>()
    for (const { scope, entity, id, fields, current } of writes) {
      if (current && !current()) continue
      const record = { entity, id, fields }
      const batch = byScope.get(scope)
      if (batch) batch.push(record)
      else byScope.set(scope, [record])
    }
    const commit = () => {
      for (const [scope, records] of byScope) this.ctx.oplog.writeBatch(scope, records)
    }
    if (byScope.size > 1) this.ctx.oplog.transaction(commit)
    else commit()
  }

  /** Lifecycle transitions update the live hub immediately. Publish their notices with the pass. */
  async batchBoardChanges<T>(run: () => Promise<T>): Promise<T> {
    const parent = this.passChanges.getStore()
    if (parent && !parent.finished) return run()
    const pass = { boards: new Map<string, BoardChange[]>(), journal: new Map<string, Set<string>>(), finished: false }
    try {
      return await this.passChanges.run(pass, run)
    } finally {
      pass.finished = true
      for (const [projectId, changed] of pass.journal) this.scheduleJournal(projectId, changed, false)
      for (const [projectId, changes] of pass.boards) this.announceBoard(projectId, changes)
      pass.journal.clear()
      pass.boards.clear()
    }
  }

  /** Tell the window when a project's settings, as read on this computer, changed. */
  private announceSettings(projectId: string): void {
    const project = this.project(projectId)
    const previous = this.settings.get(projectId)
    if (!project) this.settings.delete(projectId)
    else if (previous?.project !== project) {
      const settings = { project, folderOrigin: this.folderOrigin(projectId) }
      this.settings.set(projectId, settings)
      if (!isDeepStrictEqual(previous, settings)) outsideTaskStep(() => this.ctx.emit('projects/changed', this.list()))
    }
  }

  private sharedSettings(id: string): BoardFields | undefined {
    if (!this.projectSettings.has(id)) this.projectSettings.set(id, this.ctx.oplog.get(projectScope(id), PROJECT, id))
    return this.projectSettings.get(id)
  }

  private withBoard(saved: SavedProject): BoardProject {
    const cached = this.projectReads.get(saved.id)
    if (cached?.saved === saved) return cached.project
    const project = this.readProjectSettings(saved)
    this.projectReads.set(saved.id, { saved, project })
    return project
  }

  /** A project with its board's shared settings. */
  private readProjectSettings({ localWorkflow: _localWorkflow, adopted: _adopted, lender: _lender, ...saved }: SavedProject): BoardProject & { boardColumns?: BoardColumn[] } {
    const plainFolderHost = this.plainFolderHost(saved.id)
    let project: ProjectWithFolderHost = { ...saved, ...(plainFolderHost === undefined ? {} : { plainFolderHost }) }
    const columns = this.boardColumns(project.id)
    const allow = this.allowed(project.id)
    const allowWaiting = this.allowDecisions.undecided(project.id, this.sharedAllowed(project.id))
    const allowDeclined = this.allowDecisions.declined(project.id, this.sharedAllowed(project.id))
    const business = this.sharedBusiness(project.id)
    const repository = this.sharedRepository(project.id)
    project = { ...project, ...(business === undefined ? {} : { sharedBusiness: business }), ...(repository === undefined ? {} : { repository }) }
    const router = this.router(project.id)
    const merger = this.merger(project.id)
    const desk = this.desk(project.id)
    const takeover = this.takeoverSettings(project.id, router?.nodeId, merger?.nodeId, desk.team)
    const theme = this.projectTheme(project.id)
    const settings = this.sharedSettings(project.id)
    const excluded = settings?.excludedBuildNodes
    const excludedBuildNodes = Array.isArray(excluded) ? excluded.filter((id): id is string => typeof id === 'string') : []
    const excludedAgents = settings?.excludedBuildAgents
    const excludedBuildAgents = Array.isArray(excludedAgents) ? excludedAgents.filter((id): id is string => typeof id === 'string') : []
    const excludedReviewAgents = settings?.excludedReviewAgents
    project.cleanupFinishedTasks = settings?.cleanupFinishedTasks !== false
    project.cleanupGraceHours = isCleanupGraceHours(settings?.cleanupGraceHours) ? settings.cleanupGraceHours : DEFAULT_CLEANUP_GRACE_HOURS
    project.sanitizeKnowledge = settings?.sanitizeKnowledge === true
    if (!project.cleanupFinishedTasks) {
      const offer = this.cleanupOffer(project.id)
      if (offer) project.cleanupOffer = offer
    }
    return { ...project, ...(Array.isArray(excludedReviewAgents) ? { excludedReviewAgents: excludedReviewAgents.filter((id): id is string => typeof id === 'string') } : {}), ...(columns === undefined ? {} : { boardColumns: columns }), ...(excludedBuildAgents.length === 0 ? {} : { excludedBuildAgents }), ...(excludedBuildNodes.length === 0 ? {} : { excludedBuildNodes }), ...(theme === undefined ? {} : { theme }), ...(router === undefined ? {} : { router }), rebalanceWaiting: settings?.rebalanceWaiting !== false, fixStoppedTasks: settings?.fixStoppedTasks === true, learnAlone: settings?.learnAlone !== false, cycles: this.cycles(project.id), currentCycleId: this.currentCycleId(project.id), key: text(settings?.key) ?? projectKey(project.name), ...this.mergePolicy(project.id), merger, ...takeover, review: this.review(project.id), ...(this.selfRepair(project.id) ? {} : { selfRepair: false }), reviewLimit: this.reviewLimit(project.id), reviewRoundLimit: this.reviewRoundLimit(project.id), ...(this.autoRun(project.id) ? { autoRun: true } : {}), ...(allow.length === 0 ? {} : { allow }), ...(allowWaiting.length === 0 ? {} : { allowWaiting }), ...(allowDeclined.length === 0 ? {} : { allowDeclined }), ...desk }
  }

  /** Resolve the saved orders or the shared defaults for project settings and failover. */
  private takeoverSettings(id: string, routerId?: string, mergerId?: string, team?: Project['team']): TakeoverSettings {
    const scope = projectScope(id)
    const saved = this.sharedSettings(id)
    const reports = this.ctx.oplog.list(scope, TAKEOVER_COMPUTER)
    const self = this.ctx.nodes.self()
    const routingOrder = readTakeoverOrder(saved?.routingOrder)
    const mergingOrder = readTakeoverOrder(saved?.mergingOrder)
    const takeoverComputerNames = Object.fromEntries(reports.flatMap(({ id, fields }) =>
      typeof fields.name === 'string' ? [[id, fields.name]] : []))
    const joined = takeoverJoins(reports).sort((a, b) => a.joinedAt - b.joinedAt || (a.id < b.id ? -1 : 1)).map(each => each.id)
    // Joins can sync before the saved orders. Keeping them separate also lets a join sync alongside a manual reorder.
    const append = (order: string[]) => [...new Set([...order, ...joined])]
    if (routingOrder !== undefined && mergingOrder !== undefined) {
      return { routingOrder: append(routingOrder), mergingOrder: append(mergingOrder), takeoverComputerNames }
    }

    const computers = new Set([self.id])
    if (!this.isLocalOnly(id)) {
      for (const report of reports) computers.add(report.id)
      // Computers on older versions may have contributed to the board without reporting their slots.
      for (const nodeId of Object.keys(this.ctx.oplog.vector(scope))) computers.add(nodeId)
      for (const seat of team ?? []) computers.add(seat.nodeId)
    }
    for (const nodeId of joined) computers.delete(nodeId)
    const slots = new Map(reports.map(({ id, fields }) => [id,
      typeof fields.slots === 'number' && Number.isSafeInteger(fields.slots) && fields.slots > 0 ? fields.slots : 0]))
    const ranked = [...computers].sort().sort((a, b) => (slots.get(b) ?? 0) - (slots.get(a) ?? 0))
    const order = (first?: string, second?: string) => [...new Set([first, second, ...ranked].filter((id): id is string => id !== undefined))]
    return { routingOrder: append(routingOrder ?? order(routerId, mergerId)), mergingOrder: append(mergingOrder ?? order(mergerId, routerId)), takeoverComputerNames }
  }

  /** Share the configured slot count so defaults can use it even when this computer is offline. */
  publishTakeoverCapacity({ projectId, limit }: { projectId?: string; limit?: BuilderLimit } = {}): void {
    const setting = limit ?? this.ctx.get('work')?.getBuilderLimit?.()
    if (setting === undefined) return
    const { id, name } = this.ctx.nodes.self()
    const slots = builderCapacity(setting, cpus().length, 0).limit
    for (const project of this.items) {
      if ((projectId === undefined || project.id === projectId) && !this.isLocalOnly(project.id)) {
        this.ctx.oplog.write(projectScope(project.id), TAKEOVER_COMPUTER, id, { name, slots })
      }
    }
  }

  private storeTheme(id: string, template: ThemeTemplate, fields: (theme: StoredThemeTemplate) => Record<string, unknown>, atWindow = false): void {
    const records = new Map<string, Record<string, unknown>>()
    const reference = mapThemeImages(template, image => {
      const hash = themeImageHash(image)
      if (!records.has(hash)) {
        const parts: Record<string, unknown> = { mime: image.mime }
        for (let offset = 0; offset < image.base64.length; offset += THEME_IMAGE_PART_SIZE) {
          parts['part-' + offset / THEME_IMAGE_PART_SIZE] = image.base64.slice(offset, offset + THEME_IMAGE_PART_SIZE)
        }
        records.set(hash, parts)
      }
      return hash
    })
    this.ctx.oplog.writeBatch(projectScope(id), [
      ...Array.from(records, ([hash, fields]) => ({ entity: 'theme-image', id: hash, fields })),
      { entity: PROJECT, id, fields: fields(reference) },
    ], atWindow ? 'window' : undefined)
  }

  private restoreTheme(id: string, stored: StoredThemeTemplate): ThemeTemplate {
    let images = this.themeImages.get(id)
    if (!images) {
      images = new Map()
      this.themeImages.set(id, images)
    }
    const kept = images
    return mapThemeImages(stored, hash => {
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid theme image reference.')
      const cached = kept.get(hash)
      if (cached !== undefined) return cached
      const record = this.ctx.oplog.get(projectScope(id), 'theme-image', hash)
      const mime = record?.mime
      if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp' && mime !== 'image/svg+xml') {
        throw new Error('Theme image is unavailable.')
      }
      const base64 = Array.from({ length: THEME_IMAGE_PART_COUNT }, (_, index) => {
        const part = record?.['part-' + index]
        if (part === undefined) return ''
        if (typeof part !== 'string' || part.length > THEME_IMAGE_PART_SIZE) throw new Error('Invalid theme image part.')
        return part
      }).join('')
      const image: ThemeTemplateImage = { mime, base64 }
      if (themeImageHash(image) !== hash) throw new Error('Theme image is incomplete or damaged.')
      kept.set(hash, image)
      return image
    })
  }

  private projectTheme(id: string): Project['theme'] {
    try {
      const stored = this.sharedSettings(id)?.['theme']
      if (field(stored, 'version') === 2) return this.restoreTheme(id, stored as StoredThemeTemplate)
      return validateProjectTheme(stored) ?? undefined
    } catch {
      // A peer can relay a palette this version does not support.
      return undefined
    }
  }

  private sharedBusiness(id: string): string | undefined {
    return text(this.sharedSettings(id)?.['business'])
  }

  /** The desk a project came from and who sits in its seats, as the shared log holds them. */
  private desk(id: string): Pick<Project, 'desk' | 'team'> {
    const saved = this.sharedSettings(id)
    const desk = saved?.['desk']
    const origin: DeskOrigin | undefined = typeof desk === 'object' && desk !== null && typeof (desk as Record<string, unknown>)['id'] === 'string' && typeof (desk as Record<string, unknown>)['version'] === 'number' && typeof (desk as Record<string, unknown>)['name'] === 'string'
      ? { id: (desk as { id: string }).id, version: (desk as { version: number }).version, name: (desk as { name: string }).name }
      : undefined
    const descriptor = field(desk, 'descriptor')
    if (origin !== undefined && descriptor !== undefined) {
      try {
        const stored = field(descriptor, 'theme')
        const checked = field(stored, 'version') === 2
          ? readDesk({ ...descriptor as object, theme: this.restoreTheme(id, stored as StoredThemeTemplate) })
          : readDesk(descriptor)
        if (checked.id === origin.id && checked.version === origin.version) origin.descriptor = checked
      } catch {
        // A project with an unreadable descriptor can still use its original catalogue version.
      }
    }
    const team = Array.isArray(saved?.['team'])
      ? saved['team'].flatMap((seat): import('../../shared/desks').ProjectSeat[] => {
        const each = seat as Record<string, unknown> | null
        return typeof each === 'object' && each !== null && ['seat', 'role', 'agentId', 'agentName', 'nodeId'].every(key => typeof each[key] === 'string')
          ? [{ seat: each['seat'] as string, role: each['role'] as string, agentId: each['agentId'] as string, agentName: each['agentName'] as string, nodeId: each['nodeId'] as string }]
          : []
      })
      : undefined
    return { ...(origin === undefined ? {} : { desk: origin }), ...(team === undefined || team.length === 0 ? {} : { team }) }
  }

  /** The linked computer this adopted project came from, if it was adopted with one. See `adopt`. */
  lender(id: string): string | undefined {
    return this.items.find(project => project.id === id)?.lender
  }

  /** Local origin is saved independently of settings received through the shared log. */
  projectMadeHere(id: string): boolean {
    return this.items.some(project => project.id === id && project.adopted !== true)
  }

  isLocalOnly(id: string): boolean {
    return this.items.some(project => project.id === id && project.localWorkflow === true)
      || this.sharedSettings(id)?.boardColumnsEnabled === true
  }

  /** A Desk born local has never had a writable board replica. */
  localWorkflowOrigin(id: string): boolean {
    return this.items.some(project => project.id === id && project.localWorkflow === true && project.adopted !== true)
  }

  /** Activated workflows read their columns from the saved descriptor. */
  boardColumns(projectId: string): BoardColumn[] | undefined {
    const saved = this.sharedSettings(projectId)
    if (saved?.boardColumnsEnabled !== true) return undefined
    const raw = field(field(saved.desk, 'descriptor'), 'columns')
    const order = Array.isArray(raw) && raw.length === 5
      ? ['plan', 'build', 'review', 'approve', 'done'] : ['build', 'review', 'approve', 'done']
    if (!Array.isArray(raw) || raw.length !== order.length) throw new Error('The active board workflow is invalid.')
    const columns: BoardColumn[] = []
    for (const [index, column] of raw.entries()) {
      const id = text(field(column, 'id'))
      const label = text(field(column, 'label'))
      const kind = field(column, 'kind')
      const seat = text(field(column, 'seat'))
      if (!id || !label || kind !== order[index] || columns.some(each => each.id === id)) break
      if (kind === 'approve' || kind === 'done') columns.push({ id, label, kind })
      else if (seat && (kind === 'plan' || kind === 'build' || kind === 'review')) columns.push({ id, label, kind, seat })
      else break
    }
    if (columns.length !== order.length) throw new Error('The active board workflow is invalid.')
    return columns
  }

  /**
   * Record the desk a project was made from and who sits in its seats.
   * @returns the updated project.
   */
  setDesk(id: string, origin: import('../../shared/desks').DeskOrigin, team: import('../../shared/desks').ProjectSeat[]): Project {
    const project = this.items.find(item => item.id === id)
    if (!project) throw new Error('That project no longer exists.')
    const descriptor = origin.descriptor === undefined ? undefined : readDesk(origin.descriptor)
    const columns = descriptor?.columns
    if (this.isLocalOnly(id) || columns) {
      if (!project.localWorkflow || !descriptor || !columns || this.desk(id).desk || this.board(id).length > 0
        || descriptor.id !== origin.id || descriptor.version !== origin.version) {
        throw new Error('Custom board workflows require a new local project.')
      }
      if (this.review(id) !== 'reviewer' || this.mergePolicy(id).mergeAfterApproval || this.router(id)?.moves) {
        throw new Error('Custom boards require an assigned reviewer and a person to accept each merge.')
      }
      const nodeId = this.ctx.nodes.self().id
      const owners = new Map<string, string>()
      for (const column of columns) {
        if (column.seat === undefined) continue
        const matches = team.filter(seat => seat.seat === column.seat)
        const seat = matches[0]
        const agent = seat && this.ctx.bots.get(seat.agentId)
        if (matches.length !== 1 || !seat || !agent || seat.nodeId !== nodeId
          || (agent.orgId !== undefined && agent.orgId !== project.orgId)
          || (column.kind === 'review' && agent.role.trim().toLowerCase() !== 'reviewer')) {
          throw new Error(`${column.label} requires a valid local agent in its assigned seat.`)
        }
        owners.set(column.kind, agent.id)
      }
      if (owners.get('build') === owners.get('review')) throw new Error('Build and Review require different agents.')
    }
    const desk = { id: origin.id, version: origin.version, name: origin.name, ...(descriptor === undefined ? {} : { descriptor }) }
    const fields = {
      team: team.map(({ seat, role, agentId, agentName, nodeId }) => ({ seat, role, agentId, agentName, nodeId })),
      ...(columns === undefined ? {} : { boardColumnsEnabled: true }),
    }
    if (descriptor?.theme?.version === 2) {
      this.storeTheme(id, readThemeTemplate(descriptor.theme), theme => ({
        ...fields,
        desk: { ...desk, descriptor: { ...descriptor, theme } },
      }))
    } else {
      this.ctx.oplog.write(projectScope(id), PROJECT, id, { ...fields, desk })
    }
    return this.project(id)!
  }

  deskUpdate(id: string, next: unknown, approvedVersion?: number): DeskUpdatePreview {
    const scope = projectScope(id)
    const current = this.project(id)?.desk?.descriptor
    if (!current || !this.projectMadeHere(id)) {
      throw new Error('Open the project on the computer that created it to update its Desk.')
    }
    const desk = readDesk(next)
    if (desk.id !== current.id) throw new Error('Choose a newer file for this Desk.')
    if (approvedVersion !== undefined && approvedVersion !== current.version) {
      throw new Error('The installed Desk changed. Review the update again.')
    }
    if (desk.version <= current.version) throw new Error('Choose a Desk file with a newer version.')
    const adjustable = new Set(['name', 'description', 'home', 'sparky', 'version'])
    const pinned = (value: typeof desk) => Object.fromEntries(Object.entries(value).filter(([key]) => !adjustable.has(key)))
    if (!isDeepStrictEqual(pinned(current), pinned(desk))) {
      throw new Error('This file changes the workflow, seats, setup, theme or distribution. Create a separate Desk to review those changes.')
    }
    const changes: DeskUpdatePreview['changes'] = []
    if (current.name !== desk.name) changes.push('Desk name')
    if (current.description !== desk.description) changes.push('Description')
    if (!isDeepStrictEqual(current.home, desk.home)) changes.push('Home cards')
    if (!isDeepStrictEqual(current.sparky, desk.sparky)) changes.push('Sparky greeting and groups')
    if (approvedVersion !== undefined) {
      this.ctx.oplog.write(scope, PROJECT, id, { desk: { id: desk.id, name: desk.name, version: desk.version, descriptor: desk } })
    }
    return { name: desk.name, from: current.version, to: desk.version, description: desk.description, changes }
  }

  addTeamAgents(id: string, seats: import('../../shared/desks').ProjectSeat[]): void {
    if (!this.items.some(item => item.id === id)) throw new Error('That project no longer exists.')
    this.ctx.oplog.write(projectScope(id), PROJECT, id, { team: [...(this.desk(id).team ?? []), ...seats] })
  }

  private mergePolicy(id: string): Pick<Project, 'mergeSensitivePaths' | 'mergeMaxLines' | 'mergeMaxDiff' | 'checkMinutes' | 'mergeAfterApproval' | 'mergeTrain'> {
    const saved = this.sharedSettings(id)
    const defaults = ['.github/**', 'perkos.json', 'package.json', '**/*lock*', '**/go.sum']
    const maxLines = saved?.['mergeMaxLines']
    const checkMinutes = saved?.['checkMinutes']
    const savedMaxDiff = saved?.['mergeMaxDiff']
    const maxDiff = typeof savedMaxDiff === 'number' && Number.isInteger(savedMaxDiff)
      ? Math.min(savedMaxDiff, MAX_MERGE_MAX_DIFF) : savedMaxDiff
    return {
      mergeAfterApproval: saved?.['mergeAfterApproval'] === true,
      mergeTrain: saved?.mergeTrain !== false,
      mergeSensitivePaths: Array.isArray(saved?.['mergeSensitivePaths']) ? saved['mergeSensitivePaths'].filter((p): p is string => typeof p === 'string') : defaults,
      mergeMaxLines: typeof maxLines === 'number' && Number.isInteger(maxLines) && maxLines >= 0 && maxLines <= MAX_MERGE_MAX_LINES ? maxLines : DEFAULT_MERGE_MAX_LINES,
      mergeMaxDiff: isMergeMaxDiff(maxDiff) ? maxDiff : DEFAULT_MERGE_MAX_DIFF,
      checkMinutes: isCheckMinutes(checkMinutes) ? checkMinutes : DEFAULT_CHECK_MINUTES,
    }
  }

  private seedMergePolicy(id: string): void {
    if (this.sharedSettings(id)?.['mergeSensitivePaths'] === undefined) {
      const policy = this.mergePolicy(id)
      if (this.items.find(item => item.id === id)?.name === 'PerkOS Runtime') policy.mergeSensitivePaths!.push('src/main/core/git.ts', 'src/main/core/ship.ts', 'src/main/core/agent-env.ts', 'src/main/core/secrets.ts', 'src/main/plugins/runtime-subscriptions/vendors.ts', 'src/main/plugins/runtime-subscriptions/github.ts')
      this.ctx.oplog.write(projectScope(id), PROJECT, id, policy, 'project-default')
    }
  }

  setMergePolicy(id: string, paths: string[], maxLines: number, maxDiff?: number, checkMinutes?: number): Project {
    if (!this.project(id)) throw new Error('That project no longer exists.')
    if (!Number.isInteger(maxLines) || maxLines < 0 || maxLines > MAX_MERGE_MAX_LINES) throw new Error('Changed lines must be a whole number from 0 to 5,000.')
    if (maxDiff !== undefined && !isMergeMaxDiff(maxDiff)) throw new Error(`Diff size must be a whole number from ${MIN_MERGE_MAX_DIFF.toLocaleString('en-US')} to ${MAX_MERGE_MAX_DIFF.toLocaleString('en-US')} characters.`)
    if (checkMinutes !== undefined && !isCheckMinutes(checkMinutes)) throw new Error(`Check time must be a whole number from ${MIN_CHECK_MINUTES} to ${MAX_CHECK_MINUTES} minutes.`)
    this.ctx.oplog.write(projectScope(id), PROJECT, id, {
      ...(checkMinutes === undefined ? {} : { checkMinutes }),
      mergeSensitivePaths: paths.map(p => p.trim()).filter(Boolean),
      mergeMaxLines: maxLines,
      ...(maxDiff === undefined ? {} : { mergeMaxDiff: maxDiff }),
    }, 'window')
    return this.project(id)!
  }

  merger(id: string): Project['merger'] {
    const value = this.sharedSettings(id)?.['merger'] as (Project['merger'] & { takeover?: RouterTakeover }) | undefined
    if (!value || typeof value.nodeId !== 'string' || typeof value.agentId !== 'string' || typeof value.name !== 'string') return undefined
    const { takeover: _takeover, ...merger } = value
    return merger
  }

  /** The last time another computer took over merging, kept with the merger choice it made. */
  mergerTakeover(id: string): RouterTakeover | undefined {
    const value = field(this.sharedSettings(id)?.['merger'], 'takeover')
    const takeoverId = field(value, 'id')
    const formerNodeId = field(value, 'formerNodeId')
    const formerName = field(value, 'formerName')
    if (typeof takeoverId === 'string' && typeof formerNodeId === 'string' && typeof formerName === 'string') {
      return { id: takeoverId, formerNodeId, formerName }
    }
    return undefined
  }

  /** Make `winner` the merging computer, only while `former` still holds the role. */
  takeOverMerger(id: string, former: { nodeId: string; name: string }, winner: NonNullable<Project['merger']>): void {
    const merger = this.merger(id)
    if (merger?.nodeId !== former.nodeId || winner.nodeId === former.nodeId || winner.nodeId !== this.ctx.nodes.self().id) return
    const changedAt = this.ctx.oplog.changedAt(projectScope(id), PROJECT, 'merger').get(id)
    const takeoverId = createHash('sha256').update(JSON.stringify(['merger', former.nodeId, changedAt, winner.nodeId])).digest('hex').slice(0, 32)
    // Keep the announcement attached to the same shared write as the merger choice.
    const takeover: RouterTakeover = { id: takeoverId, formerNodeId: former.nodeId, formerName: former.name }
    this.ctx.oplog.write(projectScope(id), PROJECT, id, { merger: { nodeId: winner.nodeId, agentId: winner.agentId, name: winner.name, takeover } }, 'takeover')
  }

  setMergeAfterApproval(id: string, on: boolean): Project {
    if (!this.project(id)) throw new Error('That project no longer exists.')
    if (on && this.boardColumns(id)) throw new Error('This board requires a person to accept each merge.')
    this.ctx.oplog.write(projectScope(id), PROJECT, id, { mergeAfterApproval: on }, 'window')
    return this.project(id)!
  }

  setMerger(id: string, merger: Project['merger']): Project {
    if (merger && this.isLocalOnly(id) && merger.nodeId !== this.ctx.nodes.self().id) throw new Error('This board requires a local merger.')
    this.ctx.oplog.write(projectScope(id), PROJECT, id, { merger: merger ?? null }, 'window')
    return this.project(id)!
  }

  router(id: string): Project['router'] {
    const value = this.sharedSettings(id)?.['router'] as (RouterChoice & { takeover?: RoutingTakeover; handback?: RouterTakeover }) | undefined
    if (!value || typeof value.nodeId !== 'string' || typeof value.name !== 'string') return undefined
    const { takeover: _takeover, handback: _handback, ...router } = value
    return { ...router, moves: router.moves === true }
  }

  routerTakeover(id: string): RoutingTakeover | undefined {
    return this.readRouterChange(id, 'takeover')
  }

  routerHandback(id: string): RouterTakeover | undefined {
    return this.readRouterChange(id, 'handback')
  }

  private readRouterChange(id: string, kind: 'takeover' | 'handback'): RoutingTakeover | undefined {
    const value = field(this.sharedSettings(id)?.['router'], kind)
    const takeoverId = field(value, 'id')
    const formerNodeId = field(value, 'formerNodeId')
    const formerName = field(value, 'formerName')
    if (typeof takeoverId === 'string' && typeof formerNodeId === 'string' && typeof formerName === 'string') {
      return { id: takeoverId, formerNodeId, formerName, ...(field(value, 'formerMerger') === true ? { formerMerger: true } : {}) }
    }
    return undefined
  }

  takeOverRouter(id: string, formerNodeId: string, winner: Pick<RouterChoice, 'nodeId' | 'name'>): void {
    const router = this.router(id)
    if (router?.nodeId !== formerNodeId || winner.nodeId === formerNodeId || winner.nodeId !== this.ctx.nodes.self().id) return
    // Computers electing the same successor to this choice share one announcement.
    const changedAt = this.ctx.oplog.changedAt(projectScope(id), PROJECT, 'router').get(id)
    const takeoverId = createHash('sha256').update(JSON.stringify([formerNodeId, changedAt, winner.nodeId])).digest('hex').slice(0, 32)
    const formerMerger = this.merger(id)?.nodeId === formerNodeId
    this.saveRouter(id, { ...router, nodeId: winner.nodeId, name: winner.name }, { takeover: {
      id: takeoverId, formerNodeId, formerName: router.name, ...(formerMerger ? { formerMerger: true } : {}),
    } })
  }

  /** The temporary router can return the role while its takeover is still the saved choice. */
  handBackRouter(id: string, takeoverId: string): void {
    const router = this.router(id)
    const takeover = this.routerTakeover(id)
    if (router?.nodeId !== this.ctx.nodes.self().id || takeover?.id !== takeoverId || router.nodeId === takeover.formerNodeId) return
    this.saveRouter(id, { ...router, nodeId: takeover.formerNodeId, name: takeover.formerName }, { handback: {
      id: takeover.id, formerNodeId: router.nodeId, formerName: router.name,
    } })
  }

  setRouter(id: string, router: RouterChoice | null): Project {
    return this.saveRouter(id, router)
  }

  private saveRouter(id: string, router: RouterChoice | null, change: { takeover?: RoutingTakeover; handback?: RouterTakeover } = {}): Project {
    if (!this.project(id)) throw new Error('That project no longer exists.')
    if (router && this.isLocalOnly(id) && (router.moves || router.nodeId !== this.ctx.nodes.self().id)) {
      throw new Error('This board uses its assigned seats on this computer.')
    }
    const { excluded, builders, mergerBuilds } = router?.settings ?? {}
    if (excluded !== undefined && (!Array.isArray(excluded) || !excluded.every(id => typeof id === 'string' && /^[^:\s]+$/.test(id)))) {
      throw new Error('Choose computers by their IDs.')
    }
    if (builders !== undefined && (!Array.isArray(builders) || !builders.every(id => typeof id === 'string' && /^[^:\s]+:[^:\s]+$/.test(id)))) {
      throw new Error('Choose builders by their computer and agent IDs.')
    }
    if (mergerBuilds !== undefined && mergerBuilds !== 'last' && mergerBuilds !== 'never' && mergerBuilds !== 'any') {
      throw new Error('Choose when the merging computer builds.')
    }
    this.ctx.oplog.write(projectScope(id), PROJECT, id, {
      router: router === null ? null : {
        nodeId: router.nodeId, name: router.name, moves: router.moves === true,
        // Keep the announcement attached to the same shared write as the routing choice.
        ...change,
        ...(router.settings === undefined ? {} : { settings: {
          ...(excluded === undefined ? {} : { excluded: [...new Set(excluded)] }),
          ...(builders === undefined ? {} : { builders: [...new Set(builders)] }),
          ...(mergerBuilds === undefined ? {} : { mergerBuilds }),
        } }),
      },
    }, change.takeover || change.handback ? 'takeover' : 'window')
    return this.project(id)!
  }

  mergeRequest(projectId: string, taskId: string): Task['mergeRequest'] {
    return this.readMergeRequest(projectId, this.hub(projectId).merge(taskId))
  }

  private readMergeRequest(projectId: string, value: Record<string, unknown> | undefined): Task['mergeRequest'] {
    if (!value || !['id', 'head', 'pr', 'summary', 'state', 'reason'].every(key => typeof value[key] === 'string')) return undefined
    const { tries, blockedAt, retryAt, checksWithout, resumeManualMerge, checksPassed, mergeCheckReuse, mergeTurnOverruns, submission, turnApproval: _turnApproval, baseMoveApproval: _baseMoveApproval, ...card } = value
    if (typeof card.reason === 'string' && card.reason.endsWith(' (holder unknown).')) {
      card.reason = this.legacyMergeTurnNotice(card.reason, this.merger(projectId)?.nodeId)
    }
    const overruns = readMergeTurnOverruns(mergeTurnOverruns)
    const receipt = submission as Partial<MergeSubmission> | null | undefined
    const exactSubmission = receipt && typeof receipt.receiptId === 'string' && /^[a-f0-9]{64}$/.test(receipt.receiptId)
      && typeof receipt.requestId === 'string' && typeof receipt.actor === 'string' && typeof receipt.baseRef === 'string' && Number.isSafeInteger(receipt.at)
      && receipt.pr === card.pr && receipt.head === card.head ? receipt as MergeSubmission : undefined
    return { ...card, ...(exactSubmission ? { submission: exactSubmission } : {}), ...(overruns ? { mergeTurnOverruns: overruns } : {}), ...(typeof tries === 'number' ? { tries } : {}), ...(typeof blockedAt === 'number' ? { blockedAt } : {}),
      ...(typeof retryAt === 'number' && Number.isFinite(retryAt) ? { retryAt } : {}),
      ...(typeof checksPassed === 'number' && Number.isSafeInteger(checksPassed) && checksPassed > 0 ? { checksPassed } : {}),
      ...(checksWithout ? { checksWithout } : {}), ...(typeof mergeCheckReuse === 'string' && mergeCheckReuse ? { mergeCheckReuse } : {}),
      ...(resumeManualMerge === true ? { resumeManualMerge } : {}) } as Task['mergeRequest']
  }

  private legacyMergeTurnNotice(notice: string, nodeId?: string, nodeName?: string): string {
    if (!isMergeTurnWaiting(notice) || !notice.endsWith(' (holder unknown).')) return notice
    const nodes = this.ctx.get('nodes')
    const self = nodes?.self()
    const computer = nodeName ?? (nodeId === self?.id ? self?.name : nodes?.list().find(node => node.id === nodeId)?.name)
      ?? nodeId ?? self?.name ?? 'the merge computer'
    return notice.replace(' (holder unknown).', ` (held by ${computer}).`)
  }

  private showOwnerMergeTurn(task: Task): void {
    if (task.reviewNotice) task.reviewNotice = this.legacyMergeTurnNotice(task.reviewNotice, task.ownerNode, task.ownerName)
  }

  /** A status refresh cannot overwrite the receipt of a request sent to the provider. */
  recordMergeSubmission(task: Task, request: NonNullable<Task['mergeRequest']>, submission: MergeSubmission | null): void {
    const current = this.mergeRequest(task.projectId, task.id)
    if (this.merger(task.projectId)?.nodeId !== this.ctx.nodes.self().id || current?.id !== request.id
      || current.pr !== request.pr || current.head !== request.head || current.state !== 'merging'
      || (submission === null
        ? request.submission === undefined || current.submission?.receiptId !== request.submission.receiptId
        : current.submission !== undefined || submission.requestId !== request.id || submission.pr !== request.pr || submission.head !== request.head)) {
      throw new Error('The approved merge changed before its receipt could be recorded.')
    }
    this.ctx.oplog.write(projectScope(task.projectId), 'merge-request', task.id, { submission }, 'window')
  }

  /** @param by - who set this step of the merge going, for the journal. */
  recordMerge(task: Task, value: NonNullable<Task['mergeRequest']> & { turnApproval?: string | null; baseMoveApproval?: ManualBaseMoveApproval | null },
    by?: Initiator, summary?: MergeSummary | null, wait?: Task['mergeTurnWait']): void {
    if (this.merger(task.projectId)?.nodeId !== this.ctx.nodes.self().id) throw new Error('Only the selected computer prepares a merge.')
    const previous = this.mergeRequest(task.projectId, task.id)
    const pending = hasPendingMergeRequest(previous)
    if (pending && (value.id !== previous.id || value.pr !== previous.pr || value.head !== previous.head
      || !['blocked', 'merging', 'merged'].includes(value.state))) throw new Error(MERGE_RESULT_UNCONFIRMED)
    const fieldsToSave = {
      ...value, submission: undefined, mergeTurnOverruns: value.mergeTurnOverruns ?? null, tries: value.tries ?? null, blockedAt: value.blockedAt ?? null, checksWithout: value.checksWithout ?? null,
      retryAt: value.state === 'retry' ? value.retryAt ?? null : null,
      resumeManualMerge: pending && value.state !== 'merged' && previous.resumeManualMerge === true ? true : value.resumeManualMerge ?? null,
      mergeCheckReuse: value.mergeCheckReuse ?? '',
      checksPassed: value.state === 'merged' ? value.checksPassed ?? null : null,
      mergeAttemptRecorded: value.state === 'merged' && (summary != null || value.mergeAttemptRecorded === true),
    }
    const scope = projectScope(task.projectId)
    if (wait !== undefined || (previous?.state === 'merging' && isMergeTurnWaiting(previous.reason)
      && (value.state !== 'merging' || !isMergeTurnWaiting(value.reason))
      && this.task(task.id, task.projectId)?.mergeTurnWait !== undefined)) {
      this.ctx.oplog.writeBatch(scope, [
        { entity: 'merge-request', id: task.id, fields: fieldsToSave },
        { entity: TASK, id: task.id, fields: { mergeTurnWait: wait ?? null } },
      ])
    } else this.ctx.oplog.write(scope, 'merge-request', task.id, fieldsToSave)
    this.recordPersonWait(task.projectId, { taskId: task.id, by, decision: value.state === 'merging' ? 'approved' : value.state === 'dismissed' ? 'dismissed' : undefined })
    const log = this.ctx.get('log')
    const fields = { ...mergeJournal(task), pr: value.pr, by }
    if (!previous) log?.write('info', 'merge.prepared', fields)
    const event = `merge.${value.state}`
    if (!isJournalEvent(event) || (previous?.id === value.id && previous.state === value.state && previous.reason === value.reason)) return
    if (event === 'merge.merged') {
      if (summary !== null) log?.write('info', event, { ...fields, data: summary ?? mergeSummary(task, 'github', 0, null) })
    } else if (event !== 'merge.blocked' || !value.reason.startsWith(CHECKS_OUTSIDE_TEST)) {
      log?.write(event === 'merge.blocked' ? 'warn' : 'info', event, { ...fields, data: { reason: value.reason } })
    }
  }

  private review(id: string): 'person' | 'reviewer' {
    return this.sharedSettings(id)?.['review'] === 'reviewer' ? 'reviewer' : 'person'
  }

  setReview(id: string, review: 'person' | 'reviewer'): Project {
    if (!this.items.some(item => item.id === id)) throw new Error('That project no longer exists.')
    if (review !== 'reviewer' && this.boardColumns(id)) throw new Error('This board requires its assigned reviewer.')
    this.ctx.oplog.write(projectScope(id), PROJECT, id, { review }, 'window')
    if (review === 'person') {
      for (const task of this.board(id)) {
        if (task.status === 'Review' && waitingForReviewer(task.reviewNotice)) {
          this.ctx.oplog.write(projectScope(id), TASK, task.id, { reviewNotice: null })
        }
      }
    }
    return this.project(id)!
  }

  /** The project's shared list, as every computer on it sees it. */
  private sharedAllowed(projectId: string): string[] {
    const allow = this.sharedSettings(projectId)?.['allow']
    return Array.isArray(allow) ? allow.filter((each): each is string => typeof each === 'string') : []
  }

  /** @returns the commands one change added to the list it replaced; none when the change cannot be read here. */
  private addedAllowed(opId: string | undefined): string[] {
    const change = opId === undefined ? undefined : this.ctx.oplog.replaced(opId)
    if (change === undefined) return []
    const list = (value: unknown): string[] => Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string') : []
    const before = list(change.base)
    return list(change.value).filter(command => !before.includes(command))
  }

  /** The shared list limited to the commands this computer's person approved: the list in effect here. */
  private allowed(projectId: string): string[] {
    return this.allowDecisions.inEffect(projectId, this.sharedAllowed(projectId))
  }

  /** @returns the commands another computer allowed that wait for this computer's person. */
  pendingAllowed(projectId: string): string[] {
    if (!this.items.some(item => item.id === projectId)) return []
    return this.allowDecisions.undecided(projectId, this.sharedAllowed(projectId))
  }

  /** @returns the commands on the shared list this computer's person declined. */
  declinedAllowed(projectId: string): string[] {
    if (!this.items.some(item => item.id === projectId)) return []
    return this.allowDecisions.declined(projectId, this.sharedAllowed(projectId))
  }

  /**
   * Put commands another computer allowed in effect here, or keep them out; the decision is kept on this computer.
   * @param projectId - the project.
   * @param commands - the commands the person was shown.
   * @param approved - whether the person approved them.
   */
  decideAllowed(projectId: string, commands: readonly string[], approved: boolean): void {
    // Only what is on the shared list now: a decision never stands in for a command not yet allowed anywhere.
    const shared = this.sharedAllowed(projectId)
    const listed = commands.filter(command => shared.includes(command))
    if (listed.length === 0 || !this.allowDecisions.decide(projectId, listed, approved ? 'approved' : 'declined')) return
    this.projectReads.delete(projectId)
    this.announceSettings(projectId)
  }

  /**
   * Let the project's agents also run these commands in Ask first, on every
   * computer on the project: the person's list, never the repository's.
   * @param id - the project.
   * @param commands - single plain commands, such as `npm run e2e`; each allows it with any arguments.
   * @returns the project.
   */
  setAllowed(id: string, commands: readonly string[]): Project {
    const project = this.items.find(item => item.id === id)
    if (project === undefined) throw new Error('That project no longer exists.')
    const clean = [...new Set(commands.map(each => each.trim().replace(/\s+/g, ' ')).filter(each => each !== ''))]
    for (const command of clean) {
      if (command.length > 120 || !/^[\w@./:=+-]+( [\w@./:=+-]+)*$/.test(command)) throw new Error(`"${command.slice(0, 60)}" is not one plain command. Allow a command like npm run e2e, without pipes, chains or redirections.`)
    }
    if (clean.length > 20) throw new Error('Allow up to 20 commands.')
    // Commands another computer allowed that are not in effect here stay on the shared list for the others.
    const shared = this.sharedAllowed(id)
    const inEffect = this.allowed(id)
    const next = [...clean, ...shared.filter(command => !inEffect.includes(command) && !clean.includes(command))]
    if (next.length > 20) throw new Error('Allow up to 20 commands, counting those another computer allowed that are not in effect here.')
    if (this.allowDecisions.decide(id, clean, 'approved')) this.projectReads.delete(id)
    this.ctx.oplog.write(projectScope(id), PROJECT, id, { allow: next }, 'window')
    this.announceSettings(id)
    return this.withBoard(project)
  }

  /**
   * Take commands off the project's shared list, on every computer, and forget this computer's decisions about
   * them, so they are asked about again if they come back.
   * @param id - the project.
   * @param commands - the commands to take off.
   * @returns the project.
   */
  removeAllowed(id: string, commands: readonly string[]): Project {
    const project = this.items.find(item => item.id === id)
    if (project === undefined) throw new Error('That project no longer exists.')
    const shared = this.sharedAllowed(id)
    const next = shared.filter(command => !commands.includes(command))
    if (next.length !== shared.length) this.ctx.oplog.write(projectScope(id), PROJECT, id, { allow: next }, 'window')
    this.allowDecisions.forget(id, commands)
    this.projectReads.delete(id)
    this.announceSettings(id)
    return this.withBoard(project)
  }

  /** Sparky moves stuck work on its own unless the person turned it off. */
  selfRepair(projectId: string): boolean {
    return this.sharedSettings(projectId)?.['selfRepair'] !== false
  }

  /** How many tasks may wait in Review before new ones stop starting on their own; 0 for no limit. */
  reviewLimit(projectId: string): number {
    const saved = this.sharedSettings(projectId)?.['reviewLimit']
    return typeof saved === 'number' && Number.isInteger(saved) && saved >= 0 && saved <= REVIEW_LIMIT_MAX ? saved : REVIEW_LIMIT
  }

  setReviewLimit(id: string, limit: number): Project {
    if (!this.project(id)) throw new Error('That project no longer exists.')
    if (!Number.isInteger(limit) || limit < 0 || limit > REVIEW_LIMIT_MAX) throw new Error(`The Review limit is a whole number from 0 to ${REVIEW_LIMIT_MAX}; 0 means no limit.`)
    this.ctx.oplog.write(projectScope(id), PROJECT, id, { reviewLimit: limit })
    return this.project(id)!
  }

  private reviewRoundLimit(id: string): number {
    const saved = this.sharedSettings(id)?.['reviewRoundLimit']
    return isReviewRoundLimit(saved) ? saved : REVIEW_ROUND_CAP
  }

  setReviewRoundLimit(id: string, limit: number): Project {
    if (!this.project(id)) throw new Error('That project no longer exists.')
    if (!isReviewRoundLimit(limit)) throw new Error(`The review round limit is a whole number from 1 to ${MAX_REVIEW_ROUND_LIMIT}.`)
    this.ctx.oplog.write(projectScope(id), PROJECT, id, { reviewRoundLimit: limit })
    return this.project(id)!
  }

  setLearnAlone(id: string, on: boolean): Project {
    if (!this.project(id)) throw new Error('That project no longer exists.')
    this.ctx.oplog.write(projectScope(id), PROJECT, id, { learnAlone: on })
    return this.project(id)!
  }

  setSelfRepair(id: string, on: boolean): Project {
    if (!this.project(id)) throw new Error('That project no longer exists.')
    this.ctx.oplog.write(projectScope(id), PROJECT, id, { selfRepair: on })
    return this.project(id)!
  }

  private autoRun(projectId: string): boolean {
    return this.sharedSettings(projectId)?.['autoRun'] === true
  }

  setRebalanceWaiting(id: string, on: boolean): Project {
    if (!this.project(id)) throw new Error('That project no longer exists.')
    this.ctx.oplog.write(projectScope(id), PROJECT, id, { rebalanceWaiting: on })
    return this.project(id)!
  }

  /** Let each computer start its ready tasks automatically. Shared by the project. */
  setAutoRun(id: string, on: boolean): Project {
    const project = this.items.find(item => item.id === id)
    if (project === undefined) throw new Error('That project no longer exists.')
    this.ctx.oplog.write(projectScope(id), PROJECT, id, { autoRun: on })
    return this.withBoard(project)
  }

  /** Set routing defaults once the new project's builders and access are known. */
  initializeTaskRouting(id: string, autoRun?: boolean, atWindow = true): Project {
    const project = this.project(id)
    if (project === undefined) throw new Error('That project no longer exists.')
    const moves = atWindow && !this.isLocalOnly(id) && this.ctx.get('router') !== undefined
      && projectBuilders(this.ctx, project).candidates.length > 0
    const starts = autoRun ?? moves
    let ready = project
    if (moves || starts) {
      const { id: nodeId, name } = this.ctx.nodes.self()
      this.ctx.oplog.write(projectScope(id), PROJECT, id, {
        ...(moves ? { router: { nodeId, name, moves } } : {}),
        ...(starts ? { autoRun: true } : {}),
      }, moves ? 'window' : undefined)
      ready = this.project(id)!
    }
    this.ctx.emit('projects/initialized', id)
    return ready
  }

  /**
   * @param draft - the business, a name and an optional goal.
   * @returns the new project.
   */
  create(draft: Pick<Project, 'orgId' | 'name'> & Partial<Pick<Project, 'goal'>>, localWorkflow = false): Project {
    if (!this.ctx.orgs.has(draft.orgId)) throw new Error('That business no longer exists.')
    const now = Date.now()
    const project: SavedProject = { ...(localWorkflow ? { localWorkflow: true } : {}), id: randomUUID(), orgId: draft.orgId, name: cleanName(draft.name, 'project'), goal: (draft.goal ?? '').trim().slice(0, 1000), createdAt: now, updatedAt: now }
    this.saveProjects([...this.items, project])
    this.seedMergePolicy(project.id)
    const { id: nodeId, name } = this.ctx.nodes.self()
    this.ctx.oplog.writeBatch(projectScope(project.id), [
      { entity: PROJECT, id: project.id, fields: { business: this.ctx.orgs.list().find(org => org.id === project.orgId)!.name, routingOrder: [nodeId], mergingOrder: [nodeId], review: 'reviewer' } },
      { entity: TAKEOVER_COMPUTER, id: nodeId, fields: { name } },
    ], 'project-default')
    this.publishTakeoverCapacity({ projectId: project.id })
    return this.project(project.id)!
  }

  private sharedRepository(id: string): ProjectRepository | undefined {
    return readRepository(this.sharedSettings(id)?.repository)
  }

  async folderPreview(id: string, destination?: string): Promise<ProjectFolderPreview> {
    const project = this.items.find(item => item.id === id)
    const repository = this.sharedRepository(id)
    if (project === undefined || repository === undefined || this.isLocalOnly(id)) {
      throw new Error('Choose a shared project with a verified GitHub origin.')
    }
    const nodeId = this.ctx.nodes.self().id
    const preview: ProjectFolderPreview = project.folder !== undefined && await checkoutStatus(project.folder, repository) === 'ready'
      ? { status: 'ready', destination: project.folder }
      : await previewNewProjectFolder({ projectId: id, nodeId, repository }, destination, dirname(this.projectsFile), checkoutStatus, this.ctx.get('work')?.workFolder)
    if (!this.items.includes(project) || this.isLocalOnly(id) || !isDeepStrictEqual(repository, this.sharedRepository(id))) {
      throw new Error('Project settings changed. Preview the folder again.')
    }
    return preview
  }

  async offerProjectFolder(id: string, destination?: string, caller = 'window'): Promise<ProjectFolderPreview> {
    const before = this.items.find(item => item.id === id)
    const preview = await this.folderPreview(id, destination)
    return preview.status === 'confirm' ? this.folderJobs.offer(preview, caller, before?.folder) : preview
  }

  startProjectFolder(id: string, consent: string, caller = 'window', settled?: (job: ProjectFolderJob) => void,
    progress?: (job: ProjectFolderJob) => void): ProjectFolderJob {
    return this.folderJobs.start(id, consent, caller, settled, progress)
  }

  /** @returns the destination a previewed folder setup would use, or undefined when the consent is unknown. */
  projectFolderDestination(id: string, consent: string, caller = 'window'): string | undefined {
    return this.folderJobs.destination(id, consent, caller)
  }

  projectFolderJob(id: string): ProjectFolderJob | undefined {
    if (this.items.some(item => item.id === id) && !this.isLocalOnly(id)) return this.folderJobs.status(id)
    return undefined
  }

  cancelProjectFolder(id: string, jobId: string): void {
    this.folderJobs.cancel(id, jobId)
  }

  /** Verify the current folder in place, including checkouts configured before enrollment. */
  async folderReadiness(id: string): Promise<ProjectFolderReadiness | undefined> {
    const project = this.items.find(item => item.id === id)
    const repository = this.sharedRepository(id)
    if (project === undefined || repository === undefined || this.isLocalOnly(id)) return undefined
    const status = await checkoutStatus(project.folder, repository)
    const current = this.items.find(item => item.id === id)
    if (current === undefined || this.isLocalOnly(id)) return undefined
    return {
      version: 1, projectId: id, nodeId: this.ctx.nodes.self().id, repository,
      status: current !== project || !isDeepStrictEqual(repository, this.sharedRepository(id)) ? 'stale' : status,
    }
  }

  /** Ask the target live. An offline or older peer cannot supply readiness through a cached project list. */
  async peerFolderReadiness(id: string, nodeId: string, asking: Asking = BY_ITSELF): Promise<ProjectFolderReadiness | undefined> {
    const repository = this.sharedRepository(id)
    if (repository === undefined || !this.items.some(item => item.id === id) || this.isLocalOnly(id)) return undefined
    const started = performance.now()
    // Silent: An unreachable peer or one that lacks this RPC supplies no readiness report.
    const result = await this.ctx.nodes.call(nodeId, 'projects.folderReadiness', [id], asking).catch(() => undefined)
    if (field(result, 'version') !== 1 || field(result, 'projectId') !== id || field(result, 'nodeId') !== nodeId) return undefined
    const status = folderStatuses.find(value => value === field(result, 'status'))
    if (status === undefined || !this.items.some(item => item.id === id) || this.isLocalOnly(id)) return undefined
    const fresh = performance.now() - started <= FOLDER_REPORT_MS
      && isDeepStrictEqual(repository, readRepository(field(result, 'repository')))
      && isDeepStrictEqual(repository, this.sharedRepository(id))
    return { version: 1, projectId: id, nodeId, repository, status: fresh ? status : 'stale' }
  }

  /** Read the checkout afresh before publishing an identity or sending an adoption. */
  async resolveRepository(id: string, decision?: { replaceRevision?: number }): Promise<ProjectRepository | undefined> {
    const project = this.items.find(item => item.id === id)
    if (project === undefined || this.isLocalOnly(id)) return undefined
    const host = this.plainFolderHost(id)
    const restriction = plainFolderReason(host, this.ctx.nodes.self().id)
    if (restriction !== undefined) {
      if (decision !== undefined) throw new Error(restriction)
      return undefined
    }
    const folder = project.folder
    if (host !== undefined && folder !== undefined && plainFolderPath(folder) !== undefined) {
      if (decision !== undefined) throw new Error('Choose a checkout with a GitHub origin.')
      return undefined
    }
    const origin = folder === undefined ? undefined
      : await gitFresh(folder, ['config', '--local', '--includes', '--null', '--get-all', 'remote.origin.url'], 5_000)
    if (!this.items.includes(project) || this.isLocalOnly(id) || plainFolderReason(this.plainFolderHost(id), this.ctx.nodes.self().id) !== undefined) {
      if (decision !== undefined) throw new Error('Project settings changed. Try again.')
      return undefined
    }
    // Git fetches from the first URL when an origin has several configured URLs.
    const url = origin?.code === 0 ? origin.stdout.split('\0', 1)[0] : undefined
    const repo = folder !== undefined && url ? originAddress(url, folder)?.repo : undefined
    if (repo === undefined) {
      if (decision !== undefined) {
        throw new Error(url ? 'The checkout origin is not a supported GitHub address.' : 'Choose a checkout with a GitHub origin.')
      }
      return undefined
    }
    const [owner, name] = repo.toLowerCase().split('/')
    if (owner === undefined || name === undefined) return undefined
    const current = this.sharedRepository(id)
    if (current?.owner === owner && current.name === name) return current
    if (current !== undefined && current.revision !== decision?.replaceRevision) {
      if (decision !== undefined) throw new Error('The shared repository changed. Review the current setting and try again.')
      return undefined
    }
    const repository = { owner, name, revision: (current?.revision ?? 0) + 1 }
    this.ctx.oplog.write(projectScope(id), PROJECT, id, { repository })
    return repository
  }

  /**
   * Take on a project another computer works on, under the same id, so both
   * computers' work on it shows as one project. It goes into the business of
   * the same name here, creating it when needed; its folder here is chosen here.
   * Repeat adoption preserves local settings and can bring a newer repository revision.
   * @param shared - project metadata from the source computer.
   * @param lender - the linked computer that asked for the adoption. Only it, besides this person's own
   *   computers, may vouch for other computers' compacted changes of the project. It is kept once saved: a
   *   repeat adoption only fills it in for a project adopted before lenders were saved.
   * @returns the project here.
   */
  adopt(shared: { id: string; name: string; goal?: string; business?: string; localWorkflow?: boolean; repository?: unknown; plainFolderHost?: string },
    lender?: string): Project {
    if (!/^[\w-]{1,64}$/.test(shared.id)) throw new Error('Invalid project id.')
    if (lender !== undefined && (!isNodeId(lender) || lender === this.ctx.nodes.self().id)) throw new Error('Invalid lending computer.')
    if (shared.localWorkflow || this.isLocalOnly(shared.id)) throw new Error('Custom board workflows require a local project.')
    const known = this.items.find(project => project.id === shared.id)
    const business = shared.business?.trim() || this.sharedBusiness(shared.id)
    const fields: Record<string, unknown> = {}
    if (business !== undefined && this.sharedBusiness(shared.id) === undefined) fields.business = business
    const repository = readRepository(shared.repository)
    if (repository !== undefined && repository.revision > (this.sharedRepository(shared.id)?.revision ?? 0)) fields.repository = repository
    if (shared.plainFolderHost !== undefined && this.plainFolderHost(shared.id) === undefined && this.folderOrigin(shared.id) === undefined) {
      fields.plainFolderHost = shared.plainFolderHost
    }
    if (Object.keys(fields).length > 0) this.ctx.oplog.write(projectScope(shared.id), PROJECT, shared.id, fields)
    if (known !== undefined) {
      // Only an adopted project has a lender: a link never becomes the lender of a project made here.
      if (lender === undefined || known.lender !== undefined || known.adopted !== true) return this.withBoard(known)
      this.change(shared.id, project => ({ ...project, lender }))
      return this.withBoard(this.items.find(project => project.id === shared.id)!)
    }
    const org = business === undefined ? this.ctx.orgs.defaultOrg()
      : this.ctx.orgs.list().find(item => item.name.trim().toLowerCase() === business.toLowerCase()) ?? this.ctx.orgs.create(business)
    const now = Date.now()
    const project: SavedProject = { id: shared.id, orgId: org.id, name: cleanName(shared.name, 'project'), goal: (shared.goal ?? '').trim().slice(0, 1000), createdAt: now, updatedAt: now, adopted: true,
      ...(lender === undefined ? {} : { lender }) }
    this.items.push(project)
    this.saveProjects()
    const scope = projectScope(project.id)
    const { id: nodeId, name } = this.ctx.nodes.self()
    const joinedAt = Math.max(now, ...takeoverJoins(this.ctx.oplog.list(scope, TAKEOVER_COMPUTER)).map(each => each.joinedAt + 1))
    this.ctx.oplog.write(scope, TAKEOVER_COMPUTER, nodeId, { name, joinedAt })
    // Shared cycle dates arrive with the board instead of using this computer's adoption time.
    if (!this.hub(project.id).rows().next().done) this.ensureCodes(project.id)
    this.publishTakeoverCapacity({ projectId: project.id })
    return this.withBoard(project)
  }

  /**
   * @param id - the project.
   * @param patch - changes to the project and its shared settings.
   * @returns the updated project.
   */
  update(id: string, patch: Partial<Pick<Project, 'name' | 'goal' | 'key' | 'fixStoppedTasks' | 'mergeTrain'>> & { theme?: unknown; excludedBuildNodes?: unknown; excludedBuildAgents?: unknown; excludedReviewAgents?: unknown; cleanupFinishedTasks?: unknown; cleanupGraceHours?: unknown; sanitizeKnowledge?: unknown } & Partial<Record<typeof takeoverOrders[number], unknown>>): Project {
    const index = this.items.findIndex(project => project.id === id)
    const current = this.items[index]
    if (current === undefined) throw new Error('That project no longer exists.')
    const theme = field(patch.theme, 'version') === 2 ? readThemeTemplate(patch.theme) : validateProjectTheme(patch.theme)
    const shared: Record<string, unknown> = {}
    if (patch.fixStoppedTasks !== undefined) shared.fixStoppedTasks = patch.fixStoppedTasks
    if (patch.mergeTrain !== undefined) shared.mergeTrain = patch.mergeTrain
    if (patch.cleanupFinishedTasks !== undefined) {
      if (typeof patch.cleanupFinishedTasks !== 'boolean') throw new Error('Choose whether to clean up finished tasks.')
      shared.cleanupFinishedTasks = patch.cleanupFinishedTasks
    }
    if (patch.cleanupGraceHours !== undefined) {
      if (!isCleanupGraceHours(patch.cleanupGraceHours)) throw new Error('Enter a whole number of hours, 0 or more.')
      shared.cleanupGraceHours = patch.cleanupGraceHours
    }
    if (patch.sanitizeKnowledge !== undefined) {
      if (typeof patch.sanitizeKnowledge !== 'boolean') throw new Error('Choose whether to mask personal values in knowledge.')
      shared.sanitizeKnowledge = patch.sanitizeKnowledge
    }
    for (const field of takeoverOrders) {
      if (patch[field] === undefined) continue
      const order = readTakeoverOrder(patch[field])
      if (order === undefined) throw new Error('Choose each computer in the takeover order by its ID, once.')
      shared[field] = order
    }
    if (patch.excludedBuildNodes !== undefined) {
      const ids = patch.excludedBuildNodes
      if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && /^[^:\s]+$/.test(id))) {
        throw new Error('Choose computers by their IDs.')
      }
      shared.excludedBuildNodes = [...new Set(ids)]
    }
    for (const field of ['excludedBuildAgents', 'excludedReviewAgents'] as const) {
      const ids = patch[field]
      if (ids === undefined) continue
      if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && /^[^:\s]+:[^:\s]+$/.test(id))) {
        throw new Error('Choose agents by their computer and agent IDs.')
      }
      shared[field] = [...new Set(ids)]
    }
    if (patch.key !== undefined) {
      const key = patch.key.trim().toUpperCase()
      if (!/^[A-Z]{1,4}$/.test(key)) throw new Error('Use one to four letters for the task code prefix.')
      if (key === 'PR') throw new Error('PR looks like a pull request. Pick another key.')
      Object.assign(shared, { key, taskCodePrefixMigrated: true })
    }
    const next: SavedProject = {
      ...current,
      ...(patch.name === undefined ? {} : { name: cleanName(patch.name, 'project') }),
      ...(patch.goal === undefined ? {} : { goal: patch.goal.trim().slice(0, 1000) }),
      updatedAt: Date.now(),
    }
    const changesTakeoverOrder = takeoverOrders.some(field => patch[field] !== undefined)
    if (typeof theme === 'object' && theme?.version === 2) {
      this.storeTheme(id, theme, reference => ({ ...shared, theme: reference }), changesTakeoverOrder)
    } else {
      if (theme !== undefined) shared.theme = theme
      if (Object.keys(shared).length) this.ctx.oplog.write(projectScope(id), PROJECT, id, shared,
        changesTakeoverOrder ? 'window' : undefined)
    }
    this.items[index] = next
    this.saveProjects()
    return this.withBoard(next)
  }

  folderOrigin(id: string): string | undefined {
    const repository = this.sharedRepository(id)
    if (repository !== undefined) {
      return createHash('sha256').update('github.com/' + repository.owner + '/' + repository.name).digest('hex')
    }
    return text(this.sharedSettings(id)?.['folderOrigin'])
  }

  private plainFolderHost(id: string): string | undefined {
    const host = text(this.sharedSettings(id)?.['plainFolderHost'])
    if (host !== undefined && this.folderOrigin(id) === undefined) return host
  }

  private rememberFolder(id: string, folder: string | undefined): void {
    if (folder === undefined || this.folderOrigin(id) !== undefined) return
    const self = this.ctx.nodes.self().id
    const host = this.plainFolderHost(id)
    if (plainFolderReason(host, self) !== undefined) return
    const repository = folderRepository(folder, true)
    if (repository?.origin !== undefined) this.ctx.oplog.write(projectScope(id), PROJECT, id, { folderOrigin: repository.origin })
    else if (host === undefined && (repository !== undefined || plainFolderPath(folder) !== undefined)) {
      this.ctx.oplog.write(projectScope(id), PROJECT, id, { plainFolderHost: self })
    }
  }

  readyFolder(id: string, expected?: string): { path: string; common?: string } | undefined {
    const path = this.items.find(project => project.id === id)?.folder
    if (path === undefined) return
    const origin = this.folderOrigin(id)
    if (expected !== undefined && origin !== expected) return
    if (origin === undefined) {
      if (this.plainFolderHost(id) !== this.ctx.nodes.self().id) return
      const local = plainFolderPath(path)
      if (local !== undefined) return { path: local }
      const checkout = folderRepository(path, true)
      if (checkout !== undefined && checkout.origin === undefined) return { path: checkout.path, common: checkout.common }
      return
    }
    const repository = folderRepository(path)
    if (repository?.origin === origin) return { path, common: repository.common }
  }

  taskWorkerFolder(task: Task): string | undefined {
    return task.worktree ?? this.readyFolder(task.projectId)?.path
  }

  async checkRoutingFolder(id: string, signal: AbortSignal): Promise<boolean> {
    const path = this.items.find(project => project.id === id)?.folder
    if (path === undefined) return false
    const origin = this.folderOrigin(id)
    if (origin === undefined) return this.readyFolder(id) !== undefined
    return await checkFolderOrigin(path, signal) === origin
  }

  folderWait(id: string, nodeId = this.ctx.nodes.self().id): string {
    const restriction = plainFolderReason(this.plainFolderHost(id), nodeId)
    if (restriction !== undefined) return restriction
    if (nodeId !== this.ctx.nodes.self().id) return this.computer(nodeId).ownerName + ' has no checked folder for this project.' + FOLDER_WAIT_SUFFIX
    const missing = this.items.find(project => project.id === id)?.folder === undefined
    return this.ctx.nodes.self().name + (missing ? ' has no folder for this project yet.' : ' has no checked folder for this project.') + FOLDER_WAIT_SUFFIX
  }

  async computerFolderReady(id: string, nodeId: string): Promise<boolean> {
    return await this.computerFolderReadiness(id, nodeId) === true
  }

  computerFolderBusy(nodeId: string): string {
    return this.computer(nodeId).ownerName + ' is busy and hasn’t confirmed its project folder yet.'
  }

  /** Only an explicit reply or a known folder restriction can rule out the folder. */
  async computerFolderReadiness(id: string, nodeId: string): Promise<boolean | undefined> {
    return (await this.computerFolderConfirmation(id, nodeId))?.ready
  }

  async computerFolderConfirmation(id: string, nodeId: string, checkTasks: readonly string[] = []):
      Promise<{ ready: boolean; checks?: unknown[] } | undefined> {
    if (nodeId === this.ctx.nodes.self().id) return { ready: this.readyFolder(id) !== undefined }
    if (plainFolderReason(this.plainFolderHost(id), nodeId) !== undefined) return { ready: false }
    const args = [id, this.folderOrigin(id) ?? null, ...(checkTasks.length ? [checkTasks] : [])]
    for (const timeout of [5_000, 15_000]) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const response = this.ctx.nodes.call(nodeId, 'projects.folderReady', args, BY_ITSELF)
        const deadline = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), timeout) })
        const ready = await Promise.race([response, deadline])
        if (typeof ready === 'boolean') return { ready }
        if (checkTasks.length && ready !== undefined) {
          const checks = field(ready, 'checks')
          if (field(ready, 'ready') === true && field(ready, 'projectId') === id && field(ready, 'ownerNode') === nodeId
            && Array.isArray(checks) && checks.length <= checkTasks.length) return { ready: true, checks }
          return
        }
      } catch { // Silent: retry a folder check when the link could not supply an answer.
      } finally {
        clearTimeout(timer)
      }
    }
  }

  async checkTaskComputer(id: string, nodeId: string): Promise<void> {
    this.computer(nodeId)
    const ready = await this.computerFolderReadiness(id, nodeId)
    if (ready === true) return
    throw new Error(ready === false ? this.folderWait(id, nodeId) : this.computerFolderBusy(nodeId))
  }

  /**
   * Let the project's agents work in a folder, or only talk again.
   * @param id - the project.
   * @param folder - an absolute path to an existing folder, or undefined.
   * @returns the updated project.
   */
  setFolder(id: string, folder: string | undefined): Project {
    if (folder !== undefined && (!isAbsolute(folder) || statSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true)) throw new Error('That folder does not exist.')
    if (!this.items.some(project => project.id === id)) throw new Error('That project no longer exists.')
    this.ctx.get('chats')?.resetProjectGitHubPins(id)
    const chats = join(dirname(this.projectsFile), 'chats')
    if (existsSync(chats)) for (const file of readdirSync(chats)) {
      if ((file === `project-${id}.github.json` || file.startsWith(`project-${id}-`) && file.endsWith('.github.json'))) rmSync(join(chats, file), { force: true })
    }
    this.rememberFolder(id, folder)
    const changed = this.change(id, current => {
      const { folder: _old, ...rest } = current
      return folder === undefined ? rest : { ...rest, folder }
    })
    this.ctx.emit('projects/folder', id)
    return changed
  }

  /**
   * @param id - the project.
   * @param access - how far its agents may reach in its folder.
   * @returns the updated project.
   */
  setAccess(id: string, access: AccessMode): Project {
    return this.change(id, current => {
      const { access: _old, ...rest } = current
      return access === 'full' ? { ...rest, access: 'full' } : rest
    })
  }

  private change(id: string, edit: (current: SavedProject) => SavedProject): Project {
    const index = this.items.findIndex(project => project.id === id)
    const current = this.items[index]
    if (current === undefined) throw new Error('That project no longer exists.')
    const next = { ...edit(current), updatedAt: Date.now() }
    this.items[index] = next
    try { this.saveProjects() }
    catch (error) {
      this.items[index] = current
      throw error
    }
    const { adopted: _adopted, lender: _lender, ...project } = next
    return project
  }

  assertProjectRemovable(id: string): void {
    if (this.board(id).some(task => task.cloudRunIntent !== undefined)) throw new Error('This project holds a Cloud execution receipt.')
  }

  /**
   * Delete the project on this computer, with its board here. Linked
   * computers that work on it keep theirs.
   * @param id - the project.
   */
  remove(id: string): void {
    this.assertProjectRemovable(id)
    this.ctx.get('listeners')?.removeProject(id)
    this.items = this.items.filter(project => project.id !== id)
    this.saveProjects()
    timed('board.write', () => this.ctx.oplog.forget(projectScope(id)), { projectId: id, thresholdMs: 100 })
  }

  /**
   * @param projectId - the project.
   * @returns its board from every computer that works on it, oldest first.
   */
  board(projectId: string): Task[] {
    const hub = this.boardForRead(projectId)
    return timedBoardRead(projectId, () => hub?.tasks() ?? [])
  }

  routines(projectId: string): Routine[] {
    return this.ctx.oplog.list(projectScope(projectId), ROUTINE)
      .map(({ id, fields }) => readRoutine(projectId, id, fields))
      .filter(routine => routine !== undefined)
  }

  saveRoutine(draft: Omit<Routine, 'id' | 'createdAt'> & { id?: string }): Routine {
    const { projectId } = draft
    if (!this.items.some(project => project.id === projectId)) throw new Error('That project no longer exists.')
    const scope = projectScope(projectId)
    const id = draft.id ?? randomUUID()
    const current = draft.id === undefined ? undefined : this.ctx.oplog.get(scope, ROUTINE, id)
    if (draft.id !== undefined && (!current || current.deleted === true)) throw new Error('That routine no longer exists.')
    const routine = readRoutine(projectId, id, {
      ...draft, createdAt: current?.createdAt ?? Date.now(),
      lastRunAt: draft.lastRunAt ?? current?.lastRunAt, lastTaskId: draft.lastTaskId ?? current?.lastTaskId,
      files: draft.files === undefined ? current?.files : draft.files,
    })
    if (!routine) throw new Error('Invalid routine.')
    const { id: _id, projectId: _projectId, files, ...fields } = routine
    this.ctx.oplog.write(scope, ROUTINE, id, { ...fields, acceptance: routine.acceptance ?? null,
      ...(draft.files === undefined ? {} : { files }),
    })
    return routine
  }

  removeRoutine(projectId: string, id: string): void {
    const scope = projectScope(projectId)
    if (this.ctx.oplog.has(scope, ROUTINE, id)) this.ctx.oplog.write(scope, ROUTINE, id, { deleted: true })
  }

  tasks(projectId: string, filters: TaskFilter = {}): Task[] {
    const hub = this.boardForRead(projectId)
    return timedBoardRead(projectId, () => hub?.tasks(filters) ?? [])
  }

  private boardForRead(projectId: string): BoardHub | undefined {
    return this.boards.get(projectId) ?? (this.readOnly || this.items.some(project => project.id === projectId) ? this.hub(projectId) : undefined)
  }

  private hub(projectId: string): BoardHub {
    let hub = this.boards.get(projectId)
    if (hub === undefined) {
      const scope = projectScope(projectId)
      hub = new BoardHub(
        () => timed('board.rebuild', () => this.readBoard(projectId), { projectId, thresholdMs: 200 }),
        () => this.ctx.oplog.scopeGeneration(scope),
      )
      this.boards.set(projectId, hub)
    }
    return hub
  }

  private checkBoards(): void {
    for (const [projectId, hub] of this.boards) {
      const changes: BoardChange[] = []
      const count = hub.check((id, topic) => changes.push({ id, topic }))
      if (count === 0) continue
      this.ctx.get('log')?.write('warn', 'board.hub.drift', { projectId, data: { count } })
      this.scheduleBoard(projectId)
      this.announceBoard(projectId, changes)
    }
  }

  private announceBoard(projectId: string, changes: readonly BoardChange[]): void {
    const pass = this.passChanges.getStore()
    if (pass && !pass.finished) {
      const queued = pass.boards.get(projectId)
      if (queued) queued.push(...changes)
      else pass.boards.set(projectId, [...changes])
      return
    }
    this.ctx.emit('board/changed', { projectId, revision: this.boardRevision(projectId), changes })
  }

  boardRevision(projectId: string): number { return this.boards.get(projectId)?.revision ?? 0 }

  private patchBoard(projectId: string, scope: string, hub: BoardHub, touched: readonly ChangedField[], refresh: Set<string>): void {
    const tasks = new Set<string>()
    const creators = new Set<string>()
    const merges = new Set<string>()
    for (const { entity, field, entityId } of touched) {
      if (entity === TASK) {
        tasks.add(entityId)
        if (field === 'createdAt') creators.add(entityId)
      } else if (entity === 'merge-request') merges.add(entityId)
    }
    for (const id of merges) {
      hub.setMerge(id, this.ctx.oplog.get(scope, 'merge-request', id))
      refresh.add(id)
    }
    if (touched.some(({ entity, field }) => entity === PROJECT && field === 'merger')) {
      for (const [id, fields] of hub.mergeRows()) {
        if (text(fields.reason)?.endsWith(' (holder unknown).')) refresh.add(id)
      }
    }
    for (const id of tasks) {
      const previous = hub.row(id)
      const fields = this.ctx.oplog.get(scope, TASK, id)
      const changedAt = this.ctx.oplog.changedAtOf(scope, TASK, id)
      const conflicts = this.ctx.oplog.conflictsOf(scope, TASK, id)
      const creator = creators.has(id) || previous?.task === undefined
        ? this.ctx.oplog.creatorOf(scope, TASK, id) : previous.task.createdOn
      const task = fields === undefined ? undefined : this.boardTask(projectId, { id, fields }, changedAt, conflicts, creator,
        hub.merge(id), () => this.ctx.oplog.changedAtOf(scope, TASK, id, 'reviewNotice'))
      hub.patch(id, fields === undefined ? undefined : { id, fields, task })
      refresh.delete(id)
    }
    for (const id of refresh) {
      const row = hub.row(id)
      if (!row?.task) continue
      hub.patch(id, { ...row, task: { ...row.task, mergeRequest: this.readMergeRequest(projectId, hub.merge(id)), reviews: this.taskReviews(projectId, id) } })
    }
    if (touched.length > 0) hub.advance()
  }

  private readBoard(projectId: string) {
    const scope = projectScope(projectId)
    const changedAt = this.ctx.oplog.changedAt(scope, TASK, undefined, true)
    const creators = this.ctx.oplog.creators(scope, TASK)
    const conflicts = new Map<string, ReturnType<Context['oplog']['conflicts']>>()
    for (const conflict of this.ctx.oplog.conflicts(scope, TASK, true)) {
      const entries = conflicts.get(conflict.entityId)
      if (entries) entries.push(conflict)
      else conflicts.set(conflict.entityId, [conflict])
    }
    const merges = new Map(this.ctx.oplog.list(scope, 'merge-request').map(({ id, fields }) => [id, fields]))
    this.reviewsRead.delete(projectId)
    let noticeDates: Map<string, string> | undefined
    const entries = this.ctx.oplog.list(scope, TASK).map(row => ({
      ...row,
      task: this.boardTask(projectId, row, changedAt.get(row.id), conflicts.get(row.id), creators.get(row.id), merges.get(row.id), () => {
        noticeDates ??= this.ctx.oplog.changedAt(scope, TASK, 'reviewNotice', true)
        return noticeDates.get(row.id)
      }),
    }))
    return { entries, merges }
  }

  private boardTask(projectId: string, { id, fields }: BoardRow, changedAt: string | undefined,
    conflicts: ReturnType<Context['oplog']['conflicts']> | undefined, createdOn: string | undefined,
    merge: BoardFields | undefined, noticeDate: () => string | undefined): Task | undefined {
    const task = readTask(projectId, id, fields, changedAt, conflicts)
    if (task === undefined) return undefined
    this.showOwnerMergeTurn(task)
    if (task.dispatchState === 'awaiting_merge') {
      const train = fields.mergeTrain
      const computer = field(train, 'computer'), position = field(train, 'position'), size = field(train, 'size')
      const state = field(train, 'state'), expiresAt = field(train, 'expiresAt')
      if (typeof computer === 'string' && typeof position === 'number' && Number.isInteger(position)
        && typeof size === 'number' && Number.isInteger(size) && position > 0 && position <= size && size <= 4
        && (state === 'checking' || state === 'passed' || state === 'failed' || state === 'unavailable')
        && typeof expiresAt === 'number' && Number.isFinite(expiresAt)) task.mergeTrain = { computer, position, size, state, expiresAt }
    }
    if (task.reviewNotice && (UNTOUCHED_FAILURES.test(task.reviewNotice) || MERGE_CHECK_TIMEOUT.test(task.reviewNotice))) {
      const at = Date.parse(noticeDate() ?? '')
      if (Number.isFinite(at)) task.reviewNoticeAt = at
    }
    return { ...task, ...(createdOn === undefined ? {} : { createdOn }), mergeRequest: this.readMergeRequest(projectId, merge), reviews: this.taskReviews(projectId, id) }
  }

  recordMergeTrain(projectId: string, entries: readonly { id: string; state: NonNullable<Task['mergeTrain']> | null }[]): void {
    // The merge scan can await checks for minutes. Publish live train activity during the pass.
    this.passChanges.exit(() => this.ctx.oplog.writeBatch(projectScope(projectId),
      entries.map(({ id, state }) => ({ entity: TASK, id, fields: { mergeTrain: state } }))))
  }

  cycles(projectId: string): import('../../shared/contract').Cycle[] {
    let cycles = this.cycleReads.get(projectId)
    if (!cycles) {
      cycles = this.ctx.oplog.list(projectScope(projectId), 'cycle')
        .map(row => ({ id: row.id, ...row.fields }) as unknown as import('../../shared/contract').Cycle).sort((a, b) => a.number - b.number)
      this.cycleReads.set(projectId, cycles)
    }
    return cycles.slice()
  }

  currentCycleId(projectId: string): string {
    return this.cycles(projectId).findLast(cycle => cycle.closedAt === undefined)?.id ?? cycleId(projectId, 1)
  }

  private cycleRepairs({ id: projectId, createdAt, adopted }: SavedProject, rows: readonly BoardRow[]): BoardRepair[] {
    const repairs: BoardRepair[] = []
    const cycles = this.cycles(projectId)
    // Capacity reports can arrive before board sync. Only the creator has the original start date.
    const first = cycleId(projectId, 1)
    if (!adopted && !cycles.some(cycle => cycle.id === first)) {
      repairs.push({ entity: 'cycle', id: first, fields: { number: 1, startedAt: createdAt } })
      cycles.unshift({ id: first, number: 1, startedAt: createdAt })
    }
    // A close marker also repairs a partially received close on another computer.
    const ids = new Set(cycles.map(cycle => cycle.id))
    for (const cycle of [...cycles]) {
      const number = cycle.number + 1
      const id = cycleId(projectId, number)
      if (cycle.closedAt !== undefined && !ids.has(id)) {
        repairs.push({ entity: 'cycle', id, fields: { number, startedAt: cycle.closedAt } })
        cycles.push({ id, number, startedAt: cycle.closedAt })
        ids.add(id)
      }
    }
    const current = cycles.sort((a, b) => a.number - b.number).findLast(cycle => cycle.closedAt === undefined)?.id ?? first
    if (this.sharedSettings(projectId)?.currentCycleId !== current) {
      repairs.push({ entity: PROJECT, id: projectId, fields: { currentCycleId: current } })
    }
    const closed = new Set(cycles.filter(c => c.closedAt !== undefined).map(c => c.id))
    for (const row of rows) {
      const assigned = typeof row.fields.cycleId === 'string' ? row.fields.cycleId : first
      const target = closed.has(assigned) && row.fields.status !== 'Done' ? current : assigned
      if (row.fields.cycleId !== target) repairs.push({ entity: TASK, id: row.id, fields: { cycleId: target } })
    }
    return repairs
  }

  closeCycle(projectId: string, selected: string): Project {
    if (!this.project(projectId)) throw new Error('That project no longer exists.')
    const cycle = this.cycles(projectId).find(c => c.id === selected)
    if (!cycle) throw new Error('That cycle no longer exists.')
    if (cycle.closedAt === undefined) this.ctx.oplog.write(projectScope(projectId), 'cycle', selected, { closedAt: Date.now() })
    this.ensureCodes(projectId)
    return this.project(projectId)!
  }

  /** Resolve a live task reference within its project. */
  resolveTask(projectId: string, reference: string): Task {
    const task = this.task(reference, projectId) ?? this.board(projectId).find(each => each.code === reference)
    if (task === undefined) throw new Error(`Task ${reference} was not found in this project.`)
    return task
  }

  private resolveOutsideWaits(projectId: string, taskId: string, waits: NonNullable<TaskDraft['outsideWaits']>, previous?: Task['outsideWaits']): NonNullable<Task['outsideWaits']> {
    if (waits.length > 20) throw new Error('A task can have at most 20 waits for other projects.')
    const seen = new Set<string>()
    return waits.map(wait => {
      if (wait.projectId === projectId) throw new Error('Use a normal wait for a task of the same project.')
      const saved = previous?.find(each => each.projectId === wait.projectId && each.taskId === wait.task)
      if (saved !== undefined) return saved
      const project = this.items.find(item => item.id === wait.projectId)
      if (project === undefined) throw new Error('This computer does not have the project of that wait.')
      const task = this.resolveTask(project.id, wait.task)
      const pending = [{ projectId: project.id, taskId: task.id }]
      while (pending.length > 0) {
        const next = pending.pop()!
        if (next.projectId === projectId && next.taskId === taskId) throw new Error('Those waits would create a cycle.')
        const key = JSON.stringify([next.projectId, next.taskId])
        if (seen.has(key)) continue
        seen.add(key)
        const dependency = this.task(next.taskId, next.projectId)
        for (const parent of dependency?.parents ?? []) pending.push({ projectId: next.projectId, taskId: parent })
        for (const outside of dependency?.outsideWaits ?? []) pending.push(outside)
      }
      return { projectId: project.id, taskId: task.id, label: `${project.name} ${task.code ?? task.name}`, ...outsideWaitState(task) }
    })
  }

  private warnRepeatedCodes(task: Task, references: string[], by?: Initiator): void {
    const log = this.ctx.get('log')
    if (log === undefined || references.length === 0) return
    const projectsByCode = new Map(references.map(code => [code, new Set<string>()]))
    for (const scope of this.ctx.oplog.scopes()) {
      const projectId = scopeProject(scope)
      if (projectId === undefined) continue
      for (const { fields } of this.hub(projectId).rows()) {
        if (typeof fields.code === 'string') projectsByCode.get(fields.code)?.add(projectId)
      }
    }
    const repeated = [...projectsByCode].filter(([, projects]) => projects.size > 1)
      .map(([code, projects]) => ({ code, projectIds: [...projects] }))
    if (repeated.length === 0) return
    log.write('warn', 'task.code_repeated', {
      projectId: task.projectId, taskId: task.id, taskCode: task.code, by,
      msg: repeated.map(({ code, projectIds }) => `${code} is used in projects ${projectIds.join(', ')}`).join('. '),
      data: { repeated },
    })
  }

  private coding = false

  private ensureCodes(projectId: string, touched?: readonly ChangedField[]): void {
    if (this.coding) return
    const project = this.items.find(item => item.id === projectId)
    if (project === undefined) return
    const changed = touched?.filter(change => change.entity === TASK)
    const codesChanged = !touched || touched.some(({ entity, field }) =>
      (entity === PROJECT && (field === 'key' || field === 'taskCodePrefixMigrated')) ||
      (entity === TASK && (field === 'createdAt' || field === 'allocation' || field === 'code')))
    const cyclesChanged = !touched || touched.some(({ entity, field }) =>
      entity === 'cycle' || (entity === PROJECT && field === 'currentCycleId'))
    const cycleIds = new Set(changed?.filter(({ field }) => ['name', 'status', 'cycleId'].includes(field)).map(change => change.entityId))
    if (!codesChanged && !cyclesChanged && cycleIds.size === 0 && this.sharedSettings(projectId)?.taskCodePrefixMigrated === true) return

    this.coding = true
    try {
      const saved = this.sharedSettings(projectId)
      const hub = this.hub(projectId)
      const repairs: BoardRepair[] = []
      let key = text(saved?.key) ?? projectKey(project.name)
      const migrating = saved?.taskCodePrefixMigrated !== true
      if (migrating) {
        if (saved?.key === undefined || key === legacyProjectKey(project.name)) key = 'TASK'
        repairs.push({ entity: PROJECT, id: projectId, fields: { key, taskCodePrefixMigrated: true } })
      }
      const needsCodes = codesChanged || migrating || [...cycleIds].some(id => typeof hub.row(id)?.fields.allocation !== 'string')
      const rows = needsCodes || cyclesChanged ? [...hub.rows()] : [...cycleIds].flatMap(id => hub.row(id) ?? [])
      if (cyclesChanged || migrating || cycleIds.size > 0 || needsCodes) repairs.push(...this.cycleRepairs(project, rows))
      if (needsCodes) repairs.push(...codeAssignments(rows, key).map(change => ({ entity: TASK, ...change })))
      if (repairs.length > 0) this.ctx.oplog.writeBatch(projectScope(projectId), repairs)
    } finally {
      this.coding = false
    }
  }

  /** A creation receipt survives deletion and can only come from this computer. */
  taskCreationFingerprint(projectId: string, taskId: string): unknown {
    return this.ctx.oplog.authoredField(projectScope(projectId), TASK, taskId, this.ctx.nodes.self().id, 'creationReceipt')
  }

  /** Only this computer's own creation receipt can acknowledge a request it accepted. */
  taskForCreationRequest(projectId: string, request: { taskId: string; fingerprint: string }): Task | undefined {
    if (!this.items.some(item => item.id === projectId)) throw new Error('That project no longer exists.')
    const scope = projectScope(projectId)
    const saved = this.taskCreationFingerprint(projectId, request.taskId)
    if (saved === undefined && !this.ctx.oplog.has(scope, TASK, request.taskId)) return undefined
    if (saved !== request.fingerprint) throw new Error('This task creation request was already used with different details.')
    const task = this.task(request.taskId, projectId)
    if (task === undefined) throw new Error('The task created by this request no longer exists.')
    return task
  }

  /**
   * @param draft - the task to create, with the original task id when this is a fix.
   * @param identity - a shared task ID, a creation request, or a scheduled routine occurrence.
   * @returns the new task or the task already created for the same request.
   */
  createTask(draft: TaskDraft & { fixesTaskId?: string; holdForStart?: true }, by?: Initiator,
    identity?: TaskCreationIdentity, routerStatus?: RouterStatus): Task {
    const project = this.items.find(item => item.id === draft.projectId)
    if (project === undefined) throw new Error('That project no longer exists.')
    const receipt = typeof identity === 'object' && 'fingerprint' in identity ? identity : undefined
    const occurrence = typeof identity === 'object' && 'occurrence' in identity ? identity.occurrence : undefined
    if (receipt !== undefined) {
      // Recheck after any asynchronous admission step in the API.
      const replay = this.taskForCreationRequest(project.id, receipt)
      if (replay !== undefined) return replay
    }
    const sharedId = typeof identity === 'string' ? identity : identity?.taskId
    const columns = this.boardColumns(project.id)
    if (columns && ((draft.status !== undefined && draft.status !== 'Backlog') || draft.agentId || draft.ownerNode !== undefined || draft.pin === true)) {
      throw new Error('Tasks on this board start in its entry column and use its assigned seats.')
    }
    const existing = sharedId === undefined ? undefined : this.task(sharedId, project.id)
    if (existing !== undefined) return existing
    if (sharedId !== undefined && this.ctx.oplog.has(projectScope(project.id), TASK, sharedId)) {
      throw new Error('That task no longer exists.')
    }
    const parents = draft.parents?.map(reference => this.resolveTask(project.id, reference).id)
    const numbers = Array.from(this.hub(project.id).rows(), row => Number(String(row.fields['code'] ?? '').split('-').pop()) || 0)
    const allocation = `${this.project(project.id)!.key}-${Math.max(0, ...numbers) + 1}`
    const id = sharedId ?? randomUUID()
    const outsideWaits = draft.outsideWaits === undefined ? undefined : this.resolveOutsideWaits(project.id, id, draft.outsideWaits)
    const now = Date.now()
    const unassigned = (draft.agentId ?? '') === '' && draft.ownerNode === undefined
    const place = !columns && unassigned && this.router(project.id)?.moves === true
    const assignee = unassigned && !place ? {} : this.assign(project, draft.agentId ?? '', place ? this.ctx.nodes.self().id : draft.ownerNode, routerStatus)
    const fixed = draft.fixesTaskId !== undefined ? this.task(draft.fixesTaskId, project.id)
      // Health gives a recurrence task a stable id derived from the previous fix it follows.
      : sharedId !== undefined && draft.healthCause !== undefined ? this.board(project.id).find(task =>
        task.healthCause === draft.healthCause && task.status === 'Done' &&
        createHash('sha256').update(JSON.stringify(['health-follow-up', project.id, task.id])).digest('hex').slice(0, 32) === sharedId)
      : undefined
    const miss = fixed && fixed.completion?.kind !== 'closed-without-merge'
      && (fixed.completion !== undefined || fixed.mergeRequest?.state === 'merged' || wasMerged(fixed))
      ? this.reviewMissWrite(fixed, { fixTaskId: id }) : undefined
    const fields = {
      cycleId: this.currentCycleId(project.id),
      allocation, code: allocation,
      name: cleanName(draft.name, 'task'),
      prompt: (draft.prompt ?? '').trim().slice(0, 8000),
      status: draft.status ?? 'Backlog',
      ...(draft.status === 'In progress' ? { firstStartedAt: now } : {}),
      ...(draft.holdForStart ? { dispatchState: 'held' } : {}),
      statusAt: now,
      priority: draft.priority ?? 'Medium',
      ...(draft.healthCause === undefined ? {} : { healthCause: draft.healthCause }),
      ...plan({ ...draft, parents }),
      ...(draft.waitNote ? { notes: [waitNote(id, draft.waitNote, now)] } : {}),
      ...(outsideWaits === undefined ? {} : { outsideWaits }),
      ...assignee,
      ...(place ? { placement: { at: now } } : pinFields(draft.pin, !unassigned, assignee, by)),
      createdAt: now,
      // Store receipts atomically with the new task.
      ...(receipt === undefined ? {} : { creationReceipt: receipt.fingerprint }),
      ...(occurrence === undefined ? {} : { routineOccurrence: occurrence }),
      // Kept with the task on every computer that works on the project.
      ...(by === undefined ? {} : { createdBy: initiatorText(by) }),
    }
    const scope = projectScope(project.id)
    if (miss || occurrence) this.ctx.oplog.writeBatch(scope, [
      { entity: TASK, id, fields },
      ...(miss ? [miss] : []),
      ...(occurrence ? [{
        entity: ROUTINE, id: occurrence.routineId, fields: { lastRunAt: occurrence.firedAt, lastTaskId: id },
      }] : []),
    ])
    else this.ctx.oplog.write(scope, TASK, id, fields)
    const created = this.task(id, project.id)!
    this.step(created, 'task.created', by)
    return created
  }

  /** Full review history, including the evidence supplied by each task's owner. */
  reviews(projectId: string): ReviewRecord[] {
    return this.reviewSummaries(projectId).map(summary => this.reviewRecord(projectId, summary.id)!)
  }

  reviewRecord(projectId: string, reviewId: string): ReviewRecord | undefined {
    const record = this.reviewIndex(projectId).records.get(reviewId)
    if (record?.summary === undefined || record.owner === undefined) return undefined
    const evidence = this.ctx.oplog.authored(projectScope(projectId), 'review', reviewId, record.owner, 'evidence')
    return { ...record.summary, ...evidence } as ReviewRecord
  }

  /** Review metadata shared with boards, tasks and the review queue. */
  reviewSummaries(projectId: string): TaskReview[] {
    const reloaded = !this.reviewsRead.has(projectId)
    const { sorted, byTask } = this.reviewSummaryIndex(projectId)
    const hub = reloaded ? this.boards.get(projectId) : undefined
    if (hub) {
      let changed = false
      for (const row of hub.rows()) {
        if (!row.task) continue
        const reviews = byTask.get(row.id) ?? []
        if (isDeepStrictEqual(row.task.reviews, reviews)) continue
        changed = hub.patch(row.id, { ...row, task: { ...row.task, reviews } }) || changed
      }
      if (changed) {
        hub.advance()
        this.scheduleBoard(projectId)
      }
    }
    return sorted.map(review => ({ ...review }))
  }

  private reviewMissWrite(task: Task, evidence: ReviewMissEvidence): BoardRepair | undefined {
    const reviews = this.reviewSummaryIndex(task.projectId).byTask.get(task.id)
    const approvalId = task.reviewApproval?.reviewId
    // A multipart approval completes with its last verdict. Use the same record after the workflow approval is cleared.
    const review = reviews?.findLast(each => each.state === 'approved' && each.finishedAt !== undefined
      && each.finishedAt === task.reviewedAt
      && (approvalId === undefined || each.id === approvalId || each.part?.group === approvalId))
      ?? reviews?.find(each => each.id === approvalId && each.state === 'approved' && each.finishedAt !== undefined)
    if (!review) return undefined
    const previous = this.ctx.oplog.get(projectScope(task.projectId), REVIEW_MISS, review.id)
    if ('fixTaskId' in evidence ? typeof previous?.fixTaskId === 'string' : previous?.mainChecksFailed === true) return undefined
    return { entity: REVIEW_MISS, id: review.id, fields: evidence }
  }

  recordReviewMainCheckFailure(task: Task): void {
    const miss = this.reviewMissWrite(task, { mainChecksFailed: true })
    if (miss) this.ctx.oplog.write(projectScope(task.projectId), miss.entity, miss.id, miss.fields)
  }

  reviewMisses(projectId: string) {
    const { records } = this.reviewIndex(projectId)
    return this.ctx.oplog.list(projectScope(projectId), REVIEW_MISS).flatMap(({ id, fields }) => {
      const review = records.get(id)?.summary
      if (review?.state !== 'approved' || review.finishedAt === undefined) return []
      const mainChecksFailed = fields.mainChecksFailed === true
      const fixTaskId = text(fields.fixTaskId)
      if (!mainChecksFailed && fixTaskId === undefined) return []
      const { agentId, agentName, nodeId, nodeName } = review
      return [{ reviewId: id, taskId: review.taskId, mainChecksFailed, fixTaskId,
        reviewer: { agentId, agentName, nodeId, nodeName, model: concreteModel(review.observedRuntime?.model, review.runtime) } }]
    })
  }

  reviewerVerdicts(projectIds?: string[]): ReviewerVerdicts {
    const projects = projectIds ?? this.items.map(project => project.id)
    const snapshots = projects.map(id => this.reviewSummaryIndex(id).sorted)
    const cached = projectIds === undefined ? this.verdictCache : undefined
    if (cached?.snapshots.length === snapshots.length && snapshots.every((snapshot, i) => snapshot === cached.snapshots[i])) return cached.history
    const missed = new Map(projects.map(id => [id, new Set(this.reviewMisses(id).map(miss => miss.reviewId))]))
    const history = new Map<string, { invalid: number; lastValid: number; reviewer: TaskReview }>()
    const finished = snapshots.flat()
      .filter(review => review.finishedAt !== undefined)
      .sort((a, b) => a.finishedAt! - b.finishedAt! || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    for (const review of finished) {
      const invalid = invalidReviewerVerdict(review) || missed.get(review.projectId)?.has(review.id) === true
      const valid = review.state === 'approved' || review.state === 'sent back' || review.state === 'asked the person'
      if (!invalid && !valid) continue
      const id = review.nodeId + ':' + review.agentId
      const previous = history.get(id)
      history.set(id, { invalid: invalid ? (previous?.invalid ?? 0) + 1 : 0,
        lastValid: invalid ? previous?.lastValid ?? 0 : review.finishedAt!, reviewer: review })
    }
    if (projectIds === undefined) this.verdictCache = { snapshots, history }
    return history
  }

  pausedReviewers(projectIds?: string[]): NonNullable<import('../../shared/contract').HomeSummary['pausedReviewers']> {
    return [...this.reviewerVerdicts(projectIds).values()].filter(entry => entry.invalid >= 3)
      .map(({ reviewer: { nodeId, agentId, nodeName, agentName } }) => ({ nodeId, agentId, nodeName, agentName }))
  }

  taskReviews(projectId: string, taskId: string): TaskReview[] {
    return this.reviewSummaryIndex(projectId).byTask.get(taskId)?.map(review => ({ ...review })) ?? []
  }

  private reviewSummaryIndex(projectId: string): NonNullable<ReviewIndex['summaries']> {
    const index = this.reviewIndex(projectId)
    if (index.summaries !== undefined) return index.summaries
    const sorted = [...index.records.values()].flatMap(record => record.summary === undefined ? [] : [record.summary])
      .sort((a, b) => a.createdAt - b.createdAt || a.round - b.round || (a.id < b.id ? -1 : 1))
    const byTask = new Map<string, TaskReview[]>()
    for (const review of sorted) {
      const reviews = byTask.get(review.taskId)
      if (reviews === undefined) byTask.set(review.taskId, [review])
      else reviews.push(review)
    }
    return index.summaries = { sorted, byTask }
  }

  private reviewIndex(projectId: string): ReviewIndex {
    let index = this.reviewsRead.get(projectId)
    if (index === undefined) {
      const scope = projectScope(projectId)
      const rows = this.ctx.oplog.list(scope, 'review', 'taskId')
      // Load just the owner field to authenticate review records without a query per task.
      const assigned = rows.length === 0 ? [] : this.ctx.oplog.list(scope, TASK, 'ownerNode')
      const byId = new Map(assigned.map(({ id, fields }) => [id, text(fields.ownerNode)]))
      const owners = new Map(rows.flatMap(({ fields }) => typeof fields.taskId === 'string'
        ? [[fields.taskId, { current: byId.get(fields.taskId) }] as const] : []))
      const records = new Map(rows.map(({ id, fields }) => [id, this.readReview(projectId, id, fields.taskId, owners)]))
      index = { records }
      this.reviewsRead.set(projectId, index)
    }
    return index
  }

  private readReview(projectId: string, id: string, taskId: unknown, owners: Map<string, ReviewOwners>): CachedReview {
    if (typeof taskId !== 'string') return {}
    const scope = projectScope(projectId)
    let writers = owners.get(taskId)
    if (writers === undefined) {
      const task = this.ctx.oplog.get(scope, TASK, taskId, 'ownerNode')
      owners.set(taskId, writers = { current: text(task?.ownerNode) })
    }
    let owner = writers.current
    let request = owner === undefined ? {} : this.ctx.oplog.authored(scope, 'review', id, owner, 'summary')
    // A takeover vouches only for review requests it had already accepted.
    if (request.taskId !== taskId || typeof request.nodeId !== 'string') {
      if (writers.former === undefined) {
        writers.former = this.ctx.oplog.get(scope, TASK, taskId, REPAIR_REVIEW_OWNERS)?.[REPAIR_REVIEW_OWNERS] ?? null
      }
      owner = text(field(writers.former, id))
      if (owner === undefined) return { taskId }
      request = this.ctx.oplog.authored(scope, 'review', id, owner, 'summary')
    }
    if (owner === undefined) return { taskId }
    if (request.taskId !== taskId || typeof request.nodeId !== 'string') return { taskId, owner }
    const progress = request.nodeId === owner ? request : this.ctx.oplog.authored(scope, 'review', id, request.nodeId, 'summary')
    const reasons = progress.state === 'sent back' && Array.isArray(progress.reasons)
      ? progress.reasons.filter((reason): reason is string => typeof reason === 'string' && isReviewReason(reason))
      : []
    const { covers, read: _read, scopeReason: _scopeReason, ...requestFields } = request
    const summary = {
      ...requestFields,
      ...(covers === undefined ? {} : { covers: validDigest(covers) ? covers : null }),
      ...(validDigest(progress.read) ? { read: progress.read } : {}),
      ...(reasons.length > 0 ? { reasons } : {}),
      observedRuntime: readRuntimeIdentity(progress.observedRuntime), firstLineMs: typeof progress.firstLineMs === 'number' ? progress.firstLineMs : undefined,
      state: progress.state ?? 'queued', note: progress.note ?? '',
      ...(typeof progress.look === 'string' ? { look: progress.look } : {}),
      ...(isReviewDecision(progress.decision) ? { decision: progress.decision } : {}),
      ...(typeof progress.scopeReason === 'string' && progress.scopeReason.trim() !== '' ? { scopeReason: progress.scopeReason } : {}),
      startedAt: progress.startedAt, starts: progress.starts, finishedAt: progress.finishedAt, id, projectId,
    } as unknown as TaskReview
    if (typeof request.expiredAt === 'number') Object.assign(summary, { state: 'failed', note: 'Reviewer did not finish before the deadline.', finishedAt: request.expiredAt })
    return { taskId, owner, summary }
  }

  createReview(record: ReviewRecord, rules?: { text: string; spans: KnowledgeSourceSpan[] }): void {
    if (this.ctx.oplog.has(projectScope(record.projectId), 'review', record.id)) return
    const task = this.task(record.taskId, record.projectId)
    if (task === undefined || !this.owns(task)) throw new Error('Only the task owner requests review.')
    const { state: _state, note: _note, reasons: _reasons, read: _read, scopeReason: _scopeReason, startedAt: _start, starts: _starts, finishedAt: _finish, ...request } = record
    this.ctx.oplog.write(projectScope(record.projectId), 'review', record.id, { ...request, taskCode: task.code, attempt: task.attempt })
    if (rules !== undefined) this.ctx.get('knowledge')?.recordRemoteReviewOffer(task, { ...record, attempt: task.attempt }, rules)
    this.event(task, 'review.queued', { reviewerNode: record.nodeId, tree: record.tree ?? null }, record.id, record.agentId)
  }

  recordReviewParts(record: TaskReview, parts: NonNullable<ReviewRecord['parts']>): void {
    const task = this.task(record.taskId)
    if (!task || !this.owns(task) || record.part?.group !== record.id) throw new Error('Only the owner records the combined review parts.')
    if (JSON.stringify(record.parts) === JSON.stringify(parts)) return
    this.ctx.oplog.write(projectScope(record.projectId), 'review', record.id, { parts })
  }

  expireReviewPart(record: ReviewRecord): void {
    const task = this.task(record.taskId)
    if (!task || !this.owns(task) || !record.part) throw new Error('Only the owner expires a review part.')
    this.ctx.oplog.write(projectScope(record.projectId), 'review', record.id, { expiredAt: Date.now() })
  }

  /**
   * Only the reviewer's computer writes progress on a record.
   * @param by - who set this step of the review going, for the journal.
   */
  recordReview(record: TaskReview, patch: Partial<Pick<ReviewRecord, 'state' | 'note' | 'reasons' | 'look' | 'decision' | 'scopeReason' | 'startedAt' | 'finishedAt' | 'observedRuntime' | 'firstLineMs' | 'read'>>, by?: Initiator, cancellation?: { reason: string; half?: 'work' | 'text' }, metadata?: VerdictMetadata): void {
    if (record.nodeId !== this.ctx.nodes.self().id) throw new Error('Only the reviewer computer records progress.')
    const progress = this.ctx.oplog.authored(projectScope(record.projectId), 'review', record.id, record.nodeId, 'summary')
    const starts = patch.startedAt === undefined ? undefined : [
      ...(Array.isArray(progress.starts) ? progress.starts : typeof progress.startedAt === 'number' ? [progress.startedAt] : []),
      patch.startedAt,
    ]
    this.ctx.oplog.write(projectScope(record.projectId), 'review', record.id, { ...patch, ...(starts === undefined ? {} : { starts, firstLineMs: patch.firstLineMs ?? null }) })
    if (patch.state === undefined) return
    const task = this.task(record.taskId)
    const event = patch.state === 'reviewing' ? 'review.started' : patch.state === 'queued' ? 'review.resumed'
      : patch.state === 'failed' ? 'review.failed' : patch.state === 'cancelled' ? 'review.cancelled'
      : patch.state === 'not started' ? 'review.not_started' : 'review.verdict'
    const startedAt = patch.startedAt ?? (typeof progress.startedAt === 'number' ? progress.startedAt : record.startedAt)
    const subject = record.attempt === undefined ? this.reviewIndex(record.projectId).records.get(record.id)?.summary ?? record : record
    this.ctx.get('log')?.write(event === 'review.failed' ? 'warn' : 'info', event, {
      ...reviewJournal(subject, task), pr: task?.pr, by,
      data: {
        verdict: patch.state, reason: patch.note,
        ...(patch.state === 'reviewing' && { runtime: record.runtime, ...journalIdentity(patch.observedRuntime ?? { model: '' }, record.runtime, true) }),
        ...(patch.finishedAt !== undefined && progress.state === 'reviewing' && {
          runtime: record.runtime, ...journalIdentity(readRuntimeIdentity(progress.observedRuntime) ?? { model: '' }, record.runtime),
        }),
        ...(patch.finishedAt !== undefined && reviewTiming(record, startedAt, patch.firstLineMs ?? progress.firstLineMs, patch.finishedAt)),
        ...((event === 'review.verdict' || event === 'review.failed' || event === 'review.cancelled') &&
          reviewResult(cancellation?.reason ?? patch.note ?? '', task?.reviewRoundLimit ?? this.reviewRoundLimit(record.projectId), metadata)),
        ...(cancellation && {
          reviewId: record.id, taskId: record.taskId, taskCode: task?.code ?? 'unknown',
          node: record.nodeName ?? record.nodeId, reason: cancellation.reason, half: cancellation.half,
        }),
      },
    })
  }

  /**
   * Change the plan of a task: the person's, from any computer.
   * @param reference - a task id, or a code when a project is supplied.
   * @param patch - fields to change; an empty `agentId` unassigns it, or with
   *   `ownerNode` leaves the agent to that computer.
   * @param projectId - the project that owns the reference, when supplied.
   * @returns the updated task.
   */
  updateTask(reference: string, patch: Partial<Omit<TaskDraft, 'projectId'>>, by?: Initiator, projectId?: string, routerStatus?: RouterStatus, completion?: TaskCompletion): Task {
    const current = projectId === undefined ? this.task(reference) : this.resolveTask(projectId, reference)
    if (current === undefined) throw new Error('That task no longer exists.')
    const grant = borrowedSeatGrant(patch.agentId)
    if (grant !== undefined) {
      if (by?.kind !== 'person' || by.device !== undefined || patch.ownerNode !== this.ctx.nodes.self().id
        || Object.keys(patch).some(key => key !== 'agentId' && key !== 'ownerNode')) {
        throw new Error('Choose a borrowed seat in PerkOS Runtime on this computer.')
      }
      const work = this.ctx.get('work')
      if (work === undefined) throw new Error('The borrowed builder is unavailable.')
      return work.assignBorrowed(current.id, grant)
    }
    const project = this.items.find(item => item.id === current.projectId)
    if (project === undefined) throw new Error('That project no longer exists.')
    const scope = projectScope(project.id)
    const id = current.id
    const columns = this.boardColumns(project.id)
    const changesBrief = patch.name !== undefined || patch.prompt !== undefined || patch.acceptance !== undefined || patch.files !== undefined
    const changesInputs = changesBrief || patch.parents !== undefined || patch.outsideWaits !== undefined
    if (current.cloudRunIntent !== undefined && (changesInputs || patch.status !== undefined
      || patch.agentId !== undefined || patch.ownerNode !== undefined || patch.pin !== undefined)) {
      throw new Error('Resolve the Cloud execution before changing this task.')
    }
    if (columns) {
      if ((patch.status !== undefined && patch.status !== current.status)
        || patch.agentId !== undefined || patch.ownerNode !== undefined || patch.pin !== undefined) {
        throw new Error('Use the board workflow actions to move or assign this task.')
      }
      if (changesInputs && (current.status !== 'Backlog'
        || (current.planning?.state === 'accepted' && resolveBoardColumn(current, columns).kind === 'build'))) {
        throw new Error('This task already entered Build. Its inputs are locked.')
      }
    }
    const codeReferences = reference === id ? [] : [reference]
    const outsideWaits = patch.outsideWaits === undefined ? undefined : this.resolveOutsideWaits(project.id, id, patch.outsideWaits, current.outsideWaits)
    const parents = patch.parents?.map(parent => {
      // An existing dependency can outlive its task.
      if (current.parents?.includes(parent)) return parent
      const resolved = this.resolveTask(project.id, parent)
      if (resolved.id !== parent) codeReferences.push(parent)
      return resolved.id
    })
    const agentId = patch.agentId ?? current.agentId ?? ''
    const routed = !columns && this.router(project.id)?.moves === true
    const canPlace = routed && (patch.status ?? current.status) === 'Backlog' && neverStarted(current)
    const keepOwner = patch.agentId === undefined || patch.agentId === current.agentId
    const ownerNode = patch.ownerNode ?? (keepOwner && !(canPlace && patch.agentId === '') ? current.ownerNode
      : !keepOwner && agentId !== '' ? this.taskAgentComputer(current, agentId, routerStatus) : undefined)
    const place = canPlace && agentId === '' && ownerNode === undefined
    const reassigned = (patch.agentId !== undefined || patch.ownerNode !== undefined) && (agentId !== (current.agentId ?? '') || ownerNode !== current.ownerNode)
    const assignment = reassigned || place ? this.assign(project, agentId, place ? this.ctx.nodes.self().id : ownerNode, routerStatus) : current
    const waiting = current.dispatchState === 'queued' || current.dispatchState === 'after_update'
    const move: BuildMove | undefined = reassigned && current.status === 'In progress'
      && (waiting || current.dispatchState === 'working')
      && (assignment.ownerNode !== current.ownerNode || (assignment.agentId ?? undefined) !== current.agentId)
      ? {
          id: randomUUID(),
          from: { ownerNode: current.ownerNode ?? this.ctx.nodes.self().id, agentId: current.agentId ?? null },
          to: { ownerNode: assignment.ownerNode ?? null, agentId: assignment.agentId ?? null },
          state: waiting ? 'waiting' : 'running',
        }
      : undefined
    const transfer = move?.state === 'waiting' && move.to.agentId !== null && (patch.status ?? current.status) === 'In progress'
    const closing = patch.status === 'Done' && (patch.status !== current.status || completion !== undefined)
    const outcome = closing ? completion ?? (taskHasMergeTarget(current) ? { kind: 'closed-without-merge' } : null) : undefined
    const unmerged = outcome?.kind === 'closed-without-merge'
    const status = unmerged ? 'Review' : patch.status
    this.ctx.oplog.write(scope, TASK, id, {
      ...(place ? { pin: null, placement: { at: Date.now() } } : pinFields(patch.pin, reassigned, assignment, by)),
      ...(!place && current.placement !== undefined && (reassigned || patch.pin === true || (patch.status ?? current.status) !== 'Backlog')
        ? { placement: null } : {}),
      ...(patch.name === undefined ? {} : { name: cleanName(patch.name, 'task') }),
      ...(patch.prompt === undefined ? {} : { prompt: patch.prompt.trim().slice(0, 8000) }),
      ...(outcome !== undefined ? { completion: unmerged ? null : outcome }
        : current.completion !== undefined && status !== undefined && status !== 'Done' ? { completion: null } : {}),
      ...(unmerged ? this.closeWithoutMerge() : outcome ? { dispatchState: null, mergeAgain: null, reviewAttempt: null } : {}),
      ...(current.reviewNotice === CLOSED_WITHOUT_MERGE && status !== undefined && status !== 'Review' ? { reviewNotice: null } : {}),
      ...(status === undefined || status === current.status ? {} : { status, statusAt: Date.now() }),
      ...(status === 'In progress' && current.firstStartedAt === undefined ? { firstStartedAt: Date.now() } : {}),
      ...(patch.priority === undefined ? {} : { priority: patch.priority }),
      ...plan({ ...patch, parents }),
      ...(columns && changesInputs && current.planning ? { planning: null } : {}),
      ...(outsideWaits === undefined ? {} : { outsideWaits }),
      ...(reassigned || place ? assignment : {}),
      ...(reassigned ? { error: null, waitNotice: null, rebalanceNotice: null, ...(current.connectionRetry === undefined ? {} : { connectionRetry: null }) } : {}),
      ...(current.connectionRetry !== undefined && patch.status !== undefined && patch.status !== 'In progress' ? { connectionRetry: null, waitNotice: null, dispatchState: null } : {}),
      // Given to someone else, a task the last computer stopped trying starts fresh.
      ...(reassigned && (current.dispatchState === 'failed' || current.dispatchState === 'held') ? { dispatchState: null, failures: null } : {}),
      ...(current.dispatchState === 'after_update' && (ownerNode !== current.ownerNode || (patch.status !== undefined && patch.status !== current.status)) ? { dispatchState: null } : {}),
      ...(transfer && move !== undefined ? { dispatchState: 'queued', ...(move.from.ownerNode !== move.to.ownerNode ? { worktree: null } : {}) } : {}),
      ...(move === undefined ? {} : { [BUILD_MOVE]: move }),
    })
    const updated = this.task(id, project.id)!
    this.transition(current, updated, by, outcome && !unmerged ? { via: 'by-hand' } : undefined, unmerged ? 'dismissed' : undefined)
    if (changesBrief && ['name', 'prompt', 'acceptance', 'files'].some(key =>
      !isDeepStrictEqual(updated[key as keyof Task], current[key as keyof Task]))) {
      this.ctx.get('coordinator')?.retireTaskRules(project.id, id)
    }
    this.warnRepeatedCodes(updated, codeReferences, by)
    return updated
  }

  /**
   * @param id - a task id.
   * @returns the task, or undefined.
   */
  task(id: string, projectId?: string): Task | undefined {
    const fields = { projectId, taskCode: undefined as string | undefined, thresholdMs: 200 }
    return timed('task.read', () => {
      const task = this.readOneTask(id, projectId)
      fields.projectId ??= task?.projectId
      fields.taskCode = task?.code
      return task
    }, fields)
  }

  private readOneTask(id: string, projectId?: string): Task | undefined {
    if (projectId !== undefined) return this.boardForRead(projectId)?.row(id)?.task
    if (this.readOnly) {
      const found = this.ctx.oplog.find(TASK, id)
      const scopeId = found === undefined ? undefined : scopeProject(found.scope)
      return scopeId === undefined ? undefined : this.hub(scopeId).row(id)?.task
    }
    let match
    for (const hub of this.boards.values()) {
      const row = hub.row(id)
      if (row === undefined) continue
      if (match !== undefined) return undefined
      match = row
    }
    return match?.task
  }

  /**
   * @param id - a project id.
   * @returns the project, or undefined.
   */
  project(id: string): BoardProject | undefined {
    const project = this.items.find(item => item.id === id)
    return project === undefined ? undefined : this.withBoard(project)
  }

  /**
   * @param task - a task.
   * @returns whether this computer does it: it is the owner, or nobody is yet.
   */
  owns(task: Task): boolean {
    return task.ownerNode === undefined || task.ownerNode === this.ctx.nodes.self().id
  }

  taskStage(task: Task) {
    const columns = this.boardColumns(task.projectId)
    const stage = resolveBoardColumn(task, columns)
    const column = columns?.find(each => each.id === stage.columnId)
    const seat = column && 'seat' in column
      ? this.desk(task.projectId).team?.find(each => each.seat === column.seat)
      : undefined
    return { ...stage, seat }
  }

  planningRevision(task: Task): string {
    return createHash('sha256').update(JSON.stringify([
      task.name, task.prompt, task.acceptance, task.files, task.parents, task.outsideWaits,
    ])).digest('hex')
  }

  /** Write the planner evidence and apply an accepted brief in the same write. */
  recordTaskPlanning(id: string, expected: Task['planning'], result: TaskPlanning): Task {
    const task = this.task(id)
    const planning = readTaskPlanning(result)
    if (!task || !this.owns(task) || task.status !== 'Backlog'
      || resolveBoardColumn(task, this.boardColumns(task.projectId)).kind !== 'plan') {
      throw new Error('This task is unavailable for planning.')
    }
    if (!planning || planning.request !== task.prompt || planning.revision !== this.planningRevision(task)
      || !isDeepStrictEqual(task.planning, expected)
      || (planning.state === 'running'
        ? expected?.state === 'running' || expected?.state === 'split' || planning.attemptId === expected?.attemptId
        : expected?.state !== 'running' || planning.attemptId !== expected.attemptId || planning.revision !== expected.revision)) {
      throw new Error('The planning evidence is invalid or out of date.')
    }
    if (planning.state === 'accepted' || planning.state === 'split') {
      const expand = taskScope(this.project(task.projectId)?.folder)
      const briefs = planning.state === 'accepted' ? [planning.brief] : planning.slices
      for (const brief of briefs) brief.files = expand(brief.files)
    }
    this.ctx.oplog.write(projectScope(task.projectId), TASK, id, {
      planning,
      ...(planning.state === 'accepted' ? {
        prompt: planning.brief.prompt, acceptance: planning.brief.acceptance,
        files: planning.brief.files.length ? planning.brief.files : null,
      } : {}),
    })
    const updated = this.task(id)!
    if (planning.state === 'accepted' && this.planningRevision(updated) !== planning.revision) {
      this.ctx.get('coordinator')?.retireTaskRules(task.projectId, id)
    }
    return updated
  }

  /** Confirm the exact proposal the person saw and keep the original card as the final slice. */
  confirmTaskSplit(id: string, attemptId: string, revision: string, by: Initiator): Task {
    const task = this.task(id)
    const proposal = task?.planning
    if (!task || !this.owns(task) || task.status !== 'Backlog' || proposal?.state !== 'split'
      || resolveBoardColumn(task, this.boardColumns(task.projectId)).kind !== 'plan'
      || proposal.attemptId !== attemptId || proposal.revision !== revision
      || proposal.request !== task.prompt || revision !== this.planningRevision(task)
      || task.conflicts?.some(conflict => ['planning', 'name', 'prompt', 'acceptance', 'files', 'parents', 'outsideWaits'].includes(conflict.field))) {
      throw new Error('This split proposal is out of date or already confirmed.')
    }
    const originalScope = task.files && taskScope(this.project(task.projectId)?.folder)(task.files)
    if (proposal.slices.some(slice => slice.files.length === 0 || slice.files.some(file =>
      file.trim() !== file || /[\x00-\x1f\x7f]/.test(file) || (originalScope?.length && !originalScope.includes(file))))) {
      throw new Error('Every split slice needs a file scope within the original task’s scope.')
    }

    const { projectId } = task
    const scope = projectScope(projectId)
    const children = proposal.slices.slice(0, -1).map((_, index) =>
      createHash('sha256').update(JSON.stringify([projectId, id, attemptId, index])).digest('hex'))
    if (children.some(child => this.ctx.oplog.has(scope, TASK, child))) {
      throw new Error('A task for this split already exists.')
    }

    // Preserve saved waits even when a dependency's project is unavailable here.
    const waits = (card: Task) => [
      ...(card.parents ?? []).map(taskId => ({ projectId: card.projectId, taskId })),
      ...(card.outsideWaits ?? []),
    ]
    const pending = waits(task)
    const seen = new Set<string>()
    while (pending.length > 0) {
      const wait = pending.pop()!
      if (wait.projectId === projectId && (wait.taskId === id || children.includes(wait.taskId))) {
        throw new Error('Confirming this split would create a dependency cycle.')
      }
      const key = JSON.stringify([wait.projectId, wait.taskId])
      if (seen.has(key)) continue
      seen.add(key)
      const dependency = this.task(wait.taskId, wait.projectId)
      if (dependency) pending.push(...waits(dependency))
    }

    const now = Date.now()
    const cycleId = task.cycleId ?? this.currentCycleId(projectId)
    this.ctx.oplog.transaction(() => {
      proposal.slices.forEach(({ name, ...brief }, index) => {
        const child = children[index]
        this.ctx.oplog.write(scope, TASK, child ?? id, {
          name, prompt: brief.prompt, acceptance: brief.acceptance, files: brief.files,
          parents: index === 0 ? task.parents ?? null : [children[index - 1]],
          outsideWaits: index === 0 ? task.outsideWaits ?? null : null,
          planning: { state: 'accepted', attemptId, revision, request: proposal.request, brief } satisfies TaskPlanning,
          ...(child === undefined ? {} : {
            cycleId, status: 'Backlog', statusAt: now, priority: task.priority, createdAt: now + index, createdBy: initiatorText(by),
          }),
        })
      })
    })
    this.ctx.get('coordinator')?.retireTaskRules(projectId, id)
    for (const child of children) this.step(this.task(child, projectId)!, 'task.created', by)
    return this.task(id, projectId)!
  }

  reviewSeat(projectId: string) {
    const column = this.boardColumns(projectId)?.find(each => each.kind === 'review')
    return column?.kind === 'review' ? this.desk(projectId).team?.find(each => each.seat === column.seat) : undefined
  }

  hasWorkflowReview(task: Task): boolean {
    if (!currentReviewApproval(task) || task.reviewApproval?.source !== reviewSource(task)) return false
    const seat = this.reviewSeat(task.projectId)
    const review = task.reviews?.find(each => each.id === task.reviewApproval?.reviewId)
    if (!seat || review?.agentId !== seat.agentId || review.nodeId !== seat.nodeId
      || (seat.agentId === task.agentId && seat.nodeId === task.ownerNode)) return false
    if (!review.part) return true
    const parts = task.reviews?.filter(each => each.part?.group === review.id) ?? []
    return review.part.group === review.id && parts.length === review.part.total && new Set(parts.map(part => part.part!.index)).size === review.part.total
      && parts.every(part => part.agentId === seat.agentId && part.nodeId === seat.nodeId && part.source === review.source
        && part.tree === review.tree && part.state === 'approved' && part.finishedAt !== undefined && coverage(part) !== 'unproved')
  }

  /** Park a current approval from the bound reviewer for the person's decision. */
  recordTaskReviewApproval(id: string, reviewId: string, record: Pick<WorkRecord, 'reviewedBy' | 'reviewedOn' | 'reviewedAt' | 'lookAfterMerge' | 'files'> = {}): Task {
    const task = this.task(id)
    const review = task?.reviews?.find(each => each.id === reviewId)
    const reviewApproval = readTaskReviewApproval({ reviewId, source: review?.source, tree: review?.tree, at: review?.finishedAt })
    if (!task || !this.owns(task) || task.reviewAttempt !== reviewId || !this.hasWorkflowReview({ ...task, reviewApproval })) {
      throw new Error('A current approval from the assigned reviewer is needed.')
    }
    return this.writeWork(task, { ...record, reviewAttempt: null, reviewNotice: null }, undefined, undefined, { reviewApproval })
  }

  invalidateWorkflowReview(task: Task): Task {
    return this.writeWork(task, { reviewTree: null }, undefined, undefined, this.resetWorkflowReview())
  }

  private resetWorkflowReview() {
    return {
      reviewApproval: null, reviewAttempt: null, reviewRetry: null, reviewedBy: null, reviewedOn: null,
      reviewedAt: null, reviewNotice: null, lookAfterMerge: null, dispatchState: null,
      approvedHead: null, approvalBy: null, mergeApproval: null,
    }
  }

  // Older nodes already keep waits on Review. An unmerged closure must never publish Done.
  private closeWithoutMerge() {
    return { ...this.resetWorkflowReview(), mergeAgain: null, mergeTurnWait: null, reviewNotice: CLOSED_WITHOUT_MERGE }
  }

  recordWorkflowDecision(id: string, record: WorkRecord & { status: 'Backlog' | 'Done' }, by?: Initiator, merge?: { via: MergePath; at?: number }): Task {
    const task = this.task(id)
    if (!task || !this.owns(task) || task.status !== 'Review' || !this.boardColumns(task.projectId)
      || (record.status === 'Done' && !this.hasWorkflowReview(task))) {
      throw new Error('This workflow decision is no longer available.')
    }
    return this.writeWork(task, record, by, merge)
  }

  /**
   * Record what a run of the task's agent produced. Only the work service of
   * the computer that does the task calls this; any other is refused.
   * @param id - the task.
   * @param record - the new column, result, error or note.
   * @returns the updated task.
   */
  record(id: string, record: WorkRecord, by?: Initiator, merge?: { via: MergePath; at?: number }, workerRun?: TaskWorkerRun): Task {
    const current = this.task(id)
    if (current === undefined) throw new Error('That task no longer exists.')
    if (!this.owns(current)) throw new Error(`${current.ownerName ?? 'Another computer'} does this task, so only it records the work.`)
    if (this.boardColumns(current.projectId) && ((record.status !== undefined && record.status !== current.status)
      || (record.agentId !== undefined && record.agentId !== current.agentId))) {
      throw new Error('Use the board workflow actions to move or assign this task.')
    }
    return this.writeWork(current, record, by, merge, undefined, workerRun)
  }

  /** Persist build transitions, binding ownership only as a checked build enters the queue. */
  recordBuild(id: string, record: WorkRecord & { status: 'Backlog' | 'In progress' | 'Review' }, by?: Initiator, workerRun?: TaskWorkerRun): Task {
    const task = this.task(id)
    if (!task || !this.owns(task)) throw new Error('This task is unavailable on this computer.')
    if (task.cloudRunIntent !== undefined) throw new Error('This task is reserved for Kernel Cloud.')
    const stage = this.taskStage(task)
    if (stage.kind === 'legacy') return this.record(id, record, by, undefined, workerRun)
    if (record.agentId !== undefined || record.agentName !== undefined) throw new Error('Builds use the assigned builder seat.')
    if (record.status === 'Backlog' && (task.status === 'In progress' || task.status === 'Backlog')) {
      return this.writeWork(task, record, by)
    }
    const seat = stage.seat
    if (stage.kind !== 'build' || !seat || seat.nodeId !== this.ctx.nodes.self().id) {
      throw new Error('This task is unavailable to the builder seat on this computer.')
    }
    const assigned = task.agentId === seat.agentId && task.ownerNode === seat.nodeId
    if (task.status === 'In progress' || task.branch !== undefined || task.worktree !== undefined || record.status === 'Review') {
      if (!assigned) throw new Error('The build assignment no longer matches the builder seat.')
    }
    if (record.status === 'Review') {
      if (task.status !== 'In progress') throw new Error('This build is no longer in progress.')
      return this.writeWork(task, record, by, undefined, undefined, workerRun)
    }
    return this.writeWork(task, { ...record, agentId: seat.agentId, agentName: seat.agentName }, by, undefined,
      { ownerNode: seat.nodeId, ownerName: this.ctx.nodes.self().name, pin: null, placement: null })
  }

  private lostTask(projectId: string, taskId: string): void {
    this.ctx.get('log')?.write('info', 'task.stopped', { projectId, taskId, msg: 'This computer lost the task.' })
    this.ctx.emit('task/ownership-lost', projectId, taskId)
  }

  private checkTaskWrite(task: Task) {
    const owner = readTaskOwnership(this.ctx.oplog.get(projectScope(task.projectId), TASK, task.id, TASK_OWNERSHIP)?.[TASK_OWNERSHIP])
    if (staleTaskWrite(owner?.counter, task.ownerCounter)) {
      this.lostTask(task.projectId, task.id)
      throw new Error('This computer lost the task.')
    }
    return owner
  }

  taskLease(task: Task): unknown {
    return this.boardForRead(task.projectId)?.row(task.id)?.fields[TASK_LEASE]
  }

  /** Record a heartbeat under the ownership that scheduled it. */
  renewTaskLease(expected: Task): Task | undefined {
    const { id, projectId } = expected
    this.checkTaskWrite(expected)
    const self = this.ctx.nodes.self().id
    const current = this.task(id, projectId)
    if (current?.status !== 'In progress' || current.ownerNode !== self) return
    // Including ownerNode establishes a claim for tasks assigned before counters existed.
    const counter = this.ctx.oplog.taskLeaseCounter(projectScope(projectId), id)
    this.ctx.oplog.write(projectScope(projectId), TASK, id, { ownerNode: self, [TASK_LEASE]: taskLease(self, counter, Date.now()) })
    return this.task(id, projectId)
  }

  reviewRepairLeaseExpired(task: Task, now: number): boolean {
    return task.status === 'Review' && this.ctx.oplog.reviewRepairLeaseExpired(projectScope(task.projectId), task.id, now)
  }

  /** Transfer the claim, the verified checkout and the review reset together. */
  claimReviewRepair(expected: Task, record: WorkRecord): boolean {
    const { projectId, id } = expected
    const project = this.project(projectId)
    const current = this.task(id, projectId)
    const self = this.ctx.nodes.self()
    if (!project || project.selfRepair === false || project.review !== 'reviewer' || this.isLocalOnly(projectId)
      || current?.status !== 'Review' || current.ownerNode === undefined || this.owns(current)
      || !project.routingOrder.includes(self.id) || this.ctx.nodes.reachable().has(current.ownerNode)
      || !isDeepStrictEqual(current, expected) || !this.reviewRepairLeaseExpired(current, Date.now())) return false
    const owner = this.checkTaskWrite(current)
    const records = this.reviewIndex(projectId).records
    const history = Object.fromEntries(this.taskReviews(projectId, id).map(review => [review.id, records.get(review.id)?.owner]))
    const claimed = this.writeWork(current, record, undefined, undefined, {
      ownerNode: self.id, ownerName: self.name, [TASK_LEASE]: taskLease(self.id, nextOwnerCounter(owner?.counter), Date.now()),
      [REPAIR_REVIEW_OWNERS]: history,
    })
    return claimed.ownerNode === self.id
  }

  private writeWork(current: Task, record: WorkRecord, by?: Initiator, merge?: { via: MergePath; at?: number },
    assignment?: Record<string, unknown>, workerRun?: TaskWorkerRun): Task {
    const { id } = current
    const scope = projectScope(current.projectId)
    this.checkTaskWrite(current)
    const fields: Record<string, unknown> = { ...assignment }
    const unmerged = record.completion?.kind === 'closed-without-merge'
    const status = unmerged ? 'Review' : record.status
    if (record.projectOnlyKnowledge !== undefined) fields.projectOnlyKnowledge = record.projectOnlyKnowledge
    if (record.cloudRunIntent !== undefined) fields.cloudRunIntent = record.cloudRunIntent
    if (record.completion !== undefined) fields.completion = unmerged ? null : record.completion
    else if (current.completion !== undefined && status !== undefined && status !== 'Done') fields.completion = null
    if (status !== undefined && status !== current.status) {
      if (status === 'In progress' && current.firstStartedAt === undefined) fields.firstStartedAt = Date.now()
      if (current.placement !== undefined && status !== 'Backlog') fields.placement = null
      if (current.connectionRetry !== undefined && status !== 'In progress') {
        fields.connectionRetry = null
        fields.waitNotice = null
      }
      fields.status = status
      fields.statusAt = Date.now()
      if (status === 'Done' && record.reviewClosed) fields.reviewClosedAt = fields.statusAt
      if (status !== 'Review' && current.mergeAgain !== undefined && record.mergeAgain === undefined) fields.mergeAgain = null
    }
    if (record.parents !== undefined) fields.parents = [...new Set(record.parents)].slice(0, 50)
    if (record.files !== undefined) fields.files = readTaskFiles(record.files)
    if (record.scopeRetried !== undefined) fields.scopeRetried = record.scopeRetried
    if (record.mergeChecks !== undefined) fields.mergeChecks = record.mergeChecks
    else if (current.mergeChecks && ((record.pr !== undefined && record.pr !== current.pr)
      || (current.status === 'Done' && record.status !== undefined && record.status !== 'Done'))) fields.mergeChecks = null
    if (record.changeSummary !== undefined) fields['changeSummary'] = record.changeSummary?.slice(0, 600) ?? null
    if (record.mergeTurnWait !== undefined) fields.mergeTurnWait = record.mergeTurnWait
    else if (current.mergeTurnWait && (
      (record.reviewNotice !== undefined && !isMergeTurnWaiting(record.reviewNotice ?? undefined))
      || (record.status !== undefined && record.status !== 'Review')
      || (record.dispatchState !== undefined && record.dispatchState !== 'awaiting_merge')
    )) fields.mergeTurnWait = null
    for (const key of ['result', 'error', 'feedback', 'pushRepo', 'branch', 'worktree', 'pr', 'diffStart', 'diffBase', 'approvedHead', 'mergeCheckOutput', 'mergeCheckReuse', 'approvalBy', 'startedBy'] as const) {
      const value = record[key]
      if (value !== undefined) fields[key] = value === null ? null : fit(value)
    }
    if (status === 'Review' && current.status !== 'Review' && current.worktree === undefined && record.result?.trim()
      && this.project(current.projectId)?.desk?.id === SUPPORT_TRIAGE_DESK_ID) {
      const history = current.supportDeliveries ?? []
      const summary = record.result.trim().slice(0, SUPPORT_DELIVERY_LIMIT)
      fields.result = summary
      fields.supportDeliveries = [...history, { revision: (history.at(-1)?.revision ?? 0) + 1, summary }].slice(-SUPPORT_DELIVERY_HISTORY)
    }
    for (const key of ['commandAttempt', 'blockedProof', 'commandBlockId', 'editRetries', 'connectionRetry', 'attempt', 'mergeApproval', 'editedAt', 'editedFiles', 'conflictFiles', 'conflictCardRepair', 'sendBackNotes', 'notes', 'feedbackBy', 'observedRuntime', 'linkedInference', 'dispatchState', 'proof', 'failures', 'agentId', 'agentName', 'healthCause', 'folderDeliveries', 'folderCriterionEvidence', 'reviewCriterionEvidence', 'reviewComments', 'checksWithout', 'mergeAgain', 'ownerMergeSubmission', 'mergeTurnOverruns', 'mergeGroup', 'reviewRounds', 'catchUps', 'reviewRoundLimit', 'reviewRoundLimitNote', 'uncountedReviews', 'reviewRetry', 'catchUp', 'repair', 'changeSize', 'sizeRepair', 'splitFrom', 'splitInto', 'waitNotice', 'reviewNotice', 'reviewAttempt', 'reviewedBy', 'reviewedOn', 'reviewedAt', 'lookAfterMerge', 'reviewTree', 'reviewDiffCut', 'reviewDiffSize'] as const) {
      if (record[key] !== undefined) fields[key] = record[key]
    }
    if (record.reviewRounds === null) {
      fields.reviewRoundsResetAfter = current.reviews?.at(-1)?.id ?? null
      fields.reviewRoundLimit = null
      fields.reviewRoundLimitNote = null
      const repair = record.repair ?? current.repair
      if (repair?.prefer !== undefined) fields.repair = { ...repair, prefer: undefined }
    }
    if (current.reviewApproval && ['reviewedAt', 'result', 'proof', 'blockedProof', 'worktree', 'reviewTree', 'splitFrom', 'editedAt', 'diffStart', 'diffBase', 'branch', 'pushRepo', 'status']
      .some(key => key in fields && !isDeepStrictEqual(fields[key] ?? undefined, current[key as keyof Task]))) {
      if (record.status === 'Done' || record.status === 'Backlog') fields.reviewApproval = null
      else Object.assign(fields, this.resetWorkflowReview())
    }
    if (unmerged) Object.assign(fields, this.closeWithoutMerge())
    else if (current.reviewNotice === CLOSED_WITHOUT_MERGE && status !== undefined && status !== 'Review' && record.reviewNotice === undefined) fields.reviewNotice = null
    const save = () => this.ctx.oplog.write(scope, TASK, id, fields)
    const folder = workerRun === undefined ? undefined : this.taskWorkerFolder(current)
    if (workerRun !== undefined && folder !== undefined && status === 'Review' && current.status === 'In progress'
      && record.result !== undefined && record.result !== null && by?.kind === 'agent'
      && workerRun.projectId === current.projectId && workerRun.taskId === id && workerRun.ownerNode === this.ctx.nodes.self().id
      && workerRun.ownerCounter === (current.ownerCounter ?? 0) && workerRun.runId === current.attempt?.runId
      && current.agentId === by.agentId) {
      const summary = record.result
      this.ctx.db.withFullSync(() => this.ctx.oplog.transaction(() => {
        save()
        recordHandIn(this.ctx.db.database, workerRun, by.agentId, folder, summary)
      }))
    } else save()
    const updated = this.task(id)!
    if (assignment?.ownerNode === undefined || updated.ownerNode === assignment.ownerNode) {
      this.transition(current, updated, by, merge, unmerged ? 'dismissed' : record.journalDecision)
    }
    return updated
  }

  /** Keep the closure note with the status change, then retire any pending merge card. */
  finishReplacedReview(task: Task, reason: string, by: Initiator, completion: TaskCompletion, replacement = false): void {
    const note = { id: randomUUID(), text: reason, author: initiatorText(by), at: Date.now(), state: 'recorded' as const }
    this.record(task.id, {
      status: 'Done', completion, reviewClosed: true, notes: [...(task.notes ?? []), note], dispatchState: null, waitNotice: null,
      ...(replacement && completion.kind === 'pull-request' ? { pr: completion.pr, approvedHead: null, approvalBy: null } : {}),
      reviewNotice: null, reviewAttempt: null, reviewRetry: null, checksWithout: null, mergeApproval: null,
      mergeCheckOutput: null, mergeCheckReuse: null, catchUps: null, catchUp: null, error: null,
    }, by, completion.kind === 'closed-without-merge' ? undefined : { via: 'by-hand' })
    const request = task.mergeRequest
    if (request !== undefined && request.state !== 'merged' && request.state !== 'dismissed') {
      this.ctx.oplog.write(projectScope(task.projectId), 'merge-request', task.id, {
        state: 'dismissed', reason: '', blockedAt: null, mergeCheckOutput: null, mergeCheckReuse: '',
      })
    }
    this.ctx.get('log')?.write('info', 'task.note', { ...mergeJournal(task), by, data: { noteId: note.id, text: reason } })
  }

  /**
   * The person's decision on a task, from any computer: a column, or clearing their note once the work is approved.
   * @param id - the task.
   * @param decision - the new column, note, or approval.
   * @returns the updated task.
   */
  decide(id: string, decision: { status?: TaskStatus; feedback?: null; approval?: boolean; stop?: boolean }, by?: Initiator,
    folderApproval?: { caller: string; revision: string }): Task {
    const current = this.task(id)
    if (current === undefined) throw new Error('That task no longer exists.')
    if (current.cloudRunIntent !== undefined) throw new Error('This task is reserved for Kernel Cloud.')
    if (this.boardColumns(current.projectId) && (decision.approval || (decision.status !== undefined && decision.status !== current.status))) {
      throw new Error('Use the board workflow actions to move or approve this task.')
    }
    const reviewAgain = !decision.approval && current.status === 'Review'
      && (decision.status === undefined || decision.status === current.status)
      && current.dispatchState !== 'awaiting_merge'
    const scope = projectScope(current.projectId)
    const save = () => this.ctx.oplog.write(scope, TASK, id, {
      reviewAttempt: null, reviewNotice: decision.approval ? PERSON_APPROVED : decision.stop ? PERSON_STOPPED : reviewAgain ? null : 'Person decided.',
      ...(reviewAgain ? { reviewRetry: null } : {}),
      ...(decision.status === undefined || decision.status === current.status ? {} : { status: decision.status, statusAt: Date.now() }),
      ...(decision.status !== undefined && decision.status !== 'In progress' && current.connectionRetry !== undefined
        ? { connectionRetry: null, waitNotice: null, dispatchState: null } : {}),
      ...(decision.feedback === undefined ? {} : { feedback: null }),
    })
    if (folderApproval === undefined) save()
    else {
      this.ctx.oplog.transaction(() => {
        save()
        const outcome = this.folderApprovalOutcome(scope, id)
        if (outcome === undefined) throw new Error('The owner could not record the folder approval.')
        this.ctx.db.database.prepare(`
          INSERT INTO folder_delivery_approvals (project_id, task_id, caller, revision_hash, outcome_hash)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT (project_id, task_id) DO UPDATE SET
            caller = excluded.caller, revision_hash = excluded.revision_hash, outcome_hash = excluded.outcome_hash
        `).run(current.projectId, id, folderApproval.caller, createHash('sha256').update(folderApproval.revision).digest('hex'), outcome)
      })
      this.recordApproval(current, by)
    }
    // An empty decision just cancels the review attempt before sendBack records the decision.
    if (decision.status !== undefined || decision.feedback !== undefined || decision.approval || decision.stop) {
      this.transition(current, this.task(id)!, by, undefined, decision.stop ? 'stopped' : decision.approval ? 'approved' : undefined)
    }
    return this.task(id) as Task
  }

  private folderApprovalOutcome(scope: string, taskId: string): string | undefined {
    const fields = this.ctx.oplog.get(scope, TASK, taskId)
    if (fields?.status !== 'Done' || fields.deleted === true || fields.reviewNotice !== PERSON_APPROVED) return
    const ordered = Object.entries(fields).sort(([left], [right]) => left.localeCompare(right))
    return createHash('sha256').update(JSON.stringify(ordered)).digest('hex')
  }

  /** Read the approving caller's receipt only on the owner that committed this exact result. */
  recoverFolderApproval(task: Task, caller: string, revision: string): Task | undefined {
    const delivery = task.folderDeliveries?.at(-1)
    if (task.status !== 'Done' || !this.owns(task) || !this.project(task.projectId)
      || delivery?.copiedOn === undefined || delivery.runId !== task.attempt?.runId) return
    const row = this.ctx.db.database.prepare(`
      SELECT outcome_hash FROM folder_delivery_approvals WHERE project_id = ? AND task_id = ?
        AND caller = ? AND revision_hash = ?
    `).get(task.projectId, task.id, caller, createHash('sha256').update(revision).digest('hex'))
    if (row !== undefined && row.outcome_hash === this.folderApprovalOutcome(projectScope(task.projectId), task.id)) return task
  }

  /** Restore the assignment named by a pin in one shared-log write. */
  returnToPin(id: string, to: { ownerNode: string; ownerName: string | null; agentId?: string; agentName?: string | null }): void {
    const current = this.task(id)
    if (current === undefined || !this.owns(current) || current.pin?.nodeId !== to.ownerNode || this.boardColumns(current.projectId)) return
    this.ctx.oplog.write(projectScope(current.projectId), TASK, id, to)
  }

  /**
   * Give a task to an agent on a computer, as the lead decided: the leader's
   * hand, from the agents every computer announced. The task starts fresh
   * there, so that computer's scheduler takes it.
   * @param id - the task.
   * @param to - the computer and the agent.
   * @returns the task.
   */
  reassign(id: string, to: { ownerNode: string; ownerName: string; agentId?: string; agentName?: string; rebalanceNotice?: string; route?: Task['route']; pin?: null; placement?: null | { receipt: string }; commandRetry?: true; recoverStarted?: true }): Task {
    const current = this.task(id)
    if (current === undefined) throw new Error('That task no longer exists.')
    if (current.cloudRunIntent !== undefined) throw new Error('Resolve the Cloud execution before moving this task.')
    if (this.boardColumns(current.projectId)) throw new Error('Use the board workflow actions to assign this task.')
    const { commandRetry, recoverStarted, ...assignment } = to
    this.ctx.oplog.write(projectScope(current.projectId), TASK, id, {
      ...assignment, agentId: to.agentId ?? null, agentName: to.agentName ?? null, waitNotice: null,
      dispatchState: commandRetry ? 'command_retry' : null, failures: null, error: null,
      ...(commandRetry ? { commandBlockId: null } : {}),
      ...(recoverStarted ? {
        [TASK_LEASE]: null, pin: null, placement: null, worktree: null, diffStart: null, diffBase: null,
        attempt: null, connectionRetry: null, pr: null, approvedHead: null, reviewApproval: null,
      } : {}),
      // Publish Backlog after the assignment and checkout fields even if sync splits this write.
      ...(current.status === 'Backlog' ? {} : { statusAt: Date.now(), status: 'Backlog' }),
    })
    return this.task(id) as Task
  }

  /**
   * Settle a field of a task changed on two computers at once.
   * @param id - the task.
   * @param conflictId - which of its conflicts.
   * @param choice - `kept` for the value shown, `other` for the one it was chosen over.
   * @returns the task.
   */
  resolve(id: string, conflictId: string, choice: 'kept' | 'other', atWindow = false): Task {
    const current = this.task(id)
    if (current === undefined) throw new Error('That task no longer exists.')
    const conflict = current.conflicts?.find(each => each.id === conflictId)
    if (conflict === undefined) throw new Error('That change was already settled.')
    if (this.boardColumns(current.projectId)) throw new Error('Active board workflows require a local project.')
    const scope = projectScope(current.projectId)
    this.ctx.oplog.transaction(() => {
      timed('task.write', () => this.ctx.oplog.resolve(scope, conflictId, choice, atWindow ? 'window' : undefined), { projectId: current.projectId, taskCode: current.code, thresholdMs: 100 })
      if (conflict.field === 'status' && conflict[choice] !== current.status) {
        this.ctx.oplog.write(scope, TASK, id, { statusAt: Date.now() })
      }
    })
    return this.task(id) as Task
  }

  /** Delete a task once no dependent still refers to it. */
  removeTask(id: string, freeWaiters = false, mayFree: (waiter: Task) => boolean = () => true): void {
    const task = this.task(id)
    if (task === undefined) return
    if (task.cloudRunIntent !== undefined) throw new Error('This task holds a Cloud execution receipt.')
    if (hasPendingMergeSubmission(task)) throw new Error(MERGE_RESULT_UNCONFIRMED)
    const writes: PassWrite[] = []
    let retained = false
    for (const [projectId, { tasks }] of this.boardSnapshot()) {
      for (const waiter of tasks) {
        if (waiter.id === id && projectId === task.projectId) continue
        const parents = projectId === task.projectId ? waiter.parents?.filter(parent => parent !== id) : undefined
        const outsideWaits = waiter.outsideWaits?.filter(wait => wait.projectId !== task.projectId || wait.taskId !== id)
        const fields = {
          ...(parents !== undefined && parents.length !== waiter.parents?.length ? { parents } : {}),
          ...(outsideWaits?.length !== waiter.outsideWaits?.length ? { outsideWaits } : {}),
        }
        if (Object.keys(fields).length === 0) continue
        if (!freeWaiters || !mayFree(waiter) || waiter.cloudRunIntent !== undefined) retained = true
        else writes.push({ scope: projectScope(projectId), entity: TASK, id: waiter.id, fields })
      }
    }
    const scope = projectScope(task.projectId)
    if (!retained) writes.push({ scope, entity: TASK, id, fields: { deleted: true } })
    else if (!taskSatisfiesWait(task) || (taskHasMergeTarget(task) && task.completion === undefined)) {
      // Older computers release waits on missing parents. Keep the shared predecessor in Review.
      writes.push({ scope, entity: TASK, id, fields: {
        ...this.closeWithoutMerge(), status: 'Review', completion: null,
        ...(task.status === 'Review' ? {} : { statusAt: Date.now() }),
      } })
    }
    this.writePass(writes)
  }

  /**
   * Who takes a task: an agent here, of the project's business or one who
   * works for every business, or an agent of a linked computer, which checks
   * it when the task starts there.
   */
  private assign(project: Project, agentId: string, ownerNode: string | undefined, routerStatus?: RouterStatus): Assignee {
    if (agentId !== '') return this.assignee(project, agentId, ownerNode, routerStatus)
    // A computer without an agent: that computer picks one when the task starts.
    return ownerNode === undefined ? NOBODY : { agentId: null, agentName: null, ...this.computer(ownerNode) }
  }

  private computer(ownerNode: string): { ownerNode: string; ownerName: string } {
    const self = this.ctx.nodes.self()
    if (ownerNode === self.id) return { ownerNode: self.id, ownerName: self.name }
    const node = this.ctx.nodes.list().find(each => each.id === ownerNode)
    if (node === undefined) throw new Error('That computer is not linked to this one.')
    return { ownerNode, ownerName: node.name }
  }

  /** Resolve a different agent when the update leaves its computer unspecified. */
  taskAgentComputer(task: Task, agentId: string, status?: RouterStatus): string {
    const self = this.ctx.nodes.self().id
    const owner = task.ownerNode ?? self
    if (owner !== self && this.ctx.nodes.list().some(node => node.id === owner)
      && (this.reportedBuilder(owner, agentId, status) !== undefined
        || this.ctx.nodes.knownBots(owner)?.some(agent => agent.id === agentId)
        || this.ctx.get('roster')?.list().some(node => node.nodeId === owner && node.agents.some(agent => agent.id === agentId)))) {
      return owner
    }
    if (this.ctx.bots.get(agentId) === undefined) {
      throw new Error("That agent is not on this computer or on the task's computer. Name its computer.")
    }
    if (owner !== self && !canMoveBeforeBuild(task)) {
      throw new Error('This task has already started and cannot be moved to another computer.')
    }
    return self
  }

  private reportedBuilder(ownerNode: string, agentId: string, status?: RouterStatus) {
    return hasFreshRouterStatus(status, ownerNode, Date.now()) ? status.builders?.find(builder => builder.id === agentId) : undefined
  }

  private assignee(project: Project, agentId: string, ownerNode: string | undefined, routerStatus?: RouterStatus): Assignee {
    const self = this.ctx.nodes.self()
    if (ownerNode === undefined || ownerNode === self.id) {
      const agent = this.ctx.bots.get(agentId)
      if (agent === undefined) throw new Error('That agent no longer exists.')
      if (agent.orgId !== undefined && agent.orgId !== project.orgId) throw new Error(`${agent.name} works for another business.`)
      const blocked = buildAccessNotice(agent, project.id)
      if (blocked !== undefined) throw new Error(blocked)
      const notice = this.localAssigneeAccessNotice(project, agent.runtime)
      if (notice !== undefined) throw new Error(`${notice} ${RUNTIME_ACCESS_ACTION}`)
      return { agentId, agentName: agent.name, ownerNode: self.id, ownerName: self.name }
    }
    const node = this.ctx.nodes.list().find(each => each.id === ownerNode)
    if (node === undefined) throw new Error('That computer is not linked to this one.')
    const notice = this.remoteAssigneeAccessNotice(project, agentId, ownerNode, routerStatus)
    if (notice !== undefined) throw new Error(notice)
    const agentName = this.reportedBuilder(ownerNode, agentId, routerStatus)?.name ?? this.ctx.nodes.names(ownerNode, agentId).agent
    return { agentId, agentName, ownerNode, ownerName: node.name }
  }

  private remoteAssigneeAccessNotice(project: Project, agentId: string, ownerNode: string, status?: RouterStatus): string | undefined {
    const builder = this.reportedBuilder(ownerNode, agentId, status)
    if (builder !== undefined) {
      const blocked = reportedBuildAccessNotice(status, project.id, builder)
      if (blocked !== undefined) return blocked
    }
    if (builder !== undefined && status?.projects[project.id]?.builders.includes(agentId)) {
      const notice = runtimeAccessNotice(this.runtimeLabel(builder.runtime), runtimeAccess(builder.runtime, builder.accessLevels), project.access ?? 'ask')
      return notice === undefined ? undefined : `${notice} ${RUNTIME_ACCESS_ACTION}`
    }
    const peer = this.ctx.get('roster')?.list().find(each => each.nodeId === ownerNode)
    const announced = peer?.agents.find(each => each.id === agentId)
    const known = this.ctx.nodes.knownBots(ownerNode)?.find(each => each.id === agentId)
    const blocked = buildAccessNotice(announced ?? known, project.id)
    if (blocked !== undefined) return blocked
    const runtime = announced?.runtime ?? known?.runtime
    if (runtime === undefined) return undefined
    const levels = runtimeAccess(runtime, announced?.accessLevels)
    const label = this.runtimeLabel(runtime)
    const notice = runtimeAccessNotice(label, levels, project.access ?? 'ask')
      ?? (peer === undefined ? undefined : runtimeAccessNotice(label, levels, peer.fullAccessProjects?.includes(project.id) ? 'full' : 'ask', peer.name))
    return notice === undefined ? undefined : `${notice} ${RUNTIME_ACCESS_ACTION}`
  }

  localAssigneeAccessNotice(project: Project, runtime: string): string | undefined {
    return runtimeAccessNotice(this.runtimeLabel(runtime), localRuntimeAccess(this.ctx, runtime), project.access ?? 'ask')
  }

  private runtimeLabel(runtime: string): string {
    return this.ctx.get('runtimes')?.known().find(each => each.id === runtime)?.label
      ?? runtime.charAt(0).toUpperCase() + runtime.slice(1)
  }

  private event(task: Task, event: JournalEvent, data?: unknown, reviewId?: string, agentId = task.agentId, by?: Initiator): void {
    this.ctx.get('log')?.write(event.endsWith('failed') || event.endsWith('blocked') ? 'warn' : 'info', event, { projectId: task.projectId, taskId: task.id, taskCode: task.code, agentId, reviewId, pr: task.pr, data, by })
  }

  /** Approval without a pull request is a decision separate from closing. */
  recordApproval(task: Task, by?: Initiator): void {
    if (this.owns(task)) this.taskJournal.approved(task)
    this.step(task, 'task.approved', by)
  }

  /** Record GitHub's merge once, even for work already closed by hand. */
  recordPullRequestMerged(task: Task, pr: { url: string; mergedAt?: string | null; mergedBy?: string | null }): void {
    const scope = projectScope(task.projectId)
    if (this.ctx.oplog.get(scope, TASK, task.id)?.['prMergeRecorded'] === true) return
    this.ctx.oplog.write(scope, TASK, task.id, { prMergeRecorded: true })
    const log = this.ctx.get('log')
    const fields = { ...mergeJournal(task), pr: pr.url }
    log?.write('info', 'task.pr_merged', { ...fields, data: { pr: pr.url, mergedAt: pr.mergedAt ?? null, mergedBy: pr.mergedBy ?? null } })
    if (!(task.mergeRequest?.pr === pr.url && task.mergeRequest.state === 'merged' && (task.mergeRequest.mergedBy || task.mergeRequest.mergeAttemptRecorded)) && !/^(Merged by |Already merged$)/.test(task.reviewNotice ?? '')) {
      const mergedAt = Date.parse(pr.mergedAt ?? '')
      log?.write('info', 'merge.merged', { ...fields, by: { kind: 'sparky' }, data: mergeSummary(task, 'github', 0, null, Number.isFinite(mergedAt) ? mergedAt : Date.now()) })
    }
  }

  /** A step of the task itself, with who set it going when the caller says. */
  private step(task: Task, event: JournalEvent, by?: Initiator): void {
    this.event(task, event, undefined, undefined, task.agentId, by)
  }

  /** @param by - who made the change, when the caller says; the journal keeps it with the step. */
  recordWorkDuration(taskId: string, durationMs: number): void {
    this.taskJournal.worked(taskId, durationMs)
  }

  private scheduleJournal(projectId: string, changed: Iterable<string>, inPass = true): void {
    const pass = inPass ? this.passChanges.getStore() : undefined
    const pending = pass && !pass.finished ? pass.journal : this.journalPending
    let tasks = pending.get(projectId)
    if (!tasks) {
      pending.set(projectId, tasks = new Set())
      if (pending === this.journalPending) queueMicrotask(() => {
        const ids = this.journalPending.get(projectId)
        if (!ids) return
        this.journalPending.delete(projectId)
        const hub = this.boards.get(projectId)
        if (!hub || !this.ctx.get('log')) return
        this.recordPersonWait(projectId, undefined, hub.tasks())
        for (const id of ids) {
          const task = hub.row(id)?.task
          if (task?.status === 'Done') this.taskJournal.done(task)
        }
      })
    }
    for (const id of changed) tasks.add(id)
  }

  recordPersonWait(projectId: string, change?: Parameters<TaskJournal['people']>[3], tasks?: Task[]): void {
    if (!this.ctx.get('log')) return
    const pass = this.passChanges.getStore()
    if (pass && !pass.finished && !tasks && !change?.decision && !change?.by) {
      this.scheduleJournal(projectId, [])
      return
    }
    const project = this.project(projectId)
    if (project) this.taskJournal.people(project, tasks ?? this.board(projectId), this.ctx.get('coordinator')?.messages?.(projectId), change)
  }

  private transition(before: Task, after: Task, by?: Initiator, merge?: { via: MergePath; at?: number }, explicitDecision?: Decision): void {
    const sentBack = explicitDecision !== 'stopped' && before.status === 'Review' && after.status === 'Backlog'
    const approved = explicitDecision !== 'sent-back' && !sentBack
      && after.status !== 'Done' && before.dispatchState !== 'awaiting_merge' && after.dispatchState === 'awaiting_merge'
    if (approved) {
      if (after.approvalBy === 'reviewer') by ??= { kind: 'reviewer' }
      this.recordApproval(after, by)
    }
    const decision = explicitDecision ?? (sentBack ? 'sent-back' : approved ? 'approved'
      : before.status !== 'Done' && after.status === 'Done' ? (after.reviewClosed || after.completion?.kind === 'closed-without-merge' ? 'dismissed' : 'done') : undefined)
    this.recordPersonWait(after.projectId, { taskId: after.id, decision, by })
    if (before.status !== after.status) {
      const event = after.status === 'Review' ? 'task.finished' : after.status === 'Done' ? 'task.done' : sentBack ? 'task.sent_back' : undefined
      if (event === 'task.sent_back') this.event(after, event, { note: after.feedback?.slice(0, 300) ?? null }, undefined, after.agentId, by)
      else if (event === 'task.done') this.taskJournal.done(after, by, merge)
      else if (event && after.observedRuntime) this.event(after, event, journalIdentity(after.observedRuntime), undefined, after.agentId, by)
      else if (event) this.step(after, event, by)
    }
  }

  private saveProjects(projects = this.items): void {
    timed('board.write', () => {
      writeJson(this.projectsFile, projects)
      this.items = projects
    }, { thresholdMs: 100 })
    outsideTaskStep(() => this.ctx.emit('projects/changed', this.list()))
  }
}
