import { readReviewArtifact, readSavedReviewDiffMetadata, REVIEW_EVIDENCE_HISTORY, REVIEW_EVIDENCE_LIMIT, type ReviewCriterionEvidence } from '../../shared/review-criterion-evidence'
import { readReviewComments } from '../../shared/review-comments'
import { readReviewFeedbackAnchor } from '../../shared/review-feedback'
import { readTaskAttempt } from './attempt-journal'
import { readProofMedia, readProofShot, validProofImage } from '../../shared/proof'
import { MERGE_TURN_OVERRUN_LIMIT } from '../../shared/review-exits'
import { isCheckMinutes } from '../../shared/review'
import { readRuntimeIdentity } from '../../shared/model'
import { readMergeGroup } from '../../shared/merge-group-line'
import { CLOSED_WITHOUT_MERGE } from '../../shared/tasks'
import { field } from './json'
/**
 * The project board as shared data. Each task is an entity `task` in its
 * project's scope of the change log, so every computer that works on the
 * project shows the same board, and a task written on one reaches the others.
 *
 * One hand per part of a task, so two computers rarely write the same field:
 * - the plan (name, what to do, priority, parents, acceptance, and which
 *   computer and agent do it) is the person's, or the leader's for them;
 * - the run (progress, result, error, checks, branch, pull request) is only
 *   the owner computer's, the one whose agent does the task;
 * - the decision (approve, send back, move it) is the person's, from any computer.
 */
import type { ConflictView } from './oplog'
import { MAX_VALUE, readTaskOwnership, TASK_OWNERSHIP } from './oplog'
import type { BlockedProof, DispatchState, Task, TaskConflict, TaskPriority, TaskProof, TaskRepair, TaskStatus } from '../../shared/contract'
import type { TaskPlanBrief, TaskPlanning, TaskReviewApproval } from '../../shared/contract'
import { FOLDER_CRITERION_EVIDENCE_LIMIT, FOLDER_CRITERION_LABEL_LIMIT, FOLDER_DELIVERY_BYTES, FOLDER_DELIVERY_FILES, FOLDER_DELIVERY_HISTORY, isDeliveryPath, type FolderCriterionEvidence, type FolderDelivery, type FolderDeliveryEvidence } from '../../shared/folder-delivery'
import { SUPPORT_DELIVERY_HISTORY, SUPPORT_DELIVERY_LIMIT, type SupportDelivery } from '../../shared/support'

export function readMergeTurnOverruns(value: unknown): Task['mergeTurnOverruns'] {
  if (!value || typeof value !== 'object') return undefined
  const { nodeId, head, base, count, checkMinutes } = value as Record<string, unknown>
  if (typeof nodeId !== 'string' || typeof head !== 'string' || typeof count !== 'number'
    || !Number.isSafeInteger(count) || count < 1 || count > MERGE_TURN_OVERRUN_LIMIT
    || !isCheckMinutes(checkMinutes)) return undefined
  return { nodeId, head, count, checkMinutes, ...(typeof base === 'string' ? { base } : {}) }
}

export const TASK = 'task'
export const DELETED_PARENT_WAIT = 'deleted-parent-wait:'
export const ROUTINE = 'routine'
export const BUILD_MOVE = 'buildMove'

interface BuildAssignment { ownerNode: string | null; agentId: string | null }
export interface BuildMove {
  id: string
  from: BuildAssignment
  to: BuildAssignment
  state: 'waiting' | 'running'
}

export function readBuildMove(value: unknown): BuildMove | undefined {
  const move = value as Partial<BuildMove> | null | undefined
  const assignment = (each: BuildAssignment | undefined): boolean => !!each
    && (each.ownerNode === null || typeof each.ownerNode === 'string')
    && (each.agentId === null || typeof each.agentId === 'string')
  if (typeof move?.id === 'string' && (move.state === 'waiting' || move.state === 'running')
      && assignment(move.from) && assignment(move.to)) return move as BuildMove
  return undefined
}
/** A project's board settings, shared like its tasks: one entity per project, named by its id. */
export const PROJECT = 'project'

export const TASK_STATUSES: readonly TaskStatus[] = ['Backlog', 'In progress', 'Review', 'Done']
export const TASK_PRIORITIES: readonly TaskPriority[] = ['High', 'Medium', 'Low']
const DISPATCH: readonly DispatchState[] = ['prerequisite_wait', 'command_retry', 'after_update', 'queued', 'working', 'awaiting_merge', 'held', 'failed']
const PROOF: readonly TaskProof['status'][] = ['passed', 'failed', 'skipped']

/** @returns the scope of a project's shared data. */
export const projectScope = (projectId: string): string => `project:${projectId}`

/** @returns the project of a scope, or undefined for one that is not a project's. */
export const scopeProject = (scope: string): string | undefined => (scope.startsWith('project:') ? scope.slice('project:'.length) : undefined)

const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)

