import { BUILD_STOP_CHANGED, BUILD_STOP_RECEIPT_UNAVAILABLE, buildStopRevision, DISMISS_BUILD_STOP, EXACT_BUILD_STOP_RECEIPT, PENDING_BUILD_STOP, readBuildStopRevision, RECOVER_BUILD_STOP, REQUEST_BUILD_STOP, STOP_EXACT_BUILD, type BuildStopLookup, type BuildStopReceipt } from '../shared/build-stop'
import { buildStopCard, checkedPendingBuildStop, dismissPendingBuildStop, readPendingBuildStop, savePendingBuildStop } from './core/pending-build-stop'
import { DISCARD_TASK_NOTE, EXACT_TASK_NOTE, PENDING_TASK_NOTE, SEND_TASK_NOTE_DRAFT, taskNoteRevision, type PendingTaskNote, type TaskNoteReceipt } from '../shared/task-note'
import { forgetReviewAgain, readPendingReviewAgain, requirePendingReviewAgain, REVIEW_AGAIN_PENDING, reviewAgainScope, saveReviewAgain } from './core/pending-review-again'
import { discardTaskNote, keepTaskNote, pendingTaskNote, taskNoteSlot } from './core/pending-task-note'
import { COMMENT_ON_REVIEW, REVIEW_COMMENT_CHARS, REVIEW_COMMENT_LIMIT, reviewCommentRevision, type ReviewComment } from '../shared/review-comments'
import { criterionEvidenceRevision, folderEvidenceFor, readReviewFeedbackAnchor, reviewFeedbackAnchorMatches, reviewFeedbackText, SEND_BACK_REVIEW_ANCHOR, type ReviewFeedbackAnchor } from '../shared/review-feedback'
import { parseSetting, personOnlySettings, windowConfirmedSettings } from '../shared/sparky-settings'
import { LINKED_DESK_HANDOFF_OFFER, LINKED_DESK_HANDOFF_PREFLIGHT, LINKED_DESK_HANDOFF_RESULT } from '../shared/desk-handoff'
import { confirmsLinkedEvidenceAuthority, verifyLinkedHandoff } from './plugins/desks/linked-handoff'
import { decideLinkedOffer, holdLinkedOffer, linkedOfferProof, linkedOfferResult, linkedOfferCheck, linkedOfferReviewCapture, linkedOfferReviewDiff, linkedOfferReviewFile } from './plugins/desks/linked-offer'
import { sparkyChatId } from '../shared/chats'
import { REVIEW_LIMIT } from '../shared/review-limit'
import { MAX_PROOF_PATCH_BYTES } from './core/merge-check-computer'
import { DEFAULT_CHECK_MINUTES, DEFAULT_MERGE_MAX_DIFF, DEFAULT_MERGE_MAX_LINES, REVIEW_ROUND_CAP } from '../shared/review'
import { workload } from '../coordinator/workload'
import { journalComputers, journalFilter, localJournal, queryAll } from './core/logs-query'
import { TASK_RUN_EVIDENCE, taskRunEvidence } from './core/task-run-evidence'
import { MAIN_TEST_CALL } from './core/main-test-call'
import { checkTestOnMain } from './core/main-test'
import { PR_DIAGNOSIS, PR_RETRY } from './core/pull-request-retry'
import { FINISH_LINKED_REPLACEMENT, FINISH_REVIEW, type ReplacementReviewDecision } from '../shared/sparky-proposal'
import type { UpdateRelease } from '../shared/contract'
import type { KernelCloudReservationConfirmation, KernelCloudTransferPreview, KernelCloudTransferTaskConfirmation } from '../shared/kernel-execution'
import { readUpdateRelease } from '../shared/update-release'
import { projectFile, projectFolder, taskFolder, taskFile, readDeliveryCopy, verifiedDeliveryCopy, protectedPath } from './core/task-files'
import { FOLDER_CRITERION_EVIDENCE_LIMIT, FOLDER_CRITERION_LABEL_LIMIT, FOLDER_DELIVERY_FILE, LINK_FOLDER_CRITERION_EVIDENCE, readReviewFileRef, savedReviewFile } from '../shared/folder-delivery'
import { mediaSettings, readTaskMedia, saveMediaSettings } from './core/project-media'
import { scopePath } from './core/task-scope'
import type { DeskAction } from '../shared/sparky-status'
import { deskFromProject } from '../shared/desk-export'
import { DESK_SETUP_PROPOSAL_PREFIX } from '../shared/desk-wizard'
import { answerFor, checkAnswers, MAX_PORTABLE_DESK_BYTES, serializeDeskForPublish, type DeskExportOptions, type DeskExportPreview } from '../shared/desks'
import { canRetryOwnerMerge, hasPendingMergeSubmission, MERGE_RESULT_UNCONFIRMED } from '../shared/merges'
import { modelRouteClass } from '../shared/model-choice'
import { businessScope, noteLabel, strictestLabel, type PrivacyNote } from '../shared/knowledge-privacy'
import { setTrustedRoute, trustedRoutes } from './core/runtimes'
import { taskHasMergeTarget, waitingFor } from '../shared/tasks'
import { readRoutine } from '../shared/routines'
/**
 * The core's API as one table of named handlers, for any transport: the
 * window's IPC (`bridge.ts`) and other devices over WebSocket (`remote.ts`).
 * Every argument that arrives is checked here; what only the computer itself
 * can do (a folder picker, opening a browser) comes from the host.
 */
import { dailyHour, projectDigests, setDailyHour } from './digest'
import { noticeWebhookUrl, parseNoticeWebhookUrl, saveNoticeWebhookUrl } from './notices'
import { DIGEST_DAY_MS } from '../shared/reports'
import { projectAudit } from './core/project-audit'
import { statSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { homedir, release } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { beyondAnAgent } from '../shared/auto-run-check'
import { isAgentAvatar } from '../shared/avatars'
import { NOTICE_KINDS } from '../shared/notice-prefs'
import { checkFolderPath, folderExample } from './core/folder-path'
import { field } from './core/json'
import { checkLine, isCheckSlotSetting, saveCheckSlots } from './core/check-line'
import { supportClient } from '../shared/support-client'
import { accountSupportCalls, SUPPORT_TRIAGE_ACCEPTANCE, SUPPORT_TRIAGE_DESK_ID } from '../shared/support'
import { updateOutputTail } from './core/auto-update'
import { LINK_ACTIONS, MAX_BUILDER_LIMIT } from '../shared/contract'
import type { Bot, BotDraft, DeviceScope, NodeUnlinkCleanup, Project, Task, TaskDiff, TaskDraft, TaskPriority, TaskStatus, WorkState } from '../shared/contract'
import { gitBranch, gitCommit, gitDiff, gitHubPullRequestState, gitOpenPullRequest, gitPull, gitPullRequest, gitPush, gitStatus, gitTaskVersions } from './core/git'
import { artifactProof, CAPTURE_UNAVAILABLE, CHECK_RECEIPT_UNAVAILABLE, readVerifiedCapture, reviewCheckStates, savedReviewCheck, verifiedCaptureData, verifiedReviewArtifact } from './core/review-criterion-evidence'
import { LINK_REVIEW_CRITERION_EVIDENCE, readReviewArtifact, readReviewCaptureRef, readReviewCheckReceipt, readReviewCheckRef, reviewCaptureLink, reviewCheckLink, REVIEW_CHECKS, reviewChecksRevision, REVIEW_CRITERION_CAPTURE, REVIEW_CRITERION_CHECK, REVIEW_EVIDENCE_HISTORY, REVIEW_EVIDENCE_LIMIT, type ReviewCaptureRef, type ReviewCheckRef } from '../shared/review-criterion-evidence'
import { isSavedReviewDiffText, readSavedReviewDiff, saveReviewDiff } from './core/review-diff-store'
import { readReviewDiffRef, reviewDiffLink, REVIEW_CRITERION_DIFF, type ReviewDiffRef } from '../shared/review-criterion-evidence'
import { gitReviewLineMatches, gitReviewPatch } from './core/git-review-feedback'
import { LinkUnavailable } from './core/node-link'
import type {} from './core/account'
import type {} from './core/listeners'
import type {} from './core/listener-webhook'
import type {} from './core/knowledge-sync'
import { recoverFromCopy, recoveryCall, saveRecoveryCopy } from './core/knowledge-recovery'
import { linkedInferenceMethod } from '../shared/linked-inference'
import { canSyncScope, isPrivateProject, pendingPrivateRemovals, PRIVATE_SCOPE_KEY_SYNC, PRIVATE_SCOPE_SYNC_VERSION, PRIVATE_SYNC_REQUIRES_KEYS, privateRemoval, privateSyncAccess, privateSyncFailureMessage, readPrivateSyncFailure, samePrivateAccess, type KnowledgePrivateSyncView } from './core/knowledge-privacy'
import { KNOWLEDGE_LABELS_VERSION, readSyncLabel } from './core/knowledge/sync'
import type {} from './core/coordinator'
import type {} from './core/plan'
import { SparkyDesk } from './core/sparky-desk'
import { grantedTaskChat, guestGrant, linkCall, linkGrants, sharesScope, type LinkReachChange } from './link-permission'
import { FOLDER_READY_ACCESS_CHECK_LIMIT, type FolderReadyAccessChecks } from '../shared/contract'
import { sparkyOf } from '../shared/setup'
import { assignments, buildWaits, checkCycleClose, checkSetting, currentOpenCycle, type CheckedAction, type SettingCall } from './core/sparky-proposals'
import { CHECKPOINT_SYNC, cleanVector, MAX_VALUE, type MarkerSource } from './core/oplog'
import { checkpointOps, isSharedScope, lentBy, sharedOps } from './core/oplog-sync'
import { ownComputerLink, ownedListeners } from './core/nodes'
import { RECAP_ENTITY, RECAP_FIELD, RECAP_ID } from '../shared/recap'
import { projectScope, ROUTINE } from './core/board'
import { windowErrors } from './core/window-errors'
import { isFolderWait, TASK_PRIORITIES, TASK_STATUSES } from './core/projects'
import type { RemoteAccess } from './remote'
import type {} from './plugins/node-load'
import type { WorkOrder, WorkOrders } from './core/work-orders'
import { handInFingerprint, readHandIn, saveHandIn } from './core/task-worker-receipts'
import type { ApprovalInitiator } from './core/work'
import type {} from './plugins/runtime-session'
import { journalHandover } from './plugins/router/hand'
import { AT_THE_WINDOW, type Asking, type Initiator, initiatorText, sayable } from '../shared/initiator'
import { EXPIRED_TASK_LEASE_RULE, plainFolderReason, type RouterStatus } from '../shared/routing'
import { handoverOperationId, validHandoverCounter, validPlacementGeneration, type HandoverOperation } from './plugins/router/handover-receipt'
import { AT_THE_COMPUTER } from './plugins/desks'
import { isDeskImport } from './plugins/desks/portable'
import { isLinkedRequestId } from '../shared/linked-timeout'
import { APPROVE_FOLDER_DELIVERY, canReviewAgain, DISCARD_REVIEW_AGAIN, folderDeliveryApprovalRevision, PENDING_REVIEW_AGAIN, RECOVER_REVIEW_AGAIN, REQUEST_REVIEW_AGAIN, REVIEW_AGAIN_CHANGED, REVIEW_AGAIN_CLIENT_UPDATE, REVIEW_AGAIN_EXACT, REVIEW_AGAIN_RECEIPT, REVIEW_AGAIN_REVISION_PREFIX, reviewAgainRevisionData, REVIEW_SEND_BACK_RECEIPT, reviewDeliveryLabel, reviewDeliveryRevision, savedFolderDelivery, SEND_BACK_REVIEW, type ReviewAgainLookup, type ReviewAgainReceipt, type ReviewNoteReceipt, type ReviewSendBackReceipt } from '../shared/review'
import { isPrivacyLabel } from '../shared/knowledge-privacy'
import { setKnowledgeScopePrivacy } from './core/knowledge-keys'

function currentReviewAgainRevision(task: Task): string {
  return REVIEW_AGAIN_REVISION_PREFIX + createHash('sha256').update(reviewAgainRevisionData(task)).digest('hex')
}

/** Only the linked transport can attach an authenticated delivery ID to a send-back. */
export const LINKED_SEND_BACK = Symbol('linked send-back')
type SendBackDelivery = { requestId: string; noteId: string }

function sendBackRequestId(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (!isLinkedRequestId(value)) throw new Error('Use the request ID returned by the queued send-back.')
  return value
}

/** What a transport can do on the computer it runs on. */
export interface ApiHost {
  /** True for this computer's own window; other devices cannot manage remote access. */
  saveAudit?(name: string, json: string): Promise<boolean>
  openLendingAudit?(): Promise<unknown>
  saveDesk?(name: string, json: string): Promise<boolean>
  pickDesk?(): Promise<string | undefined>
  /** Ask where to save this computer's crash report and save it there; false when the person cancels. */
  saveReport?(name: string, json: string): Promise<boolean>
  /** Ask where to save the filtered journal and stream it there. Returns false when canceled. */
  saveLogs?(jsonl: AsyncIterable<string>): Promise<boolean>
  local: boolean
  /** Show and wait for the warning before preparing a Private knowledge scope. */
  confirmPrivateKnowledge?(warning: string): Promise<boolean>
  confirmPrivateRecoveryIdentity?(): Promise<boolean>
  confirmUpdateRelease?(release: UpdateRelease, computers: string[]): Promise<boolean>
  confirmCloudTransferPreview?(preview: KernelCloudTransferPreview): Promise<boolean>
  confirmCloudTransferReservation?(details: KernelCloudReservationConfirmation): Promise<boolean>
  confirmCloudTransferTask?(details: KernelCloudTransferTaskConfirmation): Promise<boolean>
  provisionCloudReservationKey?(projectId: string): Promise<boolean>
  /** Send a system notice on the desktop host. */
  testNotice?(): void
  openWindow?(projectId: string): void
  /** Remote access, for the computer's own window. */
  remote?: RemoteAccess
  /**
   * Ask the person for a folder on this computer.
   * @param current - the folder chosen before, if any.
   * @returns the chosen folder, or undefined when they cancel.
   */
  pickFolder(current: string | undefined, title?: string): Promise<string | undefined>
  /** Open a web link in the person's browser. */
  openExternal(url: string): Promise<void>
  /** Set when the client is another computer with PerkOS Runtime, linked to this one: its node id. */
  peer?: string
  /** What a paired phone or browser may do; one paired before there was a choice may act. */
  scope?: DeviceScope
  /** This paired device is an MCP agent, even if it can only look. */
  mcp?: boolean
  /** With `scope` coordinate: the person let this device create and edit agents (Settings, Devices). */
  manageAgents?: boolean
  /** With `scope` coordinate: the person let this paired device delete projects here. */
  removeProjects?: boolean
  /** Account binding granted through the local coordinator invitation. */
  supportAccount?: string
  /** For a device that coordinates: the person let it build tasks. */
  buildTasks?: boolean
  /** With `scope` coordinate: the person let this device link computers and choose the router (Settings, Devices). */
  linkRouter?: boolean
  /** With `scope` coordinate: the person let this device update linked computers. */
  updateComputers?: boolean
  /** With `peer`: this linked computer was let in by the account, so the same person owns it. */
  sameAccount?: boolean
  workProjectId?: string
  deviceId?: string
  /** The name a paired phone or browser was given, for the journal of who set a step going. */
  device?: string
  /** With `peer`: who that computer says is behind this call there. Without it, nothing is known of them. */
  asking?: Asking
  /** Show a folder of this computer in the file manager; only the computer's own window can. */
  openFolder?(path: string): Promise<void>
}

export type Handler = (...args: unknown[]) => unknown

/**
 * Calls that widen what an agent can reach or change who the agents are: how far a chat or a project reaches, the
 * commands a project allows without asking, and the agents themselves. So is the folder an agent works in, which
 * decides what it can write, and what a project's repository keeps and sends to GitHub. A linked computer needs
 * the affected window's confirmation for reach changes unless the person delegated that decision to its link.
 * A paired phone or browser can still read the repository's status, diff and pull request.
 */
export const COMPUTER_ONLY: ReadonlySet<string> = new Set([
  'bots.create', 'bots.update', 'bots.remove', 'bots.copy', 'bots.checkAccess', 'tasks.writeFile', 'tasks.finishEditing', 'tasks.runFreshChecks',
  'chats.setAccess', 'projects.setAccess', 'projects.setAllowed',
  'projects.setFolderPath', 'projects.clearFolder', 'projects.folderStart', 'projects.folderJob', 'projects.folderCancel', 'projects.folderDecide', 'chats.setFolderPath', 'chats.clearFolder',
  'projects.git.branch', 'projects.git.commit', 'projects.git.push', 'projects.git.pull', 'projects.git.openPullRequest',
  // Making a project from a desk makes agents and sets a folder and its reach; looking at a folder reads this computer's disk.
  'desks.create', 'desks.pickFolder', 'desks.look', 'desks.pluginReviews', 'nodes.setBuilderLimit',
])

/**
 * A terminal is the person's own shell, with nothing between it and the computer: only its own window has one. A
 * project's folder is the person's own too, with what git ignores there, such as local secrets: only the window
 * reads it, so its files never leave the computer. That is the boundary; what the viewer hides in it is a courtesy.
 */
export const WINDOW_ONLY: ReadonlySet<string> = new Set([
  REQUEST_BUILD_STOP, PENDING_BUILD_STOP, RECOVER_BUILD_STOP, DISMISS_BUILD_STOP,
  REQUEST_REVIEW_AGAIN, PENDING_REVIEW_AGAIN, RECOVER_REVIEW_AGAIN, DISCARD_REVIEW_AGAIN,
  'kernelExecution.view', 'kernelExecution.start', 'kernelExecution.retryDetails', 'kernelExecution.retry', 'kernelExecution.follow',
  'kernelExecution.cloudBoard', 'kernelExecution.startCloudBoard', 'kernelExecution.openCloudReviewPlan',
  'kernelExecution.previewCloudTransfer', 'kernelExecution.confirmCloudTransferPreview', 'kernelExecution.reserveCloudTransfer',
  'kernelExecution.cancelCloudTransferApproval', 'kernelExecution.selectCloudTransferTask', 'kernelExecution.openCloudArchiveApproval',
  'kernelExecution.loadCloudTransferArchive', 'kernelExecution.cloudStagingApproval',
  'kernelExecution.provisionCloudReservationKey',
  'desks.activationSummary', 'lend.grant', 'remote.lendingAudit', 'remote.exportLendingAudit', 'remote.reconcileLendingAudit', 'nodes.approveUpdateRelease', 'home.stageDeskConfirmation', 'tasks.askDeskHandoffRecipient', 'tasks.previewLinkedDeskHandoff', 'tasks.sendLinkedDeskOffer', 'tasks.decideLinkedDeskOffer', 'tasks.prepareLinkedDeskFollowUp', 'tasks.getLinkedDeskOfferResult', 'tasks.linkedDeskOfferCheck', 'tasks.linkedDeskOfferFile', 'tasks.linkedDeskOfferDiff', 'tasks.linkedDeskOfferCapture',
  'chats.knowledgeEvidence', 'projects.shareRepository', 'runtimes.setTrustedRoute', 'knowledge.setPrivacy', 'nodes.workFolder', 'nodes.chooseWorkFolder', 'nodes.cleanUp', 'projects.decideCleanup',
  'desks.importFile', 'desks.updateFromFile', 'projects.previewDeskExport', 'projects.saveDeskExport',
  'projects.setRouter', 'projects.decideAllowed', 'projects.removeAllowed', 'router.takes', 'router.setTakes', 'logs.export', 'projects.exportAudit', 'projects.exportDesk', 'health.saveReport', 'health.setWatchdog', 'diagnostics.report', 'projects.folder', 'projects.file', 'terminal.open', 'terminal.openProject', 'terminal.openTask', 'terminal.write', 'terminal.resize', 'terminal.close',
  'desks.reusableProfiles', 'desks.profilePreview', 'desks.assignProfile',
  'tasks.createDeskHandoffFollowUp',
])

/**
 * Approval decisions belong to the person, including chat approvals, delegating
 * review to an agent, changing merge safeguards, and internal merge forwarding.
 * Coordination currently has no approval/merge action: coordination.get reads,
 * coordination.done acknowledges a message, and coordination.act carries out
 * questions without approving work.
 * Any future coordination method that approves or merges belongs in this list.
 */
export const PERSON_APPROVALS: ReadonlySet<string> = new Set([
  'tasks.approve', APPROVE_FOLDER_DELIVERY, LINK_FOLDER_CRITERION_EVIDENCE, LINK_REVIEW_CRITERION_EVIDENCE, COMMENT_ON_REVIEW, 'tasks.mergeDecision', 'tasks.windowMergeDecision', 'plans.approve',
  'chats.answer', 'nodes.acceptUpdateRelease', 'projects.setReview', 'projects.setMergePolicy', FINISH_LINKED_REPLACEMENT,
])
export const COORDINATOR_CANNOT_APPROVE = 'A coordinator cannot approve: the person approves.'

/** What a coordinator is told when it asks to write in the person's Sparky chat what was done. */
export const COORDINATOR_NOT_THE_PERSON = "The person's Sparky chat says only what the person did."

/** What a phone, a browser or a linked computer is told when it asks the Sparky chat to say an approval. */
export const NOT_AT_THE_WINDOW = 'Approve in PerkOS Runtime on the computer itself, not from a browser or a phone.'
const SEND_BACK_REVIEW_CHANGED = 'This delivery changed. Open the current review before asking for changes.'
const REPLACEMENT_REVIEW_CHANGED = 'The task changed on its owner computer. Ask Sparky for a fresh proposal.'

/** Compare the task that was confirmed without sending its local paths or notes. */
function replacementReviewRevision(task: Task): string {
  const review = [task.id, task.projectId, task.ownerNode, task.agentId, task.status, task.statusAt, task.editedAt,
    task.attempt?.attemptId, task.pr, task.mergeRequest?.pr, task.branch, task.pushRepo, task.approvedHead]
  // Review keeps the existing revision for older linked computers. Backlog also binds the held state.
  if (task.status === 'Backlog') review.push(task.dispatchState)
  return createHash('sha256').update(JSON.stringify(review)).digest('hex')
}

const CHANGE_AT_THE_WINDOW = 'Change this setting in the PerkOS Runtime window.'
const WINDOW_PROJECT_ACTIONS = new Set([
  'projects.setMergeAfterApproval', 'projects.setMergePolicy', 'projects.setMerger', 'projects.setReview', 'projects.setRouter',
])

/**
 * The two calls of `COMPUTER_ONLY` a coordinator makes when the person let that device manage agents, in Settings,
 * Devices. Removing an agent, its reach, folders and Git stay on the computer.
 */
export const COORDINATOR_AGENT_CALLS: ReadonlySet<string> = new Set(['bots.create', 'bots.update'])

/** The fields of an agent a coordinator may set, by the name the call uses. */
export const COORDINATOR_AGENT_FIELDS = ['name', 'role', 'runtime', 'model', 'dailyTokens', 'instructions'] as const

export const COORDINATOR_NO_LINK = 'This coordinator may not link computers. The person can allow it in PerkOS Runtime on the computer, in Settings, under Devices: May link computers and choose the router.'
const COORDINATOR_NO_UPDATE = 'To let this coordinator update linked computers, turn on May update computers under Devices in Settings.'
export const ROUTER_FROM_OWN_COMPUTER = 'Choose the router from a linked desktop window of the same person that may change folders and settings.'
export const COORDINATOR_NO_AGENTS = 'This coordinator may not create or edit agents. The person can allow it in PerkOS Runtime on the computer, in Settings, under Devices: May create and edit agents.'

const COORDINATOR_NO_PROJECT_REMOVAL = 'To let this coordinator delete projects, turn on May delete projects under Devices in Settings.'
const COORDINATOR_NO_LINKED_PROJECT_REMOVAL = 'A coordinator can only delete projects on the computer it is paired with.'
const COORDINATOR_NO_TASK_REMOVAL = 'To let this coordinator delete tasks, turn on May delete projects under Devices in Settings.'
const COORDINATOR_NO_LINKED_TASK_REMOVAL = 'A coordinator can only delete tasks on the computer it is paired with.'

/** What a paired phone or browser is told when it asks for one of those. */
export const NOT_FROM_A_DEVICE = 'Do this in PerkOS Runtime on the computer itself, not from a browser or a phone.'

/**
 * What an agent's run at a linked computer is told when it asks for anything but a look. It may do here what a
 * device that may only look may, less the two calls of that list that are not reads: a call is opened to it when
 * someone decides an agent may make it across computers.
 */
export const NOT_FOR_AN_AGENT = 'An agent can only look at another computer. A person does this in PerkOS Runtime.'

const PROJECT_DECISIONS = 'projects.sparky.decisions'
const DECISIONS_DESKTOP_ONLY = 'Open project decisions in a PerkOS Runtime desktop window.'

/** Agent runs may not read this evidence or the person's decisions. */
const READS_CLOSED_TO_AGENTS: ReadonlySet<string> = new Set(['logs.query', 'logs.queryAll', TASK_RUN_EVIDENCE, PROJECT_DECISIONS, FOLDER_DELIVERY_FILE, REVIEW_CRITERION_CAPTURE, REVIEW_CRITERION_CHECK, REVIEW_CRITERION_DIFF])
/** The calls of `VIEW_CALLS` that change something small for a person who is looking: not for an agent's run. */
const FOR_A_PERSON_LOOKING: ReadonlySet<string> = new Set(['orgs.setActive', 'runtimes.refresh', 'projects.sparky.read', 'recap.seen', 'recap.markSeen'])

/** A linked computer's call stops at the computer it asked: it is never carried on to a third. */
export const NO_CHAINS = 'That cannot be done through another computer.'

/**
 * What a linked computer is told when it forwards a merge decision without saying its own window made it. It is
 * read at that computer, by the person who pressed the button there: a version from before computers said who asks.
 */
export const WINDOW_DECIDES = 'Update PerkOS Runtime on this computer. The computer that merges this project runs a newer version, and takes a merge decision only from a version that says who made it.'

/**
 * Every call a device that may only look can make: each one reads, and none starts, changes or removes anything.
 * A call that is not named here is refused to such a device, so a new one is closed to it until someone decides it
 * only reads. `nodes.call` is here because it carries the same calls to a linked computer; it checks the call it
 * carries against this list.
 */
export const VIEW_CALLS: ReadonlySet<string> = new Set([
  'runtimes.trustedRoutes',
  'reports.digest', 'reports.dailyHour', 'recap.seen', 'recap.markSeen',
  'logs.query', 'logs.queryAll', 'notices.prefs', 'bots.list', 'bots.creationOptions', 'runtimes.list', 'orgs.list', 'connections.list', 'profile.get', 'account.status', 'home.summary', 'home.workload', 'usage.report', 'health.report', 'health.disk', 'stats.get',
  'desks.list', 'desks.picker', 'desks.get',
  'routines.list', 'routines.supportsDeliveryFiles',
  'projects.list', 'projects.getSettings', 'projects.overview', 'projects.plan', 'projects.folderReady', 'projects.folderReadiness', 'projects.git.status', 'projects.git.diff', 'projects.git.pullRequest',
  'projects.chat.history', 'projects.sparky.history', 'projects.sparky.workload', 'projects.sparky.unread', PROJECT_DECISIONS, 'plans.get', 'coordination.get', 'brakes.get',
  'tasks.list', 'tasks.snapshot', 'tasks.buildWaits', 'tasks.work', 'tasks.diff', 'tasks.reviewEvidence', REVIEW_CHECKS, TASK_RUN_EVIDENCE, 'tasks.folder', 'tasks.file', FOLDER_DELIVERY_FILE, 'tasks.media', 'proof.image', REVIEW_CRITERION_CAPTURE, REVIEW_CRITERION_CHECK, REVIEW_CRITERION_DIFF, 'checks.list', 'checks.slots',
  'inbox.proposals', 'chats.history', 'chats.live', 'chats.folder', 'chats.access',
  'knowledge.folder', 'knowledge.scopes', 'knowledge.notes', 'knowledge.read', 'knowledge.search', 'knowledge.overview', 'knowledge.export', 'knowledge.privacy', 'folders.info',
  'nodes.self', 'nodes.list', 'nodes.load', 'nodes.builderStatus', 'nodes.cleanupStatus', 'nodes.call', 'remote.me', 'openExternal', 'router.overview',
  // Not reads, and still looking: which business is open is where the person is looking, asking the models
  // again whether they are ready changes nothing an agent does, and having read Sparky's chat only clears its count.
  'orgs.setActive', 'runtimes.refresh', 'projects.sparky.read',
])

/** What a device that may only look is told when it asks for anything else. */
export const VIEW_ONLY = 'This device can only look. To act from it, change what it may do in PerkOS Runtime on the computer, in Settings, under Devices.'

/** The longest range one statistics call covers. */
const STATS_MAX_RANGE_MS = 31 * 86_400_000

function text(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be text.`)
  return value
}

function optionalText(value: unknown, label: string): string | undefined {
  return value === undefined || value === null ? undefined : text(value, label)
}

function draft(value: unknown): BotDraft {
  if (typeof value !== 'object' || value === null) throw new Error('An agent needs its fields.')
  const fields = value as Record<string, unknown>
  return {
    name: text(fields['name'], 'name'),
    role: typeof fields['role'] === 'string' ? fields['role'] : '',
    ...(typeof fields['orgId'] === 'string' ? { orgId: fields['orgId'] } : {}),
    // Anything but a catalog id or a small JPEG is dropped, and the agent gets its role's default.
    ...(isAgentAvatar(fields['avatar']) ? { avatar: fields['avatar'] } : {}),
    runtime: text(fields['runtime'], 'runtime'),
    model: typeof fields['model'] === 'string' ? fields['model'] : '',
    ...(typeof fields['effort'] === 'string' ? { effort: fields['effort'] } : {}),
    ...(typeof fields['codexAutoEffort'] === 'boolean' ? { codexAutoEffort: fields['codexAutoEffort'] } : {}),
    instructions: typeof fields['instructions'] === 'string' ? fields['instructions'] : '',
    ...(typeof fields['dailyTokens'] === 'number' ? { dailyTokens: fields['dailyTokens'] } : {}),
  }
}

function projectPatch(value: unknown): Parameters<Context['projects']['update']>[1] {
  const name = field(value, 'name')
  const goal = field(value, 'goal')
  const key = field(value, 'key')
  const theme = field(value, 'theme')
  const fixStoppedTasks = field(value, 'fixStoppedTasks')
  const mergeTrain = field(value, 'mergeTrain')
  return {
    ...(typeof fixStoppedTasks === 'boolean' ? { fixStoppedTasks } : {}),
    ...(typeof mergeTrain === 'boolean' ? { mergeTrain } : {}),
    cleanupFinishedTasks: field(value, 'cleanupFinishedTasks'),
    cleanupGraceHours: field(value, 'cleanupGraceHours'),
    sanitizeKnowledge: field(value, 'sanitizeKnowledge'),
    theme,
    excludedBuildAgents: field(value, 'excludedBuildAgents'),
    excludedReviewAgents: field(value, 'excludedReviewAgents'),
    excludedBuildNodes: field(value, 'excludedBuildNodes'),
    routingOrder: field(value, 'routingOrder'),
    mergingOrder: field(value, 'mergingOrder'),
    ...(typeof key === 'string' ? { key } : {}),
    ...(typeof name === 'string' ? { name } : {}),
    ...(typeof goal === 'string' ? { goal } : {}),
  }
}

function projectRelativeFile(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 300 && path === path.trim()
    && !/[:\\\x00-\x1f\x7f]/.test(path)
    && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

function coordinatorTaskFiles(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  const files = Array.isArray(value) ? Array.from(value, path => typeof path === 'string' ? path.replace(/^\.\//, '') : path) : undefined
  if (files === undefined || !files.every(projectRelativeFile)) {
    throw new Error('files must be a list of project-relative paths of up to 300 characters.')
  }
  return files
}

function taskBrief({ name, prompt, acceptance }: Partial<Pick<Task, 'name' | 'prompt' | 'acceptance'>>): string {
  return [name?.trim().slice(0, 120), prompt?.trim().slice(0, 8000), acceptance?.trim().slice(0, 4000)].join('\n')
}

function filesNamedInBrief(brief: string, folder: string): string[] {
  const mentions = /(?<!`)`([^`\r\n]+)`(?!`)|(?<![\w./:\\@%-])(?:\.\/)?(?:(?:[\w.@-]+\/)+[\w@.-]*[\w@-]|[\w@.-]*\.[a-z][\w-]*|README|Makefile|Dockerfile|Gemfile|Rakefile|Procfile|LICENSE)(?![\w/\\@%-]|\.[\w-])/gi
  const quotedPath = /^(?:[\p{L}\p{N}_.@ -]+\/)*[\p{L}\p{N}_.@ -]+$/u
  const files = new Set<string>()
  for (const [mention, quoted] of brief.matchAll(mentions)) {
    const reference = quoted ?? mention
    const path = reference.replace(/^\.\//, '')
    if (quoted !== undefined && !quotedPath.test(path)) continue
    if (scopePath(folder, path, 'mention') !== undefined) files.add(path)
  }
  return [...files]
}

/** The task fields a caller may set; anything else is dropped. */
function taskPatch(value: unknown, coordinate = false): Partial<Omit<TaskDraft, 'projectId'>> {
  const name = field(value, 'name')
  const prompt = field(value, 'prompt')
  const status = field(value, 'status')
  const priority = field(value, 'priority')
  const agentId = field(value, 'agentId')
  const pin = field(value, 'pin')
  const ownerNode = field(value, 'ownerNode')
  const parents = field(value, 'parents')
  const waits = field(value, 'outsideWaits')
  const invalidWaits = 'outsideWaits must be a list of { projectId, task }.'
  if (waits !== undefined && (!Array.isArray(waits) || waits.length > 20)) throw new Error(invalidWaits)
  const outsideWaits = waits === undefined ? undefined : Array.from(waits, (wait: unknown) => {
    const projectId = field(wait, 'projectId')
    const task = field(wait, 'task')
    if (typeof wait !== 'object' || wait === null || Array.isArray(wait) || Object.keys(wait).length !== 2
      || typeof projectId !== 'string' || !projectId.trim() || projectId.length > 200
      || typeof task !== 'string' || !task.trim() || task.length > 200) throw new Error(invalidWaits)
    return { projectId, task }
  })
  const acceptance = field(value, 'acceptance')
  const files = coordinate ? coordinatorTaskFiles(field(value, 'files')) : field(value, 'files')
  return {
    ...(typeof name === 'string' ? { name } : {}),
    ...(typeof prompt === 'string' ? { prompt } : {}),
    ...(TASK_STATUSES.includes(status as TaskStatus) ? { status: status as TaskStatus } : {}),
    ...(TASK_PRIORITIES.includes(priority as TaskPriority) ? { priority: priority as TaskPriority } : {}),
    ...(typeof pin === 'boolean' ? { pin } : {}),
    ...(typeof agentId === 'string' ? { agentId } : {}),
    ...(typeof ownerNode === 'string' && ownerNode !== '' ? { ownerNode } : {}),
    ...(Array.isArray(parents) ? { parents: parents.filter((item): item is string => typeof item === 'string') } : {}),
    ...(outsideWaits === undefined ? {} : { outsideWaits }),
    ...(typeof acceptance === 'string' ? { acceptance } : {}),
    ...(Array.isArray(files) ? { files } : {}),
  }
}