/** The longest text one field keeps. */
const LONGEST = 40_000

/**
 * Cut a text so it fits in one change.
 * @param value - the text.
 * @param longest - the most characters it keeps.
 * @returns the text, cut where needed.
 */
export function fit(value: string, longest = LONGEST): string {
  let cut = value.slice(0, longest)
  // Quotes and line breaks grow as JSON: cut again until it fits.
  while (JSON.stringify(cut).length > MAX_VALUE) cut = cut.slice(0, Math.floor(cut.length * 0.9))
  return cut
}

function readCapture(taskId: string, value: unknown): TaskProof['capture'] {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  const { attemptId, runNumber, browserPhase } = raw
  const computer = text(raw.computer)
  const taskCode = text(raw.taskCode)
  const runId = boundedText(raw.runId, 100)
  if (raw.taskId !== taskId || typeof runNumber !== 'number' || !Number.isSafeInteger(runNumber) || runNumber < 1
    || attemptId !== `${taskId}:${runNumber}` || computer === undefined) return undefined
  const capture = { taskId, ...(taskCode === undefined ? {} : { taskCode }), attemptId, runNumber, computer }
  if (browserPhase !== undefined) {
    if (runId !== undefined && raw.shot === undefined && (browserPhase === 'before' || browserPhase === 'after')) {
      return { ...capture, runId, browserPhase }
    }
    return undefined
  }
  const shot = readProofShot(raw.shot)
  if (shot !== undefined) return { ...capture, ...(runId === undefined ? {} : { runId }), shot }
}

function readProof(taskId: string, value: unknown): TaskProof[] | undefined {
  if (!Array.isArray(value)) return undefined
  const proof = value.flatMap((item): TaskProof[] => {
    if (typeof item !== 'object' || item === null) return []
    const raw = item as Record<string, unknown>
    const label = text(raw['label'])
    const at = raw['at']
    if (label === undefined || typeof at !== 'number' || !PROOF.includes(raw['status'] as TaskProof['status'])) return []
    const execution = readReviewArtifact({ kind: 'check', receipt: raw.executionReceipt })
    const command = text(raw['command'])
    const note = text(raw['note'])
    const computer = text(raw.computer)?.slice(0, 120)
    const reusedFrom = raw['status'] === 'passed' && typeof raw['reusedFrom'] === 'number' && Number.isFinite(raw['reusedFrom']) ? raw['reusedFrom'] : undefined
    const failedFiles: Pick<TaskProof, 'ownFailedFiles' | 'untouchedFailedFiles'> = {}
    for (const key of ['ownFailedFiles', 'untouchedFailedFiles'] as const) {
      if (Array.isArray(raw[key]) && raw[key].every(file => typeof file === 'string')) failedFiles[key] = raw[key]
    }
    const tree = typeof raw['tree'] === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(raw['tree']) ? raw['tree'] : undefined
    const media = raw.status === 'passed' ? readProofMedia(raw.media) : undefined
    const capture = readCapture(taskId, raw.capture)
    const captureToolFailure = capture?.shot && raw.status === 'skipped' ? text(raw.captureToolFailure)?.slice(0, 300) : undefined
    return [{ ...failedFiles, ...(execution?.kind === 'check' ? { executionReceipt: execution.receipt } : {}), ...(computer === undefined ? {} : { computer }), ...(reusedFrom === undefined ? {} : { reusedFrom }), ...(captureToolFailure ? { captureToolFailure } : {}), ...(raw['status'] === 'skipped' && raw['timedOut'] === true ? { timedOut: true } : {}), ...(tree === undefined ? {} : { tree }), status: raw['status'] as TaskProof['status'], label, at, ...(validProofImage(raw['image']) ? { image: { id: raw['image'].id, name: raw['image'].name, width: raw['image'].width, height: raw['image'].height } } : {}), ...(media === undefined ? {} : { media }), ...(capture === undefined ? {} : { capture }), ...(command === undefined ? {} : { command }), ...(note === undefined ? {} : { note }) }]
  })
  return proof.length === 0 ? undefined : proof
}

/**
 * A task as its fields in the change log hold it.
 * @param projectId - the project whose scope it is in.
 * @param id - the task.
 * @param fields - its fields.
 * @param changedAt - when it last changed, as an ISO time.
 * @param conflicts - its open conflicts.
 * @returns the task, or undefined when it was deleted or never got a name.
 */
export function readTaskFiles(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const files = new Set<string>()
  for (const path of value) {
    if (typeof path !== 'string' || path.length > 300 || path.trim() === '') continue
    files.add(path)
  }
  return [...files]
}

function readOutsideWaits(value: unknown): NonNullable<Task['outsideWaits']> {
  const waits: NonNullable<Task['outsideWaits']> = []
  if (!Array.isArray(value)) return waits
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const raw = entry as Record<string, unknown>
    const projectId = text(raw.projectId)
    const taskId = text(raw.taskId)
    const label = text(raw.label)
    const status = raw.status as TaskStatus | 'unknown'
    if (!projectId || !taskId || !label || (status !== 'unknown' && !TASK_STATUSES.includes(status))) continue
    const blockedBy = raw.blockedBy
    waits.push({ projectId, taskId, label, status, ...(blockedBy === 'closed-without-merge' || blockedBy === 'deleted' ? { blockedBy } : {}) })
    if (waits.length === 20) break
  }
  return waits
}

function boundedText(value: unknown, limit: number): string | undefined {
  return typeof value === 'string' && value.length <= limit && value.trim() !== '' ? value : undefined
}

function readSupportDeliveries(value: unknown): SupportDelivery[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > SUPPORT_DELIVERY_HISTORY) return undefined
  const deliveries: SupportDelivery[] = []
  for (const item of value) {
    const revision = field(item, 'revision')
    const summary = boundedText(field(item, 'summary'), SUPPORT_DELIVERY_LIMIT)
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= (deliveries.at(-1)?.revision ?? 0) || summary === undefined) return undefined
    deliveries.push({ revision, summary })
  }
  return deliveries
}

function readFolderCriterionEvidence(value: unknown, files: FolderDelivery['files']): FolderCriterionEvidence[] {
  if (!Array.isArray(value) || value.length > FOLDER_CRITERION_EVIDENCE_LIMIT) return []
  const evidence: FolderCriterionEvidence[] = []
  const lines = new Set<number>()
  for (const item of value) {
    const line = field(item, 'line')
    const criterion = boundedText(field(item, 'criterion'), FOLDER_CRITERION_LABEL_LIMIT)
    const criterionHash = field(item, 'criterionHash')
    const path = field(item, 'path')
    const sha256 = field(item, 'sha256')
    if (typeof line !== 'number' || !Number.isSafeInteger(line) || line <= 0 || lines.has(line) || criterion === undefined
      || typeof criterionHash !== 'string' || !/^[a-f0-9]{64}$/.test(criterionHash) || !isDeliveryPath(path)
      || typeof sha256 !== 'string' || !files.some(file => file.stored && file.path === path && file.sha256 === sha256)) continue
    lines.add(line)
    evidence.push({ line, criterion, criterionHash, path, sha256 })
  }
  return evidence
}

function readReviewCriterionEvidence(value: unknown): ReviewCriterionEvidence[] {
  if (!Array.isArray(value) || value.length > REVIEW_EVIDENCE_HISTORY) return []
  return value.flatMap(item => {
    const runId = boundedText(field(item, 'runId'), 100)
    const revision = boundedText(field(item, 'revision'), 4096)
    const attempt = field(item, 'attempt')
    const entries = field(item, 'links')
    if (runId === undefined || revision === undefined || typeof attempt !== 'number' || !Number.isSafeInteger(attempt)
      || attempt < 1 || !Array.isArray(entries) || entries.length > REVIEW_EVIDENCE_LIMIT) return []
    const links = entries.flatMap(entry => {
      const line = field(entry, 'line')
      const criterion = boundedText(field(entry, 'criterion'), FOLDER_CRITERION_LABEL_LIMIT)
      const label = boundedText(field(entry, 'label'), 260)
      const criterionHash = field(entry, 'criterionHash')
      const artifact = readReviewArtifact(field(entry, 'artifact'))
      const captureComputer = artifact?.kind === 'capture' ? boundedText(field(entry, 'captureComputer'), 128) : undefined
      const checkComputer = artifact?.kind === 'check' ? boundedText(field(entry, 'checkComputer'), 128) : undefined
      const savedDiff = artifact?.kind === 'diff' ? readSavedReviewDiffMetadata(field(entry, 'savedDiff')) : undefined
      return typeof line === 'number' && Number.isSafeInteger(line) && line > 0 && criterion && label && artifact
        && typeof criterionHash === 'string' && /^[a-f0-9]{64}$/.test(criterionHash)
        ? [{ line, criterion, criterionHash, label, artifact, ...(captureComputer === undefined ? {} : { captureComputer }),
          ...(checkComputer === undefined ? {} : { checkComputer }) , ...(savedDiff === undefined ? {} : { savedDiff }) }] : []
    })
    return links.length === 0 ? [] : [{ runId, revision, attempt, links }]
  })
}