function projectSettings(project: Project) {
  const router = project.router
  return {
    project: project.id,
    currentCycle: currentOpenCycle(project)?.number ?? null,
    review: project.review ?? 'person',
    reviewLimit: project.reviewLimit ?? REVIEW_LIMIT,
    reviewRoundLimit: project.reviewRoundLimit ?? REVIEW_ROUND_CAP,
    router: router === undefined ? null : { nodeId: router.nodeId, name: router.name },
    routerMoves: router?.moves === true,
    excludedBuildAgents: project.excludedBuildAgents ?? [],
    excludedReviewAgents: project.excludedReviewAgents ?? [],
    merger: project.merger ?? null,
    mergeAfterApproval: project.mergeAfterApproval === true,
    mergeTrain: project.mergeTrain !== false,
    autoRun: project.autoRun === true,
    mergeMaxLines: project.mergeMaxLines ?? DEFAULT_MERGE_MAX_LINES,
    mergeMaxDiff: project.mergeMaxDiff ?? DEFAULT_MERGE_MAX_DIFF,
    checkMinutes: project.checkMinutes ?? DEFAULT_CHECK_MINUTES,
    selfRepair: project.selfRepair !== false,
    learnAlone: project.learnAlone !== false,
    rebalanceWaiting: project.rebalanceWaiting !== false,
  }
}

export const WORK_CALLS: ReadonlySet<string> = new Set([
  'work.next', 'work.handIn', 'work.handInExact', 'work.release', 'work.handoffNext', 'work.handoffRespond', 'sparky.chat', 'sparky.confirm',
])
export const WORK_PERMISSION = 'Turn on May work on tasks for this device under Devices in Settings.'
const workClaims = new WeakMap<WorkOrders, Map<string, string>>()

interface PendingTaskStart {
  cancel(): void
  initial?: Promise<unknown>
  notice?: string
}

export const REGISTERED_WINDOW_START = Symbol('registered window Start')

export type TaskStartResult = { status: 'queued' | 'working' | 'planning' }
  | { status: 'held' | 'refused'; reason: string }

const startRefused = (reason: string): TaskStartResult => ({ status: 'refused', reason })
const cancelledStart = 'The task changed or Start was canceled while checking its computer.'

const remoteStarts = new WeakMap<Context, Map<string, PendingTaskStart>>()
const START_RETRY_MS = 5_000

function workDevice(host: ApiHost): string {
  const { deviceId } = host
  if (host.local || host.peer !== undefined || host.scope !== 'coordinate' || host.buildTasks !== true || deviceId === undefined) {
    throw new Error(WORK_PERMISSION)
  }
  return deviceId
}

function sessionWork(ctx: Context, host: ApiHost, sessionActive: () => boolean): Record<string, Handler> {
  const available = () => {
    const deviceId = workDevice(host)
    const orders = ctx.get('workOrders')
    const { workProjectId } = host
    const runs = workProjectId === undefined ? undefined : ctx.work.states()
    const bots = ctx.bots.list().filter(bot => {
      if (bot.runtime !== 'session' || bot.model !== deviceId) return false
      if (runs === undefined) return true
      const order = orders?.open(bot.id)
      return order !== undefined && runs.some(run => {
        if (run.agentId !== bot.id || run.projectId !== workProjectId || run.state !== 'working' || run.phase !== undefined) return false
        const task = ctx.projects.task(run.taskId)
        return task !== undefined && task.projectId === workProjectId && ctx.projects.taskWorkerFolder(task) === order.folder
      })
    })
    const claims = (orders && workClaims.get(orders)) ?? new Map<string, string>()
    if (orders !== undefined) workClaims.set(orders, claims)
    const taken = bots.find(bot => claims.get(bot.id) === deviceId && orders?.open(bot.id)?.takenAt !== undefined)
    return { deviceId, orders, bots, claims, taken, runs }
  }
  const exactAssignment = (deviceId: string, order: WorkOrder, runs: WorkState[] | undefined): WorkOrder['assignment'] => {
    const assignment = order.assignment
    if (!sessionActive() || host.mcp !== true || assignment === undefined || assignment.deviceId !== deviceId
      || host.workProjectId !== assignment.projectId || assignment.ownerNode !== ctx.nodes.self().id) return
    const project = ctx.projects.project(assignment.projectId)
    const task = ctx.projects.task(assignment.taskId, assignment.projectId)
    if (!project || task?.status !== 'In progress' || !ctx.projects.owns(task) || (task.ownerCounter ?? 0) !== assignment.ownerCounter
      || task.agentId !== order.agentId || task.attempt?.agentId !== order.agentId || task.attempt.runId !== assignment.runId
      || ctx.projects.taskWorkerFolder(task) !== order.folder) return
    if (runs?.some(run => run.taskId === task.id && run.projectId === project.id && run.agentId === order.agentId
      && run.runId === assignment.runId && run.state === 'working' && run.phase === undefined)) return assignment
  }
  const settle = (value: unknown, label: string, finish: (orders: WorkOrders, id: string, message: string) => boolean) => {
    const { orders, taken, claims } = available()
    if (orders === undefined || taken === undefined) throw new Error('Take a work order first.')
    const message = text(value, label)
    if (!message.trim()) throw new Error(`Enter a ${label}.`)
    if (!finish(orders, taken.id, message)) throw new Error('Take a work order first.')
    claims.delete(taken.id)
  }
  const handoffSession = () => {
    const session = workDevice(host)
    const projectId = host.workProjectId
    if (host.mcp !== true || projectId === undefined) throw new Error('Use the Task worker invitation for this Desk project.')
    return { session, projectId, handoffs: ctx.get('desks')?.handoffs }
  }
  return {
    'work.handoffNext': async () => {
      const { handoffs, projectId, session } = handoffSession()
      const assignment = await handoffs?.nextForSession(projectId, session) ?? null
      if (!sessionActive()) throw new Error(WORK_PERMISSION)
      return assignment
    },
    'work.handoffRespond': (taskId, runId, requestId, followUpTaskId, decision) => {
      const { handoffs, projectId, session } = handoffSession()
      if (!handoffs || (decision !== 'acknowledged' && decision !== 'declined')) throw new Error('Choose a handoff response.')
      return handoffs.respond(projectId, text(taskId, 'task'), session, text(runId, 'attempt'), text(requestId, 'handoff'),
        text(followUpTaskId, 'follow-up task'), decision)
    },
    'work.next': () => {
      const { deviceId, orders, bots, claims, taken, runs } = available()
      const bot = taken ?? bots.find(each => {
        const order = orders?.open(each.id)
        return order !== undefined && order.takenAt === undefined
      })
      const order = bot === undefined ? undefined : orders?.take(bot.id)
      if (bot === undefined || order === undefined) return null
      claims.set(bot.id, deviceId)
      const assignmentId = exactAssignment(deviceId, order, runs)?.id
      return { agent: { id: bot.id, name: bot.name }, folder: order.folder, instructions: order.prompt,
        ...(assignmentId === undefined ? {} : { assignmentId }) }
    },
    'work.handIn': summary => settle(summary, 'summary', (orders, id, message) => orders.handIn(id, message)),
    'work.handInExact': (assignment, summary) => {
      if (!sessionActive()) throw new Error(WORK_PERMISSION)
      if (host.mcp !== true || host.workProjectId === undefined) throw new Error('Use the Task worker invitation for this Desk project.')
      const deviceId = workDevice(host)
      const assignmentId = text(assignment, 'assignment')
      const message = text(summary, 'summary').trim()
      if (!message) throw new Error('Enter a summary.')
      const mismatch = 'This assignment does not match the task you took.'
      const db = ctx.db.database
      const previous = readHandIn(db, assignmentId)
      if (previous !== undefined) {
        const task = ctx.projects.task(previous.taskId, host.workProjectId)
        const bot = ctx.bots.get(previous.agentId)
        const folder = task === undefined ? undefined : ctx.projects.taskWorkerFolder(task)
        if (previous.deviceId !== deviceId || previous.projectId !== host.workProjectId || bot?.runtime !== 'session' || bot.model !== deviceId
          || task === undefined || !ctx.projects.owns(task) || previous.ownerNode !== ctx.nodes.self().id
          || task.agentId !== bot.id || task.attempt?.agentId !== bot.id || task.attempt.runId !== previous.runId
          || (task.ownerCounter ?? 0) !== previous.ownerCounter || folder === undefined || handInFingerprint(folder) !== previous.folderHash
          || handInFingerprint(message) !== previous.summaryHash) throw new Error(mismatch)
        const running = task.status === 'In progress' && ctx.work.states().some(run =>
          run.taskId === task.id && run.projectId === previous.projectId && run.agentId === bot.id && run.runId === previous.runId && run.state === 'working')
        return { status: 'submitted', assignmentId, receiptState: previous.recorded === 1 ? 'recorded' : running ? 'pending' : 'interrupted' }
      }
      const { orders, taken, claims, runs } = available()
      if (orders === undefined || taken === undefined) throw new Error('Take a work order first.')
      const order = orders.open(taken.id)
      const current = order === undefined ? undefined : exactAssignment(deviceId, order, runs)
      if (order === undefined || current?.id !== assignmentId) throw new Error(mismatch)
      ctx.db.withFullSync(() => saveHandIn(db, current, taken.id, order.folder, message))
      if (!orders.handIn(taken.id, message)) throw new Error('Take a work order first.')
      claims.delete(taken.id)
      return { status: 'submitted', assignmentId, receiptState: 'pending' }
    },
    'work.release': reason => settle(reason, 'reason', (orders, id, message) => orders.release(id, message)),
  }
}

function remoteOf(host: ApiHost): RemoteAccess {
  if (!host.local || host.remote === undefined) throw new Error('Change who can reach this computer on the computer itself.')
  return host.remote
}

class TaskOwnerRefusal extends Error {
  constructor(readonly reason: 'offline' | 'unreachable' | 'owner-required' | 'sync-required', message: string) { super(message) }
}

function remoteDiffFailure(error: unknown, computer: string): Pick<TaskDiff, 'reason' | 'message'> {
  if (error instanceof TaskOwnerRefusal) {
    if (error.reason === 'offline') return { reason: 'unreachable',
      message: `${computer} is offline. Refresh the changes when it reconnects.` }
    if (error.reason === 'sync-required') return { reason: error.reason,
      message: `The project board did not synchronize with ${computer} over this link. Open the changes on that computer or check what the link shares.` }
    return { reason: error.reason, message: error.message }
  }
  if (error instanceof LinkUnavailable) return { reason: 'unreachable', message: `The connection to ${computer} was interrupted. Try again when it reconnects.` }
  // Supported older peers return these denials as text in their link replies.
  if (error instanceof Error && (error.message === `This computer is not allowed to ${LINK_ACTIONS[0]} here.`
    || error.message === 'That computer is no longer linked.' || error.message.startsWith("This link's permission ended on "))) {
    return { reason: 'access-denied', message: `This link does not allow reading the task’s changes on ${computer}.` }
  }
  return { reason: 'failed', message: `The changes could not be read from ${computer}. Refresh or open them on that computer.` }
}

/**
 * The handlers for one client.
 * @param ctx - the core context.
 * @param host - what the client's transport can do on this computer.
 * @param confirmLinkReach - the authenticated link transport's confirmation gate.
 * @returns the handlers by name, and a disposer that ends what the client opened (its terminals).
 */