function readFolderDeliveries(value: unknown): FolderDelivery[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > FOLDER_DELIVERY_HISTORY) return undefined
  const deliveries: FolderDelivery[] = []
  const runs = new Set<string>()
  for (const item of value) {
    const runId = boundedText(field(item, 'runId'), 100)
    const attempt = field(item, 'attempt')
    const copiedOn = boundedText(field(item, 'copiedOn'), 128)
    const omitted = field(item, 'omitted')
    const entries = field(item, 'files')
    if (runId === undefined || runs.has(runId) || typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 1
      || typeof omitted !== 'number' || !Number.isSafeInteger(omitted) || omitted < 0
      || !Array.isArray(entries) || entries.length > FOLDER_DELIVERY_FILES || entries.length + omitted < 1) return undefined
    const files: FolderDelivery['files'] = []
    const paths = new Set<string>()
    for (const entry of entries) {
      const path = field(entry, 'path')
      const size = field(entry, 'size')
      const sha256 = field(entry, 'sha256')
      if (!isDeliveryPath(path) || paths.has(path) || typeof size !== 'number' || !Number.isSafeInteger(size)
        || size < 0 || size > FOLDER_DELIVERY_BYTES || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) return undefined
      paths.add(path)
      files.push({ path, size, sha256, ...(copiedOn !== undefined && field(entry, 'stored') === true ? { stored: true } : {}) })
    }
    runs.add(runId)
    deliveries.push({ runId, attempt, files, omitted, ...(copiedOn === undefined ? {} : { copiedOn }) })
  }
  return deliveries
}

function readPlanBrief(value: unknown): TaskPlanBrief | undefined {
  const prompt = boundedText(field(value, 'prompt'), 8000)
  const acceptance = boundedText(field(value, 'acceptance'), 4000)
  const rawFiles = field(value, 'files')
  const files = readTaskFiles(rawFiles)
  if (!prompt || !acceptance || !Array.isArray(rawFiles) || files?.length !== rawFiles.length
    || files.some(path => /^(?:\/|[a-z]:)|[\\\u0000]/i.test(path) || path.split('/').some(part => part === '..' || part === '' || part === '.'))) return undefined
  return { prompt, acceptance, files }
}

export function readTaskPlanning(value: unknown): TaskPlanning | undefined {
  const attemptId = boundedText(field(value, 'attemptId'), 200)
  const revision = boundedText(field(value, 'revision'), 200)
  const request = field(value, 'request')
  if (!attemptId || !revision || typeof request !== 'string' || request.length > 8000) return undefined
  const input = { attemptId, revision, request }
  const state = field(value, 'state')
  if (state === 'running') return { ...input, state }
  if (state === 'accepted') {
    const brief = readPlanBrief(field(value, 'brief'))
    return brief && { ...input, state, brief }
  }
  if (state === 'clarification' || state === 'failed') {
    const notice = boundedText(field(value, 'notice'), 4000)
    return notice === undefined ? undefined : { ...input, state, notice }
  }
  if (state === 'split') {
    const proposed = field(value, 'slices')
    if (!Array.isArray(proposed) || proposed.length < 2 || proposed.length > 3) return undefined
    const slices = []
    for (const slice of proposed) {
      const name = boundedText(field(slice, 'name'), 120)
      const brief = readPlanBrief(slice)
      if (!name || !brief) return undefined
      slices.push({ ...brief, name })
    }
    return { ...input, state, slices }
  }
}

export function readTaskReviewApproval(value: unknown): TaskReviewApproval | undefined {
  const reviewId = boundedText(field(value, 'reviewId'), 200)
  const source = boundedText(field(value, 'source'), 200)
  const tree = field(value, 'tree')
  const at = field(value, 'at')
  if (!reviewId || !source || (tree !== undefined && !boundedText(tree, 200))
    || typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) return undefined
  return { reviewId, source, ...(typeof tree === 'string' ? { tree } : {}), at }
}

export function readTask(projectId: string, id: string, fields: Record<string, unknown>, changedAt?: string, conflicts: readonly ConflictView[] = []): Task | undefined {
  const name = text(fields['name'])
  if (name === undefined || fields['deleted'] === true) return undefined
  const createdAt = typeof fields['createdAt'] === 'number' ? fields['createdAt'] : 0
  const updatedAt = changedAt === undefined ? createdAt : Date.parse(changedAt)
  const status = fields['status']
  const priority = fields['priority']
  const parents = Array.isArray(fields['parents']) ? fields['parents'].filter((item): item is string => typeof item === 'string') : []
  const outsideWaits = readOutsideWaits(fields.outsideWaits)
  const splitInto = Array.isArray(fields['splitInto']) ? fields['splitInto'].filter((item): item is string => typeof item === 'string') : []
  const proof = readProof(id, fields['proof'])
  const optional: Partial<Task> = {}
  const deletedParents = parents.flatMap(id => {
    const saved = fields[DELETED_PARENT_WAIT + id]
    const name = text(field(saved, 'name'))
    const code = text(field(saved, 'code'))
    return name ? [{ id, name, ...(code ? { code } : {}) }] : []
  })
  if (deletedParents.length > 0) optional.deletedParents = deletedParents
  if (fields.projectOnlyKnowledge === true) optional.projectOnlyKnowledge = true
  if (fields.linkedInference === true) optional.linkedInference = true
  const planning = readTaskPlanning(fields.planning)
  if (planning !== undefined) optional.planning = planning
  const reviewApproval = readTaskReviewApproval(fields.reviewApproval)
  if (reviewApproval !== undefined) optional.reviewApproval = reviewApproval
  const files = readTaskFiles(fields['files'])
  if (files?.length) optional.files = files
  const mergeChecks = fields.mergeChecks as Task['mergeChecks'] | null
  if (mergeChecks && typeof mergeChecks.pr === 'string' && Number.isSafeInteger(mergeChecks.passed) && mergeChecks.passed > 0) {
    optional.mergeChecks = { pr: mergeChecks.pr, passed: mergeChecks.passed }
  }
  if (status === 'Done' && typeof fields.reviewClosedAt === 'number' && fields.reviewClosedAt === fields.statusAt) optional.reviewClosed = true
  if (status === 'Review' && fields.reviewNotice === CLOSED_WITHOUT_MERGE) optional.completion = { kind: 'closed-without-merge' }
  if (status === 'Done') {
    const kind = field(fields.completion, 'kind')
    const pr = text(field(fields.completion, 'pr'))
    const branch = text(field(fields.completion, 'branch'))
    const head = text(field(fields.completion, 'head'))
    if (kind === 'closed-without-merge') optional.completion = { kind }
    if (kind === 'pull-request' && pr) optional.completion = { kind, pr }
    if (kind === 'branch-in-main' && branch && head && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head)) {
      optional.completion = { kind, branch, head }
    }
  }
  const attempt = readTaskAttempt(id, fields.attempt)
  if (attempt !== undefined) optional.attempt = attempt
  const deliveries = readSupportDeliveries(fields.supportDeliveries)
  if (deliveries !== undefined) optional.supportDeliveries = deliveries
  const folderDeliveries = readFolderDeliveries(fields.folderDeliveries)
  if (folderDeliveries !== undefined) {
    optional.folderDeliveries = folderDeliveries
    const recorded = Array.isArray(fields.folderCriterionEvidence) ? fields.folderCriterionEvidence.slice(0, FOLDER_DELIVERY_HISTORY) : []
    const evidence: FolderDeliveryEvidence[] = []
    for (const delivery of folderDeliveries) {
      const entry = recorded.find(item => field(item, 'runId') === delivery.runId)
      const links = readFolderCriterionEvidence(field(entry, 'links'), delivery.files)
      if (links.length) evidence.push({ runId: delivery.runId, links })
    }
    if (evidence.length) optional.folderCriterionEvidence = evidence
  }
  const reviewEvidence = readReviewCriterionEvidence(fields.reviewCriterionEvidence)
  if (reviewEvidence.length) optional.reviewCriterionEvidence = reviewEvidence
  const reviewComments = readReviewComments(fields.reviewComments)
  if (reviewComments.length) optional.reviewComments = reviewComments
  const approval = fields.mergeApproval as Task['mergeApproval'] | undefined
  if (typeof approval?.at === 'number' && Number.isFinite(approval.at)) {
    optional.mergeApproval = { at: approval.at, attempt: readTaskAttempt(id, approval.attempt) }
  }
  const submission = fields.ownerMergeSubmission as Task['ownerMergeSubmission'] | undefined
  if (submission && /^[a-f0-9]{64}$/.test(submission.receiptId) && /^[a-f0-9]{64}$/.test(submission.approval)
    && [submission.head, submission.base].every(value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value))
    && Number.isSafeInteger(submission.at)
    && [submission.pr, submission.repository, submission.branch, submission.baseRef].every(value => typeof value === 'string' && value.length > 0)) {
    optional.ownerMergeSubmission = submission
  }
  const pin = fields['pin']
  if (typeof pin === 'object' && pin !== null && 'nodeId' in pin && typeof pin.nodeId === 'string' && pin.nodeId !== '') {
    optional.pin = { nodeId: pin.nodeId, ...('agentId' in pin && typeof pin.agentId === 'string' && pin.agentId !== '' ? { agentId: pin.agentId } : {}) }
  }
  for (const key of ['cycleId', 'code', 'agentId', 'agentName', 'ownerNode', 'ownerName', 'acceptance', 'result', 'error', 'feedback', 'pushRepo', 'branch', 'worktree', 'pr', 'diffStart', 'diffBase', 'approvedHead', 'mergeCheckOutput', 'mergeCheckReuse', 'approvalBy', 'createdBy', 'startedBy', 'rebalanceNotice', 'waitNotice', 'reviewRoundsResetAfter', 'reviewRoundLimitNote', 'reviewNotice', 'conflictCardRepair', 'reviewAttempt', 'reviewedBy', 'reviewedOn', 'reviewTree', 'reviewDiffSize'] as const) {
    const value = text(fields[key])
    if (value !== undefined) optional[key] = value
  }
  const ownership = readTaskOwnership(fields[TASK_OWNERSHIP])
  if (ownership) optional.ownerCounter = ownership.counter
  const placement = fields['placement'] as Task['placement'] | null
  if (placement && Number.isFinite(placement.at)) optional.placement = { at: placement.at }
  const route = fields['route'] as Task['route'] | null
  if (route && Number.isInteger(route.moves) && route.moves >= 0 && Number.isFinite(route.at) && Array.isArray(route.last)) {
    optional.route = {
      moves: route.moves, at: route.at, last: route.last.filter(move => move && Number.isFinite(move.at)
        && [move.from, move.fromName, move.to, move.toName, move.rule, move.text].every(value => typeof value === 'string')
        && (move.agentName === undefined || typeof move.agentName === 'string')).slice(-3).map(move => {
        // The receipt digest can be shown on the card. Its lease and seat evidence stay in the log.
        const { reclaim: _reclaim, ...visible } = move as typeof move & { reclaim?: unknown }
        return visible
      }),
      ...(typeof route.runtime === 'string' ? { runtime: route.runtime } : {}),
    }
  }
  const changeSummary = text(fields['changeSummary'])
  if (changeSummary !== undefined) optional.changeSummary = changeSummary.slice(0, 600)
  if (Array.isArray(fields['notes'])) {
    optional.notes = fields['notes'].filter((note): note is import('../../shared/contract').TaskNote =>
      typeof note === 'object' && note !== null &&
      typeof note.id === 'string' && typeof note.text === 'string' &&
      typeof note.author === 'string' && typeof note.at === 'number' &&
      ['queued', 'delivered', 'recorded'].includes(note.state)).map(note => {
      if (note.reviewAnchor === undefined) return note
      const { reviewAnchor: rawAnchor, ...rest } = note
      const reviewAnchor = note.kind === 'send-back' ? readReviewFeedbackAnchor(rawAnchor) : undefined
      return reviewAnchor === undefined ? rest : { ...rest, reviewAnchor }
    })
  }
  if (typeof fields['healthCause'] === 'string') optional.healthCause = fields['healthCause']
  // Each blocked task is written independently so linked merge computers can add evidence concurrently.
  if (optional.healthCause?.startsWith('merge-check-outside-test:')) {
    const notes = new Map(optional.notes?.map(note => [note.id, note]))
    for (const [id, value] of Object.entries(fields)) {
      if (!id.startsWith('merge-check-blocked:') || notes.has(id) || !value || typeof value !== 'object'
        || !('code' in value) || typeof value.code !== 'string' || !('at' in value) || typeof value.at !== 'number') continue
      notes.set(id, { id, text: 'Blocked task: ' + value.code, author: 'Sparky', at: value.at, state: 'queued' })
    }
    if (notes.size > 0) optional.notes = [...notes.values()].sort((a, b) => a.at - b.at)
  }
  if (Array.isArray(fields['conflictFiles'])) optional.conflictFiles = fields['conflictFiles'].filter((path): path is string => typeof path === 'string')
  if (Array.isArray(fields['editedFiles'])) optional.editedFiles = fields['editedFiles'].filter((path): path is string => typeof path === 'string')
  if (Array.isArray(fields['sendBackNotes'])) optional.sendBackNotes = fields['sendBackNotes'].filter((note): note is string => typeof note === 'string')
  if (fields['feedbackBy'] === 'person' || fields['feedbackBy'] === 'reviewer' || fields['feedbackBy'] === 'sparky') optional.feedbackBy = fields['feedbackBy']
  if (typeof fields.commandBlockId === 'string') optional.commandBlockId = fields.commandBlockId
  const connection = fields.connectionRetry
  if (typeof fields.editRetries === 'number' && Number.isInteger(fields.editRetries) && fields.editRetries > 0) optional.editRetries = fields.editRetries
  if (connection && typeof connection === 'object' && 'drops' in connection && 'at' in connection
    && typeof connection.drops === 'number' && Number.isInteger(connection.drops) && connection.drops >= 0
    && (connection.at === null || (typeof connection.at === 'number' && Number.isFinite(connection.at)))) {
    optional.connectionRetry = { drops: connection.drops, at: connection.at }
  }
  const commandAttempt = fields['commandAttempt']
  if (typeof commandAttempt === 'object' && commandAttempt !== null && 'id' in commandAttempt && 'denied' in commandAttempt
    && 'ran' in commandAttempt && typeof commandAttempt.id === 'string' && typeof commandAttempt.denied === 'boolean' && typeof commandAttempt.ran === 'boolean') {
    optional.commandAttempt = { id: commandAttempt.id, denied: commandAttempt.denied, ran: commandAttempt.ran }
  }
  if (Array.isArray(fields.blockedProof)) {
    const blocked = fields.blockedProof.filter((issue): issue is BlockedProof =>
      issue && typeof issue.command === 'string' && typeof issue.reason === 'string' &&
      (issue.path === 'app' || issue.path === 'person'))
    if (blocked.length) optional.blockedProof = blocked
  }
  const identity = readRuntimeIdentity(fields['observedRuntime'])
  if (identity !== undefined) optional.observedRuntime = identity
  if (Array.isArray(fields['uncountedReviews'])) optional.uncountedReviews = fields['uncountedReviews'].filter((id): id is string => typeof id === 'string').slice(-20)
  const retry = fields['reviewRetry']
  if (retry !== null && typeof retry === 'object' && typeof (retry as Record<string, unknown>).source === 'string' && typeof (retry as Record<string, unknown>).attempts === 'number' && typeof (retry as Record<string, unknown>).version === 'string' && typeof (retry as Record<string, unknown>).reviewer === 'string') optional.reviewRetry = retry as Task['reviewRetry']
  const catchUp = fields['catchUp'] as Record<string, unknown> | null | undefined
  if (catchUp !== null && typeof catchUp === 'object' && ['from', 'tree', 'main', 'reviewer'].every(key => typeof catchUp[key] === 'string') && typeof catchUp.reviewedAt === 'number'
    && Array.isArray(catchUp.files) && catchUp.files.every(file => typeof file === 'string')) optional.catchUp = catchUp as unknown as Task['catchUp']
  const repair = fields['repair']
  if (isRepair(repair)) optional.repair = repair
  const checksWithout = fields['checksWithout'] as Record<string, unknown> | null | undefined
  if (checksWithout && typeof checksWithout.key === 'string' && typeof checksWithout.base === 'string'
    && typeof checksWithout.firstError === 'string' && typeof checksWithout.at === 'number'
    && Array.isArray(checksWithout.checks) && checksWithout.checks.every(check => typeof check === 'string')) {
    optional.checksWithout = {
      key: checksWithout.key, base: checksWithout.base, checks: checksWithout.checks, firstError: checksWithout.firstError, at: checksWithout.at,
      ...(typeof checksWithout.since === 'number' && Number.isFinite(checksWithout.since) ? { since: checksWithout.since } : {}),
    }
  }
  const turn = fields['mergeTurn'] as Partial<NonNullable<Task['mergeTurn']>> | null | undefined
  if (turn && typeof turn.startedAt === 'number' && Number.isFinite(turn.startedAt)
    && typeof turn.expiresAt === 'number' && Number.isFinite(turn.expiresAt) && turn.expiresAt > turn.startedAt
    && typeof turn.computer === 'string') {
    optional.mergeTurn = { startedAt: turn.startedAt, expiresAt: turn.expiresAt, computer: turn.computer }
  }
  const turnWait = fields['mergeTurnWait'] as Partial<NonNullable<Task['mergeTurnWait']>> | null | undefined
  if (turnWait && typeof turnWait.since === 'number' && Number.isFinite(turnWait.since)) {
    optional.mergeTurnWait = {
      since: turnWait.since,
      ...(typeof turnWait.holder === 'string' ? { holder: turnWait.holder } : {}),
      ...(typeof turnWait.holderSince === 'number' && Number.isFinite(turnWait.holderSince) ? { holderSince: turnWait.holderSince } : {}),
    }
  }
  const overruns = readMergeTurnOverruns(fields['mergeTurnOverruns'])
  if (overruns) optional.mergeTurnOverruns = overruns
  const mergeGroup = readMergeGroup(fields['mergeGroup'])
  if (mergeGroup) optional.mergeGroup = mergeGroup
  const again = fields['mergeAgain'] as Record<string, unknown> | null | undefined
  if (again && typeof again.tries === 'number' && typeof again.at === 'number') optional.mergeAgain = { tries: again.tries, at: again.at }
  for (const key of ['reviewRounds', 'catchUps', 'reviewRoundLimit', 'reviewedAt', 'editedAt', 'firstStartedAt'] as const) {
    if (typeof fields[key] === 'number') optional[key] = fields[key]
  }
  if (typeof fields['reviewDiffCut'] === 'boolean') optional.reviewDiffCut = fields['reviewDiffCut']
  const look = fields['lookAfterMerge'] as Record<string, unknown> | null | undefined
  if (look !== null && typeof look === 'object' && typeof look.note === 'string' && typeof look.reviewer === 'string' && typeof look.at === 'number') optional.lookAfterMerge = { note: look.note, reviewer: look.reviewer, at: look.at }
  const size = fields['changeSize'] as Record<string, unknown> | undefined
  if (size && typeof size.chars === 'number' && typeof size.lines === 'number' && typeof size.files === 'number') {
    optional.changeSize = { chars: size.chars, lines: size.lines, files: size.files }
  }
  if (fields['scopeRetried'] === true) optional.scopeRetried = true
  const sizeRepair = fields['sizeRepair']
  if (sizeRepair === 'retried' || sizeRepair === 'split' || sizeRepair === 'handed' || sizeRepair === 'sized') optional.sizeRepair = sizeRepair
  const splitFrom = fields['splitFrom']
  if (splitFrom !== null && typeof splitFrom === 'object' && typeof (splitFrom as Record<string, unknown>).name === 'string' && typeof (splitFrom as Record<string, unknown>).prompt === 'string') {
    const original = splitFrom as Record<string, unknown>
    optional.splitFrom = { name: original['name'] as string, prompt: original['prompt'] as string,
      ...(typeof original['acceptance'] === 'string' ? { acceptance: original['acceptance'] } : {}) }
  }
  const mine: TaskConflict[] = conflicts.filter(each => each.entity === TASK && each.entityId === id).map(each => ({ id: each.id, field: each.field, kept: each.kept.value, other: each.other.value }))
  return {
    id,
    projectId,
    name,
    prompt: text(fields['prompt']) ?? '',
    status: TASK_STATUSES.includes(status as TaskStatus) ? (status as TaskStatus) : 'Backlog',
    priority: TASK_PRIORITIES.includes(priority as TaskPriority) ? (priority as TaskPriority) : 'Medium',
    ...optional,
    ...(parents.length === 0 ? {} : { parents }),
    ...(outsideWaits.length === 0 ? {} : { outsideWaits }),
    ...(splitInto.length === 0 ? {} : { splitInto }),
    ...(proof === undefined ? {} : { proof }),
    ...(typeof fields.cloudRunIntent === 'string' && /^[a-f0-9]{64}$/.test(fields.cloudRunIntent) ? { cloudRunIntent: fields.cloudRunIntent } : {}),
    ...(DISPATCH.includes(fields['dispatchState'] as DispatchState) ? { dispatchState: fields['dispatchState'] as DispatchState } : {}),
    ...(typeof fields['failures'] === 'number' && fields['failures'] > 0 ? { failures: fields['failures'] } : {}),
    ...(mine.length === 0 ? {} : { conflicts: mine }),
    ...(typeof fields.statusAt === 'number' ? { statusAt: fields.statusAt } : {}),
    createdAt,
    updatedAt: Number.isFinite(updatedAt) ? Math.max(updatedAt, createdAt) : createdAt,
  }
}