export function createApi(ctx: Context, host: ApiHost, confirmLinkReach?: (
  method: string, args: unknown[], change: LinkReachChange,
) => Promise<void> | void): { handlers: Record<string, Handler>; dispose(): void } {
  const supportCoordinator = !host.local && host.peer === undefined && host.deviceId !== undefined
    && host.mcp === true && host.scope === 'coordinate' && host.workProjectId === undefined
  const ownSupport = (name: string): boolean => !host.local && host.peer === undefined && host.deviceId !== undefined
    && (name === 'support.submit' || name === 'support.mine' || (name === 'support.createTask' && host.scope === 'coordinate')
      || (accountSupportCalls.has(name) && supportCoordinator))
  const reportWithSession = async <T>(method: 'GET' | 'POST', run: (headers: Record<string, string>) => Promise<T>): Promise<T> => {
    const account = ctx.account.supportAccount()
    if (account === undefined) throw new Error('Sign in to PerkOS in Runtime to use Support.')
    if (!host.local && (!supportCoordinator || host.supportAccount !== account)) {
      throw new Error('Pair this local coordinator again from Settings → Devices while signed in, using Coordinate permission.')
    }
    const result = await run(await ctx.account.supportHeaders(method, account))
    if (ctx.account.supportAccount() !== account) throw new Error('The PerkOS account changed. Open Support again.')
    return result
  }
  const opened = new Set<string>()
  let disposed = false
  const startsKey = ctx.root ?? ctx
  const pendingStarts = remoteStarts.get(startsKey) ?? new Map<string, PendingTaskStart>()
  remoteStarts.set(startsKey, pendingStarts)
  const cancelStarts = new Set<() => void>()
  // Models, subscriptions and keys are set up by the person at the computer itself, never from another device.
  const onThisComputer = (): void => {
    if (!host.local) throw new Error('Set up models and subscriptions in PerkOS Runtime on the computer itself.')
  }
  const withLinkReach = <T>(method: string, args: unknown[], change: LinkReachChange | undefined, apply: () => T | Promise<T>): T | Promise<T> => {
    if (change === undefined || confirmLinkReach === undefined) return apply()
    const pending = confirmLinkReach(method, args, change)
    return pending === undefined ? apply() : pending.then<T>(apply)
  }
  const instructionsChange = (bot: Bot, input: string): LinkReachChange | undefined => {
    const instructions = input.trim().slice(0, 8000)
    return instructions === bot.instructions ? undefined : {
      summary: `Change instructions for ${JSON.stringify(bot.name)}?`,
      detail: instructions || 'Clear the instructions.',
    }
  }
  const newInstructions = (name: string, input: string): LinkReachChange | undefined => {
    const instructions = input.trim().slice(0, 8000)
    return instructions === '' ? undefined : { summary: `Create ${JSON.stringify(name)} with these instructions?`, detail: instructions }
  }
  // Who is at the far end, when a linked computer says so with its call.
  const behind = host.peer === undefined ? undefined : host.asking
  // A phone or browser paired to this computer, as opposed to its window or a linked computer.
  const paired = !host.local && host.peer === undefined
  // A paired phone or browser, here or at the linked computer that asks for it: through that computer it does no
  // more than it could do at this one.
  const device = paired || behind?.for.kind === 'coordinator' || (behind?.for.kind === 'person' && behind.for.device !== undefined)
  const coordinate = device && (paired ? host.scope : behind?.scope) === 'coordinate'
  const coordinatorKnowledge = coordinate || host.mcp === true
  const computerForCaller = <T extends { updateError?: string }>(computer: T): T => coordinate && typeof computer.updateError === 'string'
    ? { ...computer, updateError: updateOutputTail(computer.updateError) } : computer
  const taskWithWarning = (task: Task): Task & { warning?: string } => {
    if (!coordinate) return task
    const warning = beyondAnAgent([task.name, task.prompt, task.acceptance].join('\n')).find(problem => problem.what === 'git commands')
    return warning === undefined ? task : { ...task, warning: warning.instead }
  }
  const saveTaskUpdate = (id: string, update: Partial<Omit<TaskDraft, 'projectId'>>, from: Initiator, projectId?: string, status?: RouterStatus) => {
    const task = update.status !== 'Done' ? undefined
      : projectId === undefined ? ctx.projects.task(id) : ctx.projects.resolveTask(projectId, id)
    if (task === undefined || !taskHasMergeTarget(task)) return ctx.projects.updateTask(id, update, from, projectId, status)
    const folder = ctx.projects.project(task.projectId)?.folder
    return ctx.work.taskCompletion(task).then(completion => {
      if (!isDeepStrictEqual(ctx.projects.task(task.id, task.projectId), task) || ctx.projects.project(task.projectId)?.folder !== folder) {
        throw new Error('The task changed while its merge was being checked. Try again.')
      }
      return ctx.projects.updateTask(task.id, update, from, task.projectId, status, completion)
    })
  }
  const viewOnly = device && (paired ? host.scope : behind?.scope) === 'view'
  const canSetNoticeWebhook = host.local || (paired && !coordinate && !viewOnly)
  const webhookPrefs = (): { webhookUrl?: string | null } => canSetNoticeWebhook ? { webhookUrl: noticeWebhookUrl(ctx.db.dataDir) } : {}
  // A coordinator the person let create and edit agents: at this computer, or at the one it is paired to.
  const managesAgents = coordinate && (paired ? host.manageAgents === true : behind?.agents === true)
  // An agent's run at a linked computer, or its reviewer: it looks here, and decides nothing.
  const agent = behind?.for.kind === 'agent' || behind?.for.kind === 'reviewer'
  const accountHere = (): void => {
    if (!host.local) throw new Error('Sign in to PerkOS, or out of it, in PerkOS Runtime on the computer itself.')
  }
  // Who is behind this client's calls, kept with each step of a task they set going. A linked computer speaks
  // for whoever is at it: who that is, when it says so.
  const by: Initiator = host.local
    ? { kind: 'person' }
    : host.peer !== undefined
      ? { kind: 'computer', nodeId: host.peer, ...(behind === undefined ? {} : { for: behind.for }) }
      : coordinate ? { kind: 'coordinator', name: host.device ?? 'a paired device' }
        : { kind: 'person', device: host.device ?? 'a paired device' }
  const guest = () => guestGrant(ctx, host.peer)
  const startsBy = () => guest() === undefined ? by : { ...by, projectOnlyKnowledge: true as const }
  /**
   * What this computer says to a linked one when it carries this client's call there: the person at the window,
   * or the paired device with what it may do. A linked computer's own call is never carried on.
   */
  const through = (): Asking => {
    if (host.peer !== undefined) throw new Error(NO_CHAINS)
    if (host.local) return AT_THE_WINDOW
    const name = sayable(host.device ?? '') || 'a paired device'
    return coordinate ? { for: { kind: 'coordinator', name }, scope: 'coordinate', ...(managesAgents ? { agents: true as const } : {}) }
      : { for: { kind: 'person', device: name }, scope: host.scope ?? 'act' }
  }
  const linkedOnly = (): void => {
    if (device) throw new Error('Only linked computers sync knowledge.')
  }
  const visibleToCaller = (id: string): boolean => host.peer === undefined || !ctx.projects.isLocalOnly?.(id)
  const linkedReviewCapture = async (computer: string, id: string, projectId: string, request: ReviewCaptureRef
    | { ref: ReviewCaptureRef; deskHandoff: { ownerCounter: number | null; policy: string; seatId: string; agentId: string } }): Promise<string> => {
    const ref = 'ref' in request ? request.ref : request
    try {
      const data = await ctx.nodes.call(computer, REVIEW_CRITERION_CAPTURE, [id, projectId, request], through())
      return verifiedCaptureData(data, ref.sha256)
    } catch { throw new Error(CAPTURE_UNAVAILABLE) }
  }
  const linkedReviewCheck = async (computer: string, id: string, projectId: string, request: ReviewCheckRef
    | { ref: ReviewCheckRef; deskHandoff: { ownerCounter: number | null; policy: string; seatId: string; agentId: string } }) => {
    try {
      const receipt = readReviewCheckReceipt(await ctx.nodes.call(computer, REVIEW_CRITERION_CHECK, [id, projectId, request], through()))
      if (receipt === undefined) throw new Error(CHECK_RECEIPT_UNAVAILABLE)
      return receipt
    } catch { throw new Error(CHECK_RECEIPT_UNAVAILABLE) }
  }
  const diffUnavailable = 'This saved diff is unavailable.'
  const linkedReviewDiff = async (computer: string, taskId: string, projectId: string, request: ReviewDiffRef
    | { ref: ReviewDiffRef; deskHandoff: { ownerCounter: number | null; policy: string; seatId: string; agentId: string } }): Promise<string> => {
    const ref = 'ref' in request ? request.ref : request
    try {
      const data = await ctx.nodes.call(computer, REVIEW_CRITERION_DIFF, [taskId, projectId, request], through())
      if (isSavedReviewDiffText(data, { sha256: ref.contentSha256, size: ref.size })) return data
    } catch { /* A disconnected or unauthorized computer has no available copy. */ }
    throw new Error(diffUnavailable)
  }
  const desktopPeer = host.peer !== undefined && behind?.for.kind === 'person' && behind.for.device === undefined && !device
  const windowCaller = host.local && host.peer === undefined
  const requireWindowSetting = (): void => {
    if (!windowCaller) throw new Error(CHANGE_AT_THE_WINDOW)
  }
  const privateSyncView = (scopeId: string): KnowledgePrivateSyncView => {
    const label = ctx.knowledge.syncPolicy(scopeId).scopeLabel ?? 'open'
    if (!isPrivateProject(scopeId)) return { label, computers: [], revoked: [], removed: [], failures: [] }
    const { chosen, revoked, removed, copies } = ctx.knowledge.privateScopeSync(scopeId)
    const peers = new Map<string, string>(Object.entries(chosen).map(([id, computer]) => [id, computer.name]))
    for (const { id, name } of host.remote?.incomingComputers() ?? []) peers.set(id, name)
    for (const { id, name } of ctx.nodes.list()) peers.set(id, name)
    return {
      label,
      computers: [...peers].map(([id, name]) => ({ id, name, chosen: Object.hasOwn(chosen, id) })).sort((a, b) => a.name.localeCompare(b.name)),
      revoked: Object.entries(revoked).flatMap(([id, { name, pending }]) => {
        const queued = pending && Object.hasOwn(chosen, id)
        return pending || !Object.hasOwn(chosen, id) ? [{ id, name, pending, queued }] : []
      }),
      removed: Object.entries(removed).flatMap(([id, { name }]) => Object.hasOwn(copies, id) ? [] : [{ id, name }]),
      failures: (ctx.get('knowledgeSync')?.privateSyncFailures(scopeId) ?? []).map(({ id, failure, local }) => {
        const name = peers.get(id) ?? 'another computer'
        return { id, message: `Private sync with ${name} was refused. ${privateSyncFailureMessage(failure, local ? undefined : name)}` }
      }),
    }
  }
  const setPrivateSync = (value: unknown, ids: unknown): KnowledgePrivateSyncView => {
    const scopeId = text(value, 'scope')
    const computers = new Map(privateSyncView(scopeId).computers.map(computer => [computer.id, computer]))
    if (!Array.isArray(ids)) throw new Error('Choose linked computers for this scope.')
    const chosen = [...new Set(ids)].map(id => {
      const computer = typeof id === 'string' ? computers.get(id) : undefined
      if (computer === undefined) throw new Error('Choose a computer linked to this one.')
      return computer
    })
    ctx.knowledge.choosePrivateComputers(scopeId, chosen)
    return privateSyncView(scopeId)
  }
  const knowledgeSyncPolicy = (scopeId: string, value: unknown) => {
    if (host.peer === undefined || !isPrivateProject(scopeId)) return undefined
    const remote = privateSyncAccess(value)
    if (value != null && remote === undefined) throw new Error('Invalid Private scope access.')
    const policy = ctx.knowledge.privateSyncPolicy(scopeId, host.peer, remote !== undefined, remote)
    if (remote !== undefined && !canSyncScope(policy.access, remote)) throw new Error('This Private scope is not shared with this computer.')
    return policy
  }
  const syncComputerName = (peer: string) => ctx.nodes.list().find(node => node.id === peer)?.name
    ?? ownedListeners.get(ctx.root)?.peers().find(node => node.id === peer)?.name
  const requirePrivateSyncKey = async (scopeId: string, peer: string): Promise<void> => {
    const failure = await ctx.knowledgeSync.preparePrivateSync(scopeId)
    if (failure === undefined) return
    ctx.knowledgeSync.setPrivateSyncFailure(scopeId, peer, failure, true)
    throw new Error(privateSyncFailureMessage(failure))
  }
  const knowledgeReadPolicy = (): ((note: PrivacyNote) => boolean) | undefined => {
    const coordinatorRead = coordinatorKnowledge ? ctx.knowledge.privacyFilter(undefined) : undefined
    const peer = host.peer
    if (peer === undefined) return coordinatorRead
    const grant = linkGrants.get(ctx.root)?.(peer)
    const scopes = new Map<string, (id: string) => boolean>()
    return note => {
      if (note.scopeId.startsWith('project:') && ctx.projects.isLocalOnly?.(note.scopeId.slice('project:'.length))) return false
      if (coordinatorRead?.(note) === false || (grant !== undefined && !sharesScope(grant, note.scopeId))) return false
      let visible = scopes.get(note.scopeId)
      if (visible === undefined) {
        if (note.scopeId === 'global') {
          const { holdsBack } = ctx.knowledge.syncPolicy(note.scopeId)
          visible = id => !holdsBack(id || undefined, true)
        } else {
          const policy = ctx.knowledge.privateSyncPolicy(note.scopeId, peer, true)
          visible = id => (policy.access.mode === 'open' || policy.access.mode === 'chosen') && policy.visible(id)
        }
        scopes.set(note.scopeId, visible)
      }
      return visible(note.id)
    }
  }
  const requireWindowApproval = (): void => {
    if (!windowCaller && !desktopPeer) throw new Error(NOT_AT_THE_WINDOW)
  }
  // A linked person's Knowledge view gets only the effective labels on the rows its grant lets it read.
  const includeKnowledgePrivacy = (asked: unknown): boolean => asked === true && host.peer !== undefined && behind?.for.kind === 'person'
  // The caller's statement restricts a linked call. Only a grant stored here gives it approval authority.
  const approvalBy = (method: 'tasks.approve' | typeof APPROVE_FOLDER_DELIVERY | typeof LINK_FOLDER_CRITERION_EVIDENCE | typeof LINK_REVIEW_CRITERION_EVIDENCE | typeof COMMENT_ON_REVIEW | 'tasks.windowMergeDecision', args: unknown[]): ApprovalInitiator => {
    if (!desktopPeer || host.peer === undefined) return by
    const grant = linkGrants.get(ctx.root)?.(host.peer)
    return grant !== undefined && linkCall(ctx, grant, method, args).allowed ? { ...by, approvalGranted: true } : by
  }
  const noteDraftSlot = (taskId: string): string => {
    if (!windowCaller) throw new Error(NOT_AT_THE_WINDOW)
    const task = ctx.projects.task(taskId)
    const project = task === undefined ? undefined : ctx.projects.project(task.projectId)
    if (project === undefined || project.orgId !== ctx.orgs.active()) throw new Error('That task no longer exists.')
    return taskNoteSlot(project.orgId, project.id, taskId)
  }
  const noteDraft = (note: unknown, value: unknown, requestId: unknown): PendingTaskNote => {
    const message = text(note, 'note').trim().slice(0, 4_000)
    if (message === '') throw new Error('Write a note for the agent.')
    const revision = text(value, 'run revision')
    if (revision.length > 4_096 || !isLinkedRequestId(requestId)) throw new Error('Open the active run before sending a note.')
    return { note: message, revision, requestId }
  }
  const lookupReviewAgain = async (scope: Omit<ReturnType<typeof reviewAgainScope>, 'orgId'>, revisionHash: string): Promise<ReviewAgainLookup> => {
    const { task, ownerNode, ownerCounter } = scope
    const args = [task.id, task.projectId, ownerNode, ownerCounter, revisionHash]
    try {
      const receipt = await (ctx.projects.owns(task) ? handlers[REVIEW_AGAIN_RECEIPT]!(...args)
        : ctx.nodes.call(ownerNode, REVIEW_AGAIN_RECEIPT, args, through(), { projectId: task.projectId })) as ReviewAgainLookup
      if (receipt?.status === 'requested' && Number.isSafeInteger(receipt.at)) return { status: 'requested', at: receipt.at }
      if (receipt?.status === 'not-recorded') return { status: 'not-recorded' }
    } catch (error) {
      // Older links authorize an unknown method as a settings call before finding no handler.
      if (!(error instanceof Error) || (error.message !== `Unknown call ${REVIEW_AGAIN_RECEIPT}.`
        && error.message !== `This computer is not allowed to ${LINK_ACTIONS[5]} here.`)) throw error
    }
    throw new Error('Update Runtime on the computer that owns this review to check saved review requests.')
  }
  const desktopCaller = () => {
    if (host.local) return 'window'
    if (desktopPeer) return 'peer:' + host.peer
    throw new Error('Set up project folders from a desktop window.')
  }
  const visibleProjects = <T>(items: Record<string, T>): Record<string, T> =>
    host.peer === undefined ? items : Object.fromEntries(Object.entries(items).filter(([id]) => visibleToCaller(id)))
  const sharedScope = (value: unknown): string => {
    if (device) throw new Error('Only linked computers sync shared data.')
    const scope = text(value, 'scope')
    if (!isSharedScope(scope, ctx.projects)) throw new Error('This computer does not share that scope.')
    return scope
  }
  // Markers in a pushed checkpoint batch may name any author on this person's own links and from the
  // computer that lent this one the project; any other link may only send its own.
  const ownLinkPeer = (): boolean => host.peer !== undefined && ownComputerLink(linkGrants.get(ctx.root)?.(host.peer))
  const markersOf = (scope: string): MarkerSource => {
    if (ownLinkPeer()) return 'own'
    return host.peer !== undefined && lentBy(ctx, host.peer, scope) ? 'lender' : 'author'
  }
  // Which computers this one is linked to is decided at the computer itself, like who can reach it.
  const linksHere = (): void => {
    if (!host.local) throw new Error('Link and unlink computers in PerkOS Runtime on the computer itself.')
  }
  /**
   * Do something with a task's run on the computer that does it: here, or on
   * the linked computer that owns it, once that computer has the project's
   * board as this one has it. A call from a linked computer is never sent on.
   */
  const onOwner = async (id: unknown, method: string, args: unknown[], here: (taskId: string) => unknown,
    requestId?: string, stillStarting?: () => boolean): Promise<unknown> => {
    const taskId = text(id, 'task')
    const task = ctx.projects.task(taskId)
    if (task === undefined || task.ownerNode === undefined || ctx.projects.owns(task)) return here(taskId)
    const node = ctx.nodes.list().find(each => each.id === task.ownerNode)
    const name = node?.name ?? task.ownerName ?? 'Another computer'
    const refuse = (kind: TaskOwnerRefusal['reason'], reason: string): TaskStartResult => {
      if (method === 'tasks.start') return startRefused(reason)
      throw new TaskOwnerRefusal(kind, reason)
    }
    if (node === undefined || host.peer !== undefined) return refuse(node === undefined ? 'unreachable' : 'owner-required',
      `${name} does this task. Do it from ${name}, or from the computer linked to it.`)
    if (method === 'tasks.sendBack' || method === SEND_BACK_REVIEW || method === SEND_BACK_REVIEW_ANCHOR) {
      return ctx.nodes.call(node.id, method, [taskId, ...args], through(), { requestId, projectId: task.projectId })
    }
    if (node.state !== 'online' && method === REVIEW_SEND_BACK_RECEIPT) return refuse('offline', `${name} is offline. Reconnect to check whether the review note was recorded.`)
    if (node.state !== 'online') return refuse('offline', `${name} is offline. Its agent can take the task once it is back.`)
    const sync = ctx.get('oplogSync')
    if (sync !== undefined && (await sync.sync(node.id, [projectScope(task.projectId)])).length === 0) {
      return refuse('sync-required', `${name} does not work on this project yet. Add the project there first.`)
    }
    if (stillStarting?.() === false) return startRefused(cancelledStart)
    return ctx.nodes.call(node.id, method, [taskId, ...args], through())
  }
  const startTask = async (id: unknown, origin?: unknown): Promise<unknown> => {
    const taskId = text(id, 'task')
    const task = ctx.projects.task(taskId)
    const from = startsBy()
    const here = async (id: string): Promise<TaskStartResult | void> => {
      try {
        await ctx.work.assignAndStart(id, windowCaller && origin === REGISTERED_WINDOW_START ? { ...from, linkedDeskReview: true } : from)
      } catch (error) {
        if (!coordinate || !(error instanceof Error)) throw error
        const current = ctx.projects.task(id)
        if (current?.dispatchState === 'prerequisite_wait' && current.waitNotice === error.message) {
          return { status: 'held', reason: error.message }
        }
        return startRefused(error.message)
      }
      // The linked owner reports a state even when a desktop caller initiated the start.
      if (!coordinate && host.peer === undefined) return
      const current = ctx.projects.task(id)
      const dispatch = current?.dispatchState
      if (current?.status === 'In progress' && (dispatch === 'queued' || dispatch === 'working')) return { status: dispatch }
      if (current?.planning?.state === 'running') return { status: 'planning' }
      const reason = current?.waitNotice ?? current?.error
      if (dispatch === 'after_update') return { status: 'held', reason: reason ?? 'Starts after the update.' }
      if (dispatch === 'command_retry') return { status: 'held', reason: reason ?? 'Looking for a builder that can run commands.' }
      if (dispatch === 'held' || dispatch === 'prerequisite_wait') {
        return { status: 'held', reason: reason ?? current?.reviewNotice ?? 'Waiting for prerequisites or a builder.' }
      }
      if (!coordinate) return
      return startRefused(reason ?? 'The task did not enter the build queue.')
    }
    const reportResult = (result: unknown): unknown => {
      if (coordinate) return result
      if (field(result, 'status') === 'refused') throw new Error(text(field(result, 'reason'), 'reason'))
      return host.peer === undefined ? undefined : result
    }
    const ownerNode = task?.ownerNode
    const peer = ownerNode === undefined ? undefined : ctx.nodes.list().find(node => node.id === ownerNode)
    if (task === undefined || ownerNode === undefined || ctx.projects.owns(task) || host.peer !== undefined || peer?.state !== 'online') {
      return reportResult(await onOwner(taskId, 'tasks.start', [], here))
    }
    const report = async (pending: PendingTaskStart): Promise<unknown> => {
      const result = await pending.initial
      if (pending.notice !== undefined && pendingStarts.get(taskId) === pending) {
        if (coordinate) return { status: 'held', reason: pending.notice } satisfies TaskStartResult
        throw new Error(pending.notice)
      }
      return reportResult(result)
    }
    const existing = pendingStarts.get(taskId)
    if (existing !== undefined) return report(existing)
    let timer: NodeJS.Timeout | undefined
    const pending: PendingTaskStart = {
      cancel: () => {
        clearTimeout(timer)
        if (pendingStarts.get(taskId) === pending) pendingStarts.delete(taskId)
        cancelStarts.delete(pending.cancel)
      },
    }
    pendingStarts.set(taskId, pending)
    cancelStarts.add(pending.cancel)
    const stillStarting = () => {
      if (pendingStarts.get(taskId) !== pending) return false
      const current = ctx.projects.task(taskId)
      return current !== undefined && current.ownerNode === ownerNode && current.ownerCounter === task.ownerCounter
        && current.agentId === task.agentId && current.status === task.status && current.statusAt === task.statusAt
        && current.dispatchState === task.dispatchState
    }
    const attempt = async (): Promise<unknown> => {
      timer = undefined
      try {
        if (!stillStarting()) return startRefused(cancelledStart)
        const ready = await ctx.projects.computerFolderReadiness(task.projectId, ownerNode)
        if (!stillStarting()) return startRefused(cancelledStart)
        if (ready === true) return await onOwner(taskId, 'tasks.start', [], here, undefined, stillStarting)
        if (ready === false) return startRefused(ctx.projects.folderWait(task.projectId, ownerNode))
        pending.notice = ctx.projects.computerFolderBusy(ownerNode) + ' The start will retry automatically.'
        timer = setTimeout(() => {
          void attempt().then(result => {
            if (field(result, 'status') === 'refused') throw new Error(text(field(result, 'reason'), 'reason'))
          }).catch((error: unknown) => {
            ctx.get('log')?.write('warn', 'task.start_refused', { projectId: task.projectId, taskId, taskCode: task.code,
              by, msg: error instanceof Error ? error.message : String(error) })
          })
        }, START_RETRY_MS).unref()
      } finally {
        if (timer === undefined) pending.cancel()
      }
    }
    pending.initial = attempt()
    return report(pending)
  }
  const finishReviewHere = (id: string, decision: unknown) => typeof decision === 'string'
    ? ctx.work.finishReplacedReview(id, decision, by)
    : ctx.work.finishReplacedReview(id, text(field(decision, 'reason'), 'reason'), by,
      text(field(decision, 'replacementPr'), 'replacement pull request'))
  const finishReview = async (id: string, decision: string | ReplacementReviewDecision): Promise<unknown> => {
    const task = ctx.projects.task(id)
    if (windowCaller && typeof decision !== 'string' && task?.ownerNode !== undefined && !ctx.projects.owns(task)
      && ctx.nodes.list().some(node => node.id === task.ownerNode && node.state === 'online')) {
      try {
        return await ctx.nodes.call(task.ownerNode, FINISH_LINKED_REPLACEMENT,
          [id, decision, replacementReviewRevision(task)], AT_THE_WINDOW)
      } catch (error) {
        // Older owners still need the original project sync and link permissions.
        if (!(error instanceof Error) || error.message !== `Unknown call ${FINISH_LINKED_REPLACEMENT}.`) throw error
      }
    }
    return onOwner(id, FINISH_REVIEW, [decision], taskId => finishReviewHere(taskId, decision))
  }
  /** A project's folder, for git: it must have one. */
  const folderOf = (id: unknown): string => {
    const project = ctx.projects.project(text(id, 'project'))
    if (project === undefined) throw new Error('That project no longer exists.')
    if (project.folder === undefined) throw new Error('This project has no folder yet. Choose one with Work in a folder.')
    return project.folder
  }
  /**
   * What a coordinator asks to set on an agent, checked: only the fields it may set, and a runtime and model from
   * this computer's lists.
   * @param value - the fields it sent.
   * @param current - the agent it edits; undefined when it creates one.
   * @returns the fields to set.
   */
  const coordinatorAgentFields = async (value: unknown, current?: Bot): Promise<Partial<BotDraft>> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('An agent needs its fields.')
    const fields = value as Record<string, unknown>
    const allowed: readonly string[] = current === undefined ? [...COORDINATOR_AGENT_FIELDS, 'avatar', 'effort'] : COORDINATOR_AGENT_FIELDS
    const other = Object.keys(fields).filter(key => !allowed.includes(key))
    if (other.length > 0) {
      throw new Error(`A coordinator cannot set ${other.join(', ')}. Configure these fields in PerkOS Runtime on the computer.`)
    }
    const patch: Partial<BotDraft> = {}
    for (const key of ['name', 'role', 'runtime', 'model', 'instructions'] as const) {
      if (fields[key] !== undefined) patch[key] = text(fields[key], key)
    }
    if (patch.name !== undefined && patch.name.trim() === '') throw new Error('An agent needs a name.')
    const daily = fields['dailyTokens']
    if (daily !== undefined) {
      if (typeof daily !== 'number' || !Number.isInteger(daily) || daily < 1) throw new Error('The daily limit must be a whole number of tokens, above 0.')
      patch.dailyTokens = daily
    }
    if (current === undefined && (patch.name === undefined || patch.runtime === undefined)) throw new Error('A new agent needs a name and a runtime.')
    if (fields.avatar !== undefined) {
      if (typeof fields.avatar !== 'number' || !isAgentAvatar(fields.avatar)) throw new Error('Choose an avatar from the PerkOS catalog.')
      patch.avatar = fields.avatar
    }
    if (patch.runtime === undefined && patch.model === undefined) return patch
    const statuses = await ctx.runtimes.statuses()
    const runtimeId = patch.runtime ?? current?.runtime ?? ''
    const runtime = statuses.find(status => status.id === runtimeId)
    if (runtime === undefined) throw new Error(`This computer has no runtime ${runtimeId}. Choose one of: ${statuses.map(status => status.id).join(', ')}.`)
    // An agent moved to another runtime without a model starts on that runtime's default.
    if (current !== undefined && patch.runtime !== undefined && patch.runtime !== current.runtime && patch.model === undefined) patch.model = ''
    const model = patch.model ?? current?.model ?? ''
    const models = [...new Set([...runtime.models, ...(runtime.modelCatalog ?? []).map(each => each.slug), ...(runtime.defaultModel === '' ? [] : [runtime.defaultModel])])]
    if (model !== '' && !models.includes(model)) {
      throw new Error(`${runtime.label} on this computer has no model ${model}. Choose one of: ${models.join(', ') || 'none listed'}; or leave the model out for its default.`)
    }
    if (fields.effort !== undefined) {
      const effort = text(fields.effort, 'effort')
      const levels = runtime.modelCatalog?.find(entry => entry.slug === (model || runtime.defaultModel))?.effortLevels ?? runtime.effortLevels
      if (!levels?.includes(effort)) throw new Error('Choose a reasoning effort supported by this model.')
      patch.effort = effort
    }
    return patch
  }
  /** The journal of a coordinator creating or editing an agent: who, on which computer, and which fields. */
  const journalAgent = (event: 'agent.created' | 'agent.updated', agent: { id: string; name: string }, fields: readonly string[], computer: { id: string; name: string }): void => {
    ctx.get('log')?.write('info', event, {
      agentId: agent.id,
      data: { computer: computer.name, computerId: computer.id, agent: agent.name, fields: fields.map(each => (each === 'dailyTokens' ? 'daily_limit' : each)) },
      by,
    })
  }
  const thisComputer = (): { id: string; name: string } => {
    const self = ctx.get('nodes')?.self()
    return { id: self?.id ?? '', name: self?.name ?? 'this computer' }
  }
  /** Create an agent here for a coordinator the person let manage agents. */
  const coordinatorCreate = async (value: unknown): Promise<Bot> => {
    const patch = await coordinatorAgentFields(value)
    return withLinkReach('bots.create', [value], newInstructions(patch.name ?? '', patch.instructions ?? ''), () => {
      const bot = ctx.bots.create({ ...patch, name: patch.name ?? '', role: patch.role ?? '', runtime: patch.runtime ?? '', model: patch.model ?? '', instructions: patch.instructions ?? '' })
      journalAgent('agent.created', bot, Object.keys(patch), thisComputer())
      return bot
    })
  }
  /** Edit an agent here for a coordinator the person let manage agents. */
  const coordinatorUpdate = async (id: unknown, value: unknown): Promise<Bot> => {
    const botId = text(id, 'agent')
    const before = ctx.bots.get(botId)
    if (before === undefined) throw new Error('That agent no longer exists.')
    const patch = await coordinatorAgentFields(value, before)
    const current = ctx.bots.get(botId)
    if (current === undefined) throw new Error('That agent no longer exists.')
    const changed = (Object.keys(patch) as Array<keyof typeof patch>).filter(key => patch[key] !== current[key])
    const reach = patch.instructions === undefined ? undefined : instructionsChange(current, patch.instructions)
    return withLinkReach('bots.update', [id, value], reach, () => {
      const bot = ctx.bots.update(current.id, patch)
      journalAgent('agent.updated', bot, changed, thisComputer())
      return bot
    })
  }
  /** Start a terminal tied to this client, so it ends with the client's session. */
  const openTerminal = (cwd: string | undefined, cols: unknown, rows: unknown): string => {
    const id = ctx.terminals.open(cwd, Number(cols), Number(rows))
    opened.add(id)
    return id
  }
  /** The window's own errors: at most 20 a minute, each cut short, journalled as `error.caught`. */
  const reportWindowError = windowErrors(() => ctx.get('log'))
  // The coordinator tool, Home and Sparky use the same reads under the caller's access checks.
  const readWorkload = (projectId: string | undefined, includeOpenTasks = false) => workload({
    async call<T>(method: string, args: unknown[] = []) {
      return await handlers[method]!(...args) as T
    },
  }, projectId, includeOpenTasks)
  // Keep the setters shared with Sparky's confirmed calls behind the transport-specific guards.
  const updateProject = (id: unknown, patch: unknown) => {
    const update = projectPatch(patch)
    if ((update.fixStoppedTasks !== undefined || update.mergeTrain !== undefined || update.routingOrder !== undefined || update.mergingOrder !== undefined
      || update.cleanupFinishedTasks !== undefined || update.cleanupGraceHours !== undefined || update.sanitizeKnowledge !== undefined)
      && (!host.local || agent || coordinate || viewOnly || host.peer !== undefined)) {
      throw new Error(CHANGE_AT_THE_WINDOW)
    }
    return ctx.projects.update(text(id, 'project'), update)
  }
  const projectActions: Record<Exclude<SettingCall[0], 'projects.update'> | 'projects.closeCycle', (...args: unknown[]) => Project> = {
    'projects.closeCycle': (id, cycleId) => ctx.projects.closeCycle(text(id, 'project'), text(cycleId, 'cycle')),
    'projects.setRebalanceWaiting': (id, on) => ctx.projects.setRebalanceWaiting(text(id, 'project'), on === true),
    'projects.setAutoRun': (id, on) => ctx.projects.setAutoRun(text(id, 'project'), on === true),
    'projects.setMergePolicy': (id, paths, maxLines, maxDiff, checkMinutes) => {
      const projectId = text(id, 'project')
      const globs = Array.isArray(paths) ? paths.map(p => text(p, 'glob')) : []
      const lines = typeof maxLines === 'number' ? maxLines : 600
      if (checkMinutes !== undefined) return ctx.projects.setMergePolicy(projectId, globs, lines,
        maxDiff == null || typeof maxDiff === 'number' ? maxDiff ?? undefined : Number.NaN,
        typeof checkMinutes === 'number' ? checkMinutes : Number.NaN)
      return maxDiff === undefined
        ? ctx.projects.setMergePolicy(projectId, globs, lines)
        : ctx.projects.setMergePolicy(projectId, globs, lines, typeof maxDiff === 'number' ? maxDiff : Number.NaN)
    },
    'projects.setReviewLimit': (id, limit) => ctx.projects.setReviewLimit(text(id, 'project'), typeof limit === 'number' ? limit : Number.NaN),
    'projects.setReviewRoundLimit': (id, limit) => {
      return ctx.projects.setReviewRoundLimit(text(id, 'project'), typeof limit === 'number' ? limit : Number.NaN)
    },
    'projects.setLearnAlone': (id, on) => ctx.projects.setLearnAlone(text(id, 'project'), on === true),
    'projects.setSelfRepair': (id, on) => {
      return ctx.projects.setSelfRepair(text(id, 'project'), on === true)
    },
    'projects.setMergeAfterApproval': (id, on) => {
      return ctx.projects.setMergeAfterApproval(text(id, 'project'), on === true)
    },
    'projects.setMerger': (id, value) => {
      const merger = value == null ? undefined : { nodeId: text(field(value, 'nodeId'), 'computer'), agentId: text(field(value, 'agentId'), 'agent'), name: text(field(value, 'name'), 'name') }
      return ctx.projects.setMerger(text(id, 'project'), merger)
    },
    'projects.setRouter': (id, value) => {
      const projectId = text(id, 'project')
      if (value == null) return ctx.projects.setRouter(projectId, null)

      const current = ctx.projects.router(projectId)
      const moves = field(value, 'moves')
      const settings = field(value, 'settings')
      const keepComputer = field(value, 'here') !== true && (moves !== undefined || settings !== undefined)
      const self = keepComputer ? undefined : ctx.nodes.self()
      const computer = self === undefined ? current : { nodeId: self.id, name: self.name }
      if (computer === undefined) throw new Error('Choose a routing computer first.')
      if (moves !== undefined && typeof moves !== 'boolean') throw new Error('Choose whether to move tasks.')
      if (settings !== undefined && (settings === null || typeof settings !== 'object' || Array.isArray(settings))) {
        throw new Error('Choose valid routing settings.')
      }
      const routing = settings === undefined ? current?.settings : { ...current?.settings, ...settings }
      return ctx.projects.setRouter(projectId, {
        ...computer,
        moves: moves ?? (current?.nodeId === computer.nodeId && current.moves === true),
        ...(routing === undefined ? {} : { settings: routing }),
      })
    },
    'projects.setReview': (id, review) => ctx.projects.setReview(text(id, 'project'), review === 'reviewer' ? 'reviewer' : 'person'),
  }
  const projectForAction = (id: unknown): Project => {
    const project = ctx.projects.project(text(id, 'project'))
    if (project === undefined) throw new Error('That project no longer exists.')
    return project
  }
  const deskExport = (id: unknown, options?: DeskExportOptions) => {
    const project = projectForAction(id)
    const origin = ctx.desks.forProject(project.desk)
    const desk = deskFromProject({ project, origin, agents: ctx.bots.list(), options })
    const json = JSON.stringify(JSON.parse(serializeDeskForPublish(desk)), null, 2)
    return { desk, json }
  }
  const previewDeskExport = (id: unknown, value: unknown): DeskExportPreview => {
    if (!windowCaller || !host.saveDesk) throw new Error(NOT_FROM_A_DEVICE)
    const includeInstructions = field(value, 'includeInstructions')
    const asUpdate = field(value, 'asUpdate')
    if ((includeInstructions !== undefined && typeof includeInstructions !== 'boolean')
      || (asUpdate !== undefined && typeof asUpdate !== 'boolean')) throw new Error('Choose valid Desk export options.')
    const { desk, json } = deskExport(id, { includeInstructions, asUpdate })
    if (Buffer.byteLength(json) > MAX_PORTABLE_DESK_BYTES) throw new Error('Choose a Desk file under 256 KiB for sharing.')
    const name = desk.id + (asUpdate === true ? '-v' + desk.version : '') + '.desk.json'
    return { name, json, sha256: createHash('sha256').update(json).digest('hex') }
  }
  const setProjectFolder = (id: string, folder: string): Project => {
    const firstFolder = ctx.projects.project(id)?.folder === undefined
    const updated = ctx.projects.setFolder(id, folder)
    const work = ctx.get('work')
    const project = ctx.projects.project(id) ?? updated
    if (firstFolder && work) {
      // Agents created before a folder was available can now run their first check.
      for (const agent of ctx.bots.list()) {
        if (agent.accessCheck === undefined && (agent.orgId === undefined || agent.orgId === project.orgId)) {
          work.checkAgentAccess(agent.id, project)
        }
      }
    }
    return project
  }
  const requireCoordinator = (): void => {
    if (!coordinate) throw new Error(NOT_FROM_A_DEVICE)
  }
  const localSetting = (handler: Handler): Handler => (...args) => {
    onThisComputer()
    return handler(...args)
  }

  const withAssigneeStatus = (projectId: string, agentId: string | undefined, ownerNode: string | undefined, save: (status?: RouterStatus) => Task | Promise<Task>) => {
    if (host.peer !== undefined || !agentId || !ownerNode || ownerNode === ctx.nodes.self().id) return save()
    if (ctx.projects.project(projectId) === undefined) return save()
    // Use current builder access when the linked computer can report it.
    return ctx.nodes.call(ownerNode, 'router.status', [], through()).then(
      status => save(status as RouterStatus | undefined),
      () => save(), // Silent: assignment can use the last known agent list when the peer cannot report its status.
    )
  }

  const createTask = async (value: unknown, waitNote?: string, requestId?: string) => {
    const projectId = text(field(value, 'projectId'), 'project')
    const draft = { projectId, name: text(field(value, 'name'), 'name'), ...taskPatch(value, coordinate),
      ...(waitNote === undefined ? {} : { waitNote: waitNote.slice(0, 40_000) }) }
    let receipt: { taskId: string; fingerprint: string } | undefined
    if (requestId !== undefined) {
      const actor = host.local ? ['window'] : host.peer !== undefined ? ['peer', host.peer]
        : host.deviceId === undefined ? undefined : ['device', host.deviceId]
      if (actor === undefined || !visibleToCaller(projectId)) throw new Error('A permitted task creation session is required.')
      receipt = {
        taskId: createHash('sha256').update(JSON.stringify(['task-create', ctx.nodes.self().id, actor, projectId, requestId])).digest('hex').slice(0, 32),
        fingerprint: createHash('sha256').update(JSON.stringify(draft)).digest('hex'),
      }
      const replay = ctx.projects.taskForCreationRequest(projectId, receipt)
      if (replay !== undefined) return taskWithWarning(replay)
      if (host.mcp === true && !draft.agentId && !draft.ownerNode && ctx.projects.project(projectId)?.router?.moves !== true) {
        throw new Error('Choose a computer or an agent. This project has no router that moves tasks.')
      }
    }
    if (coordinate && draft.files === undefined) {
      const folder = ctx.projects.project(projectId)?.folder
      if (folder !== undefined) {
        const files = filesNamedInBrief(taskBrief(draft), folder)
        if (files.length > 0) draft.files = files
      }
    }
    if (draft.ownerNode !== undefined || draft.agentId) {
      await ctx.projects.checkTaskComputer(projectId, draft.ownerNode ?? ctx.nodes.self().id)
    }
    return withAssigneeStatus(projectId, draft.agentId, draft.ownerNode, status => taskWithWarning(ctx.projects.createTask(draft, by, receipt, status)))
  }
  const invokeProposal = (...call: CheckedAction['call']): unknown => {
    const [method, ...args] = call
    if (WINDOW_PROJECT_ACTIONS.has(method)) requireWindowSetting()
    if (call[0] === FINISH_REVIEW) return finishReview(call[1], call[2])
    if (call[0] === 'tasks.create') return createTask(call[1], call[1].waitNote)
    if (coordinate && call[0] === 'tasks.start') return startTask(call[1]).then(result => {
      if (field(result, 'status') === 'refused') throw new Error(text(field(result, 'reason'), 'reason'))
    })
    if (call[0] === 'tasks.sendBack' && call[3] !== undefined) return handlers[SEND_BACK_REVIEW]!(call[1], call[2], call[3])
    if (coordinate && Object.hasOwn(projectActions, method)) return projectActions[method as keyof typeof projectActions](...args)
    if (method !== PR_RETRY) return handlers[method]!(...args)
    const [, taskId, owner, token] = call
    const task = ctx.projects.task(taskId)
    if (!task || (task.ownerNode ?? ctx.nodes.self().id) !== owner) throw new Error('The task changed computers. Ask Sparky to check it again.')
    requireWindowApproval()
    return onOwner(taskId, PR_RETRY, [token], id => ctx.oplog.approveAtWindow(id, () =>
      ctx.work.retryPullRequest(id, token, approvalBy('tasks.approve', [id]))))
  }
  const reviewNoteId = (kind: 'review-send-back' | 'review-comment', task: Task, revision: string, note: string, anchor?: ReviewFeedbackAnchor): string => {
    const actor = host.peer !== undefined ? ['link', host.peer, behind?.for]
      : host.local ? ['window', ctx.nodes.self().id]
        : ['device', host.deviceId ?? by]
    return kind + ':' + createHash('sha256')
      .update(JSON.stringify([task.projectId, task.id, actor, revision, note, anchor])).digest('hex')
  }
  const sendBack = (id: unknown, note: unknown, from: Initiator, requestId?: string, delivery?: SendBackDelivery, revision?: string,
    anchor?: ReviewFeedbackAnchor, receiptOnly = false) => {
    const taskId = text(id, 'task')
    const feedback = text(note, 'note').trim()
    if (feedback === '') throw new Error('Say what to change, so the agent knows what to do differently.')
    const task = ctx.projects.task(taskId)
    if (requestId !== undefined) {
      const replay = ctx.nodes.replaySendBack(requestId, taskId, feedback, through())
      if (replay !== undefined) return replay
      if (task !== undefined && ctx.projects.owns(task)) throw new Error('This request ID does not belong to a linked send-back.')
    }
    const cancelReview = (task: Task | undefined) => {
      if (task?.reviewAttempt !== undefined && task.status === 'Review' && task.dispatchState !== 'awaiting_merge' && !hasPendingMergeSubmission(task)) {
        ctx.projects.decide(task.id, {}, from)
      }
    }
    const isCurrent = (current: Task | undefined): boolean => current?.status === 'Review' && reviewDeliveryRevision(current) === revision
    const requireDelivery = (current: Task | undefined): void => {
      if (revision !== undefined && !isCurrent(current)) {
        throw new Error(SEND_BACK_REVIEW_CHANGED)
      }
      if (anchor !== undefined && (current === undefined || !reviewFeedbackAnchorMatches(current, anchor)
        || (anchor.kind !== 'criterion' && protectedPath(anchor.path)))) {
        throw new Error('This review reference is no longer available. Open the current review before asking for changes.')
      }
    }
    if (task === undefined) throw new Error('That task no longer exists.')
    // A caller with a newer board may only retrieve a receipt from the owner.
    const querying = receiptOnly || (revision !== undefined && !ctx.projects.owns(task) && !isCurrent(task))
    const method = querying ? REVIEW_SEND_BACK_RECEIPT : revision === undefined ? 'tasks.sendBack'
      : anchor === undefined ? SEND_BACK_REVIEW : SEND_BACK_REVIEW_ANCHOR
    const args = revision === undefined ? [feedback] : anchor === undefined ? [feedback, revision] : [feedback, revision, anchor]
    if (!ctx.projects.owns(task) && !querying) {
      requireDelivery(task)
      if (revision === undefined) cancelReview(task)
    }
    return onOwner(taskId, method, args, async taskId => {
      // The note and the decision are stored together. A lost response or a
      // restart can recover the receipt without repeating the task transition.
      const noteId = revision === undefined ? undefined : reviewNoteId('review-send-back', task, revision, feedback, anchor)
      const receipt = (current: Task | undefined): ReviewSendBackReceipt | undefined => {
        if (noteId === undefined || current?.projectId !== task.projectId) return undefined
        const note = current.notes?.find(note => note.id === noteId && note.kind === 'send-back' && note.reviewRevision === revision)
        return note === undefined ? undefined : { status: 'recorded', noteId, at: note.at }
      }
      const authorizedTask = (): Task | undefined => {
        const current = ctx.projects.task(taskId)
        if (revision === undefined) return current
        if (current === undefined || current.projectId !== task.projectId || !ctx.projects.owns(current)) {
          throw new Error(SEND_BACK_REVIEW_CHANGED)
        }
        if (host.peer !== undefined) {
          const grant = linkGrants.get(ctx.root)?.(host.peer)
          if (grant === undefined || !linkCall(ctx, grant, method, [taskId, ...args]).allowed) {
            throw new Error('This link may not send this review back.')
          }
        }
        return current
      }
      const legacyApplied = () => delivery !== undefined && ctx.projects.task(taskId)?.notes?.some(note => note.id === delivery.noteId)
      const initial = authorizedTask()
      const saved = receipt(initial)
      if (saved !== undefined || legacyApplied()) return saved
      if (querying) throw new Error(SEND_BACK_REVIEW_CHANGED)
      requireDelivery(initial)
      if (hasPendingMergeSubmission(initial)) throw new Error(MERGE_RESULT_UNCONFIRMED)
      const editing = ctx.work.finishTaskEditing(taskId)
      if (editing) await editing
      const checked = authorizedTask()
      const editedReceipt = receipt(checked)
      if (editedReceipt !== undefined) return editedReceipt
      requireDelivery(checked)
      const gitMatches = anchor?.kind !== 'git-line' || (checked !== undefined && await gitReviewLineMatches(checked, anchor))
      const current = authorizedTask()
      const verifiedReceipt = receipt(current)
      if (verifiedReceipt !== undefined) return verifiedReceipt
      requireDelivery(current)
      if (hasPendingMergeSubmission(current)) throw new Error(MERGE_RESULT_UNCONFIRMED)
      if (anchor?.kind === 'git-line' && current?.worktree !== checked?.worktree) throw new Error(SEND_BACK_REVIEW_CHANGED)
      if (!gitMatches) throw new Error('This diff line changed or is unavailable. Refresh the current review before asking for changes.')
      cancelReview(current)
      try {
        // Use fresh review rounds, as when the person sends a task back.
        ctx.work.sendBack(taskId, feedback, 'person', from, undefined, revision === undefined ? delivery : { noteId, reviewRevision: revision, reviewAnchor: anchor })
      } catch (error) {
        const latest = ctx.projects.task(taskId)
        const result = receipt(latest)
        if (result !== undefined || legacyApplied()) return result
        if (!(error instanceof Error && error.message.startsWith('Waits for ') && latest?.status === 'Backlog'
          && latest.feedback === reviewFeedbackText(feedback, anchor).slice(0, 4000)
          && waitingFor(ctx.projects.board(latest.projectId)).get(taskId)?.length)) throw error
      }
      return receipt(ctx.projects.task(taskId))
    }, requestId)
  }
  const proposalWindow = host.local && !agent && !viewOnly && host.peer === undefined ? {
    by, invoke: invokeProposal,
    fix: (...call: CheckedAction['call']) => {
      const from = { kind: 'sparky' } as const
      if (call[0] === 'tasks.update') return saveTaskUpdate(call[1], taskPatch(call[2]), from, call[3])
      if (call[0] === 'tasks.sendBack') return sendBack(call[1], call[2], from)
      throw new Error('Only a stopped-task fix can run automatically.')
    },
  } : undefined
  const deskAnswers = (value: unknown) => {
    const version = field(value, 'version')
    const selected = field(value, 'release')
    const release = selected === undefined ? undefined : { tag: text(field(selected, 'tag'), 'release tag'), commit: text(field(selected, 'commit'), 'release commit') }
    return { deskId: text(field(value, 'deskId'), 'desk'), version: typeof version === 'number' ? version : undefined,
      ...(release === undefined ? {} : { release }), orgId: text(field(value, 'orgId'), 'business'), answers: field(value, 'answers'),
      firstTask: field(value, 'firstTask'), atTheWindow: windowCaller }
  }
  const handlers: Record<string, Handler> = {
    ...sessionWork(ctx, host, () => !disposed),
    'notices.test': () => {
      if (!host.local || host.testNotice === undefined) throw new Error('Send a test notice from the desktop app on this computer.')
      console.info('[notice] Test requested')
      host.testNotice()
    },
    'windows.open': projectId => {
      if (!host.local || host.openWindow === undefined) throw new Error('Open a project window from the desktop app on this computer.')
      host.openWindow(projectForAction(projectId).id)
    },
    'reports.digest': (projectId, sinceMs) => {
      const until = Date.now()
      if (sinceMs != null && (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs))) throw new Error('The start time must be a timestamp in milliseconds.')
      return projectDigests(ctx, optionalText(projectId, 'project'), sinceMs ?? until - DIGEST_DAY_MS, until)
    },
    'reports.dailyHour': () => dailyHour(ctx.db.dataDir),
    'reports.setDailyHour': hour => setDailyHour(ctx.db.dataDir, hour),
    'notices.prefs': () => ({ ...ctx.profile.noticePrefs(), ...webhookPrefs() }),
    'notices.setPrefs': patch => {
      const address = field(patch, 'webhookUrl')
      if (address !== undefined) {
        if (!canSetNoticeWebhook) throw new Error(NOT_FROM_A_DEVICE)
        saveNoticeWebhookUrl(ctx.db.dataDir, parseNoticeWebhookUrl(address))
      }
      const prefs = Object.fromEntries(NOTICE_KINDS.flatMap(({ id }) => (typeof field(patch, id) === 'boolean' ? [[id, field(patch, id)]] : [])))
      return { ...ctx.profile.setNoticePrefs(prefs), ...webhookPrefs() }
    },
    'bots.list': () => {
      const bots = ctx.bots.list()
      const runtimes = ctx.get?.('runtimes')?.known?.()
      if (!runtimes?.length) return bots
      return bots.map(bot => {
        const routeClass = modelRouteClass(runtimes.find(runtime => runtime.id === bot.runtime), bot.model)
        return routeClass === undefined ? bot : { ...bot, routeClass }
      })
    },
    'bots.checkAccess': (id, projectId) => {
      if (!host.local && (behind?.for.kind !== 'person' || device)) throw new Error(NOT_FROM_A_DEVICE)
      const project = projectId == null ? undefined : projectForAction(projectId)
      if (project && !visibleToCaller(project.id)) throw new Error('That project is unavailable on this link.')
      ctx.work.checkAgentAccess(text(id, 'agent'), project)
    },
    'bots.create': value => {
      const bot = draft(value)
      return withLinkReach('bots.create', [value], newInstructions(bot.name, bot.instructions), () => ctx.bots.create(bot))
    },
    'bots.copy': (id, names) => {
      if (!host.local && behind?.for.kind !== 'person') throw new Error(NOT_FROM_A_DEVICE)
      const copies = ctx.bots.copy(text(id, 'source agent'), names)
      for (const bot of copies) journalAgent('agent.created', bot, ['name', 'role', 'runtime', 'model', 'instructions', 'dailyTokens'], thisComputer())
      return copies
    },
    'bots.creationOptions': () => ({ avatar: true, effort: true }),
    'bots.update': (id, patch) => {
      const botId = text(id, 'id')
      const current = ctx.bots.get(botId)
      const update = draft({ ...current, ...(patch as object) })
      const reach = current === undefined ? undefined : instructionsChange(current, update.instructions)
      return withLinkReach('bots.update', [id, patch], reach, () => {
        const latest = ctx.bots.get(botId)
        return ctx.bots.update(botId, latest === current ? update : draft({ ...latest, ...(patch as object) }))
      })
    },
    'bots.remove': id => ctx.bots.remove(text(id, 'id')),
    'runtimes.list': () => ctx.runtimes.statuses(),
    'runtimes.act': (runtimeId, actionId) => {
      onThisComputer()
      return ctx.runtimes.act(text(runtimeId, 'runtime'), text(actionId, 'action'))
    },
    'runtimes.refresh': () => ctx.runtimes.refresh(undefined, true),
    'runtimes.trustedRoutes': () => trustedRoutes(ctx.db.dataDir),
    'runtimes.setTrustedRoute': (route, trusted) => setTrustedRoute(ctx.db.dataDir, route, trusted),
    'orgs.list': () => ({ orgs: ctx.orgs.list(), activeOrgId: ctx.orgs.active() }),
    'orgs.create': name => ctx.orgs.create(text(name, 'name')),
    'orgs.rename': (id, name) => ctx.orgs.rename(text(id, 'business'), text(name, 'name')),
    'orgs.setActive': id => ctx.orgs.setActive(text(id, 'business')),
    'desks.list': async () => (await ctx.desks.picker()).desks,
    'desks.picker': () => ctx.desks.picker(),
    'desks.reusableProfiles': id => {
      requireWindowSetting()
      return ctx.desks.reusableProfiles(text(id, 'project'))
    },
    'desks.profilePreview': (id, seatId, agentId) => {
      requireWindowSetting()
      return ctx.desks.profilePreview(text(id, 'project'), text(seatId, 'seat'), text(agentId, 'agent'))
    },
    'desks.assignProfile': (id, seatId, agentId, revision) => {
      requireWindowSetting()
      return ctx.desks.assignProfile(text(id, 'project'), text(seatId, 'seat'), text(agentId, 'agent'), text(revision, 'permission preview'))
    },
    'desks.pluginReviews': (id, lock, action) => {
      if (!host.local && (behind?.for.kind !== 'person' || device)) throw new Error(NOT_AT_THE_WINDOW)
      const projectId = text(id, 'project')
      if (!visibleToCaller(projectId)) throw new Error('This project stays on its own computer.')
      const expectedLock = text(lock, 'desk lock')
      if (action === undefined) return ctx.desks.pluginReviews(projectId, expectedLock)
      const kind = field(action, 'kind')
      if (kind !== 'approve' && kind !== 'decline' && kind !== 'recheck') throw new Error('Unknown plugin review action.')
      const plugin = text(field(action, 'id'), 'plugin')
      const token = field(action, 'token')
      return ctx.desks.pluginReviews(projectId, expectedLock, kind === 'recheck' && token === undefined
        ? { kind, id: plugin }
        : { kind, id: plugin, token: text(token, 'plugin review') })
    },
    // Keep the descriptor as an object on the wire for existing clients.
    'desks.get': async (id, version) => {
      const deskId = text(id, 'desk')
      if (isDeskImport(deskId) && (!host.local || host.peer !== undefined)) throw new Error(NOT_FROM_A_DEVICE)
      return JSON.parse(serializeDeskForPublish(await ctx.desks.chosenDesk(deskId, typeof version === 'number' ? version : undefined)))
    },
    'desks.importFile': async () => {
      if (!host.local || !host.pickDesk) throw new Error(NOT_FROM_A_DEVICE)
      const path = await host.pickDesk()
      if (path !== undefined) return ctx.desks.importFile(path)
    },
    'desks.updateFromFile': (id, preview, approved) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      if (approved !== undefined && (typeof approved !== 'number' || !Number.isSafeInteger(approved) || approved < 1)) {
        throw new Error('Review the Desk update before applying it.')
      }
      return ctx.desks.updateFromFile(projectForAction(id).id, text(preview, 'Desk preview'), approved)
    },
    'desks.pickFolder': async () => {
      const folder = await host.pickFolder(undefined)
      return folder === undefined ? undefined : ctx.desks.look(folder)
    },
    'desks.look': path => ctx.desks.look(text(path, 'folder')),
    'desks.activationSummary': () => {
      requireWindowSetting()
      return ctx.desks.activationSummary()
    },
    // Only at this computer's own window are who merges, merging after approval and stuck work the person's to choose.
    'desks.create': value => {
      const input = deskAnswers(value)
      if (isDeskImport(input.deskId) && !input.atTheWindow) throw new Error(NOT_FROM_A_DEVICE)
      if (confirmLinkReach === undefined) return ctx.desks.create(input)
      return Promise.resolve(ctx.desks.chosenDesk(input.deskId, undefined, false)).then(desk => {
        const pinnedRelease = typeof desk.release === 'object' ? desk.release : undefined
        if ((input.version !== undefined && input.version !== desk.version) ||
          (input.release !== undefined && (input.release.tag !== pinnedRelease?.tag || input.release.commit !== pinnedRelease?.commit))) {
          throw new Error('This desk has changed. Open the desk again to start a project.')
        }
        if (desk.columns) throw new Error('Create custom boards in PerkOS Runtime on this computer.')
        const answers = checkAnswers(desk, input.answers)
        const merger = answers.power['project.merger']
        if (merger != null || answers.power['project.mergeAfterApproval'] === true || answers.power['project.selfRepair'] === false
          || answers.power['project.review'] === 'person' || answers.power['project.allow']?.length) throw new Error(AT_THE_COMPUTER)
        const folder = answerFor(desk, answers, 'project.folder')
        const details = [
          ...(folder === undefined ? [] : [`Folder ${JSON.stringify(folder)}`]),
          ...(answers.power['project.access'] === 'full' ? ['Full access'] : []),
          ...Object.values(answers.seats).flatMap(answer => {
            if (!('create' in answer)) return []
            const instructions = answer.create.instructions?.trim().slice(0, 8000)
            return instructions ? [`Instructions for ${JSON.stringify(answer.create.name)}:\n${instructions}`] : []
          }),
        ]
        const reach = details.length === 0 ? undefined : {
          summary: `Set agent access and instructions while creating a project from ${JSON.stringify(desk.name)}?`, detail: details.join('\n'),
        }
        return withLinkReach('desks.create', [value], reach, () => ctx.desks.create({ ...input, version: desk.version, release: pinnedRelease }))
      })
    },
    'projects.exportAudit': async id => {
      if (!host.local || !host.saveAudit) throw new Error(NOT_FROM_A_DEVICE)
      const audit = await projectAudit(ctx, text(id, 'project'))
      return host.saveAudit('project-audit.json', JSON.stringify(audit, null, 2))
    },
    'projects.exportDesk': async id => {
      if (!host.local || !host.saveDesk) throw new Error(NOT_FROM_A_DEVICE)
      const { desk, json } = deskExport(id)
      return host.saveDesk(desk.id + '.desk.json', json)
    },
    'projects.previewDeskExport': previewDeskExport,
    'projects.saveDeskExport': async (id, value, digest) => {
      if (!windowCaller || !host.saveDesk) throw new Error(NOT_FROM_A_DEVICE)
      const preview = previewDeskExport(id, value)
      if (digest !== preview.sha256) throw new Error('The Desk changed after preview. Refresh the preview before saving.')
      return host.saveDesk(preview.name, preview.json)
    },
    'listeners.list': id => ctx.listeners.list(text(id, 'project')),
    'listeners.save': (id, value) => {
      const listenerId = optionalText(field(value, 'id'), 'listener')
      const action = field(value, 'action')
      const kind = field(action, 'kind')
      const inputSource = field(value, 'source')
      const source = field(inputSource, 'kind')
      if (source === 'cloud-webhook') {
        const availability = ctx.listeners.cloud.availability()
        if (availability.state === 'unavailable') throw new Error(availability.reason)
      }
      if ((source !== 'local-webhook' && source !== 'github' && source !== 'email') || (kind !== 'board-task' && kind !== 'wake-sparky')) {
        throw new Error('Choose a local webhook and a supported listener action.')
      }
      const projectId = text(id, 'project')
      const draft = {
        ...(listenerId === undefined ? {} : { id: listenerId }),
        name: text(field(value, 'name'), 'name'),
        source: source === 'email' ? { kind: source, inboxId: text(field(inputSource, 'inboxId'), 'inbox') } : { kind: source },
        rule: text(field(value, 'rule'), 'rule'),
        action: kind === 'board-task'
          ? { kind, agentId: text(field(action, 'agentId'), 'agent'), prompt: text(field(action, 'prompt'), 'instructions') }
          : { kind, prompt: text(field(action, 'prompt'), 'instructions') },
      } satisfies import('../shared/contract').ListenerDraft
      if (source === 'email') return ctx.listeners.saveMail(projectId, draft)
      return source === 'github' ? ctx.listeners.saveGitHub(projectId, draft) : ctx.listeners.save(projectId, draft)
    },
    'listeners.pause': (projectId, id, paused) => {
      if (typeof paused !== 'boolean') throw new Error('Choose whether to pause the listener.')
      return ctx.listeners.pause(text(projectId, 'project'), text(id, 'listener'), paused)
    },
    'listeners.test': (projectId, id, sample) => ctx.listeners.test(text(projectId, 'project'), text(id, 'listener'), sample),
    'listeners.log': (projectId, id) => ctx.listeners.log(text(projectId, 'project'), text(id, 'listener')),
    'listeners.endpoint': (projectId, id) => ctx.listenerWebhook.endpoint(text(projectId, 'project'), text(id, 'listener')),
    'listeners.rotateKey': (projectId, id) => ctx.listenerWebhook.rotateKey(text(projectId, 'project'), text(id, 'listener')),
    'listeners.remove': (projectId, id) => ctx.listeners.remove(text(projectId, 'project'), text(id, 'listener')),
    'routines.list': id => ctx.projects.routines(text(id, 'project')),
    'routines.supportsDeliveryFiles': () => true,
    'routines.save': async (id, value) => {
      const projectId = text(id, 'project')
      const routineId = optionalText(field(value, 'id'), 'routine')
      const routine = readRoutine(projectId, routineId ?? '', {
        name: field(value, 'name'), prompt: field(value, 'prompt'), acceptance: field(value, 'acceptance'), files: field(value, 'files'),
        agentId: field(value, 'agentId'), ownerNode: field(value, 'ownerNode'), every: field(value, 'every'),
        enabled: field(value, 'enabled'), createdAt: 0,
      })
      if (!routine) throw new Error('Invalid routine.')
      const { id: _id, createdAt: _createdAt, ...draft } = routine
      const { agentId, ownerNode } = draft
      const localOwner = ownerNode === ctx.nodes.self().id
      const exists = localOwner ? ctx.bots.get(agentId) !== undefined
        : (await ctx.nodes.call(ownerNode, 'bots.list', [], through()) as Bot[]).some(bot => bot.id === agentId)
      if (!exists) throw new Error('That agent does not exist on the selected computer.')
      const files = draft.files ?? (routineId === undefined ? undefined : ctx.oplog.get(projectScope(projectId), ROUTINE, routineId)?.files)
      if (draft.enabled && !localOwner && Array.isArray(files) && files.length > 0) {
        // Silent: An older or unavailable peer cannot confirm support, so keep delivery files disabled.
        const supported = await ctx.nodes.call(ownerNode, 'routines.supportsDeliveryFiles', [], through()).catch(() => false)
        if (supported !== true) throw new Error('The selected computer could not confirm support for routine delivery files.')
      }
      return ctx.projects.saveRoutine({ ...draft, ...(routineId === undefined ? {} : { id: routineId }) })
    },
    'routines.remove': (id, routineId) => ctx.projects.removeRoutine(text(id, 'project'), text(routineId, 'routine')),
    'projects.list': () => ctx.projects.list().filter(project => visibleToCaller(project.id)),
    'projects.create': value => {
      const project = ctx.projects.create({
        orgId: text(field(value, 'orgId'), 'business'),
        name: text(field(value, 'name'), 'name'),
        ...(typeof field(value, 'goal') === 'string' ? { goal: field(value, 'goal') as string } : {}),
      })
      return ctx.projects.initializeTaskRouting(project.id, undefined, windowCaller)
    },
    'projects.update': updateProject,
    // Window only (see `WINDOW_ONLY`): a paired phone or browser, or a linked computer, never frees this computer's disk.
    'projects.decideCleanup': (id, offer, decision) => {
      if (coordinate) throw new Error(COORDINATOR_CANNOT_APPROVE)
      if (decision !== 'clean' && decision !== 'keep') throw new Error('Choose Clean up or Keep.')
      ctx.projects.decideCleanup(text(id, 'project'), text(offer, 'cleanup offer'), decision)
    },
    'projects.remove': id => {
      if (coordinate) {
        if (!paired) throw new Error(COORDINATOR_NO_LINKED_PROJECT_REMOVAL)
        if (host.removeProjects !== true) throw new Error(COORDINATOR_NO_PROJECT_REMOVAL)
      }
      const projectId = text(id, 'project')
      ctx.projects.assertProjectRemovable(projectId)
      for (const task of ctx.projects.board(projectId)) ctx.work.stop(task.id)
      ctx.projectChat.remove(projectId)
      ctx.projects.remove(projectId)
    },
    'projects.plan': id => ctx.work.plan(text(id, 'project')),
    'projects.overview': () => Promise.all(ctx.home.projects().map(async project => ({
      ...project,
      folderReady: project.folderProvisioning
        ? (await ctx.projects.folderReadiness(project.projectId))?.status === 'ready'
        : ctx.projects.readyFolder(project.projectId) !== undefined,
    }))),
    'projects.folderReady': (id, origin, checkTasks) => {
      const projectId = text(id, 'project')
      const expected = origin == null ? undefined : text(origin, 'repository identity')
      const work = ctx.get('work')
      const ready = !work?.githubAccessBlocked(projectId) && ctx.projects.readyFolder(projectId, expected) !== undefined
      if (!ready || !work || host.peer === undefined || behind?.for.kind !== 'sparky' || !Array.isArray(checkTasks)
        || !checkTasks.length || checkTasks.length > FOLDER_READY_ACCESS_CHECK_LIMIT) return ready
      const grant = linkGrants.get(ctx.root)?.(host.peer)
      if (grant?.agents !== 'all' || !linkCall(ctx, grant, 'projects.folderReady', [projectId, origin]).allowed) return ready
      const ownerNode = ctx.nodes.self().id
      const checks = [...new Set(checkTasks)].flatMap(taskId => {
        if (typeof taskId !== 'string' || taskId.length > 128) return []
        const task = ctx.projects.task(taskId, projectId)
        if (task?.projectId !== projectId || task.ownerNode !== ownerNode || task.waitNotice === undefined) return []
        const retryAt = work.accessCheckRetryAt(task)
        return retryAt === undefined ? [] : [{ taskId, ownerCounter: task.ownerCounter ?? 0, notice: task.waitNotice, retryAt }]
      })
      return { ready: true, ownerNode, projectId, checks } satisfies FolderReadyAccessChecks
    },
    'projects.adopt': value => {
      const plainFolderHost = field(value, 'plainFolderHost')
      const { folder: _folder, ...adopted } = ctx.projects.adopt({
        id: text(field(value, 'id'), 'project'),
        ...(field(value, 'localWorkflow') === true || field(value, 'boardColumnsEnabled') === true
          || Array.isArray(field(value, 'boardColumns')) || Array.isArray(field(field(field(value, 'desk'), 'descriptor'), 'columns'))
          ? { localWorkflow: true } : {}),
        name: text(field(value, 'name'), 'name'),
        ...(typeof field(value, 'goal') === 'string' ? { goal: field(value, 'goal') as string } : {}),
        ...(typeof field(value, 'business') === 'string' ? { business: field(value, 'business') as string } : {}),
        repository: field(value, 'repository'),
        ...(typeof plainFolderHost === 'string' && /^[^:\s]+$/.test(plainFolderHost) ? { plainFolderHost } : {}),
      // The lender is the authenticated link that asked, never a field of the request: only a computer this one
      // gave a full grant may ask (see link-permission), and the window or a coordinator here records none.
      }, host.peer)
      if (adopted.repository !== undefined && _folder === undefined) ctx.get('sparkyDesk')?.suggestProjectFolder(adopted.id)
      return adopted
    },
    'projects.shareRepository': async (id, revision) => {
      const projectId = text(id, 'project')
      if (!await ctx.projects.resolveRepository(projectId, { replaceRevision: typeof revision === 'number' ? revision : undefined })) {
        throw new Error('Choose a shared project with a local checkout.')
      }
      return ctx.projects.project(projectId)
    },
    'projects.folderReadiness': id => {
      const projectId = text(id, 'project')
      return visibleToCaller(projectId) ? ctx.projects.folderReadiness(projectId) : undefined
    },
    'projects.folderPreview': (id, destination) => {
      const caller = desktopCaller()
      return ctx.projects.offerProjectFolder(text(id, 'project'), optionalText(destination, 'folder'), caller)
    },
    'projects.folderStart': (id, consent) => {
      const caller = desktopCaller()
      const projectId = text(id, 'project'), token = text(consent, 'folder consent')
      // An unknown consent is refused by the start itself, before anything is set up.
      const destination = ctx.projects.projectFolderDestination(projectId, token, caller)
      return withLinkReach('projects.folderStart', [id, consent], destination === undefined ? undefined : {
        summary: `Set up a project folder for ${JSON.stringify(ctx.projects.project(projectId)?.name ?? projectId)}?`,
        detail: JSON.stringify(destination),
      }, () => ctx.projects.startProjectFolder(projectId, token, caller))
    },
    'projects.folderJob': id => {
      desktopCaller()
      return ctx.projects.projectFolderJob(text(id, 'project'))
    },
    'projects.folderCancel': (id, jobId) => {
      desktopCaller()
      return ctx.projects.cancelProjectFolder(text(id, 'project'), text(jobId, 'folder job'))
    },
    'projects.folderDecide': (id, proposalId, accept) => {
      desktopCaller()
      if (typeof accept !== 'boolean') throw new Error('Choose Do it or Cancel.')
      const projectId = text(id, 'project'), proposal = text(proposalId, 'proposal')
      return withLinkReach('projects.folderDecide', [id, proposalId, accept], accept ? {
        summary: `Approve the proposed project folder for ${JSON.stringify(ctx.projects.project(projectId)?.name ?? projectId)}?`,
      } : undefined, () => ctx.sparkyDesk.decideFolderProposal(projectId, proposal, accept))
    },
    'projects.pickFolder': async (id, preview) => {
      const projectId = text(id, 'project')
      const folder = await host.pickFolder(ctx.projects.project(projectId)?.folder)
      if (folder === undefined) return undefined
      if (preview !== true) setProjectFolder(projectId, folder)
      return folder
    },
    'projects.setFolderPath': (id, path, picked) => {
      const project = projectForAction(id)
      const typed = text(path, 'folder')
      if (picked === true) onThisComputer()
      const folder = picked === true ? typed : checkFolderPath(typed)
      return withLinkReach('projects.setFolderPath', [id, path, picked], folder === project.folder ? undefined : {
        summary: `Set the project folder for ${JSON.stringify(project.name)}?`, detail: JSON.stringify(folder),
      }, () => setProjectFolder(project.id, folder).folder)
    },
    'projects.clearFolder': id => {
      ctx.projects.setFolder(text(id, 'project'), undefined)
    },
    'projects.git.status': id => gitStatus(folderOf(id)),
    'projects.git.diff': (id, path) => gitDiff(folderOf(id), optionalText(path, 'file')),
    'projects.git.branch': (id, name) => gitBranch(folderOf(id), text(name, 'branch')),
    'projects.git.commit': (id, message, paths) => {
      if (paths !== undefined && !Array.isArray(paths)) throw new Error('Commit paths must be a list.')
      return gitCommit(folderOf(id), text(message, 'message'), paths?.map(path => text(path, 'path')))
    },
    'projects.git.push': id => gitPush(folderOf(id)),
    'projects.git.pull': id => gitPull(folderOf(id)),
    'projects.git.pullRequest': id => gitPullRequest(folderOf(id)),
    'projects.git.openPullRequest': (id, title, body) => gitOpenPullRequest(folderOf(id), text(title, 'title'), optionalText(body, 'description') ?? ''),
    ...projectActions,
    'projects.setMergePolicy': (...args) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      return projectActions['projects.setMergePolicy'](...args)
    },
    'projects.setReviewRoundLimit': localSetting(projectActions['projects.setReviewRoundLimit']),
    'projects.setLearnAlone': localSetting(projectActions['projects.setLearnAlone']),
    'projects.setSelfRepair': localSetting(projectActions['projects.setSelfRepair']),
    'projects.setMergeAfterApproval': (...args) => {
      requireWindowSetting()
      return projectActions['projects.setMergeAfterApproval'](...args)
    },
    'projects.setMerger': (...args) => {
      requireWindowSetting()
      return projectActions['projects.setMerger'](...args)
    },
    'projects.setReview': (...args) => {
      requireWindowSetting()
      return projectActions['projects.setReview'](...args)
    },
    'kernelExecution.view': id => {
      requireWindowSetting()
      return ctx.get('kernelExecution')?.view(text(id, 'project')) ?? { available: false, runs: [], admissions: [] }
    },
    'kernelExecution.previewCloudTransfer': id => {
      requireWindowSetting()
      if (host.mcp) throw new Error(NOT_FROM_A_DEVICE)
      if (!ctx.get('kernelExecution')) throw new Error('Configure Kernel before previewing a Cloud transfer.')
      return ctx.kernelExecution.previewCloudTransfer(text(id, 'project'))
    },
    'kernelExecution.confirmCloudTransferPreview': (id, revision) => {
      requireWindowSetting()
      if (!host.confirmCloudTransferPreview || !ctx.get('kernelExecution')) throw new Error('Confirm the Cloud preview from the desktop window.')
      return ctx.kernelExecution.confirmCloudTransferPreview(text(id, 'project'), text(revision, 'preview revision'), host.confirmCloudTransferPreview)
    },
    'kernelExecution.reserveCloudTransfer': (id, revision) => {
      requireWindowSetting()
      if (!host.confirmCloudTransferReservation || !ctx.get('kernelExecution')) {
        throw new Error('Confirm the Cloud reservation from the desktop window.')
      }
      return ctx.kernelExecution.reserveCloudTransfer(text(id, 'project'), text(revision, 'preview revision'), host.confirmCloudTransferReservation)
    },
    'kernelExecution.selectCloudTransferTask': (id, revision) => {
      requireWindowSetting()
      if (host.mcp || !host.confirmCloudTransferTask || !ctx.get('kernelExecution')) throw new Error(NOT_FROM_A_DEVICE)
      return ctx.kernelExecution.selectCloudTransferTask(text(id, 'project'), text(revision, 'task selection'), host.confirmCloudTransferTask)
    },
    'kernelExecution.openCloudArchiveApproval': (id, revision) => {
      requireWindowSetting()
      if (host.mcp || !ctx.get('kernelExecution')) throw new Error(NOT_FROM_A_DEVICE)
      return ctx.kernelExecution.openCloudArchiveApproval(text(id, 'project'), text(revision, 'task selection'))
    },
    'kernelExecution.loadCloudTransferArchive': (id, revision) => {
      requireWindowSetting()
      if (host.mcp || !ctx.get('kernelExecution')) throw new Error(NOT_FROM_A_DEVICE)
      return ctx.kernelExecution.loadCloudTransferArchive(text(id, 'project'), text(revision, 'task selection'))
    },
    'kernelExecution.cloudStagingApproval': (id, revision, action) => {
      requireWindowSetting()
      if (host.mcp || !ctx.get('kernelExecution')) throw new Error(NOT_FROM_A_DEVICE)
      if (action !== 'open' && action !== 'check') throw new Error('Choose whether to open or check staging approval.')
      return ctx.kernelExecution.cloudStagingApproval(text(id, 'project'), text(revision, 'task selection'), action)
    },
    'kernelExecution.cancelCloudTransferApproval': (id, revision) => {
      requireWindowSetting()
      return ctx.get('kernelExecution')?.cancelCloudTransferApproval(text(id, 'project'), text(revision, 'preview revision')) ?? false
    },
    'kernelExecution.provisionCloudReservationKey': id => {
      requireWindowSetting()
      if (host.mcp || !host.provisionCloudReservationKey) throw new Error(NOT_FROM_A_DEVICE)
      return host.provisionCloudReservationKey(text(id, 'project'))
    },
    'kernelExecution.start': (id, taskId, revision) => {
      requireWindowSetting()
      if (typeof revision !== 'number' || !ctx.get('kernelExecution')) throw new Error('Configure Kernel before starting a run.')
      return ctx.kernelExecution.start(text(id, 'project'), text(taskId, 'Kernel task'), revision)
    },
    'kernelExecution.retryDetails': (id, runId) => {
      requireWindowSetting()
      if (!ctx.get('kernelExecution')) throw new Error('Configure Kernel before preparing a retry.')
      return ctx.kernelExecution.retryDetails(text(id, 'project'), text(runId, 'Kernel run'))
    },
    'kernelExecution.retry': (id, runId, taskId, revision) => {
      requireWindowSetting()
      if (typeof revision !== 'number' || !ctx.get('kernelExecution')) throw new Error('Configure Kernel and enter the current task revision.')
      return ctx.kernelExecution.retry(text(id, 'project'), text(runId, 'Kernel run'), text(taskId, 'Kernel task'), revision)
    },
    'kernelExecution.cloudBoard': (id, taskId) => {
      requireWindowSetting()
      return ctx.get('kernelExecution')?.cloudBoardView(text(id, 'project'), text(taskId, 'task'))
    },
    'kernelExecution.startCloudBoard': (id, taskId, revision) => {
      requireWindowSetting()
      if (!ctx.get('kernelExecution')) throw new Error('Configure a Cloud execution for this card.')
      return ctx.kernelExecution.startCloudBoard(text(id, 'project'), text(taskId, 'task'), text(revision, 'binding revision'))
    },
    'kernelExecution.openCloudReviewPlan': (id, taskId, selection) => {
      requireWindowSetting()
      const generation = field(selection, 'generation')
      const revision = field(selection, 'revision')
      if (selection !== undefined && (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1 ||
        typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1)) return
      return ctx.get('kernelExecution')?.openCloudReviewPlan(text(id, 'project'), text(taskId, 'task'),
        typeof generation === 'number' && typeof revision === 'number' ? { generation, revision } : undefined)
    },
    'kernelExecution.follow': (id, runId, replay) => {
      requireWindowSetting()
      if (!ctx.get('kernelExecution')) throw new Error('Configure Kernel before following a run.')
      ctx.kernelExecution.follow(text(id, 'project'), text(runId, 'Kernel run'), replay === true)
    },
    'projects.getSettings': id => projectSettings(projectForAction(id)),
    'projects.changeSetting': (id, change) => {
      requireCoordinator()
      if (change === null || typeof change !== 'object' || Array.isArray(change)) throw new Error('Provide a setting and value.')
      if (Object.keys(change).some(key => key !== 'field' && key !== 'value')) throw new Error(personOnlySettings)
      const action = parseSetting(field(change, 'field'), field(change, 'value'))
      const project = projectForAction(id)
      const computers = action.field === 'merger' || action.field === 'router' ? assignments(ctx, project) : []
      const checked = checkSetting({ ...project }, computers, action)
      if (windowConfirmedSettings.has(action.field)) {
        const proposalId = ctx.sparkyDesk.proposeCoordinatorSetting(project.id, action, checked)
        return { proposalId, status: 'pending', message: 'This change is waiting for the person to confirm it in the PerkOS Runtime window.' }
      }
      const [method, ...args] = checked.call
      if (WINDOW_PROJECT_ACTIONS.has(method)) requireWindowSetting()
      const updated = method === 'projects.update' ? updateProject(args[0], args[1]) : projectActions[method](...args)
      ctx.get('log')?.write('info', 'project.setting_changed', {
        projectId: project.id, by, data: { field: action.field, value: action.value },
      })
      return projectSettings(updated)
    },
    // The destination computer applies the routing choice forwarded from this window.
    'projects.routeTo': async (id, node) => {
      requireWindowSetting()
      const project = projectForAction(id)
      const nodeId = text(node, 'computer')
      const self = ctx.nodes.self()
      let result: unknown
      if (nodeId === self.id) result = projectSettings(projectActions['projects.setRouter'](project.id, { here: true }) as Project)
      else {
        if (!ctx.nodes.list().some(each => each.id === nodeId)) throw new Error('Choose a computer linked to this one.')
        result = await ctx.nodes.call(nodeId, 'projects.takeRouter', [project.id], through())
      }
      ctx.get('log')?.write('info', 'project.setting_changed', { projectId: project.id, by, data: { field: 'router', value: nodeId } })
      return result
    },
    // A linked window of the same person may forward the choice if its link allows settings changes.
    'projects.takeRouter': id => {
      const grant = host.peer === undefined ? undefined : linkGrants.get(ctx.root)?.(host.peer)
      if (!desktopPeer || host.sameAccount !== true || grant === undefined
        || !linkCall(ctx, grant, 'projects.takeRouter', [id]).allowed || !grant.may.includes('change folders and settings')) {
        throw new Error(ROUTER_FROM_OWN_COMPUTER)
      }
      return projectSettings(projectActions['projects.setRouter'](text(id, 'project'), { here: true }) as Project)
    },
    'projects.closeCurrentCycle': (id, number) => {
      requireCoordinator()
      const project = projectForAction(id)
      const [method, ...args] = checkCycleClose(project, number).call
      const updated = projectActions[method](...args)
      ctx.get('log')?.write('info', 'project.cycle_closed', { projectId: project.id, by, data: { cycle: number } })
      return { closedCycle: number, currentCycle: currentOpenCycle(updated)?.number ?? null }
    },
    'projects.setAllowed': (id, commands) => {
      requireWindowSetting()
      const list = Array.isArray(commands) ? commands.filter((each): each is string => typeof each === 'string') : []
      return ctx.projects.setAllowed(projectForAction(id).id, list)
    },
    'projects.decideAllowed': (id, commands, approved) => {
      if (typeof approved !== 'boolean') throw new Error('Choose Approve or Decline.')
      const project = projectForAction(id)
      ctx.projects.decideAllowed(project.id, Array.isArray(commands) ? commands.filter((each): each is string => typeof each === 'string') : [], approved)
      return ctx.projects.project(project.id)
    },
    'projects.removeAllowed': (id, commands) => ctx.projects.removeAllowed(projectForAction(id).id,
      Array.isArray(commands) ? commands.filter((each): each is string => typeof each === 'string') : []),
    'projects.setAccess': (id, access) => {
      const project = projectForAction(id)
      return withLinkReach('projects.setAccess', [id, access], access === 'full' && project.access !== 'full' ? {
        summary: `Give agents working on ${JSON.stringify(project.name)} Full access?`,
      } : undefined, () => { ctx.projects.setAccess(project.id, access === 'full' ? 'full' : 'ask') })
    },
    'projects.chat.history': (id, botId) => ctx.projectChat.history(text(id, 'project'), optionalText(botId, 'agent')),
    'projects.chat.send': (id, message, botId) => ctx.projectChat.send(text(id, 'project'), text(message, 'message'), optionalText(botId, 'agent'), guest() !== undefined),
    'projects.chat.stop': (id, botId) => ctx.projectChat.stop(text(id, 'project'), optionalText(botId, 'agent')),
    'projects.chat.clear': (id, botId) => ctx.projectChat.clear(text(id, 'project'), optionalText(botId, 'agent')),
    // The person's own chat with Sparky. Its buttons are the window's own calls (approve, send back…), each under
    // its own rule: here Sparky only answers and the chat only says what was done.
    'inbox.proposals': () => {
      const atWindow = host.local && host.peer === undefined
      if (!atWindow && (behind?.for.kind !== 'person' || device)) throw new Error(NOT_FROM_A_DEVICE)
      return ctx.sparkyDesk.pendingProposals(atWindow)
    },
    'inbox.pullRequestState': url => {
      if (!host.local || host.peer !== undefined || agent || coordinate) throw new Error(NOT_FROM_A_DEVICE)
      return gitHubPullRequestState(text(url, 'pull request'))
    },
    'projects.sparky.history': id => ctx.sparkyDesk.history(text(id, 'project'), host.local),
    'projects.sparky.send': (id, message, spokenProposalId) => {
      const projectId = text(id, 'project')
      return ctx.sparkyDesk.send(projectId, text(message, 'message'), host.local, host.peer === undefined ? through() : null,
        async () => (await readWorkload(projectId)).charts, proposalWindow, optionalText(spokenProposalId, 'proposal'), undefined, undefined, guest() !== undefined)
    },
    'sparky.chat': (id, value, seconds = 120) => {
      workDevice(host)
      const projectId = optionalText(id, 'project')
      if (host.workProjectId !== undefined && host.workProjectId !== projectId) throw new Error('This agent may only work on its invited project.')
      const message = text(value, 'message').trim()
      if (!message) throw new Error('Write a message first.')
      if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > 600) {
        throw new Error('Wait between 1 and 600 seconds.')
      }
      return ctx.sparkyDesk.coordinatorChat(projectId, message, seconds * 1000, through(),
        projectId === undefined ? undefined : async () => (await readWorkload(projectId)).charts)
    },
    'sparky.confirm': async (id, proposalId, choice) => {
      workDevice(host)
      const projectId = optionalText(id, 'project')
      if (host.workProjectId !== undefined && host.workProjectId !== projectId) throw new Error('This agent may only work on its invited project.')
      const proposal = text(proposalId, 'proposal')
      if (choice !== 'do' && choice !== 'cancel') throw new Error('Choose Do it or Cancel.')
      await (projectId === undefined
        ? ctx.sparkyDesk.decideHomeProposal(proposal, choice === 'do', 'button', by, invokeProposal)
        : ctx.sparkyDesk.decideProposal(projectId, proposal, choice === 'do', 'button', by, invokeProposal))
      return { proposal, choice }
    },
    'projects.sparky.workload': async id => (await readWorkload(text(id, 'project'))).charts,
    'projects.sparky.decideProposal': (id, proposalId, accept, via) => {
      if (!host.local) throw new Error('Confirm Sparky’s proposal in the PerkOS Runtime window.')
      if (typeof accept !== 'boolean' || (via !== 'button' && via !== 'voice')) throw new Error('Choose Do it or Cancel.')
      return ctx.sparkyDesk.decideProposal(text(id, 'project'), text(proposalId, 'proposal'), accept, via, by,
        invokeProposal)
    },
    'projects.sparky.overview': id => {
      if (!host.local && (!coordinate || host.peer !== undefined)) throw new Error(NOT_FROM_A_DEVICE)
      return ctx.sparkyDesk.latestStatus(text(id, 'project'), through(), AbortSignal.timeout(25_000), true)
    },
    'projects.sparky.status': id => ctx.sparkyDesk.status(text(id, 'project'), host.peer === undefined ? through() : null),
    [PROJECT_DECISIONS]: id => {
      if (!host.local && (behind?.for.kind !== 'person' || behind.for.device !== undefined)) {
        throw new Error(DECISIONS_DESKTOP_ONLY)
      }
      const project = projectForAction(id)
      return ctx.sparkyDesk.decisions(project)
    },
    'projects.sparky.did': async (id, action, taskIds, failed, note) => {
      const projectId = text(id, 'project')
      const done = Array.isArray(taskIds) ? taskIds.map(each => text(each, 'task')) : []
      // Only the window approves, so only the window says it approved.
      if (action === 'approve' && !host.local) throw new Error(NOT_AT_THE_WINDOW)
      // What was done on the computer that does the task is read from there before the chat says it.
      const owners = new Set(done.flatMap(taskId => {
        const task = ctx.projects.task(taskId)
        return task?.ownerNode === undefined || ctx.projects.owns(task) ? [] : [task.ownerNode]
      }))
      // The chat still says what was done when the owner cannot be read; its words may then be a step behind.
      for (const owner of owners) await ctx.get('oplogSync')?.sync(owner, [projectScope(projectId)]).catch((error: unknown) => { ctx.get('log')?.error('sync.oplog', 'api.ts projects.sparky.did', error, { expected: true }) })
      ctx.sparkyDesk.did(
        projectId,
        text(action, 'action') as DeskAction,
        done,
        Array.isArray(failed) ? failed.map(each => ({ taskId: text(field(each, 'taskId'), 'task'), reason: text(field(each, 'reason'), 'reason') })) : [],
        optionalText(note, 'note'),
      )
    },
    'projects.sparky.read': id => ctx.sparkyDesk.read(text(id, 'project')),
    'projects.sparky.unread': () => visibleProjects(ctx.sparkyDesk.unread()),
    'projects.sparky.stop': id => ctx.sparkyDesk.stop(text(id, 'project')),
    'projects.sparky.clear': id => {
      const projectId = text(id, 'project')
      if (!host.local) ctx.sparkyDesk.requireWindowForSettingsOnClear(sparkyChatId(projectId))
      return ctx.sparkyDesk.clear(projectId)
    },
    // The project's folder on this computer, read only and kept inside it. Only the computer's own window reads it
    // (see `WINDOW_ONLY`): the person there can read every file of their own folder, and nothing leaves the computer.
    'projects.folder': (id, path) => projectFolder(folderOf(id), path),
    'projects.file': (id, path) => projectFile(folderOf(id), path),
    // The plan is the person's to edit and approve, from any computer; this computer's Sparky drafts it.
    'plans.get': projectId => ctx.plans.get(text(projectId, 'project')),
    // Asked by a linked computer, it is planned here: a request goes to the lead once, never around.
    'plans.draft': (projectId, brief) => ctx.plans.draft(text(projectId, 'project'), { forwarded: host.peer !== undefined, ...(host.peer === undefined ? { asking: through() } : {}), ...(typeof brief === 'string' ? { brief } : {}) }),
    'coordination.get': projectId => ({ ...(ctx.coordinator.lead(text(projectId, 'project')) === undefined ? {} : { lead: ctx.coordinator.lead(text(projectId, 'project')) }), messages: ctx.coordinator.messages(text(projectId, 'project')) }),
    'brakes.get': () => ctx.brakes.state(),
    'brakes.stop': () => ctx.brakes.stop(),
    'brakes.resume': () => ctx.brakes.resume(),
    'coordination.done': (projectId, messageId) => ctx.coordinator.done(text(projectId, 'project'), text(messageId, 'message'), by),
    'coordination.act': (projectId, messageId) => {
      const args = [text(projectId, 'project'), text(messageId, 'message')] as const
      const fromWindow = host.local || (behind?.for.kind === 'person' && behind.for.device === undefined)
      return ctx.coordinator.act(...args, by, fromWindow || managesAgents ? {
        forward: nodeId => ctx.nodes.call(nodeId, 'coordination.act', [...args], through()),
      } : undefined)
    },
    'plans.update': (projectId, planId, tasks) => ctx.plans.update(text(projectId, 'project'), text(planId, 'plan'), Array.isArray(tasks) ? tasks : []),
    'plans.approve': (projectId, planId, autoRun) => {
      requireWindowApproval()
      return ctx.plans.approve(text(projectId, 'project'), text(planId, 'plan'), autoRun === true)
    },
    'plans.discard': (projectId, planId) => ctx.plans.discard(text(projectId, 'project'), text(planId, 'plan')),
    'tasks.list': projectId => ctx.projects.board(text(projectId, 'project')),
    'tasks.snapshot': projectId => ctx.projects.publishedBoard(text(projectId, 'project')),
    'tasks.mergeCheckComputer': (projectId, suiteCommand, train) => {
      if (host.peer !== undefined && behind?.for.kind === 'sparky') {
        if (typeof suiteCommand === 'string') return ctx.work.buildSuiteComputer(text(projectId, 'project'), suiteCommand)
        return train === true ? ctx.work.mergeCheckComputer(text(projectId, 'project'), true, true)
          : ctx.work.mergeCheckComputer(text(projectId, 'project'), true)
      }
    },
    'tasks.peerMergeCheck': (id, token, expiresAt, request) => {
      if (host.peer === undefined || behind?.for.kind !== 'sparky' || typeof token !== 'string'
        || !/^[a-f0-9-]{36}$/.test(token) || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) return
      const taskId = text(id, 'task')
      if (request == null) return ctx.work.peerMergeCheck(host.peer, taskId, token, expiresAt)
      const base = field(request, 'base'), head = field(request, 'head'), tree = field(request, 'tree'), full = field(request, 'full')
      const sha = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
      const heads = field(request, 'heads')
      const train = field(request, 'train') === true
      const suite = field(request, 'buildSuite')
      const patch = field(suite, 'patch'), command = field(suite, 'command'), runId = field(suite, 'runId')
      const buildSuite = typeof patch === 'string' && Buffer.byteLength(patch) <= MAX_PROOF_PATCH_BYTES
        && typeof command === 'string' && command.length <= 1024 && typeof runId === 'string' && runId.length <= 128
        ? { patch, command, runId } : undefined
      if (suite !== undefined && (!buildSuite || heads !== undefined || train)) return
      if (train && heads === undefined) return
      if (heads !== undefined && (!Array.isArray(heads) || heads.length < (train ? 1 : 2) || heads.length > (train ? 4 : 10)
        || heads.at(-1) !== head || !Array.from(heads).every(sha))) return
      if (sha(base) && sha(head) && sha(tree) && typeof full === 'boolean') {
        const reuseLocalProof = field(request, 'reuseLocalProof') === true
        const mergeAttemptId = field(request, 'mergeAttemptId')
        return ctx.work.peerMergeCheck(host.peer, taskId, token, expiresAt, { base, head, tree, full,
          ...(train ? { train: true } : {}), ...(field(request, 'executionProof') === true && { executionProof: true }),
          ...(heads === undefined ? {} : { heads }), ...(reuseLocalProof ? { reuseLocalProof } : {}),
          ...(typeof mergeAttemptId === 'string' ? { mergeAttemptId } : {}), ...(buildSuite ? { buildSuite } : {}) })
      }
    },
    'tasks.create': value => createTask(value),
    'tasks.createOnce': (value, requestId) => {
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(requestId)) {
        throw new Error('Enter a task creation request ID with 1–128 letters, digits, dots, underscores or hyphens.')
      }
      return createTask(value, undefined, requestId)
    },
    'tasks.confirmSplit': (id, attemptId, revision) => {
      if (!host.local || agent || coordinate || viewOnly || host.peer !== undefined) throw new Error(NOT_FROM_A_DEVICE)
      return ctx.projects.confirmTaskSplit(text(id, 'task'), text(attemptId, 'planning attempt'), text(revision, 'planning revision'), by)
    },
    'tasks.returnedLendingChoices': id => {
      requireWindowSetting()
      return ctx.work.returnedLendingChoices(text(id, 'project'))
    },
    'tasks.buildWaits': async id => {
      const project = ctx.projects.project(text(id, 'project'))
      if (project === undefined) return {}
      const self = ctx.nodes.self().id
      const nodes = ctx.nodes.list()
      const owned = [self, ...nodes.map(node => node.id)].flatMap(owner => ctx.projects.tasks(project.id, { owner }))
      const waits = buildWaits(ctx, project, projectId => projectId === project.id
        ? [...owned, ...ctx.projects.publishedBoard(projectId).tasks.filter(task => task.ownerNode === undefined)]
        : ctx.projects.publishedBoard(projectId).tasks)
      const tasks = owned.filter(task =>
        task.status === 'Backlog' || task.dispatchState === 'queued' || task.dispatchState === 'after_update')
      const local = tasks.filter(task => task.ownerNode === self)
      if (local.length > 0 && ctx.projects.readyFolder(project.id) === undefined) {
        const notice = ctx.projects.folderWait(project.id)
        for (const task of local) waits[task.id] = { ownerNode: self, notice }
      } else {
        for (const task of local) {
          if (waits[task.id] !== undefined || task.waitNotice === undefined) continue
          const accessCheckRetryAt = ctx.get('work')?.accessCheckRetryAt(task)
          if (accessCheckRetryAt !== undefined) waits[task.id] = { ownerNode: self, notice: task.waitNotice, accessCheckRetryAt }
        }
      }
      await Promise.all(nodes.filter(node => node.state === 'online'
        && tasks.some(task => task.ownerNode === node.id)).map(async node => {
        const unconfirmed = tasks.filter(task => {
          if (task.ownerNode !== node.id) return false
          const notice = pendingStarts.get(task.id)?.notice
          if (notice === undefined) return true
          waits[task.id] = { ownerNode: node.id, notice }
          return false
        })
        if (unconfirmed.length === 0) return
        const checkTasks = windowCaller && node.permissionEnded === undefined ? unconfirmed.filter(task => task.status === 'Backlog'
          && task.dispatchState === undefined && task.waitNotice?.includes('Access check failed'))
          .slice(0, FOLDER_READY_ACCESS_CHECK_LIMIT).map(task => task.id) : []
        const confirmation = await ctx.projects.computerFolderConfirmation(project.id, node.id, checkTasks)
        const ready = confirmation?.ready
        if (ready === true) {
          const checks = confirmation?.checks
          if (!checks?.length || !ctx.nodes.list().some(peer => peer.id === node.id && peer.state === 'online'
            && peer.permissionEnded === undefined)) return
          for (const check of checks) {
            const taskId = field(check, 'taskId')
            const retryAt = field(check, 'retryAt')
            if (typeof taskId !== 'string' || !checkTasks.includes(taskId) || typeof retryAt !== 'number'
              || !Number.isSafeInteger(retryAt) || retryAt <= Date.now() || !Number.isFinite(new Date(retryAt).getTime())) continue
            const task = ctx.projects.task(taskId, project.id)
            if (task?.projectId !== project.id || task.ownerNode !== node.id || task.status !== 'Backlog' || task.dispatchState !== undefined
              || task.waitNotice === undefined || task.waitNotice !== field(check, 'notice')
              || (task.ownerCounter ?? 0) !== field(check, 'ownerCounter') || waits[task.id] !== undefined) continue
            waits[task.id] = { ownerNode: node.id, notice: task.waitNotice, accessCheckRetryAt: retryAt }
          }
          return
        }
        for (const task of unconfirmed) {
          const notice = ready === undefined ? ctx.projects.computerFolderBusy(node.id)
            : plainFolderReason(project.plainFolderHost, node.id)
              ?? (task.waitNotice !== undefined && isFolderWait(task.waitNotice) ? task.waitNotice : ctx.projects.folderWait(project.id, node.id))
          waits[task.id] = { ownerNode: node.id, notice }
        }
      }))
      return waits
    },
    'tasks.moveWaitingBuild': (id, ownerNode, agentId) => {
      const task = ctx.projects.task(text(id, 'task'))
      const project = task === undefined ? undefined : ctx.projects.project(task.projectId)
      const move = task === undefined || project === undefined ? undefined : buildWaits(ctx, project)[task.id]?.move
      if (task === undefined || move === undefined || move.ownerNode !== ownerNode || move.agentId !== agentId) {
        throw new Error('This move is no longer available. Check the task for an updated offer.')
      }
      return ctx.projects.checkTaskComputer(task.projectId, move.ownerNode).then(() => {
        ctx.projects.updateTask(task.id, { ownerNode: move.ownerNode, agentId: move.agentId }, by)
      })
    },
    'tasks.update': (id, patch, project) => {
      const update = taskPatch(patch, coordinate)
      const taskId = text(id, 'task')
      const projectId = project === undefined ? undefined : text(project, 'project')
      const task = update.ownerNode !== undefined || (coordinate && update.status !== undefined)
        ? projectId === undefined ? ctx.projects.task(taskId) : ctx.projects.resolveTask(projectId, taskId)
        : undefined
      if (coordinate && update.status !== undefined && update.status !== task?.status) {
        throw new Error("A coordinator cannot change a task's column: start, stop or send it back instead.")
      }
      const save = (status?: RouterStatus) => {
        if (coordinate && update.files === undefined
          && (update.name !== undefined || update.prompt !== undefined || update.acceptance !== undefined)) {
          const current = projectId === undefined ? ctx.projects.task(taskId) : ctx.projects.resolveTask(projectId, taskId)
          if (current !== undefined) {
            const brief = taskBrief({ ...current, ...update })
            const folder = ctx.projects.project(current.projectId)?.folder
            if (folder !== undefined && brief !== taskBrief(current)) {
              const files = filesNamedInBrief(brief, folder)
              if (files.length > 0 || current.files !== undefined) update.files = files
            }
          }
        }
        const saved = saveTaskUpdate(taskId, update, by, projectId, status)
        return saved instanceof Promise ? saved.then(taskWithWarning) : taskWithWarning(saved)
      }
      if (update.agentId !== undefined || update.ownerNode !== undefined || update.status === 'In progress') {
        const current = projectId === undefined ? ctx.projects.task(taskId) : ctx.projects.resolveTask(projectId, taskId)
        if (current !== undefined) {
          const agentId = update.agentId ?? current.agentId
          if (update.ownerNode === undefined && agentId && agentId !== current.agentId) {
            return withAssigneeStatus(current.projectId, agentId, current.ownerNode, async status => {
              const owner = ctx.projects.taskAgentComputer(current, agentId, status)
              await ctx.projects.checkTaskComputer(current.projectId, owner)
              if (ctx.projects.task(current.id, current.projectId)?.ownerNode !== current.ownerNode) {
                throw new Error('The task changed computers. Try the assignment again.')
              }
              return save(status)
            })
          }
          const owner = update.ownerNode ?? current.ownerNode
          if (update.ownerNode !== undefined || update.agentId || (update.agentId === undefined && (owner !== undefined || current.agentId))) {
            return ctx.projects.checkTaskComputer(current.projectId, owner ?? ctx.nodes.self().id).then(() => {
              if (agentId === current.agentId && owner === current.ownerNode) return save()
              return withAssigneeStatus(current.projectId, agentId, owner, save)
            })
          }
        }
      }
      return save()
    },
    'tasks.remove': async (id, freeWaiters) => {
      if (coordinate) {
        if (!paired) throw new Error(COORDINATOR_NO_LINKED_TASK_REMOVAL)
        if (host.removeProjects !== true) throw new Error(COORDINATOR_NO_TASK_REMOVAL)
      }
      if (freeWaiters !== undefined && typeof freeWaiters !== 'boolean') throw new Error('Choose whether waiting tasks keep their waits.')
      const taskId = text(id, 'task')
      const task = ctx.projects.task(taskId)
      if (task?.cloudRunIntent !== undefined) throw new Error('This task holds a Cloud execution receipt.')
      if (hasPendingMergeSubmission(task)) throw new Error(MERGE_RESULT_UNCONFIRMED)
      pendingStarts.get(taskId)?.cancel()
      // Stopping its run where it runs is worth a try; the task goes either way.
      await onOwner(id, 'tasks.stop', [], taskId => ctx.work.stop(taskId)).catch((error: unknown) => { ctx.get('log')?.error('work.step', 'api.ts tasks.remove', error, { expected: true }) })
      const rejected = ctx.projects.task(taskId)
      const projectId = rejected?.projectId
      const grant = host.peer === undefined ? undefined : linkGrants.get(ctx.root)?.(host.peer)
      ctx.projects.removeTask(taskId, freeWaiters === true, waiter => host.peer === undefined
        || (grant === undefined ? waiter.projectId === projectId : linkCall(ctx, grant, 'tasks.update', [waiter.id]).allowed))
      if (rejected?.status === 'Review') ctx.work.recordBorrowedOutcome(rejected, 'rejected')
    },
    'tasks.work': () => ctx.work.states().filter(run => visibleToCaller(run.projectId)),
    // The run happens on the computer whose agent does the task.
    'tasks.start': startTask,
    'tasks.stop': id => {
      const taskId = text(id, 'task')
      pendingStarts.get(taskId)?.cancel()
      return ctx.projects.task(taskId)?.reviewAttempt !== undefined
        ? ctx.work.stop(taskId, by)
        : onOwner(taskId, 'tasks.stop', [], taskId => ctx.work.stop(taskId, by))
    },
    [REQUEST_BUILD_STOP]: async (id, value): Promise<BuildStopReceipt> => {
      const taskId = text(id, 'task')
      const revision = text(value, 'build revision')
      const selected = () => {
        const card = buildStopCard(ctx, taskId)
        const { task } = card
        if (ctx.projects.owns(task) || !task.attempt || buildStopRevision(task) !== revision || revision.length > 4_096
          || task.status !== 'In progress' || task.dispatchState !== 'working' || task.agentId?.startsWith('lending:')
          || task.reviewAttempt !== undefined || task.planning?.state === 'running' || task.cloudRunIntent !== undefined) throw new Error(BUILD_STOP_CHANGED)
        if (readPendingBuildStop(ctx, card)) throw new Error('Check or dismiss the saved stop before stopping another build.')
        return card
      }
      const first = selected()
      const prior = await handlers[EXACT_BUILD_STOP_RECEIPT]!(taskId, revision) as BuildStopLookup
      const card = selected()
      if (card.key[0] !== first.key[0]) throw new Error(BUILD_STOP_CHANGED)
      const requestId = savePendingBuildStop(ctx, card, revision)
      if (prior.status === 'requested') return prior
      const receipt = await handlers[STOP_EXACT_BUILD]!(taskId, revision) as BuildStopReceipt | undefined
      checkedPendingBuildStop(ctx, taskId, requestId)
      if (receipt?.status !== 'requested' || receipt.runId !== card.task.attempt?.runId) throw new Error(BUILD_STOP_CHANGED)
      return { status: 'requested', runId: receipt.runId }
    },
    [PENDING_BUILD_STOP]: id => {
      const saved = readPendingBuildStop(ctx, buildStopCard(ctx, text(id, 'task')))
      return saved && { requestId: saved.requestId, attempt: saved.attempt }
    },
    [DISMISS_BUILD_STOP]: (id, value) => {
      dismissPendingBuildStop(ctx, buildStopCard(ctx, text(id, 'task')), text(value, 'build stop request'))
    },
    [RECOVER_BUILD_STOP]: async (id, value) => {
      const taskId = text(id, 'task')
      const requestId = text(value, 'build stop request')
      const { revision } = checkedPendingBuildStop(ctx, taskId, requestId)
      const receipt = await handlers[EXACT_BUILD_STOP_RECEIPT]!(taskId, revision) as BuildStopLookup
      checkedPendingBuildStop(ctx, taskId, requestId)
      return receipt
    },
    [STOP_EXACT_BUILD]: (id, value) => {
      if (!windowCaller && !desktopPeer) throw new Error(NOT_FROM_A_DEVICE)
      const taskId = text(id, 'task')
      const revision = text(value, 'build revision')
      if (revision.length > 4_096) throw new Error(BUILD_STOP_CHANGED)
      const caller = desktopCaller()
      return onOwner(taskId, STOP_EXACT_BUILD, [revision], currentId => {
        const task = ctx.projects.task(currentId)
        if (task === undefined || !visibleToCaller(task.projectId)) throw new Error(BUILD_STOP_CHANGED)
        if (host.peer !== undefined) {
          const grant = linkGrants.get(ctx.root)?.(host.peer)
          if (grant === undefined || !linkCall(ctx, grant, STOP_EXACT_BUILD, [currentId, revision]).allowed) throw new Error(NOT_FROM_A_DEVICE)
        }
        return ctx.work.stopExactBuild(currentId, revision, caller, by)
      }).catch((error: unknown) => {
        if (error instanceof Error && error.message === `Unknown call ${STOP_EXACT_BUILD}.`) {
          throw new Error('Update Runtime on the computer running this build, then refresh the task before stopping it.')
        }
        throw error
      })
    },
    [EXACT_BUILD_STOP_RECEIPT]: async (id, value): Promise<BuildStopLookup> => {
      if (!windowCaller && !desktopPeer) throw new Error(NOT_FROM_A_DEVICE)
      const taskId = text(id, 'task')
      const target = readBuildStopRevision(value)
      if (!target || target.taskId !== taskId) throw new Error(BUILD_STOP_RECEIPT_UNAVAILABLE)
      const current = (): Task => {
        const task = ctx.projects.task(taskId)
        if (!task || task.projectId !== target.projectId || task.ownerNode !== target.ownerNode
          || (task.ownerCounter ?? 0) !== target.ownerCounter || !visibleToCaller(task.projectId)
          || (windowCaller && ctx.projects.project(task.projectId)?.orgId !== ctx.orgs.active())) {
          throw new Error(BUILD_STOP_RECEIPT_UNAVAILABLE)
        }
        return task
      }
      const task = current()
      const args = [taskId, target.revision]
      if (!ctx.projects.owns(task)) {
        if (!windowCaller) throw new Error(BUILD_STOP_RECEIPT_UNAVAILABLE)
        try {
          const receipt = await ctx.nodes.call(target.ownerNode, EXACT_BUILD_STOP_RECEIPT, args, through(), { projectId: task.projectId }) as BuildStopLookup
          current()
          if (receipt?.status === 'requested' && receipt.runId === target.runId) return { status: 'requested', runId: receipt.runId }
          if (receipt?.status === 'not-recorded') return { status: 'not-recorded' }
        } catch (error) {
          // Owners without receipt lookup classify the unknown method as a settings call first.
          if (!(error instanceof Error) || (error.message !== `Unknown call ${EXACT_BUILD_STOP_RECEIPT}.`
            && error.message !== `This computer is not allowed to ${LINK_ACTIONS[5]} here.`)) throw error
          throw new Error('Update Runtime on the computer running this build, then check the saved stop again.')
        }
        throw new Error(BUILD_STOP_RECEIPT_UNAVAILABLE)
      }
      if (host.peer !== undefined) {
        const grant = linkGrants.get(ctx.root)?.(host.peer)
        if (grant === undefined || !linkCall(ctx, grant, EXACT_BUILD_STOP_RECEIPT, args).allowed) throw new Error(NOT_FROM_A_DEVICE)
      }
      const hash = createHash('sha256').update(target.revision).digest('hex')
      const row = ctx.db.database.prepare(`
        SELECT 1 FROM local_build_stops WHERE project_id=? AND task_id=? AND revision_hash=? AND caller=?
      `).get(task.projectId, taskId, hash, desktopCaller())
      return row ? { status: 'requested', runId: target.runId } : { status: 'not-recorded' }
    },
    // The person asks for another review of a task stuck in Review; its owner starts it.
    'tasks.reviewAgain': id => onOwner(id, 'tasks.reviewAgain', [], async taskId => {
      const editing = ctx.work.finishTaskEditing(taskId)
      if (editing) await editing
      const task = ctx.projects.task(taskId)
      if (task === undefined) throw new Error('That task no longer exists.')
      if (ctx.get('repair')?.reviewAgain(task, by) !== true) throw new Error('It cannot be reviewed again right now: it is being reviewed or merged, or everything is stopped.')
    }),
    [REQUEST_REVIEW_AGAIN]: async (id, value) => {
      const taskId = text(id, 'task')
      const revision = text(value, 'review revision')
      const current = () => {
        const scope = reviewAgainScope(ctx, taskId)
        if (revision.length > 4_096 || currentReviewAgainRevision(scope.task) !== revision || !canReviewAgain(scope.task)
          || hasPendingMergeSubmission(scope.task)) throw new Error(REVIEW_AGAIN_CHANGED)
        return scope
      }
      const first = current()
      if (readPendingReviewAgain(ctx.db.database, first)) throw new Error(REVIEW_AGAIN_PENDING)
      const hash = createHash('sha256').update(revision).digest('hex')
      // Older owners can perform the exact request but cannot retain its receipt.
      const prior = await lookupReviewAgain(first, hash)
      const scope = current()
      if (scope.orgId !== first.orgId || scope.ownerNode !== first.ownerNode || scope.ownerCounter !== first.ownerCounter) {
        throw new Error(REVIEW_AGAIN_CHANGED)
      }
      const requestId = saveReviewAgain(ctx.db.database, scope, hash)
      if (prior.status === 'requested') return prior
      const receipt = await handlers[REVIEW_AGAIN_EXACT]!(taskId, revision) as ReviewAgainReceipt | undefined
      requirePendingReviewAgain(ctx, taskId, requestId)
      if (receipt?.status !== 'requested' || !Number.isSafeInteger(receipt.at)) {
        throw new Error('The computer that owns this review did not confirm the request. Check the saved request.')
      }
      return { status: 'requested', at: receipt.at } satisfies ReviewAgainReceipt
    },
    [PENDING_REVIEW_AGAIN]: id => {
      const pending = readPendingReviewAgain(ctx.db.database, reviewAgainScope(ctx, text(id, 'task')))
      return pending && { requestId: pending.requestId, openedAt: pending.openedAt, delivery: pending.delivery ?? undefined }
    },
    [DISCARD_REVIEW_AGAIN]: (id, requestId) => {
      forgetReviewAgain(ctx.db.database, reviewAgainScope(ctx, text(id, 'task')), text(requestId, 'review request'))
    },
    [RECOVER_REVIEW_AGAIN]: async (id, value) => {
      const taskId = text(id, 'task')
      const requestId = text(value, 'review request')
      const { scope, pending } = requirePendingReviewAgain(ctx, taskId, requestId)
      const receipt = await lookupReviewAgain(scope, pending.revisionHash)
      requirePendingReviewAgain(ctx, taskId, requestId)
      return receipt
    },
    [REVIEW_AGAIN_RECEIPT]: (id, projectId, owner, counter, hash): ReviewAgainLookup => {
      if (!windowCaller && !desktopPeer) throw new Error(NOT_FROM_A_DEVICE)
      const taskId = text(id, 'task')
      const task = ctx.projects.task(taskId)
      if (!task || task.projectId !== projectId || !ctx.projects.owns(task) || !visibleToCaller(task.projectId)
        || (windowCaller && ctx.projects.project(task.projectId)?.orgId !== ctx.orgs.active())
        || (task.ownerNode ?? ctx.nodes.self().id) !== owner || (task.ownerCounter ?? 0) !== counter
        || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error(REVIEW_AGAIN_CHANGED)
      if (host.peer !== undefined) {
        const grant = linkGrants.get(ctx.root)?.(host.peer)
        if (grant === undefined || !linkCall(ctx, grant, REVIEW_AGAIN_RECEIPT, [taskId, projectId, owner, counter, hash]).allowed) {
          throw new Error(NOT_FROM_A_DEVICE)
        }
      }
      const row = ctx.db.database.prepare(`
        SELECT requested_at FROM review_again_receipts
        WHERE project_id=? AND task_id=? AND owner_node=? AND owner_counter=? AND revision_hash=? AND caller=?
      `).get(task.projectId, taskId, owner, counter, hash, desktopCaller())
      return typeof row?.requested_at === 'number' ? { status: 'requested', at: row.requested_at } : { status: 'not-recorded' }
    },
    [REVIEW_AGAIN_EXACT]: (id, value) => {
      if (!windowCaller && !desktopPeer) throw new Error(NOT_FROM_A_DEVICE)
      const taskId = text(id, 'task')
      const revision = text(value, 'review revision')
      const legacy = revision.length <= 4_096 && revision.startsWith('[')
      if (!legacy && (!revision.startsWith(REVIEW_AGAIN_REVISION_PREFIX) || !/^[a-f0-9]{64}$/.test(revision.slice(REVIEW_AGAIN_REVISION_PREFIX.length)))) {
        throw new Error(REVIEW_AGAIN_CHANGED)
      }
      const revisionHash = createHash('sha256').update(revision).digest('hex')
      // An older card can check a recorded receipt. A linked owner must never receive a legacy restart request.
      if (legacy) {
        const task = ctx.projects.task(taskId)
        if (!task || !visibleToCaller(task.projectId)
          || (windowCaller && ctx.projects.project(task.projectId)?.orgId !== ctx.orgs.active())) throw new Error(REVIEW_AGAIN_CHANGED)
        const scope = { task, ownerNode: task.ownerNode ?? ctx.nodes.self().id, ownerCounter: task.ownerCounter ?? 0 }
        return lookupReviewAgain(scope, revisionHash).then(receipt => {
          if (windowCaller) {
            const current = reviewAgainScope(ctx, taskId)
            if (current.task.projectId !== task.projectId || current.ownerNode !== scope.ownerNode
              || current.ownerCounter !== scope.ownerCounter) throw new Error(REVIEW_AGAIN_CHANGED)
          }
          if (receipt.status !== 'requested') throw new Error(REVIEW_AGAIN_CLIENT_UPDATE)
          return receipt
        })
      }
      const caller = desktopCaller()
      return onOwner(taskId, REVIEW_AGAIN_EXACT, [revision], async currentId => {
        const current = (): Task => {
          const task = ctx.projects.task(currentId)
          if (!task || !ctx.projects.owns(task) || !visibleToCaller(task.projectId)) throw new Error(REVIEW_AGAIN_CHANGED)
          if (host.peer !== undefined) {
            const grant = linkGrants.get(ctx.root)?.(host.peer)
            if (grant === undefined || !linkCall(ctx, grant, REVIEW_AGAIN_EXACT, [currentId, revision]).allowed) throw new Error(NOT_FROM_A_DEVICE)
          }
          return task
        }
        const key = (task: Task) => [
          task.projectId, task.id, task.ownerNode ?? ctx.nodes.self().id, task.ownerCounter ?? 0, revisionHash,
        ] as const
        const saved = (task: Task): ReviewAgainReceipt | undefined => {
          const row = ctx.db.database.prepare(`
            SELECT caller, requested_at FROM review_again_receipts
            WHERE project_id=? AND task_id=? AND owner_node=? AND owner_counter=? AND revision_hash=?
          `).get(...key(task))
          if (row === undefined) return
          if (row.caller !== caller || typeof row.requested_at !== 'number') throw new Error(REVIEW_AGAIN_CHANGED)
          return { status: 'requested', at: row.requested_at }
        }
        const requireCurrentReview = (task: Task) => {
          if (currentReviewAgainRevision(task) !== revision || !canReviewAgain(task) || hasPendingMergeSubmission(task)) {
            throw new Error(REVIEW_AGAIN_CHANGED)
          }
        }
        const first = current()
        const previouslyRequested = saved(first)
        if (previouslyRequested) return previouslyRequested
        requireCurrentReview(first)
        const editing = ctx.work.finishTaskEditing(currentId)
        if (editing) await editing
        return ctx.oplog.transaction(() => {
          const task = current()
          const receipt = saved(task)
          if (receipt) return receipt
          requireCurrentReview(task)
          const at = Date.now()
          ctx.db.database.prepare(`
            INSERT INTO review_again_receipts (project_id, task_id, owner_node, owner_counter, revision_hash, caller, requested_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(...key(task), caller, at)
          if (ctx.get('repair')?.reviewAgain(task, by) !== true) throw new Error(REVIEW_AGAIN_CHANGED)
          return { status: 'requested', at } satisfies ReviewAgainReceipt
        })
      }).catch((error: unknown) => {
        if (error instanceof Error && error.message === `Unknown call ${REVIEW_AGAIN_EXACT}.`) {
          throw new Error('Update Runtime on the computer that owns this review, then refresh the task.')
        }
        throw error
      })
    },
    'tasks.note': (id, note, restart) => {
      const from = startsBy()
      return onOwner(id, 'tasks.note', [text(note, 'note'), restart === true], taskId => ctx.work.addNote(taskId, text(note, 'note'), from, restart === true))
    },
    [PENDING_TASK_NOTE]: id => pendingTaskNote(ctx.secrets, noteDraftSlot(text(id, 'task'))),
    [DISCARD_TASK_NOTE]: (id, requestId) => {
      const slot = noteDraftSlot(text(id, 'task'))
      if (!isLinkedRequestId(requestId)) throw new Error('Open the pending note before discarding it.')
      return discardTaskNote(ctx.secrets, slot, requestId)
    },
    [SEND_TASK_NOTE_DRAFT]: async (id, note, value, request) => {
      const taskId = text(id, 'task')
      const slot = noteDraftSlot(taskId)
      const draft = noteDraft(note, value, request)
      const ownerNode = await keepTaskNote(ctx.secrets, slot, draft, () => {
        const task = ctx.projects.task(taskId)
        return task !== undefined && !ctx.projects.owns(task) && taskNoteRevision(task) === draft.revision ? task.ownerNode : undefined
      })
      if (ctx.projects.task(taskId)?.ownerNode !== ownerNode) throw new Error('The computer running this task changed. Discard the saved note before sending another one.')
      const receipt = await handlers[EXACT_TASK_NOTE]!(taskId, draft.note, draft.revision, draft.requestId) as TaskNoteReceipt
      if (receipt?.status !== 'recorded' || typeof receipt.noteId !== 'string' || !Number.isFinite(receipt.at)) {
        throw new Error('The computer running this task did not confirm the note.')
      }
      await discardTaskNote(ctx.secrets, slot, draft.requestId)
      return receipt
    },
    [EXACT_TASK_NOTE]: (id, note, value, request) => {
      if (!windowCaller && !desktopPeer) throw new Error(NOT_AT_THE_WINDOW)
      const taskId = text(id, 'task')
      const { note: message, revision, requestId } = noteDraft(note, value, request)
      const args = [message, revision, requestId]
      const author = desktopCaller()
      return onOwner(taskId, EXACT_TASK_NOTE, args, currentId => {
        const task = ctx.projects.task(currentId)
        if (task === undefined || !visibleToCaller(task.projectId)) throw new Error('That task no longer exists.')
        const permitted = (): boolean => {
          if (host.peer === undefined) return windowCaller
          const grant = linkGrants.get(ctx.root)?.(host.peer)
          return grant !== undefined && linkCall(ctx, grant, EXACT_TASK_NOTE, [currentId, ...args]).allowed
        }
        const noteId = createHash('sha256').update(JSON.stringify([
          EXACT_TASK_NOTE, ctx.nodes.self().id, author, task.projectId, task.id, revision, requestId,
        ])).digest('hex')
        return ctx.work.addNote(currentId, message, startsBy(), false, { id: noteId, revision, permitted })
      }).catch((error: unknown) => {
        if (error instanceof Error && error.message === `Unknown call ${EXACT_TASK_NOTE}.`) {
          throw new Error('Update Runtime on the computer running this task before sending a note to its active run.')
        }
        throw error
      })
    },
    'tasks.deskHandoffs': (project, id) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      return ctx.get('desks')?.handoffs?.view(text(project, 'project'), text(id, 'task'))
    },
    'tasks.offerDeskHandoff': (project, id, draft) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      const handoffs = ctx.get('desks')?.handoffs
      if (handoffs === undefined) throw new Error('This Runtime cannot record Desk handoffs.')
      return handoffs.offer(text(project, 'project'), text(id, 'task'), draft)
    },
    'tasks.decideDeskHandoff': (project, id, requestId, decision) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      if (decision !== 'accepted' && decision !== 'refused' && decision !== 'cancelled') throw new Error('Choose a handoff decision.')
      const handoffs = ctx.get('desks')?.handoffs
      if (handoffs === undefined) throw new Error('This Runtime cannot record Desk handoffs.')
      return handoffs.decide(text(project, 'project'), text(id, 'task'), text(requestId, 'request'), decision)
    },
    'tasks.createDeskHandoffFollowUp': (project, id, requestId) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      const handoffs = ctx.get('desks')?.handoffs
      if (handoffs === undefined) throw new Error('This Runtime cannot record Desk handoffs.')
      return handoffs.createFollowUp(text(project, 'project'), text(id, 'task'), text(requestId, 'request'))
    },
    'tasks.askDeskHandoffRecipient': (project, id, requestId) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      const handoffs = ctx.get('desks')?.handoffs
      if (handoffs === undefined) throw new Error('This Runtime cannot ask a Desk handoff recipient.')
      return handoffs.askRecipient(text(project, 'project'), text(id, 'task'), text(requestId, 'request'))
    },
    'tasks.previewLinkedDeskHandoff': (projectId, taskId, runId, nodeId, seatId, agentId) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      const handoffs = ctx.get('desks')?.handoffs
      if (handoffs === undefined) throw new Error('This Runtime cannot verify a linked Desk recipient.')
      return handoffs.previewLinkedRecipient(text(projectId, 'project'), text(taskId, 'task'), text(runId, 'attempt'),
        text(nodeId, 'computer'), text(seatId, 'seat'), text(agentId, 'agent'))
    },
    'tasks.sendLinkedDeskOffer': (projectId, taskId, runId, nodeId, seatId, agentId, key, draft) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      const handoffs = ctx.get('desks')?.handoffs
      if (handoffs === undefined) throw new Error('This Runtime cannot send a linked Desk proposal.')
      return handoffs.sendLinkedOffer(text(projectId, 'project'), text(taskId, 'task'), text(runId, 'attempt'),
        text(nodeId, 'computer'), text(seatId, 'seat'), text(agentId, 'agent'), text(key, 'preview key'), draft)
    },
    'tasks.getLinkedDeskOfferResult': (projectId, taskId, runId, nodeId, seatId, agentId, key, offerId) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      const handoffs = ctx.get('desks')?.handoffs
      if (handoffs === undefined) throw new Error('This Runtime cannot read a linked Desk decision.')
      return handoffs.getLinkedOfferResult(text(projectId, 'project'), text(taskId, 'task'), text(runId, 'attempt'),
        text(nodeId, 'computer'), text(seatId, 'seat'), text(agentId, 'agent'), text(key, 'preview key'), text(offerId, 'proposal'))
    },
    'tasks.linkedDeskOfferCheck': async (project, task, offer) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      const projectId = text(project, 'project'), taskId = text(task, 'task'), offerId = text(offer, 'proposal')
      const lookup = () => linkedOfferCheck(ctx, projectId, taskId, offerId)
      const saved = lookup()
      if (saved === undefined) throw new Error(CHECK_RECEIPT_UNAVAILABLE)
      const receipt = await linkedReviewCheck(saved.computer, taskId, projectId, saved.request)
      if (!isDeepStrictEqual(lookup(), saved)) throw new Error(CHECK_RECEIPT_UNAVAILABLE)
      return receipt
    },
    'tasks.linkedDeskOfferFile': async (project, task, offer) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      const projectId = text(project, 'project'), taskId = text(task, 'task'), offerId = text(offer, 'proposal')
      const unavailable = 'The saved file from this Desk proposal is unavailable.'
      const lookup = () => {
        const file = linkedOfferReviewFile(ctx, projectId, taskId, offerId)
        if (file === undefined) throw new Error(unavailable)
        return file
      }
      const file = lookup()
      const { ref } = file.request
      try {
        const result = await ctx.nodes.call(file.computer, FOLDER_DELIVERY_FILE, [taskId, ref.runId, file.request], through())
        if (!isDeepStrictEqual(lookup(), file)) throw new Error(unavailable)
        return verifiedDeliveryCopy(result, ref)
      } catch { throw new Error(unavailable) }
    },
    'tasks.linkedDeskOfferDiff': async (project, task, offer) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      const projectId = text(project, 'project'), taskId = text(task, 'task'), offerId = text(offer, 'proposal')
      const lookup = () => linkedOfferReviewDiff(ctx, projectId, taskId, offerId)
      const saved = lookup()
      if (saved === undefined) throw new Error(diffUnavailable)
      const diff = await linkedReviewDiff(saved.computer, taskId, projectId, saved.request)
      if (!isDeepStrictEqual(lookup(), saved)) throw new Error(diffUnavailable)
      return diff
    },
    'tasks.linkedDeskOfferCapture': async (project, task, offer) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      const projectId = text(project, 'project'), taskId = text(task, 'task'), offerId = text(offer, 'proposal')
      const lookup = () => linkedOfferReviewCapture(ctx, projectId, taskId, offerId)
      const saved = lookup()
      if (saved === undefined) throw new Error(CAPTURE_UNAVAILABLE)
      const image = await linkedReviewCapture(saved.computer, taskId, projectId, saved.request)
      if (!isDeepStrictEqual(lookup(), saved)) throw new Error(CAPTURE_UNAVAILABLE)
      return image
    },
    'tasks.decideLinkedDeskOffer': (projectId, taskId, offerId, decision) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      if (decision !== 'accepted' && decision !== 'declined') throw new Error('Choose a decision for the linked Desk proposal.')
      return decideLinkedOffer(ctx, text(projectId, 'project'), text(taskId, 'task'), text(offerId, 'proposal'), decision)
    },
    'tasks.prepareLinkedDeskFollowUp': (projectId, taskId, offerId, target) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      return decideLinkedOffer(ctx, text(projectId, 'project'), text(taskId, 'task'), text(offerId, 'proposal'), 'prepare', target)
    },
    [LINKED_DESK_HANDOFF_PREFLIGHT]: (project, claim) => {
      const peer = host.peer
      const grant = peer && linkGrants.get(ctx.root)?.(peer)
      if (!desktopPeer || !peer || !grant || !linkCall(ctx, grant, LINKED_DESK_HANDOFF_PREFLIGHT, [project, claim]).allowed) {
        throw new Error(NOT_FROM_A_DEVICE)
      }
      const { key, nodeId } = verifyLinkedHandoff(ctx, text(project, 'project'), peer, claim)
      return { key, nodeId, proof: linkedOfferProof(key, grant), decisionResults: true,
        supportsOutputFile: true, supportsReviewCheck: true, supportsReviewFile: true, supportsReviewDiff: true, supportsReviewCapture: true }
    },
    [LINKED_DESK_HANDOFF_OFFER]: (project, claim, proof, draft) => {
      const peer = host.peer
      const grant = peer && linkGrants.get(ctx.root)?.(peer)
      if (!desktopPeer || !peer || !grant || !linkCall(ctx, grant, LINKED_DESK_HANDOFF_OFFER, [project, claim]).allowed) {
        throw new Error(NOT_FROM_A_DEVICE)
      }
      return holdLinkedOffer(ctx, text(project, 'project'), peer, claim, proof, draft, grant)
    },
    [LINKED_DESK_HANDOFF_RESULT]: (project, claim, proof, offerId) => {
      const peer = host.peer
      const grant = peer && linkGrants.get(ctx.root)?.(peer)
      if (!desktopPeer || !peer || !grant || !linkCall(ctx, grant, LINKED_DESK_HANDOFF_RESULT, [project, claim]).allowed) {
        throw new Error(NOT_FROM_A_DEVICE)
      }
      return linkedOfferResult(ctx, text(project, 'project'), peer, claim, proof, text(offerId, 'proposal'), grant)
    },
    'tasks.sendBack': (id, note, request) => sendBack(id, note, startsBy(),
      host.peer === undefined ? sendBackRequestId(request) : undefined,
      host.peer !== undefined && typeof request === 'object' && request !== null
        ? (request as { [LINKED_SEND_BACK]?: SendBackDelivery })[LINKED_SEND_BACK] : undefined),
    [SEND_BACK_REVIEW]: (id, note, revision) => sendBack(id, note, startsBy(), undefined, undefined, text(revision, 'review revision')),
    [SEND_BACK_REVIEW_ANCHOR]: (id, note, revision, value) => {
      const anchor = readReviewFeedbackAnchor(value)
      if (anchor === undefined) throw new Error('Choose a file or acceptance criterion, or a diff line from this review.')
      return sendBack(id, note, startsBy(), undefined, undefined, text(revision, 'review revision'), anchor)
    },
    [COMMENT_ON_REVIEW]: (id, value, revisionValue, anchorValue, receiptOnly) => {
      requireWindowApproval()
      const taskId = text(id, 'task')
      const message = text(value, 'comment').trim()
      if (message === '' || message.length > REVIEW_COMMENT_CHARS) throw new Error('Write a comment up to 2,000 characters.')
      const revision = text(revisionValue, 'review revision')
      const anchor = readReviewFeedbackAnchor(anchorValue)
      if ((anchorValue != null && anchor === undefined) || (anchor && anchor.kind !== 'criterion' && protectedPath(anchor.path))) {
        throw new Error('Choose a review reference from this delivery.')
      }
      const task = ctx.projects.task(taskId)
      if (task === undefined) throw new Error('That task no longer exists.')
      const changed = 'This delivery changed. Open the current review before commenting.'
      const isCurrent = (current: Task) => current.status === 'Review' && reviewCommentRevision(current) === revision
      const querying = receiptOnly === true || (!ctx.projects.owns(task) && !isCurrent(task))
      const args = [message, revision, anchor ?? null, querying]
      return onOwner(taskId, COMMENT_ON_REVIEW, args, async currentId => {
        const lookup = () => {
          const current = ctx.projects.task(currentId)
          if (current === undefined || current.projectId !== task.projectId || !ctx.projects.owns(current)) throw new Error(changed)
          const from = approvalBy(COMMENT_ON_REVIEW, [currentId, ...args])
          if (desktopPeer && from.approvalGranted !== true) throw new Error('This linked computer may not comment on this review.')
          return { current, from }
        }
        const noteId = reviewNoteId('review-comment', task, revision, message, anchor)
        const recorded = ({ id, at }: ReviewComment): ReviewNoteReceipt => ({ status: 'recorded', noteId: id, at })
        const find = (current: Task) => current.reviewComments?.find(comment => comment.id === noteId && comment.revision === revision)
        const requireCurrent = (current: Task) => {
          if (!isCurrent(current) || (anchor !== undefined && !reviewFeedbackAnchorMatches(current, anchor))) throw new Error(changed)
          if (anchor?.kind !== 'file') return undefined
          const delivery = savedFolderDelivery(current)
          const file = delivery?.files.find(item => item.path === anchor.path && item.sha256 === anchor.sha256 && item.stored)
          if (delivery?.copiedOn !== ctx.nodes.self().id || file === undefined) throw new Error(changed)
          return file
        }
        const initial = lookup().current
        const saved = find(initial)
        if (saved !== undefined) return recorded(saved)
        if (querying) throw new Error(changed)
        const file = requireCurrent(initial)
        const valid = anchor?.kind === 'git-line' ? await gitReviewLineMatches(initial, anchor)
          : anchor?.kind === 'file' && file !== undefined
            ? await readDeliveryCopy({ dataDir: ctx.db.dataDir, taskId, runId: anchor.runId }, file).then(() => true, () => false) : true
        const { current, from } = lookup()
        const duplicate = find(current)
        if (duplicate !== undefined) return recorded(duplicate)
        const latestFile = requireCurrent(current)
        if (!valid || (anchor?.kind === 'git-line' && initial.worktree !== current.worktree) || !isDeepStrictEqual(file, latestFile)) {
          throw new Error('The owner could not verify this review reference.')
        }
        const delivery = reviewDeliveryLabel(current)
        const comment: ReviewComment = { id: noteId, text: message, author: initiatorText(from), at: Date.now(), revision,
          ...(anchor === undefined ? {} : { anchor }), ...(delivery === undefined ? {} : { delivery }) }
        const comments = [...(current.reviewComments ?? []), comment]
        if (comments.length > REVIEW_COMMENT_LIMIT || JSON.stringify(comments).length > MAX_VALUE) {
          throw new Error('This task has reached its review comment limit.')
        }
        ctx.projects.record(currentId, { reviewComments: comments }, from)
        ctx.get('log')?.write('info', 'task.review_comment', { taskId, projectId: current.projectId, by: from, data: { noteId } })
        return recorded(comment)
      })
    },
    [REVIEW_SEND_BACK_RECEIPT]: (id, note, revision, value) => {
      const anchor = readReviewFeedbackAnchor(value)
      if (value !== undefined && anchor === undefined) throw new Error('Choose a file or acceptance criterion, or a diff line from this review.')
      return sendBack(id, note, startsBy(), undefined, undefined, text(revision, 'review revision'), anchor, true)
    },
    // Folder work is approved on the computer that did it.
    'tasks.mergeDecision': (id, requestId, accept) => {
      // A merge is accepted by the person at a computer, never from a browser, a phone or another agent.
      if (!host.local) throw new Error('Accept a merge in PerkOS Runtime on the computer itself, not from a browser or a phone.')
      const taskId = text(id, 'task')
      const request = text(requestId, 'request')
      const task = ctx.projects.task(taskId)
      const mergeNode = task && (request === taskId && canRetryOwnerMerge(task)
        ? task.ownerNode : ctx.projects.project(task.projectId)?.merger?.nodeId)
      if (task && mergeNode && mergeNode !== ctx.nodes.self().id) {
        return (async () => {
          await ctx.get('oplogSync')?.sync(mergeNode, [projectScope(task.projectId)])
          return ctx.nodes.call(mergeNode, 'tasks.windowMergeDecision', [taskId, request, accept === true], through())
        })()
      }
      return ctx.oplog.approveAtWindow(taskId, () => ctx.work.mergeDecision(taskId, request, accept === true, by))
    },
    // Internal forwarding for linked desktops with an approval grant on this computer.
    'tasks.windowMergeDecision': (id, requestId, accept) => {
      if (host.peer === undefined) throw new Error('Only a linked desktop window can forward a merge decision.')
      if (!desktopPeer) throw new Error(WINDOW_DECIDES)
      const taskId = text(id, 'task')
      const request = text(requestId, 'request')
      const from = approvalBy('tasks.windowMergeDecision', [taskId, request, accept === true])
      if (from.approvalGranted !== true) throw new Error('This linked computer is not allowed to approve merges for this task.')
      return ctx.oplog.approveAtWindow(taskId, () => ctx.work.mergeDecision(taskId, request, accept === true, from))
    },
    [APPROVE_FOLDER_DELIVERY]: (id, value) => {
      const taskId = text(id, 'task')
      const revision = text(value, 'review revision')
      const task = ctx.projects.task(taskId)
      const approve = (currentId: string) => {
        const current = ctx.projects.task(currentId)
        const changed = 'This delivery changed. Open the current review before approving.'
        if (current === undefined || !visibleToCaller(current.projectId)) throw new Error(changed)
        const matches = folderDeliveryApprovalRevision(current) === revision
        const workflow = ctx.projects.boardColumns(current.projectId) !== undefined
        if (paired && host.scope === 'act' && workflow) {
          if (!matches) throw new Error(changed)
          return ctx.work.approve(currentId, false, { ...by, approvalGranted: true }, revision)
        }
        requireWindowApproval()
        const from = approvalBy(APPROVE_FOLDER_DELIVERY, [currentId, revision])
        if (desktopPeer && from.approvalGranted !== true) throw new Error('This linked computer is not allowed to approve this task.')
        const caller = workflow ? undefined : desktopCaller()
        if (!matches) {
          const decided = caller === undefined ? undefined : ctx.projects.recoverFolderApproval(current, caller, revision)
          if (decided === undefined) throw new Error(changed)
          return decided
        }
        return ctx.oplog.approveAtWindow(currentId, () => ctx.work.approve(currentId, false, from, revision, caller))
      }
      if (task?.worktree !== undefined) throw new Error('Open the current review before approving.')
      if (!(paired && host.scope === 'act' && task && ctx.projects.boardColumns(task.projectId) !== undefined)) requireWindowApproval()
      return onOwner(taskId, APPROVE_FOLDER_DELIVERY, [revision], approve)
    },
    'tasks.approve': (id, supportRevision) => {
      const taskId = text(id, 'task')
      const task = ctx.projects.task(taskId)
      if (folderDeliveryApprovalRevision(task) !== undefined) throw new Error('Open the current delivery in an updated PerkOS Runtime to approve it.')
      // Custom workflows stay on this computer and allow publication from a paired device with Act permission.
      if (paired && host.scope === 'act' && task !== undefined && ctx.projects.boardColumns(task.projectId) !== undefined) {
        return ctx.work.approve(taskId, false, { ...by, approvalGranted: true })
      }
      requireWindowApproval()
      const from = approvalBy('tasks.approve', [taskId])
      if (desktopPeer && from.approvalGranted !== true) throw new Error('This linked computer is not allowed to approve this task.')
      const approve = (id: string) => {
        if (folderDeliveryApprovalRevision(ctx.projects.task(id)) !== undefined) throw new Error('Open the current delivery in an updated PerkOS Runtime to approve it.')
        if (supportRevision !== undefined) {
          const current = ctx.projects.task(id)
          const delivery = current?.supportDeliveries?.at(-1)
          if (delivery === undefined || delivery.revision !== supportRevision || delivery.summary !== current?.result) {
            throw new Error('The support delivery changed. Open the current version before approving.')
          }
        }
        return ctx.oplog.approveAtWindow(id, () => ctx.work.approve(id, false, from))
      }
      if (task !== undefined && (task.worktree !== undefined || ctx.projects.project(task.projectId)?.plainFolderHost !== undefined)) {
        return onOwner(taskId, 'tasks.approve', supportRevision === undefined ? [] : [supportRevision], approve)
      }
      return approve(taskId)
    },
    'proof.image': async (id, value, project) => {
      const taskId = text(id, 'task')
      const hash = text(value, 'image').toLowerCase()
      if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Image id must be 64 hex characters.')
      const projectId = project === undefined ? undefined : text(project, 'project')
      const task = ctx.projects.task(taskId, projectId)
      if (projectId !== undefined && task?.projectId !== projectId) throw new Error('That task was not found in this project.')
      const line = task?.proof?.find(line => line.image?.id === hash)
      if (!task || !line) throw new Error('That image is not proof of this task.')
      const folder = join(ctx.db.dataDir, 'proof-images')
      const path = join(folder, `${hash}.png`)
      try { return (await readFile(path)).toString('base64') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      const origin = line.capture?.computer ?? task.ownerNode
      const here = line.capture === undefined ? ctx.projects.owns(task) : origin === ctx.nodes.self().id
      if (!origin || here || host.peer !== undefined) throw new Error('Proof image is unavailable on this computer.')
      const data = await ctx.nodes.call(origin, 'proof.image', projectId === undefined ? [taskId, hash] : [taskId, hash, projectId], through())
      if (typeof data !== 'string' || data.length > 12 * 1024 * 1024) throw new Error('Invalid proof image.')
      const png = Buffer.from(data, 'base64')
      if (png.length > 8 * 1024 * 1024 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || createHash('sha256').update(png).digest('hex') !== hash) throw new Error('Invalid proof image.')
      await mkdir(folder, { recursive: true })
      await writeFile(path, png)
      return png.toString('base64')
    },
    [REVIEW_CRITERION_CAPTURE]: async (taskId, projectId, value) => {
      const authority = field(value, 'deskHandoff')
      if ((!windowCaller && !desktopPeer) || (authority !== undefined && !desktopPeer)) throw new Error(CAPTURE_UNAVAILABLE)
      const ref = readReviewCaptureRef(authority === undefined ? value : field(value, 'ref'))
      if (typeof taskId !== 'string' || !taskId || typeof projectId !== 'string' || !projectId || ref === undefined) {
        throw new Error(CAPTURE_UNAVAILABLE)
      }
      const lookup = () => {
        const task = ctx.projects.task(taskId, projectId)
        if (task?.id !== taskId || task.projectId !== projectId || !visibleToCaller(projectId)) throw new Error(CAPTURE_UNAVAILABLE)
        if (host.peer !== undefined) {
          const grant = linkGrants.get(ctx.root)?.(host.peer)
          if (grant === undefined || !linkCall(ctx, grant, REVIEW_CRITERION_CAPTURE, [taskId, projectId, ref]).allowed) {
            throw new Error(CAPTURE_UNAVAILABLE)
          }
        }
        const link = reviewCaptureLink(task, ref)
        if (!link || (authority !== undefined && (host.peer === undefined || !ctx.projects.owns(task)
          || !confirmsLinkedEvidenceAuthority(ctx, task, host.peer, authority)))) throw new Error(CAPTURE_UNAVAILABLE)
        return link
      }
      const link = lookup()
      const origin = link.captureComputer
      const here = origin !== undefined && origin === ctx.nodes.self().id
      if (host.peer !== undefined && !here) throw new Error(CAPTURE_UNAVAILABLE)
      try {
        const image = origin === undefined || here
          ? (await readVerifiedCapture(ctx.db.dataDir, ref.sha256)).toString('base64')
          : await linkedReviewCapture(origin, taskId, projectId, ref)
        if (!isDeepStrictEqual(lookup(), link)) throw new Error(CAPTURE_UNAVAILABLE)
        return image
      } catch { throw new Error(CAPTURE_UNAVAILABLE) }
    },
    [REVIEW_CRITERION_CHECK]: async (taskId, projectId, value) => {
      const authority = field(value, 'deskHandoff')
      const ref = readReviewCheckRef(authority === undefined ? value : field(value, 'ref'))
      if ((!windowCaller && !desktopPeer) || (authority !== undefined && !desktopPeer) || ref === undefined
        || typeof taskId !== 'string' || !taskId
        || typeof projectId !== 'string' || !projectId) throw new Error(CHECK_RECEIPT_UNAVAILABLE)
      const lookup = () => {
        const task = ctx.projects.task(taskId, projectId)
        if (task?.id !== taskId || task.projectId !== projectId || !visibleToCaller(projectId)) throw new Error(CHECK_RECEIPT_UNAVAILABLE)
        if (host.peer !== undefined) {
          const grant = linkGrants.get(ctx.root)?.(host.peer)
          if (grant === undefined || !linkCall(ctx, grant, REVIEW_CRITERION_CHECK, [taskId, projectId, ref]).allowed) {
            throw new Error(CHECK_RECEIPT_UNAVAILABLE)
          }
        }
        const saved = reviewCheckLink(task, ref)
        if (saved === undefined) throw new Error(CHECK_RECEIPT_UNAVAILABLE)
        if (authority !== undefined && (host.peer === undefined || saved.link.checkComputer !== ctx.nodes.self().id
          || !confirmsLinkedEvidenceAuthority(ctx, task, host.peer, authority))) throw new Error(CHECK_RECEIPT_UNAVAILABLE)
        return saved
      }
      const saved = lookup()
      const origin = saved.link.checkComputer
      const here = origin === undefined || origin === ctx.nodes.self().id
      if (host.peer !== undefined && !here) throw new Error(CHECK_RECEIPT_UNAVAILABLE)
      try {
        const receipt = here ? await savedReviewCheck(ctx, taskId, projectId, saved.attempt, ref) : await linkedReviewCheck(origin, taskId, projectId, ref)
        if (receipt === undefined || !isDeepStrictEqual(lookup(), saved)) throw new Error(CHECK_RECEIPT_UNAVAILABLE)
        return receipt
      } catch { throw new Error(CHECK_RECEIPT_UNAVAILABLE) }
    },
    [REVIEW_CRITERION_DIFF]: async (taskId, projectId, value) => {
      const authority = field(value, 'deskHandoff')
      const ref = readReviewDiffRef(authority === undefined ? value : field(value, 'ref'))
      if ((!windowCaller && !desktopPeer) || (authority !== undefined && !desktopPeer) || ref === undefined || typeof taskId !== 'string' || !taskId
        || typeof projectId !== 'string' || !projectId || protectedPath(ref.path)) throw new Error(diffUnavailable)
      const lookup = () => {
        const task = ctx.projects.task(taskId, projectId)
        if (task?.id !== taskId || task.projectId !== projectId || !visibleToCaller(projectId)) throw new Error(diffUnavailable)
        if (host.peer !== undefined) {
          const grant = linkGrants.get(ctx.root)?.(host.peer)
          if (grant === undefined || !linkCall(ctx, grant, REVIEW_CRITERION_DIFF, [taskId, projectId, ref]).allowed) {
            throw new Error(diffUnavailable)
          }
        }
        const saved = reviewDiffLink(task, ref)?.savedDiff
        if (saved === undefined || (saved.oldPath !== undefined && protectedPath(saved.oldPath))) throw new Error(diffUnavailable)
        if (authority !== undefined && (host.peer === undefined || saved.computer !== ctx.nodes.self().id
          || !confirmsLinkedEvidenceAuthority(ctx, task, host.peer, authority))) throw new Error(diffUnavailable)
        return saved
      }
      const saved = lookup()
      const here = saved.computer === ctx.nodes.self().id
      if (!here && host.peer !== undefined) throw new Error(diffUnavailable)
      try {
        const diff = here
          ? readSavedReviewDiff(ctx.db.dataDir, { taskId, projectId, runId: ref.runId, revision: ref.revision, path: ref.path, sha256: ref.sha256 }, saved)
          : await linkedReviewDiff(saved.computer, taskId, projectId, ref)
        if (!isDeepStrictEqual(lookup(), saved)) throw new Error(diffUnavailable)
        return diff
      } catch { throw new Error(diffUnavailable) }
    },
    [LINK_FOLDER_CRITERION_EVIDENCE]: (id, value, criterionValue, fileValue) => {
      requireWindowApproval()
      const taskId = text(id, 'task')
      const revision = text(value, 'review revision')
      const criterion = readReviewFeedbackAnchor(criterionValue)
      const anchor = readReviewFeedbackAnchor(fileValue)
      if (criterion?.kind !== 'criterion' || anchor?.kind !== 'file' || protectedPath(anchor.path)) {
        throw new Error('Choose an acceptance criterion and a saved file from this delivery.')
      }
      const args = [revision, criterion, anchor]
      return onOwner(taskId, LINK_FOLDER_CRITERION_EVIDENCE, args, async currentId => {
        const lookup = () => {
          const task = ctx.projects.task(currentId)
          const delivery = savedFolderDelivery(task)
          const file = delivery?.files.find(item => item.stored && item.path === anchor.path && item.sha256 === anchor.sha256)
          if (task === undefined || !ctx.projects.owns(task) || criterionEvidenceRevision(task) !== revision
            || !reviewFeedbackAnchorMatches(task, criterion) || !reviewFeedbackAnchorMatches(task, anchor) || !delivery || !file) {
            throw new Error('This review changed. Open the current delivery before linking evidence.')
          }
          const from = approvalBy(LINK_FOLDER_CRITERION_EVIDENCE, [currentId, ...args])
          if (desktopPeer && from.approvalGranted !== true) throw new Error('This linked computer may not link review evidence.')
          if (delivery.copiedOn !== ctx.nodes.self().id) throw new Error('Open the review on the computer that saved its files.')
          return { task, delivery, file, from }
        }
        const selected = lookup()
        await readDeliveryCopy({ dataDir: ctx.db.dataDir, taskId: currentId, runId: anchor.runId }, selected.file)
        const { task, delivery, from } = lookup()
        const prior = folderEvidenceFor(task, delivery.runId)
        const next = {
          line: criterion.line, criterion: criterion.text.slice(0, FOLDER_CRITERION_LABEL_LIMIT),
          criterionHash: createHash('sha256').update(criterion.text).digest('hex'), path: anchor.path, sha256: anchor.sha256,
        }
        const previous = prior.find(entry => entry.line === next.line)
        if (previous?.criterionHash === next.criterionHash && previous.path === next.path && previous.sha256 === next.sha256) return task
        if (previous === undefined && prior.length >= FOLDER_CRITERION_EVIDENCE_LIMIT) {
          throw new Error('This delivery already has ten linked criteria. Choose an existing criterion to update it.')
        }
        const links = [...prior.filter(entry => entry.line !== next.line), next].sort((a, b) => a.line - b.line)
        const history = task.folderCriterionEvidence?.filter(each => each.runId !== delivery.runId) ?? []
        const recorded = ctx.projects.record(currentId, { folderCriterionEvidence: [...history, { runId: delivery.runId, links }] }, from)
        ctx.get('log')?.write('info', 'task.criterion_evidence', {
          taskId: currentId, taskCode: task.code, projectId: task.projectId, by: from,
          data: { runId: delivery.runId, criterionLine: next.line },
        })
        return recorded
      })
    },
    [LINK_REVIEW_CRITERION_EVIDENCE]: (id, value, criterionValue, artifactValue) => {
      requireWindowApproval()
      const revision = text(value, 'review revision')
      const criterion = readReviewFeedbackAnchor(criterionValue)
      const artifact = readReviewArtifact(artifactValue)
      if (criterion?.kind !== 'criterion' || artifact === undefined || (artifact.kind === 'diff' && protectedPath(artifact.path))) {
        throw new Error('Choose an acceptance criterion and verified evidence from this delivery.')
      }
      const args = [revision, criterion, artifact]
      return onOwner(id, LINK_REVIEW_CRITERION_EVIDENCE, args, async taskId => {
        const lookup = () => {
          const task = ctx.projects.task(taskId)
          if (task?.status !== 'Review' || task.attempt === undefined || task.dispatchState === 'awaiting_merge' || !ctx.projects.owns(task)
            || reviewDeliveryRevision(task) !== revision || !reviewFeedbackAnchorMatches(task, criterion)) {
            throw new Error('This review changed. Open the current delivery before linking evidence.')
          }
          const from = approvalBy(LINK_REVIEW_CRITERION_EVIDENCE, [taskId, ...args])
          if (desktopPeer && from.approvalGranted !== true) throw new Error('This linked computer may not link review evidence.')
          return { task, attempt: task.attempt, from }
        }
        const before = lookup()
        // Silent: unreadable or changed artifacts cannot be linked as evidence.
        const verified = await verifiedReviewArtifact(ctx, before.task, artifact).catch(() => undefined)
        const { task, attempt, from } = lookup()
        if (!verified || !verified.label || task.worktree !== before.task.worktree
          || !isDeepStrictEqual(artifactProof(task, artifact), artifactProof(before.task, artifact))) {
          throw new Error('The owner could not verify this evidence for the current delivery.')
        }
        const history = task.reviewCriterionEvidence ?? []
        const same = history.find(item => item.runId === attempt.runId && item.revision === revision)
        const links = same?.links ?? []
        const next = {
          line: criterion.line, criterion: criterion.text.slice(0, FOLDER_CRITERION_LABEL_LIMIT),
          criterionHash: createHash('sha256').update(criterion.text).digest('hex'), label: verified.label.slice(0, 260), artifact,
        }
        const previous = links.find(({ captureComputer: _, checkComputer: __, savedDiff: ___, ...link }) => isDeepStrictEqual(link, next))
        if (previous !== undefined && artifact.kind !== 'diff') return task
        if (previous === undefined && links.length >= REVIEW_EVIDENCE_LIMIT) throw new Error('This review already has ten evidence links.')
        const captureComputer = artifact.kind === 'capture' ? artifactProof(before.task, artifact)?.capture?.computer : undefined
        let savedDiff
        if (artifact.kind === 'diff') {
          if (verified.file === undefined) throw new Error('The owner could not verify this evidence for the current delivery.')
          const { path, sha256 } = artifact
          try {
            savedDiff = saveReviewDiff(ctx.db.dataDir, { taskId, projectId: task.projectId, runId: attempt.runId, revision, path, sha256 },
              verified.file, ctx.nodes.self().id)
          } catch { throw new Error('The owner could not save this diff as evidence for the current delivery.') }
        }
        const linked = { ...next, ...(artifact.kind === 'check' ? { checkComputer: ctx.nodes.self().id } : {}), ...(captureComputer === undefined ? {} : { captureComputer }), ...(savedDiff === undefined ? {} : { savedDiff }) }
        if (isDeepStrictEqual(previous, linked)) return task
        const retained = previous === undefined ? [...links, linked] : links.map(item => item === previous ? linked : item)
        const recorded = ctx.projects.record(taskId, { reviewCriterionEvidence: [...history.filter(item => item !== same),
          { runId: attempt.runId, revision, attempt: attempt.runNumber, links: retained },
        ].slice(-REVIEW_EVIDENCE_HISTORY) }, from)
        ctx.get('log')?.write('info', 'task.criterion_evidence', {
          projectId: task.projectId, taskId, taskCode: task.code, by: from, data: { runId: attempt.runId, criterionLine: criterion.line },
        })
        return recorded
      })
    },
    [FOLDER_DELIVERY_FILE]: async (id, run, value) => {
      const taskId = text(id, 'task')
      const runId = text(run, 'attempt')
      const unavailable = 'The saved copy of this delivery file is unavailable.'
      const authority = field(value, 'deskHandoff')
      const ref = authority === undefined ? undefined : readReviewFileRef(field(value, 'ref'))
      if (authority !== undefined && (!desktopPeer || ref?.runId !== runId || protectedPath(ref.path))) throw new Error(unavailable)
      const path = ref?.path ?? text(value, 'file')
      const lookup = () => {
        const task = ctx.projects.task(taskId)
        const delivery = task?.folderDeliveries?.find(each => each.runId === runId)
        const file = delivery?.files.find(each => each.path === path && each.stored)
        if (task === undefined || !visibleToCaller(task.projectId) || !delivery?.copiedOn || !file) throw new Error(unavailable)
        if (host.peer !== undefined) {
          const grant = linkGrants.get(ctx.root)?.(host.peer)
          if (grant === undefined || !linkCall(ctx, grant, FOLDER_DELIVERY_FILE, [taskId, runId, path]).allowed) throw new Error(unavailable)
        }
        if (ref !== undefined && (host.peer === undefined || delivery.copiedOn !== ctx.nodes.self().id
          || !savedReviewFile(task, ref, delivery.copiedOn)
          || !confirmsLinkedEvidenceAuthority(ctx, task, host.peer, authority))) throw new Error(unavailable)
        return { task, computer: delivery.copiedOn, file }
      }
      const snapshot = lookup()
      const here = snapshot.computer === ctx.nodes.self().id
      if (host.peer !== undefined && !here) throw new Error(unavailable)
      if (!here && !ctx.nodes.list().some(node => node.id === snapshot.computer && node.state === 'online')) {
        throw new Error('The computer that saved this delivery is offline or unlinked.')
      }
      const result = here
        ? await readDeliveryCopy({ dataDir: ctx.db.dataDir, taskId, runId }, snapshot.file)
        : await ctx.nodes.call(snapshot.computer, FOLDER_DELIVERY_FILE, [taskId, runId, path], through())
      const current = lookup()
      if (current.computer !== snapshot.computer || current.file.sha256 !== snapshot.file.sha256
        || current.file.size !== snapshot.file.size || current.task.projectId !== snapshot.task.projectId) throw new Error(unavailable)
      return verifiedDeliveryCopy(result, current.file)
    },
    'tasks.folder': (id, path) => onOwner(id, 'tasks.folder', [path], taskId => {
      const task = ctx.projects.task(taskId)
      if (!task?.worktree) throw new Error('The task’s folder no longer exists.')
      return taskFolder(task.worktree, path)
    }),
    'tasks.file': (id, path) => onOwner(id, 'tasks.file', [path], taskId => {
      const task = ctx.projects.task(taskId)
      if (!task?.worktree) throw new Error('The task’s folder no longer exists.')
      return taskFile(task.worktree, path)
    }),
    'tasks.media': (id, path, hash) => onOwner(id, 'tasks.media', [path, hash], taskId => {
      const task = ctx.projects.task(taskId)
      const media = task?.proof?.find(line => line.status === 'passed' && line.media?.path === path && line.media?.hash === hash)?.media
      if (!task?.worktree || !media) throw new Error('Media from this task’s review is unavailable.')
      return readTaskMedia(task.worktree, media)
    }),
    'media.settings': () => {
      if (!host.local) throw new Error('Open Media settings on this computer.')
      return mediaSettings(ctx.db.dataDir)
    },
    'media.save': value => {
      if (!host.local) throw new Error('Change Media settings on this computer.')
      return saveMediaSettings(ctx.db.dataDir, value)
    },
    'tasks.writeFile': (id, path, hash, contents) => onOwner(id, 'tasks.writeFile', [path, hash, contents], taskId => ctx.work.saveTaskFile(taskId, path, hash, contents, by)),
    'tasks.runFreshChecks': id => onOwner(id, 'tasks.runFreshChecks', [], taskId => ctx.work.runFreshChecks(taskId, by)),
    'tasks.finishEditing': id => onOwner(id, 'tasks.finishEditing', [], taskId => ctx.work.finishTaskEditing(taskId)),
    'tasks.knowledgeEvidence': (projectId, taskId) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      return ctx.get('knowledge')?.dispatchSources(text(projectId, 'project'), text(taskId, 'task'))
    },
    [TASK_RUN_EVIDENCE]: (projectId, taskId) => taskRunEvidence(ctx, text(projectId, 'project'), text(taskId, 'task')),
    [MAIN_TEST_CALL]: (projectId, file) => {
      if (behind?.for.kind !== 'sparky') throw new Error(NOT_FOR_AN_AGENT)
      return checkTestOnMain(ctx, text(projectId, 'project'), text(file, 'test file'))
    },
    [PR_DIAGNOSIS]: (projectId, taskId) => {
      if (host.peer === undefined || behind?.for.kind !== 'person' || behind.for.device !== undefined) throw new Error(NOT_AT_THE_WINDOW)
      return ctx.work.pullRequestDiagnosis(text(projectId, 'project'), text(taskId, 'task'))
    },
    [PR_RETRY]: (taskId, token) => {
      if (host.peer === undefined || behind?.for.kind !== 'person' || behind.for.device !== undefined) throw new Error(NOT_AT_THE_WINDOW)
      const id = text(taskId, 'task')
      return ctx.oplog.approveAtWindow(id, () =>
        ctx.work.retryPullRequest(id, text(token, 'pull request failure'), approvalBy('tasks.approve', [id])))
    },
    [FINISH_REVIEW]: (taskId, decision) => {
      if (host.peer === undefined || behind?.for.kind !== 'person' || behind.for.device !== undefined) throw new Error(NOT_AT_THE_WINDOW)
      return finishReviewHere(text(taskId, 'task'), decision)
    },
    [FINISH_LINKED_REPLACEMENT]: (taskId, decision, revision) => {
      const peer = host.peer
      if (peer === undefined || !desktopPeer) throw new Error(NOT_AT_THE_WINDOW)
      const id = text(taskId, 'task')
      const reason = text(field(decision, 'reason'), 'reason')
      const replacementPr = text(field(decision, 'replacementPr'), 'replacement pull request')
      const check = (): void => {
        const grant = linkGrants.get(ctx.root)?.(peer)
        if (grant === undefined || !linkCall(ctx, grant, FINISH_LINKED_REPLACEMENT, [id]).allowed) {
          throw new Error('This link may not approve this task.')
        }
        const current = ctx.projects.task(id)
        if (current === undefined || !ctx.projects.owns(current) || replacementReviewRevision(current) !== revision) {
          throw new Error(REPLACEMENT_REVIEW_CHANGED)
        }
      }
      check()
      return ctx.work.finishReplacedReview(id, reason, by, replacementPr, check)
    },
    [REVIEW_CHECKS]: (id, value) => {
      const revision = text(value, 'review check revision')
      return onOwner(id, REVIEW_CHECKS, [revision], async taskId => {
        const task = ctx.projects.task(taskId)
        if (task?.status !== 'Review' || !ctx.projects.owns(task) || reviewChecksRevision(task) !== revision) return undefined
        const checks = await reviewCheckStates(ctx, task)
        const latest = ctx.projects.task(taskId)
        return latest && reviewChecksRevision(latest) === revision && ctx.projects.owns(latest)
          && isDeepStrictEqual(latest.proof, task.proof) ? checks : undefined
      })
    },
    'tasks.reviewEvidence': (id, reviewId) => {
      const task = ctx.projects.task(text(id, 'task'))
      const review = text(reviewId, 'review')
      if (!task?.reviews?.some(record => record.id === review)) throw new Error('That review no longer exists.')
      const record = ctx.projects.reviewRecord(task.projectId, review)
      if (!record) throw new Error('That review no longer exists.')
      return { prompt: record.prompt, diff: record.diff }
    },
    'tasks.diff': async id => {
      const taskId = text(id, 'task')
      const task = ctx.projects.task(taskId)
      if (!task) throw new Error('That task no longer exists.')
      const remote = task.ownerNode !== undefined && !ctx.projects.owns(task)
      const owner = remote ? ctx.nodes.list().find(node => node.id === task.ownerNode) : undefined
      const computer = remote
        ? { id: task.ownerNode!, name: owner?.name ?? task.ownerName ?? task.ownerNode! }
        : ctx.nodes.self()
      const agent = task.agentId === undefined ? undefined : { id: task.agentId, name: task.agentName ?? (!remote ? ctx.bots.get(task.agentId)?.name : undefined) ?? task.agentId }
      const context: TaskDiff = { computer, agent, branch: task.branch, pr: task.pr, readAt: Date.now(), files: [], omitted: [] }
      if (remote) {
        if (owner?.permissionEnded !== undefined) return { ...context, reason: 'access-denied',
          message: `The link’s permission from ${computer.name} ended. Open the changes on that computer.` } satisfies TaskDiff
        const changed = { ...context, reason: 'review-changed', message: 'The task changed while reading its changes. Refresh to see the current version.' } satisfies TaskDiff
        try {
          const diff = await onOwner(taskId, 'tasks.diff', [], () => changed)
          const current = ctx.projects.task(taskId)
          if (current?.ownerNode !== task.ownerNode || current?.attempt?.runId !== task.attempt?.runId || current?.reviewTree !== task.reviewTree) return changed
          return diff
        } catch (error) { return { ...context, ...remoteDiffFailure(error, computer.name) } satisfies TaskDiff }
      }
      const versions = await gitTaskVersions(task, ctx.projects.project(task.projectId)?.folder, ctx.work?.github)
      const { current, ...saved } = versions
      Object.assign(context, saved)
      try {
        if (!task.worktree || statSync(task.worktree, { throwIfNoEntry: false })?.isDirectory() !== true) {
          return { ...context, reason: task.worktree || task.branch || task.pr || task.approvedHead || task.reviews?.length ? 'missing-folder' : 'no-folder', message: task.worktree || task.branch || task.pr || task.approvedHead || task.reviews?.length ? 'The task’s folder no longer exists.' : 'This task has no folder yet.' } satisfies TaskDiff
        }
        const result = current
        if (!result) throw new Error(versions.versions.at(-1)?.reason ?? 'The task folder could not be read.')
        // Silent: historical comparisons stay available if the current checkout cannot be read.
        const review = await gitReviewPatch(task).catch(() => undefined)
        const latest = ctx.projects.task(taskId)
        if (review !== undefined && latest !== undefined && ctx.projects.owns(latest)
          && latest.worktree === task.worktree && review.reviewPatch?.revision === reviewDeliveryRevision(latest)) {
          context.versions?.unshift(review)
        }
        return { ...context, ...result, readAt: Date.now(),
          ...(result.omitted.length ? { reason: 'size-limit' as const, message: 'The diff reached its size limit. Files left out: ' + result.omitted.join(', ') }
            : result.files.length === 0 ? { reason: 'empty' as const, message: 'No file changed.' } : {}) } satisfies TaskDiff
      } catch (error) {
        return { ...context, reason: 'failed', message: 'Reading the changes failed. ' + (error instanceof Error ? error.message : String(error)) } satisfies TaskDiff
      }
    },
    'tasks.resolve': (id, conflictId, choice) => ctx.projects.resolve(text(id, 'task'), text(conflictId, 'change'), choice === 'other' ? 'other' : 'kept', windowCaller || desktopPeer),
    'checks.list': () => ctx.checks.list(),
    'checks.slots': () => checkLine.status(),
    'checks.setSlots': setting => {
      if (!host.local || !isCheckSlotSetting(setting)) throw new Error('Change this setting on this computer.')
      return saveCheckSlots(ctx.db.dataDir, setting)
    },
    'home.send': (message, spokenProposalId) => {
      if (host.peer !== undefined) throw new Error(NO_CHAINS)
      return ctx.sparkyDesk.sendHome(text(message, 'message'), host.local, proposalWindow, optionalText(spokenProposalId, 'proposal'))
    },
    'home.retrySparky': (chatId, requestId) => {
      if (host.peer !== undefined) throw new Error(NO_CHAINS)
      ctx.sparkyDesk.retry(text(chatId, 'conversation'), text(requestId, 'request'), proposalWindow)
    },
    'home.retryProject': (proposalId, projectId) => {
      if (proposalWindow === undefined) throw new Error('Retry the project in the PerkOS Runtime window.')
      return ctx.sparkyDesk.retryHomeProject(text(proposalId, 'proposal'), text(projectId, 'project'))
    },
    'home.stageDeskConfirmation': value => {
      if (proposalWindow === undefined) throw new Error('Review the desk in the PerkOS Runtime window.')
      return ctx.sparkyDesk.stageDeskConfirmation(deskAnswers(value))
    },
    'home.decideProposal': (proposalId, accept, via) => {
      if (!host.local) throw new Error('Confirm Sparky’s proposal in the PerkOS Runtime window.')
      if (typeof accept !== 'boolean' || (via !== 'button' && via !== 'voice')) throw new Error('Choose Do it or Cancel.')
      const id = text(proposalId, 'proposal')
      if (id.startsWith(DESK_SETUP_PROPOSAL_PREFIX) && proposalWindow === undefined) throw new Error('Confirm the desk in the PerkOS Runtime window.')
      return ctx.sparkyDesk.decideHomeProposal(id, accept, via, by, invokeProposal)
    },
    'home.summary': () => ctx.home.summary(),
    'home.workload': async projectId => {
      const result = await readWorkload(projectId === undefined ? undefined : text(projectId, 'project'), true)
      return {
        load: result.charts[0], openTasks: result.charts[4], openTaskGroups: result.openTaskGroups ?? [],
        computers: result.computers, tasks: result.tasks,
        ...(result.idleReason === undefined ? {} : { idleReason: result.idleReason, waitingGroups: result.waitingGroups }),
        ...(result.idleNotice === undefined ? {} : { idleNotice: result.idleNotice }),
      }
    },
    // Who is signed in is for anyone who can look. Signing in and out is done at the computer: it opens that
    // computer's browser, and it says whose computer this is.
    // A code that waits, the link that carries it and the wallet that approved it are for the person at the
    // computer: whoever can read the code can approve it, so a paired device or another computer is not told.
    'account.status': async () => {
      const status = await ctx.account.status()
      if (host.local) return status
      const { code: _code, asked: _asked, answerBy: _answerBy, ...rest } = status
      return rest
    },
    'account.signIn': () => { accountHere(); return ctx.account.signIn() },
    'account.cancelSignIn': () => { accountHere(); ctx.account.cancelSignIn() },
    // Reading the list asks the sign-in service with this computer's session, and may renew it on the way: not
    // for a device that may only look.
    'account.computers': () => ctx.account.computers(),
    // Signed out here at once; the answer waits for the service to be told, which the caller does not need.
    'account.signOut': async () => { accountHere(); await ctx.account.signOut() },
    'profile.get': () => ctx.profile.get(),
    'profile.update': patch => {
      const name = field(patch, 'name')
      // Only the person at the computer has been asked: a paired phone or a linked computer cannot answer for them.
      const introduced = host.local ? field(patch, 'introduced') : undefined
      // Either field alone is a change; being introduced only ever becomes true.
      if (name === undefined && introduced !== true) throw new Error('name must be text.')
      return ctx.profile.update({ ...(name === undefined ? {} : { name: text(name, 'name') }), ...(introduced === true ? { introduced: true } : {}) })
    },
    'connections.list': () => ctx.connections.views(),
    'connections.connect': (providerId, key) => {
      onThisComputer()
      return ctx.connections.connect(text(providerId, 'provider'), key === undefined ? undefined : text(key, 'key'))
    },
    'connections.disconnect': providerId => {
      onThisComputer()
      return ctx.connections.disconnect(text(providerId, 'provider'))
    },
    'chats.knowledgeEvidence': (chatId, ids) => {
      if (!windowCaller) throw new Error(NOT_FROM_A_DEVICE)
      return ctx.chats.knowledgeEvidence(text(chatId, 'chat'), Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : [])
    },
    'chats.history': botId => {
      const id = text(botId, 'agent')
      return ctx.sparkyDesk?.chatHistory(id, host.local, desktopPeer) ?? ctx.chats.history(id)
    },
    'chats.send': (botId, message, messageId) => {
      const id = text(botId, 'agent')
      const words = text(message, 'message')
      const requestId = optionalText(messageId, 'message id')
      const permission = guest()
      if (permission !== undefined) {
        const task = grantedTaskChat(ctx, permission, id)
        if (task === undefined) throw new Error('This computer is not allowed to talk to agents here.')
        return ctx.chats.sendTask(task, words, requestId)
      }
      if (desktopPeer && SparkyDesk.asksForProjectFolder(words)) {
        const sparky = sparkyOf(ctx.bots.list())
        const grant = linkGrants.get(ctx.root)?.(host.peer!)
        if (sparky?.id === id && grant !== undefined) {
          const project = ctx.sparkyDesk.folderRequestProject(words, projectId =>
            linkCall(ctx, grant, 'projects.folderPreview', [projectId]).allowed)
          return ctx.sparkyDesk.requestProjectFolder(sparky, id, project, words, requestId)
        }
      }
      return ctx.chats.send(id, words, requestId, host.local && host.peer === undefined ? { preview: true } : undefined)
    },
    'chats.stop': botId => ctx.chats.stop(text(botId, 'agent')),
    'chats.clear': botId => {
      const id = text(botId, 'agent')
      if (!host.local) ctx.get('sparkyDesk')?.requireWindowForSettingsOnClear(id)
      return ctx.chats.clear(id, { forgetSession: guest() === undefined })
    },
    'chats.folder': botId => ctx.chats.folder(text(botId, 'agent')),
    'chats.pickFolder': async botId => {
      const chatId = text(botId, 'agent')
      const folder = await host.pickFolder(ctx.chats.folder(chatId))
      if (folder === undefined) return undefined
      await ctx.chats.setFolder(chatId, folder)
      return folder
    },
    'chats.setFolderPath': async (botId, path) => {
      const folder = checkFolderPath(text(path, 'folder'))
      const chatId = text(botId, 'agent')
      return withLinkReach('chats.setFolderPath', [botId, path], ctx.chats.folder(chatId) === folder ? undefined : {
        summary: `Set the chat folder for ${JSON.stringify(ctx.bots.get(chatId)?.name ?? chatId)}?`, detail: JSON.stringify(folder),
      }, async () => {
        await ctx.chats.setFolder(chatId, folder)
        return folder
      })
    },
    'chats.clearFolder': botId => ctx.chats.setFolder(text(botId, 'agent'), undefined),
    'chats.answer': (approvalId, allow) => {
      requireWindowApproval()
      return ctx.chats.answer(text(approvalId, 'approval'), allow === true)
    },
    'chats.live': () => ctx.live.list(),
    'chats.access': botId => ctx.chats.access(text(botId, 'agent')),
    'chats.setAccess': (botId, access) => {
      const chatId = text(botId, 'agent')
      return withLinkReach('chats.setAccess', [botId, access], access === 'full' && ctx.chats.access(chatId) !== 'full' ? {
        summary: `Give ${JSON.stringify(ctx.bots.get(chatId)?.name ?? chatId)} Full access in chat?`,
      } : undefined, () => ctx.chats.setAccess(chatId, access === 'full' ? 'full' : 'ask'))
    },
    'terminal.open': (botId, cols, rows) => openTerminal(ctx.chats.folder(text(botId, 'agent')), cols, rows),
    // In the project's folder, or the home folder while it has none.
    'terminal.openProject': (id, cols, rows) => {
      const project = ctx.projects.project(text(id, 'project'))
      if (project === undefined) throw new Error('That project no longer exists.')
      return openTerminal(project.folder, cols, rows)
    },
    'terminal.openTask': (id, cols, rows) => {
      const task = ctx.projects.task(text(id, 'task'))
      if (task === undefined) throw new Error('That task no longer exists.')
      if (!ctx.projects.owns(task)) {
        const name = ctx.nodes.list().find(node => node.id === task.ownerNode)?.name ?? task.ownerName ?? 'Another computer'
        throw new Error(`Open this task’s terminal on ${name}.`)
      }
      if (!task.worktree) throw new Error('This task has no working folder yet.')
      if (statSync(task.worktree, { throwIfNoEntry: false })?.isDirectory() !== true) {
        throw new Error('This task no longer has a working folder on this computer.')
      }
      return openTerminal(task.worktree, cols, rows)
    },
    'terminal.write': (id, data) => ctx.terminals.write(text(id, 'terminal'), typeof data === 'string' ? data : ''),
    'terminal.resize': (id, cols, rows) => ctx.terminals.resize(text(id, 'terminal'), Number(cols), Number(rows)),
    'terminal.close': id => {
      opened.delete(text(id, 'terminal'))
      ctx.terminals.close(text(id, 'terminal'))
    },
    // The last known statuses: asking the person's CLIs again takes seconds.
    'usage.report': () => ctx.usage.report(ctx.bots.list(), ctx.runtimes.known().flatMap(status => status.cooling ?? [])),
    'health.setWatchdog': enabled => {
      const health = ctx.get('health')
      if (!host.local || health === undefined) throw new Error(NOT_FROM_A_DEVICE)
      if (typeof enabled !== 'boolean') throw new Error('Choose whether to restart this app automatically.')
      health.setWatchdog(enabled)
    },
    'support.submit': (draft, key) => supportClient.submit(key, draft),
    'support.mine': key => supportClient.mine(key),
    'support.submitWithSession': draft => reportWithSession('POST', headers => supportClient.submitWithSession(headers, draft)),
    'support.mineWithSession': () => reportWithSession('GET', headers => supportClient.mineWithSession(headers)),
    'support.createTask': async (value, key) => {
      if (!ownSupport('support.createTask')) throw new Error(NOT_FROM_A_DEVICE)
      const id = text(value, 'handoff ID')
      const handoff = await supportClient.handoff(key, id)
      if (host.workProjectId !== undefined && host.workProjectId !== handoff.projectId) throw new Error('This support task belongs to another project.')
      if (handoff.taskId !== undefined) return { id: handoff.taskId, projectId: handoff.projectId }
      const triage = ctx.projects.project(handoff.projectId)?.desk?.id === SUPPORT_TRIAGE_DESK_ID
      const task = ctx.projects.createTask({
        projectId: handoff.projectId, name: handoff.title, prompt: handoff.summary, status: 'Backlog',
        ...(triage ? { acceptance: SUPPORT_TRIAGE_ACCEPTANCE } : {}),
      }, by, id)
      await supportClient.link(key, id, task.projectId)
      return { id: task.id, projectId: task.projectId, code: task.code }
    },
    'health.report': () => ctx.get('health')?.report() ?? { computers: [], problems: [] },
    'health.disk': () => ctx.get('health')?.diskAlerts() ?? [],
    // An error the app's own window showed or survived. Refused to any other device by WINDOW_ONLY.
    'diagnostics.report': report => { reportWindowError(report) },
    // The journal, the crash list and the versions, in one file the person shares by hand. Never the crash dumps.
    'health.saveReport': async () => {
      const health = ctx.get('health')
      if (!host.local || !host.saveReport || health === undefined) throw new Error(NOT_FROM_A_DEVICE)
      const versions = Object.fromEntries(['electron', 'chrome', 'node'].flatMap(name => process.versions[name] === undefined ? [] : [[name, process.versions[name]!]]))
      const file = await health.crashFile({ ...versions, platform: `${process.platform} ${release()} ${process.arch}` })
      return host.saveReport(`perkos-report-${new Date().toISOString().slice(0, 10)}.json`, file)
    },
    'logs.query': filter => localJournal(ctx, filter),
    'logs.queryAll': (filter, computers) => queryAll(ctx, filter, computers, through()),
    'logs.export': async (value, targets) => {
      if (!host.local || !host.saveLogs) throw new Error(NOT_FROM_A_DEVICE)
      const filter = journalFilter(value)
      const computers = journalComputers(targets)
      const asking = through()
      async function* lines(): AsyncIterable<string> {
        let cursor: string | null = null
        let remaining = 20_000
        do {
          const page = await queryAll(ctx, { ...filter, cursor, limit: 2_000 }, computers, asking)
          for (const entry of page.entries) {
            yield JSON.stringify(entry) + '\n'
            if (--remaining === 0) return
          }
          cursor = page.cursor
        } while (cursor !== null)
      }
      return host.saveLogs(lines())
    },
    'stats.get': async range => {
      const asked = typeof range === 'object' && range !== null ? range as Record<string, unknown> : {}
      const { from, to, projectId, todayFrom } = asked
      if (typeof from !== 'number' || typeof to !== 'number' || !Number.isFinite(from) || !Number.isFinite(to) || to < from) throw new Error('Give the range as from and to, in milliseconds.')
      if (to - from > STATS_MAX_RANGE_MS) throw new Error('Statistics cover at most 31 days.')
      try {
        return await ctx.stats.facts({ from, to, ...(typeof todayFrom === 'number' && todayFrom >= from && todayFrom <= to ? { todayFrom } : {}), ...(typeof projectId === 'string' && projectId !== '' ? { projectId } : {}) })
      } catch (error) {
        // The computer that requested a linked read journals its failure.
        if (host.peer === undefined) ctx.get('log')?.error('stats.read', 'api.ts stats.get', error)
        throw error
      }
    },
    'knowledge.folder': () => ctx.knowledge.folder(),
    'knowledge.scopes': includePrivacy => {
      const canRead = knowledgeReadPolicy()
      const scopes = ctx.knowledge.scopes().filter(scope => canRead?.({ scopeId: scope.id, id: '' }) !== false)
      if (!includeKnowledgePrivacy(includePrivacy)) return scopes
      const privacy = ctx.knowledge.privacy()
      return scopes.map(scope => ({
        ...scope,
        privacyLabel: privacy.unreadable ? 'private' : strictestLabel([
          privacy.scopes[scope.id],
          scope.orgId === undefined ? undefined : privacy.scopes[businessScope(scope.orgId)],
        ]),
      }))
    },
    'knowledge.notes': (scopeId, includePrivacy) => {
      const id = text(scopeId, 'scope')
      const notes = ctx.knowledge.notes(id, knowledgeReadPolicy())
      if (!includeKnowledgePrivacy(includePrivacy)) return notes
      const privacy = ctx.knowledge.privacy()
      const orgId = id.startsWith('project:') ? ctx.projects.project(id.slice('project:'.length))?.orgId : undefined
      return notes.map(note => ({ ...note, privacyLabel: noteLabel(privacy, note, orgId) }))
    },
    'knowledge.read': (scopeId, noteId, includePrivacy) => {
      const id = text(scopeId, 'scope')
      const note = ctx.knowledge.read(id, text(noteId, 'note'), knowledgeReadPolicy())
      if (!includeKnowledgePrivacy(includePrivacy)) return note
      const orgId = id.startsWith('project:') ? ctx.projects.project(id.slice('project:'.length))?.orgId : undefined
      return { ...note, privacyLabel: noteLabel(ctx.knowledge.privacy(), note, orgId) }
    },
    'knowledge.search': (projectId, request) => {
      if (!coordinatorKnowledge) throw new Error(NOT_FROM_A_DEVICE)
      const scope = projectScope(text(projectId, 'project'))
      return ctx.knowledge.search(scope, text(request, 'query'), knowledgeReadPolicy())
    },
    'knowledge.overview': scopeId => {
      const scope = text(scopeId, 'scope')
      return knowledgeReadPolicy()?.({ scopeId: scope, id: '' }) === false ? '' : ctx.knowledge.overview(scope)
    },
    'knowledge.write': (value, draft) => {
      const scopeId = text(value, 'scope')
      const id = typeof field(draft, 'id') === 'string' ? field(draft, 'id') as string : undefined
      if (host.peer !== undefined && knowledgeReadPolicy()?.({ scopeId, id: id ?? '' }) === false) throw new Error('That note is gone.')
      const revision = field(draft, 'expected')
      let expected: { path: string; updatedAt: number } | undefined
      if (revision !== undefined) {
        const updatedAt = field(revision, 'updatedAt')
        if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) throw new Error('Open the note again before saving.')
        expected = { path: text(field(revision, 'path'), 'note path'), updatedAt }
      }
      return ctx.knowledge.write(scopeId, {
        ...(id === undefined ? {} : { id }),
        ...(expected === undefined ? {} : { expected }),
        title: text(field(draft, 'title'), 'title'), body: text(field(draft, 'body'), 'body'),
        ...(typeof field(draft, 'category') === 'string' ? { category: field(draft, 'category') as string } : {}),
      }, 'person', Date.now(), true)
    },
    'knowledge.privacy': () => ctx.knowledge.privacy(),
    // Window only (see `WINDOW_ONLY`): a label says where this computer's notes may go, so only the person at it sets one.
    'knowledge.setPrivacy': (target, label) => {
      requireWindowSetting()
      const kind = field(target, 'kind')
      if (kind !== 'scope' && kind !== 'note') throw new Error('Choose a knowledge scope or note.')
      const id = text(field(target, 'id'), kind)
      if (!isPrivacyLabel(label)) throw new Error('Choose a valid knowledge privacy label.')
      if (kind === 'note') return ctx.knowledge.setPrivacy({ kind, id }, label)
      const confirm = host.confirmPrivateKnowledge
      return setKnowledgeScopePrivacy(ctx, id, label, confirm === undefined ? undefined : { surface: 'window', confirm })
    },
    'knowledge.privateSync': value => {
      requireWindowSetting()
      return privateSyncView(text(value, 'scope'))
    },
    'knowledge.setPrivateSync': (value, ids) => {
      requireWindowSetting()
      return setPrivateSync(value, ids)
    },
    'knowledge.accept': (scopeId, noteId, revision) => {
      if (!host.local || host.peer !== undefined) throw new Error(NOT_AT_THE_WINDOW)
      return ctx.knowledge.accept(text(scopeId, 'scope'), text(noteId, 'note'), text(revision, 'revision'))
    },
    'knowledge.export': scopeId => ctx.knowledge.export(text(scopeId, 'scope'), knowledgeReadPolicy()),
    'knowledge.remove': (value, noteId) => {
      const scopeId = text(value, 'scope')
      const id = text(noteId, 'note')
      if (host.peer !== undefined && knowledgeReadPolicy()?.({ scopeId, id }) === false) throw new Error('That note is gone.')
      ctx.knowledge.remove(scopeId, id)
    },
    'knowledge.open': async scopeId => {
      if (!host.local || host.openFolder === undefined) throw new Error('Show the knowledge folder on the computer itself.')
      await host.openFolder(ctx.knowledge.path(text(scopeId, 'scope')))
    },
    'recap.seen': () => {
      const seenAt = ctx.oplog.get('global', RECAP_ENTITY, RECAP_ID, RECAP_FIELD)?.[RECAP_FIELD]
      return typeof seenAt === 'number' && Number.isFinite(seenAt) ? seenAt : undefined
    },
    'recap.markSeen': () => {
      const seenAt = Date.now()
      ctx.oplog.write('global', RECAP_ENTITY, RECAP_ID, { [RECAP_FIELD]: seenAt })
      return seenAt
    },
    // How this client chooses folders: the native picker on the computer itself, a typed path elsewhere.
    'folders.info': () => ({ picker: host.local, home: homedir(), example: folderExample() }),
    // Knowledge sync: only a linked computer (or this computer's own window) may, never a paired phone.
    'knowledge.sync.hello': (version, command, work) => {
      linkedOnly()
      if (version === undefined && host.peer !== undefined && behind?.for.kind === 'sparky'
        && ctx.knowledgeSync.isRecoveringLegacySync(host.peer)) throw new Error('This computer is finishing the knowledge sync.')
      const hello = { id: ctx.nodes.self().id, links: ctx.nodes.list().map(node => node.id) }
      if (version !== PRIVATE_SCOPE_SYNC_VERSION) return { ...hello, privacyLabels: KNOWLEDGE_LABELS_VERSION }
      if (host.peer === undefined || behind?.for.kind !== 'sparky') throw new Error('Only linked Runtime sync can exchange Private copy status.')
      // The existing link filter retains privacyLabels on restricted links. Only explicit v2
      // requests get the expanded envelope, so old peers still receive the numeric label version.
      const privacyLabels = { version: KNOWLEDGE_LABELS_VERSION, privateScopes: PRIVATE_SCOPE_SYNC_VERSION, scopeKey: PRIVATE_SCOPE_KEY_SYNC }
      if (command === undefined) return { ...hello, privacyLabels: { ...privacyLabels,
        removals: pendingPrivateRemovals(ctx.knowledge.syncDir, host.peer) } }
      const request = privateRemoval(work)
      if (request === undefined) throw new Error('Invalid Private copy removal request.')
      const accepted = ctx.knowledgeSync.privateRemovalAction(host.peer, command, request)
      return { ...hello, privacyLabels: { ...privacyLabels, accepted } }
    },
    'knowledge.sync.entries': (value, privacyLabels, mode, probe, encryption) => {
      linkedOnly()
      const withLabels = privacyLabels === KNOWLEDGE_LABELS_VERSION
      const scopeId = text(value, 'scope')
      if (withLabels && probe === PRIVATE_SCOPE_SYNC_VERSION && host.peer !== undefined && isPrivateProject(scopeId)) {
        const peer = host.peer
        const remote = privateSyncAccess(mode)
        if (remote === undefined) throw new Error('Invalid Private scope access.')
        const current = () => ctx.knowledge.privateSyncPolicy(scopeId, peer, true, remote).access
        const access = current()
        if (canSyncScope(access, remote) && access.mode === 'open') {
          ctx.get('knowledgeSync')?.setPrivateSyncFailure(scopeId, peer)
          return access
        }
        if (encryption === undefined || !canSyncScope(access, remote)) return access
        if (behind?.for.kind !== 'sparky') throw new Error('Only linked Runtime sync can check Private scope keys.')
        const failure = readPrivateSyncFailure(encryption)
        if (failure !== undefined) {
          ctx.knowledgeSync.setPrivateSyncFailure(scopeId, peer, failure)
          return access
        }
        if (encryption !== PRIVATE_SCOPE_KEY_SYNC) throw new Error('Invalid Private scope key status.')
        return ctx.knowledgeSync.preparePrivateSync(scopeId).then(problem => {
          const latest = current()
          if (!samePrivateAccess(latest, access)) return latest
          ctx.knowledgeSync.setPrivateSyncFailure(scopeId, peer, problem, true)
          return { ...latest, encryption: problem ?? PRIVATE_SCOPE_KEY_SYNC }
        })
      }
      const policy = knowledgeSyncPolicy(scopeId, withLabels ? mode : undefined)
      if (policy?.access.mode === 'blocked') {
        if (withLabels) {
          if (mode === undefined && probe === undefined && host.peer !== undefined && behind?.for.kind === 'sparky'
            && ctx.knowledge.syncPolicy(scopeId).scopeLabel === 'private') ctx.knowledgeSync.recoverLegacySync(host.peer)
          throw new Error('This Private scope is not shared with this computer.')
        }
        return []
      }
      const { entries, scopeLabel } = ctx.knowledge.syncEntries(scopeId, withLabels, policy?.visible)
      return withLabels ? { entries, scopeLabel } : entries
    },
    'knowledge.sync.read': (value, ids, privacyLabels, mode, keyVersion) => {
      linkedOnly()
      const scopeId = text(value, 'scope')
      const withLabels = privacyLabels === KNOWLEDGE_LABELS_VERSION
      const policy = knowledgeSyncPolicy(scopeId, withLabels ? mode : undefined)
      if (policy?.access.mode === 'blocked') return []
      const read = (current: typeof policy) => {
        const wanted = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && (current?.visible(id) ?? true)) : []
        return wanted.length === 0 ? [] : ctx.knowledge.syncRead(scopeId, wanted, withLabels)
      }
      const peer = host.peer
      const access = policy?.access
      if (peer === undefined || (access?.mode !== 'copy' && access?.mode !== 'chosen')) return read(policy)
      if (keyVersion !== PRIVATE_SCOPE_KEY_SYNC) {
        if (!Array.isArray(ids) || !ids.some(id => typeof id === 'string' && policy?.visible(id))) return []
        throw new Error(PRIVATE_SYNC_REQUIRES_KEYS)
      }
      return requirePrivateSyncKey(scopeId, peer).then(() => {
        const current = knowledgeSyncPolicy(scopeId, mode)
        if (current === undefined || !samePrivateAccess(current.access, access)) return []
        const notes = read(current)
        ctx.knowledgeSync.keepPrivateSyncObjects(scopeId, peer, notes)
        return notes
      })
    },
    'knowledge.sync.apply': (value, changes, privacyLabels, scopeLabel, mode, keyVersion) => {
      linkedOnly()
      const peer = host.peer
      if (peer === undefined) throw new Error('Only a linked computer can send synced notes.')
      const scopeId = text(value, 'scope')
      const withLabels = privacyLabels === KNOWLEDGE_LABELS_VERSION
      const policy = knowledgeSyncPolicy(scopeId, withLabels ? mode : undefined)
      if (policy?.access.mode === 'blocked') return
      const name = syncComputerName(peer)
      const labels = withLabels ? { scopeLabel: readSyncLabel(scopeLabel === null && mode !== undefined ? undefined : scopeLabel) } : undefined
      const access = policy?.access
      const chosen = privateSyncAccess(mode)
      const receiveOffer = access?.mode === 'copy' ? access.offer : undefined
      if (isPrivateProject(scopeId) && labels?.scopeLabel === 'private' && receiveOffer === undefined
        && !(access?.mode === 'chosen' && chosen?.mode === 'copy')) return
      if (receiveOffer !== undefined && ctx.knowledge.syncPolicy(scopeId).scopeLabel !== 'private'
        && labels?.scopeLabel !== 'private') throw new Error('Private scope sharing requires a Private label.')
      const apply = (current: typeof policy) => {
        const updates = (Array.isArray(changes) ? changes : []).flatMap(change => {
          const id = field(change, 'id')
          if (typeof id !== 'string') return []
          const path = field(change, 'path')
          const content = field(change, 'content')
          const noteLabel = labels === undefined ? undefined : readSyncLabel(field(change, 'noteLabel'))
          return [{ id, ...(typeof path === 'string' ? { path } : {}), ...(typeof content === 'string' ? { content } : {}),
            ...(field(change, 'deleted') === true ? { deleted: true as const } : {}), ...(noteLabel === undefined ? {} : { noteLabel }) }]
        })
        ctx.knowledge.syncApply(scopeId, updates, { id: peer, ...(name === undefined ? {} : { name }) }, labels,
          current === undefined ? undefined : { visible: current.visible, receiveOffer })
        return updates
      }
      if (access?.mode !== 'copy' && access?.mode !== 'chosen') {
        apply(policy)
        return
      }
      if (keyVersion !== PRIVATE_SCOPE_KEY_SYNC) throw new Error(PRIVATE_SYNC_REQUIRES_KEYS)
      return requirePrivateSyncKey(scopeId, peer).then(() => {
        const current = knowledgeSyncPolicy(scopeId, mode)
        if (current === undefined || !samePrivateAccess(current.access, access)) return
        const revisions = new Map(apply(current).filter(change => change.deleted !== true && change.path !== undefined
          && change.content !== undefined).map(({ id, content }) => [id, content]))
        if (revisions.size === 0) return
        const installed = ctx.knowledge.syncRead(scopeId, [...revisions.keys()], withLabels)
        ctx.knowledgeSync.keepPrivateSyncObjects(scopeId, peer, installed.filter(note => note.content === revisions.get(note.id)))
      })
    },
    'knowledge.sync.now': async () => {
      linkedOnly()
      // It has this computer sync with every computer linked to it: not for one of them to set going.
      if (host.peer !== undefined) throw new Error(NO_CHAINS)
      const online = ctx.nodes.list().filter(node => node.state === 'online')
      return Promise.all(online.map(async node => ({ nodeId: node.id, scopes: await ctx.knowledgeSync.sync(node.id).catch((error: unknown) => {
        ctx.get('log')?.error('sync.knowledge', 'api.ts knowledge.sync.now', error, { expected: true })
        return []
      }) })))
    },
    // Shared data: only a linked computer (or this computer's own window) may, never a paired phone,
    // and only for the global scope and the projects this computer has.
    'oplog.vector': (scope, protocol, received) => {
      const shared = sharedScope(scope)
      const vector = ctx.oplog.vector(shared)
      if (protocol !== CHECKPOINT_SYNC) return vector
      // A reader that takes checkpoints says what it has: changes every linked computer has can be compacted.
      if (host.peer !== undefined) ctx.oplog.acknowledge(shared, host.peer, cleanVector(received))
      return { protocol, vector }
    },
    'oplog.since': (scope, vector, limit, protocol) => {
      const shared = sharedScope(scope)
      const cursor = cleanVector(vector)
      const count = typeof limit === 'number' ? limit : undefined
      const checkpoints = protocol === CHECKPOINT_SYNC
      if (checkpoints && host.peer !== undefined) ctx.oplog.acknowledge(shared, host.peer, cursor)
      // Every reader allowed this scope gets every sequence number, compacted ones as checkpoints. A reader
      // without the protocol is told to update or relink rather than given a batch with holes.
      const batch = checkpoints ? ctx.oplog.syncBatch(shared, cursor, count) : ctx.oplog.sinceContiguous(shared, cursor, count)
      if (host.peer !== undefined && behind?.for.kind === 'sparky') ctx.get('scheduler')?.incomingSharedRead(shared, host.peer, cursor)
      return batch
    },
    'oplog.apply': (scope, ops) => {
      const shared = sharedScope(scope)
      const checkpoint = checkpointOps(ops)
      const markers = checkpoint === undefined ? undefined : markersOf(shared)
      const report = ctx.oplog.apply(shared, sharedOps(checkpoint ?? (Array.isArray(ops) ? ops : [])), host.peer, markers)
      if (host.peer !== undefined && behind?.for.kind === 'sparky') ctx.get('scheduler')?.incomingSharedRead(shared, host.peer)
      return { report, vector: ctx.oplog.vector(shared) }
    },
    'nodes.updateNow': () => {
      if (!host.local || host.peer !== undefined) throw new Error('Update on this computer.')
      return ctx.nodes.updateNow()
    },
    'nodes.updateAll': () => {
      linksHere()
      return ctx.nodes.updateAll()
    },
    'nodes.requestUpdate': () => {
      if (host.peer === undefined || behind?.for.kind !== 'person' || device) {
        throw new Error('Ask for an update from the PerkOS Runtime window on a linked computer.')
      }
      return ctx.nodes.requestUpdate()
    },
    'nodes.approveUpdateRelease': async (value, computers) => {
      if (!host.local || host.peer !== undefined || host.confirmUpdateRelease === undefined) throw new Error(NOT_AT_THE_WINDOW)
      const release = readUpdateRelease(value)
      if (release === undefined || !Array.isArray(computers) || computers.length === 0 || computers.length > 100
        || !computers.every(id => typeof id === 'string' && id.length > 0 && id.length <= 128)) {
        throw new Error('Choose the exact update and the computers to install it on.')
      }
      const ids = [...new Set<string>(computers)]
      const targets = ctx.nodes.releaseTargets(release, ids)
      if (!await host.confirmUpdateRelease(release, targets.map(node => node.name))) return null
      return ctx.nodes.approveUpdateRelease(release, targets)
    },
    'nodes.acceptUpdateRelease': value => {
      if (!ownLinkPeer() || behind?.for.kind !== 'person' || device) throw new Error(NOT_AT_THE_WINDOW)
      const release = readUpdateRelease(value)
      if (release === undefined) throw new Error('Choose the exact GitHub main revision.')
      return ctx.nodes.requestUpdate(release)
    },
    'nodes.updateComputer': nodeId => {
      if (!paired || !coordinate || host.updateComputers !== true) throw new Error(COORDINATOR_NO_UPDATE)
      return ctx.nodes.requestPeerIdleUpdate(text(nodeId, 'computer'), through())
    },
    'nodes.requestIdleUpdate': () => {
      if (!coordinate || behind?.for.kind !== 'coordinator') throw new Error(COORDINATOR_NO_UPDATE)
      return ctx.nodes.requestIdleUpdate()
    },
    'nodes.updateEvenWhenBusy': enabled => {
      if (!host.local || typeof enabled !== 'boolean') throw new Error('Change this setting on this computer.')
      return ctx.nodes.updateEvenWhenBusy(enabled)
    },
    'nodes.keepLatest': enabled => {
      if (!host.local || typeof enabled !== 'boolean') throw new Error('Change this setting on this computer.')
      return ctx.nodes.keepLatest(enabled)
    },
    'nodes.builderStatus': () => ctx.work.builderStatus(),
    'nodes.workFolder': () => {
      if (!host.local) throw new Error(NOT_AT_THE_WINDOW)
      return ctx.work.workFolder.status()
    },
    'nodes.chooseWorkFolder': async disk => {
      if (!host.local) throw new Error(NOT_AT_THE_WINDOW)
      const path = disk === null ? null : await host.pickFolder(text(disk, 'disk'), 'Choose a work folder')
      if (path !== undefined) ctx.work.setWorkFolder(path)
      return ctx.work.workFolder.status()
    },
    'nodes.builderLimit': () => {
      if (!host.local) throw new Error('Read this setting on this computer.')
      return ctx.work.getBuilderLimit()
    },
    'nodes.setBuilderLimit': limit => {
      if (!host.local && (behind?.for.kind !== 'person' || behind.for.device !== undefined)) throw new Error(NOT_AT_THE_WINDOW)
      if (limit !== 'auto' && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_BUILDER_LIMIT)) {
        throw new Error(`Choose Auto or 1 to ${MAX_BUILDER_LIMIT} builder runs.`)
      }
      const saved = ctx.work.setBuilderLimit(limit)
      ctx.get('projects')?.publishTakeoverCapacity({ limit: saved })
      return saved
    },
    'nodes.cleanupStatus': () => ctx.get('housekeeping')?.cleanupStatus() ?? null,
    'nodes.cleanUp': action => {
      if (action !== 'start') throw new Error('Choose a cleanup action.')
      const housekeeping = ctx.get('housekeeping')
      if (housekeeping === undefined) throw new Error('Cleanup is unavailable on this computer.')
      return housekeeping.cleanUp()
    },
    'nodes.self': () => {
      const computer = computerForCaller(ctx.nodes.self())
      return host.peer === undefined ? { ...computer, unsignedComputers: ctx.get('oplog')?.unsignedComputers() ?? [] } : computer
    },
    'nodes.rename': name => {
      // The window names its own computer. A paired phone, a linked computer and an agent do not.
      if (!host.local || typeof name !== 'string') throw new Error('Name this computer in PerkOS Runtime on the computer itself.')
      return ctx.nodes.rename(name)
    },
    'nodes.named': name => {
      // Only a linked computer says what it is called, and only about itself.
      if (host.peer === undefined || typeof name !== 'string') throw new Error('Only a linked computer says what it is called.')
      ctx.emit('nodes/named', host.peer, name)
    },
    'nodes.list': () => {
      const computers = ctx.nodes.list()
      return coordinate ? computers.map(computerForCaller) : computers
    },
    'nodes.load': since => ctx.get('nodeLoad')?.read(typeof since === 'number' ? since : undefined) ?? { latest: null, series: [] },
    'router.overview': () => {
      const overview = ctx.get('router')?.overview()
      if (overview === undefined) return { projects: [], statuses: {}, decisionsLastHour: 0 }
      if (host.peer === undefined) return overview
      return { ...overview, projects: overview.projects.filter(project => visibleToCaller(project.id)),
        statuses: Object.fromEntries(Object.entries(overview.statuses).map(([id, status]) =>
          [id, { ...status, projects: visibleProjects(status.projects) }])),
      }
    },
    'router.takes': () => {
      const router = ctx.get('router')
      if (router === undefined) throw new Error('The router is off on this computer.')
      return router.takes
    },
    'router.setTakes': takes => {
      if (typeof takes !== 'boolean') throw new Error('Choose whether to take tasks from other computers.')
      const router = ctx.get('router')
      if (router === undefined) throw new Error('The router is off on this computer.')
      return router.setTakes(takes)
    },
    'router.status': () => {
      const status = ctx.get('router')?.status()
      if (status === undefined) throw new Error('The router is off on this computer.')
      return { ...status, projects: visibleProjects(status.projects) }
    },
    'router.handover': (taskId, target, why) => {
      if (typeof taskId !== 'string') return { moved: false, reason: 'invalid handover' }
      const task = ctx.projects.task(taskId)
      const to = target as Record<string, unknown> | null | undefined
      const explanation = why as Record<string, unknown> | null | undefined
      const refuse = (reason: string) => {
        journalHandover(ctx, taskId, task, typeof to?.ownerNode === 'string' ? to.ownerNode : undefined,
          typeof explanation?.rule === 'string' ? explanation.rule : undefined, reason, false)
        return { moved: false, reason }
      }
      if (host.local || host.peer === undefined || behind?.for.kind !== 'sparky'
        || (task !== undefined && ctx.projects.router(task.projectId)?.nodeId !== host.peer)) {
        const refusal = refuse('only the project router may ask by itself')
        if (paired && coordinate) throw new Error(refusal.reason)
        return refusal
      }
      if (task === undefined) return refuse('task missing')
      if (typeof to?.ownerNode !== 'string' || to.ownerNode === '' || typeof to.ownerName !== 'string'
        || (to.agentId !== undefined && typeof to.agentId !== 'string')
        || (to.agentName !== undefined && typeof to.agentName !== 'string')
        || typeof explanation?.rule !== 'string' || typeof explanation.text !== 'string') return refuse('invalid handover')
      const router = ctx.get('router')
      if (router === undefined) return refuse('router is off')
      const destination = { ownerNode: to.ownerNode, ownerName: to.ownerName, agentId: to.agentId as string | undefined, agentName: to.agentName as string | undefined }
      const reason = {
        rule: explanation.rule, text: explanation.text,
        ...(typeof explanation.deadline === 'number' ? { deadline: explanation.deadline } : {}),
        ...(typeof explanation.expectedPlacementAt === 'number' ? { expectedPlacementAt: explanation.expectedPlacementAt } : {}),
        ...(typeof explanation.expectedAgentId === 'string' || explanation.expectedAgentId === null
          ? { expectedAgentId: explanation.expectedAgentId } : {}),
      }
      const requested = explanation.operation as Partial<HandoverOperation> | null | undefined
      const routerId = host.peer
      const legacy = explanation.expectedLegacyPlacementId
      if (legacy !== undefined && (typeof legacy !== 'string' || !/^[a-f0-9-]{36}$/.test(legacy)
        || requested !== undefined || reason.rule !== 'placed' || !Number.isSafeInteger(reason.expectedPlacementAt))) {
        return refuse('invalid placement identity')
      }
      const allowed = () => {
        const grant = linkGrants.get(ctx.root)?.(routerId)
        const choice = ctx.projects.router(task.projectId)
        return choice?.nodeId === routerId && choice.moves === true && grant !== undefined
          && linkCall(ctx, grant, 'router.handover', [taskId, destination, explanation]).allowed
      }
      let operation: Parameters<typeof router.handover>[2]['operation']
      if (requested !== undefined) {
        if (requested === null || !validHandoverCounter(requested.counter) || requested.projectId !== task.projectId
          || (requested.receiptOnly !== undefined && requested.receiptOnly !== true)) return refuse('invalid handover identity')
        const generation = requested.placementGeneration
        const placement = requested.receiptOnly === true
          ? reason.rule === 'handover receipt' && reason.deadline === 0 && reason.expectedPlacementAt === undefined
          : reason.rule === 'placed' && Number.isSafeInteger(reason.expectedPlacementAt)
        if ((generation === undefined
          ? reason.rule === 'placed' || reason.rule === EXPIRED_TASK_LEASE_RULE || reason.expectedPlacementAt !== undefined
          : !validPlacementGeneration(generation) || !placement || destination.agentId !== undefined)
          || requested.id !== handoverOperationId(task.projectId, taskId, ctx.nodes.self().id, requested.counter, routerId, destination, generation)) {
          return refuse('invalid handover identity')
        }
        operation = { id: requested.id, projectId: task.projectId, counter: requested.counter, receiptOnly: requested.receiptOnly, placementGeneration: generation, allowed }
        const known = router.checkHandoverReceipt(taskId, destination, operation)
        if (known !== undefined) return known
      }
      return ctx.projects.computerFolderReady(task.projectId, destination.ownerNode).then(ready => {
        if (ctx.projects.router(task.projectId)?.nodeId !== host.peer) return refuse('only the project router may ask by itself')
        if (legacy !== undefined && !allowed()) return refuse('router handover is no longer authorized')
        return ready ? router.handover(taskId, destination, { ...reason, operation, expectedLegacyPlacementId: legacy })
          : refuse(plainFolderReason(ctx.projects.project(task.projectId)?.plainFolderHost, destination.ownerNode) ?? 'no folder')
      })
    },
    // A coordinator the person let link computers joins two computers already linked here. The window still uses nodes.link.
    'nodes.linkOwned': (left, right) => {
      requireCoordinator()
      if (!paired || host.linkRouter !== true) throw new Error(COORDINATOR_NO_LINK)
      return ctx.nodes.linkOwned(text(left, 'computer'), text(right, 'computer'))
    },
    'nodes.link': (address, code, accountComputerId) => {
      linksHere()
      return ctx.nodes.link(text(address, 'address'), text(code, 'code'),
        accountComputerId === undefined ? undefined : text(accountComputerId, 'account computer'))
    },
    'nodes.cancelLink': id => {
      linksHere()
      return ctx.nodes.cancelLink(text(id, 'request'))
    },
    'nodes.finishLink': id => {
      linksHere()
      return ctx.nodes.finishLink(text(id, 'request'))
    },
    'nodes.unlink': async (nodeId): Promise<NodeUnlinkCleanup | undefined> => {
      linksHere()
      const id = text(nodeId, 'computer')
      if (!await ctx.nodes.unlink(id)) return undefined
      try {
        return ctx.knowledgeSync.unlinkCleanup(id)
      } catch (error) {
        ctx.get('log')?.error('sync.knowledge', 'api.ts nodes.unlink cleanup', error, { extra: { computer: id } })
        return { notes: [], syncHistory: false, revision: '', unavailable: true }
      }
    },
    'nodes.cleanUnlinkedKnowledge': (nodeId, revision) => {
      linksHere()
      return ctx.knowledgeSync.unlinkCleanup(text(nodeId, 'computer'), text(revision, 'cleanup revision'))
    },
    'nodes.call': (nodeId, method, args) => {
      if (recoveryCall(method)) throw new Error('Start Private recovery from the local Knowledge window.')
      if (linkedInferenceMethod(method)) throw new Error('Request linked inference from the local Desk settings.')
      if (nodeId === '' && (method === 'knowledge.recoveryStatus' || method === 'knowledge.saveRecoveryCopy'
        || method === 'knowledge.recoverFromCopy' || method === 'knowledge.prepareRecoveryIdentity')) {
        requireWindowSetting()
        const [value, computer] = Array.isArray(args) ? args : []
        const scope = text(value, 'scope')
        if (method === 'knowledge.recoveryStatus') {
          return Promise.all([ctx.knowledge.needsScopeRecovery(scope), ctx.nodes.privateRecoveryNeedsIdentity()]).then(([needed, needsIdentity]) => ({
            needed,
            needsIdentity,
            computers: ctx.nodes.privateRecoveryComputers(),
          }))
        }
        if (method === 'knowledge.prepareRecoveryIdentity') return (async () => {
          if (!(await ctx.knowledge.needsScopeRecovery(scope))) throw new Error('This Private scope does not need recovery.')
          if (!(await host.confirmPrivateRecoveryIdentity?.())) throw new Error('The new link identity was not approved.')
          await ctx.nodes.preparePrivateRecoveryIdentity()
        })()
        return method === 'knowledge.saveRecoveryCopy'
          ? saveRecoveryCopy(ctx, scope, text(computer, 'computer'))
          : recoverFromCopy(ctx, scope, text(computer, 'computer'))
      }
      if (nodeId === '' && (method === 'knowledge.privateSync' || method === 'knowledge.setPrivateSync')) {
        requireWindowSetting()
        const [scopeId, ids] = Array.isArray(args) ? args : []
        return method === 'knowledge.privateSync' ? privateSyncView(text(scopeId, 'scope')) : setPrivateSync(scopeId, ids)
      }
      if (method === 'projects.adopt' && Array.isArray(args)) {
        const id = field(args[0], 'id')
        if (typeof id === 'string' && ctx.projects.isLocalOnly?.(id)) throw new Error('Custom boards stay on this computer.')
      }
      if (typeof method === 'string' && WORK_CALLS.has(method)) throw new Error(WORK_PERMISSION)
      if (method === REVIEW_CRITERION_CAPTURE) {
        requireWindowSetting()
        const [taskId, projectId, value] = Array.isArray(args) ? args : []
        const ref = readReviewCaptureRef(value)
        if (typeof taskId !== 'string' || !taskId || typeof projectId !== 'string' || !projectId || ref === undefined) {
          throw new Error(CAPTURE_UNAVAILABLE)
        }
        return linkedReviewCapture(text(nodeId, 'computer'), taskId, projectId, ref)
      }
      if (method === REVIEW_CRITERION_CHECK) {
        requireWindowSetting()
        const [taskId, projectId, value] = Array.isArray(args) ? args : []
        const ref = readReviewCheckRef(value)
        if (typeof taskId !== 'string' || !taskId || typeof projectId !== 'string' || !projectId || ref === undefined) {
          throw new Error(CHECK_RECEIPT_UNAVAILABLE)
        }
        return linkedReviewCheck(text(nodeId, 'computer'), taskId, projectId, ref)
      }
      if (method === REVIEW_CRITERION_DIFF) {
        requireWindowSetting()
        const [taskId, projectId, value] = Array.isArray(args) ? args : []
        const ref = readReviewDiffRef(value)
        if (typeof taskId !== 'string' || !taskId || typeof projectId !== 'string' || !projectId || ref === undefined
          || protectedPath(ref.path)) throw new Error(diffUnavailable)
        return linkedReviewDiff(text(nodeId, 'computer'), taskId, projectId, ref)
      }
      if (method === MAIN_TEST_CALL) throw new Error(NOT_FOR_AN_AGENT)
      if (typeof method === 'string' && method.startsWith('listeners.')) throw new Error(NOT_FROM_A_DEVICE)
      if (method === FINISH_REVIEW || method === FINISH_LINKED_REPLACEMENT) throw new Error('Use Do it on Sparky’s proposal card.')
      if (method === 'nodes.acceptUpdateRelease') throw new Error('Approve the update from the decision card.')
      if (method === PR_DIAGNOSIS || method === PR_RETRY) throw new Error('Use Sparky’s pull request card in the PerkOS Runtime window.')
      if (agent && READS_CLOSED_TO_AGENTS.has(text(method, 'call'))) throw new Error(NOT_FOR_AN_AGENT)
      if (device && method === PROJECT_DECISIONS) throw new Error(DECISIONS_DESKTOP_ONLY)
      if (coordinate && PERSON_APPROVALS.has(text(method, 'call'))) throw new Error(COORDINATOR_CANNOT_APPROVE)
      if (coordinate && method === 'projects.remove') throw new Error(COORDINATOR_NO_LINKED_PROJECT_REMOVAL)
      if (coordinate && method === 'tasks.remove') throw new Error(COORDINATOR_NO_LINKED_TASK_REMOVAL)
      // A coordinator creates and edits agents on another computer only when the person let it here; that computer
      // checks the fields and its lists, and both journals keep it.
      if (coordinate && COORDINATOR_AGENT_CALLS.has(text(method, 'call'))) {
        if (!managesAgents) throw new Error(COORDINATOR_NO_AGENTS)
        const computer = text(nodeId, 'computer')
        const sent = Array.isArray(args) ? args : []
        return (async () => {
          const creating = method === 'bots.create'
          // An edit is journalled here as there: only the fields whose values it changed.
          const before = creating
            ? undefined
            : (await ctx.nodes.call(computer, 'bots.list', [], through()) as Bot[]).find(each => each.id === sent[0])
          const bot = await ctx.nodes.call(computer, text(method, 'call'), sent, through()) as Bot
          const fields = creating ? sent[0] : sent[1]
          const keys = (typeof fields === 'object' && fields !== null ? Object.keys(fields) : []) as Array<keyof Bot>
          const changed = before === undefined ? keys : keys.filter(key => bot[key] !== before[key])
          const name = ctx.nodes.list().find(node => node.id === computer)?.name ?? computer
          journalAgent(creating ? 'agent.created' : 'agent.updated', bot, changed, { id: computer, name })
          return bot
        })()
      }
      // A paired device cannot do through another computer what it cannot do on this one.
      if (!host.local && (COMPUTER_ONLY.has(text(method, 'call')) || WINDOW_ONLY.has(text(method, 'call')))) throw new Error(NOT_FROM_A_DEVICE)
      // Nor can one that may only look do more there. It cannot hop on from that computer either.
      if (viewOnly && (!VIEW_CALLS.has(text(method, 'call')) || method === 'nodes.call')) throw new Error(VIEW_ONLY)
      // The other computer is told who asks, and keeps the call under what they could do at it.
      const computer = text(nodeId, 'computer')
      if (method === 'projects.folderPreview' && !host.local) throw new Error(NOT_FROM_A_DEVICE)
      if (method === 'projects.folderReadiness') {
        return ctx.projects.peerFolderReadiness(text(Array.isArray(args) ? args[0] : undefined, 'project'), computer, through())
      }
      if (method === 'projects.adopt' && Array.isArray(args)) {
        const value = args[0]
        const id = text(field(value, 'id'), 'project')
        const name = text(field(value, 'name'), 'name')
        const goal = optionalText(field(value, 'goal'), 'goal')
        const business = optionalText(field(value, 'business'), 'business')
        const initiator = through()
        return (async () => {
          const repository = await ctx.projects.resolveRepository(id)
          if (ctx.projects.isLocalOnly(id)) throw new Error('Custom boards stay on this computer.')
          const plainFolderHost = ctx.projects.project(id)?.plainFolderHost
          return ctx.nodes.call(computer, method, [{
            id, name,
            ...(goal === undefined ? {} : { goal }),
            ...(business === undefined ? {} : { business }),
            ...(repository === undefined ? {} : { repository }),
            ...(plainFolderHost === undefined ? {} : { plainFolderHost }),
          }], initiator)
        })()
      }
      const sent = Array.isArray(args) ? args : []
      if (method === 'tasks.sendBack') {
        const taskId = text(sent[0], 'task')
        const note = text(sent[1], 'note').trim()
        if (note === '') throw new Error('Say what to change, so the agent knows what to do differently.')
        return ctx.nodes.call(computer, method, [taskId, note], through(), { requestId: sendBackRequestId(sent[2]) })
      }
      const call = () => {
        const asking = through()
        // The read-only check above already ran. Carry the MCP identity so the peer filters its own labels.
        const knowledgeRead = typeof method === 'string' && method.startsWith('knowledge.') && VIEW_CALLS.has(method)
        const origin: Asking = host.mcp === true && viewOnly && knowledgeRead
          ? { for: { kind: 'coordinator', name: sayable(host.device ?? '') || 'a paired device' }, scope: 'coordinate' }
          : asking
        return ctx.nodes.call(computer, text(method, 'call'), sent, origin)
      }
      const sync = ctx.get('oplogSync')
      // Share the project's established repository identity before the linked computer selects a checkout.
      if (method === 'projects.setFolderPath' && typeof sent[0] === 'string' && ctx.projects.folderOrigin(sent[0]) !== undefined && sync !== undefined) {
        return sync.sync(computer, [projectScope(sent[0])]).then(call)
      }
      const pending = call()
      if (method !== 'stats.get') return pending
      return pending.catch((error: unknown) => {
        ctx.get('log')?.error('stats.read', `api.ts nodes.call stats.get (${computer})`, error, { extra: { computer } })
        throw error
      })
    },
    'nodes.send': (nodeId, botId, message) => {
      // The message as the list shows it: who wrote it is kept on this computer, for when it goes.
      const { asking: _asking, ...waiting } = ctx.nodes.send(text(nodeId, 'computer'), text(botId, 'agent'), text(message, 'message'), through())
      return waiting
    },
    'nodes.cancel': (nodeId, messageId) => {
      if (host.peer !== undefined) throw new Error(NO_CHAINS)
      ctx.nodes.cancel(text(nodeId, 'computer'), text(messageId, 'message'))
    },
    'remote.status': () => remoteOf(host).status(),
    'remote.lendingSeats': () => remoteOf(host).lendingSeats.list(),
    'remote.lendingNotes': () => {
      if (!host.local) throw new Error(NOT_FROM_A_DEVICE)
      return ctx.knowledge.lendingNotes()
    },
    'remote.lendingAudit': id => {
      if (!host.local || host.peer !== undefined) throw new Error(NOT_FROM_A_DEVICE)
      return remoteOf(host).lending.auditTrail(text(id, 'lending grant'))
    },
    'remote.exportLendingAudit': id => {
      if (!host.local || host.peer !== undefined || !host.saveAudit) throw new Error(NOT_FROM_A_DEVICE)
      const trail = remoteOf(host).lending.auditTrail(text(id, 'lending grant'))
      return host.saveAudit('lending-audit.json', JSON.stringify(trail, null, 2))
    },
    'remote.reconcileLendingAudit': async id => {
      if (!host.local || host.peer !== undefined || !host.openLendingAudit) throw new Error(NOT_FROM_A_DEVICE)
      const grantId = text(id, 'lending grant')
      const copy = await host.openLendingAudit()
      return copy === undefined ? null : remoteOf(host).lending.reconcileAudit(grantId, copy)
    },
    'remote.saveLendingSeat': (id, draft) => remoteOf(host).lendingSeats.save(id, draft),
    'remote.inviteForLending': (address, offer) => remoteOf(host).inviteForLending(text(address, 'address'), offer),
    'remote.issueLendingGrant': (id, draft) => remoteOf(host).issueLendingGrant(text(id, 'device'), draft),
    'lend.grant': (id, draft) => remoteOf(host).issueLendingGrant(text(id, 'device'), draft),
    'remote.endLendingGrant': id => remoteOf(host).lending.end(text(id, 'lending grant')),
    'remote.setReach': reach => {
      if (reach !== 'local' && reach !== 'network') throw new Error('Choose this computer or your network.')
      return remoteOf(host).setReach(reach)
    },
    'remote.enable': () => remoteOf(host).enable(),
    'remote.disable': () => remoteOf(host).disable(),
    'remote.pair': () => remoteOf(host).pair(),
    'remote.invite': (address, permission) => remoteOf(host).invite(text(address, 'address'), permission),
    'remote.currentInvitation': () => remoteOf(host).currentInvitation(),
    'remote.cancelInvitation': id => remoteOf(host).cancelInvitation(text(id, 'invitation')),
    'remote.linkRequests': () => remoteOf(host).linkRequests(),
    'remote.approveLink': (id, check) => remoteOf(host).approveLink(text(id, 'request'), text(check, 'check number'), true),
    'remote.denyLink': id => remoteOf(host).denyLink(text(id, 'request')),
    'remote.renewLink': (id, retry) => remoteOf(host).renewLink(text(id, 'device'), retry === true),
    'remote.revoke': deviceId => remoteOf(host).revoke(text(deviceId, 'device')),
    'remote.setScope': (deviceId, scope) => {
      if (scope !== 'view' && scope !== 'act' && scope !== 'coordinate') throw new Error('A device can look, look and act, or coordinate without approvals.')
      return remoteOf(host).setScope(text(deviceId, 'device'), scope)
    },
    'remote.setManageAgents': (deviceId, on) => {
      // Only the person at this computer's window lets a device manage agents: never a device, not even for itself.
      if (!host.local) throw new Error(NOT_FROM_A_DEVICE)
      return remoteOf(host).setManageAgents(text(deviceId, 'device'), on === true)
    },
    'remote.setRemoveProjects': (deviceId, on) => {
      if (!host.local) throw new Error(NOT_FROM_A_DEVICE)
      return remoteOf(host).setRemoveProjects(text(deviceId, 'device'), on === true)
    },
    'remote.setBuildTasks': (deviceId, on) => {
      if (!host.local) throw new Error(NOT_FROM_A_DEVICE)
      return remoteOf(host).setBuildTasks(text(deviceId, 'device'), on === true)
    },
    'remote.setLinkRouter': (deviceId, on) => {
      // Only the person at this computer's window lets a device link computers and choose the router: never a device, not even for itself.
      if (!host.local) throw new Error(NOT_FROM_A_DEVICE)
      return remoteOf(host).setLinkRouter(text(deviceId, 'device'), on === true)
    },
    'remote.setUpdateComputers': (deviceId, on) => {
      if (!host.local) throw new Error(NOT_FROM_A_DEVICE)
      return remoteOf(host).setUpdateComputers(text(deviceId, 'device'), on === true)
    },
    'remote.setLinkPermission': (id, permission) => remoteOf(host).setLinkPermission(text(id, 'device'), permission),
    'remote.endLinkPermission': id => remoteOf(host).endLinkPermission(text(id, 'device')),
    'remote.me': () => (paired ? { scope: host.scope ?? 'act' } : undefined),
    openExternal: url => {
      const target = new URL(text(url, 'url'))
      if (target.protocol !== 'https:' && target.protocol !== 'http:') throw new Error('Only web links can be opened.')
      return host.openExternal(target.toString())
    },
  }
  // Apply the caller restrictions to the registered handlers.
  const refuse: Handler = () => { throw new Error(NOT_FROM_A_DEVICE) }
  for (const name of COMPUTER_ONLY) if (device) handlers[name] = refuse
  if (!host.local) {
    for (const name of WINDOW_ONLY) handlers[name] = refuse
    // Listener configuration, tests and results belong to the window on the owning computer.
    for (const name of Object.keys(handlers)) if (name.startsWith('listeners.') || (name.startsWith('support.') && !ownSupport(name))) handlers[name] = refuse
  }
  if (coordinate) for (const name of PERSON_APPROVALS) handlers[name] = () => { throw new Error(COORDINATOR_CANNOT_APPROVE) }
  // The person's Sparky chat says what the person did: a coordinator's presses are never written there as theirs.
  if (coordinate) handlers['projects.sparky.did'] = () => { throw new Error(COORDINATOR_NOT_THE_PERSON) }
  // A coordinator creates and edits agents, under its own rules, only when the person let that device.
  if (coordinate) {
    handlers['bots.create'] = managesAgents ? value => coordinatorCreate(value) : () => { throw new Error(COORDINATOR_NO_AGENTS) }
    handlers['bots.update'] = managesAgents ? (id, patch) => coordinatorUpdate(id, patch) : () => { throw new Error(COORDINATOR_NO_AGENTS) }
  }
  // After those, so that an agent's run gets one answer for all it may not do.
  if (agent) {
    for (const name of Object.keys(handlers)) {
      if (!VIEW_CALLS.has(name) || FOR_A_PERSON_LOOKING.has(name) || READS_CLOSED_TO_AGENTS.has(name)) handlers[name] = () => { throw new Error(NOT_FOR_AN_AGENT) }
    }
  }
  // Last, so that what is closed to every device keeps its own answer only where looking is allowed at all.
  if (viewOnly) {
    for (const name of Object.keys(handlers)) {
      if (!VIEW_CALLS.has(name) && !ownSupport(name)) handlers[name] = () => { throw new Error(paired && WORK_CALLS.has(name) ? WORK_PERMISSION : VIEW_ONLY) }
    }
  }
  return {
    handlers,
    dispose: () => {
      disposed = true
      for (const cancel of cancelStarts) cancel()
      for (const id of opened) ctx.terminals.close(id)
      opened.clear()
    },
  }
}