/** A task as `tasks.json` kept it, before boards were shared. */
export interface SavedTask {
  id: string
  projectId: string
  fields: Record<string, unknown>
}

/**
 * Read the tasks of `tasks.json`, the file boards were kept in before they
 * were shared, as the fields to write for each.
 * @param value - the file's contents.
 * @param owner - this computer, which ran every task it had.
 * @param agentName - an agent's name by id, when the agent still exists.
 * @returns the tasks that can be read.
 */
export function readSavedTasks(value: unknown, owner: { id: string; name: string }, agentName: (agentId: string) => string | undefined): SavedTask[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): SavedTask[] => {
    if (typeof item !== 'object' || item === null) return []
    const raw = item as Record<string, unknown>
    const id = text(raw['id'])
    const projectId = text(raw['projectId'])
    const name = text(raw['name'])
    if (id === undefined || projectId === undefined || name === undefined || typeof raw['createdAt'] !== 'number') return []
    const agentId = text(raw['agentId'])
    const agent = agentId === undefined ? undefined : agentName(agentId)
    const fields: Record<string, unknown> = {
      name: name.slice(0, 120),
      prompt: typeof raw['prompt'] === 'string' ? raw['prompt'].slice(0, 8000) : '',
      status: TASK_STATUSES.includes(raw['status'] as TaskStatus) ? raw['status'] : 'Backlog',
      priority: TASK_PRIORITIES.includes(raw['priority'] as TaskPriority) ? raw['priority'] : 'Medium',
      createdAt: raw['createdAt'],
    }
    if (agentId !== undefined) Object.assign(fields, { agentId, ownerNode: owner.id, ownerName: owner.name, ...(agent === undefined ? {} : { agentName: agent }) })
    for (const key of ['result', 'error', 'feedback', 'pushRepo', 'branch', 'worktree'] as const) {
      const each = text(raw[key])
      if (each !== undefined) fields[key] = fit(each)
    }
    return [{ id, projectId, fields }]
  })
}

/** A task's repair record as another computer wrote it; anything malformed is left out. */
function isRepair(value: unknown): value is TaskRepair {
  if (value === null || typeof value !== 'object') return false
  const each = value as Record<string, unknown>
  return typeof each['version'] === 'string' && typeof each['count'] === 'number' && typeof each['note'] === 'string'
    && Array.isArray(each['done']) && each['done'].every(item => typeof item === 'string')
    && Array.isArray(each['times']) && each['times'].every(item => typeof item === 'number')
    && (each['secretFiles'] === undefined || (Array.isArray(each['secretFiles']) && each['secretFiles'].every(item => typeof item === 'string')))
    && (each['prefer'] === undefined || typeof each['prefer'] === 'string')
    && (each['avoid'] === undefined || typeof each['avoid'] === 'string')
}
