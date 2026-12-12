import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { Agent, request } from 'node:https'
import { join } from 'node:path'
import { checkServerIdentity } from 'node:tls'
import { isDeepStrictEqual } from 'node:util'
import { type Context, Service } from '@deepseek-ai/cordis'
import { type RawData, WebSocket } from 'ws'
import type { KernelCloudActivationState, KernelCloudMaterializationState, KernelCloudStagingApproval, KernelCloudStagingState, KernelAdmissionView, KernelCloudBoardView, KernelCloudReservationConfirmation, KernelCloudReservationReceipt, KernelCloudReservationStatus, KernelCloudReviewPlan, KernelCloudReviewSelection, KernelCloudTransferPreview, KernelCloudTransferReceipt, KernelCloudTransferTaskConfirmation, KernelCloudTransferTaskSelection, KernelExecutionView, KernelProjectTarget, KernelRetryDetails, KernelRunView } from '../../shared/kernel-execution'
import { kernelRunCanRetry } from '../../shared/kernel-execution'
import { neverStarted } from '../../shared/routing'
import { waitingForTask } from '../../shared/tasks'
import { projectScope } from './board'
import { field } from './json'
import { activateKernelCloudTask, archiveMaterializationProofs, cloudActivationArchiveDigest, cloudActivationRequestDigest, cloudStagingAttestationDigest, kernelPayloadDigest, materializationProofs, materializeKernelCloudTask,
  readKernelCloudArchive, reserveKernelCloudTransfer, stageKernelCloudArchive, type ArchivedTaskExportGrant,
  type MaterializationProofs } from './kernel-cloud-reservation'
import type { CloudArchiveExportRequest, createCloudActivationGrantClient, createCloudMaterializationGrantClient, createCloudStagingGrantClient } from './kernel-cloud-grant'
import type { createCloudActivationBrowser, createCloudMaterializationBrowser, createCloudStagingBrowser } from './kernel-cloud-staging'
import { cloudExecutionTargetDigest, type CloudBoardAccountCredentials } from './kernel-cloud-account-credentials'
import type { CloudBoardEnrollment, CloudBoardEnrollmentLoader } from './kernel-cloud-profile'
import { verifiedCloudReviewPlan, type CloudReviewArtifactRequest } from './kernel-cloud-review-artifact'
import { readCloudTransferTask } from './kernel-cloud-transfer-selection'
import { readJson, writeJson } from './store'

declare module '@deepseek-ai/cordis' {
  interface Context { kernelExecution: KernelExecution }
  interface Events { 'kernel-execution/view-changed'(projectId: string, cloudReview?: true): void }
}

const version = 'perkos.execution/v1alpha1'
const maxFrame = 256 * 1024
// A replay batch can contain the acknowledgement, up to 64 events and a checkpoint.
const cloudBatchFrames = 66
const cloudBatchBytes = cloudBatchFrames * maxFrame
const cloudPreviewChanged = 'The Cloud preview changed. Open it again before confirming.'
const states = ['queued', 'running', 'waiting', 'cancelling', 'reconciling', 'interrupted', 'succeeded', 'failed', 'cancelled'] as const
const terminal: ReadonlySet<KernelRunView['state']> = new Set(['succeeded', 'failed', 'cancelled', 'interrupted'])
const id = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)
const revision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const cursor = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512
const digest = (parts: readonly unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

interface CloudTransferTarget extends KernelProjectTarget {
  account: KernelCloudTransferPreview['account']
}
type ReservationRequest = Parameters<typeof reserveKernelCloudTransfer>[0]
type ReservationPlan = Omit<ReservationRequest, 'grant' | 'deviceIdentity'>
interface CloudReservationConnector {
  destination: ReservationPlan['destination']
  deviceIdentity: ReservationRequest['deviceIdentity']
  requestGrant(plan: Pick<ReservationPlan, 'intent' | 'accountId' | 'principalId'> &
    { sourceOrigin: string; destinationOrigin: string }, signal: AbortSignal): Promise<ReservationRequest['grant']>
  requestArchiveGrant?(plan: CloudArchiveExportRequest, signal: AbortSignal): Promise<ArchivedTaskExportGrant>
  archiveApproval?: {
    request(plan: CloudArchiveExportRequest, signal: AbortSignal): Promise<string>
    open(url: string): void
  }
  requestActivationGrant?: ReturnType<typeof createCloudActivationGrantClient>
  openActivationApproval?: ReturnType<typeof createCloudActivationBrowser>
  requestMaterializationGrant?: ReturnType<typeof createCloudMaterializationGrantClient>
  openMaterializationApproval?: ReturnType<typeof createCloudMaterializationBrowser>
  stagingApproval?: { open: ReturnType<typeof createCloudStagingBrowser>; requestGrant: ReturnType<typeof createCloudStagingGrantClient> }
}
type ReservationConfirmation = (details: KernelCloudReservationConfirmation) => Promise<boolean>

type ActiveReservation = {
  projectId: string
  revision: string
  approval: { controller: AbortController; awaiting: boolean }
  run: Promise<KernelCloudReservationReceipt | null>
}

interface Profile extends KernelProjectTarget {
  runtimeProjectId: string; runtimeOrgId: string; principalId: string; configurationRef: string
  origin: string; certificate: string; token?: string; fingerprint: string
  cloudTransferTarget?: CloudTransferTarget
}
interface ActiveWatch {
  socket?: WebSocket
  retry?: ReturnType<typeof setTimeout>
  credential?: string
  confirmed?: true
  invalidated?: true
  accessDenied?: true
  retryAccess?: true
}
interface CloudReviewReference {
  attemptId: string
  stepId: string
  approvalId: string
  reviewRevision: number
  invalidated?: true
}

interface Run extends KernelRunView {
  cursor: string | null
  streamId?: string
  sequence?: string
  cloudReviews?: CloudReviewReference[]
}
interface Journal {
  cloudStartRequestId?: string
  cloudAccountSession?: string
  admissions: Record<string, KernelAdmissionView>
  runs: Record<string, Run>
}

function cloudReviewReference(event: unknown): CloudReviewReference | undefined {
  if (field(event, 'type') !== 'approval.created' || field(event, 'eventVersion') !== 1) return
  const payload = field(event, 'payload')
  const resource = field(payload, 'resource')
  const approvalId = field(resource, 'id')
  const attemptId = field(event, 'attemptId')
  const stepId = field(event, 'stepId')
  const reviewRevision = field(payload, 'reviewRevision')
  if (field(payload, 'state') === 'pending' && field(resource, 'kind') === 'ExecutionApproval'
    && id(approvalId) && id(attemptId) && id(stepId) && revision(reviewRevision)) {
    return { attemptId, stepId, approvalId, reviewRevision }
  }
}

function targetFrom(value: unknown): KernelProjectTarget | undefined {
  const scope = field(value, 'scope')
  const authority = field(value, 'authority')
  const organizationId = field(scope, 'organizationId')
  const projectId = field(scope, 'projectId')
  const authorityId = field(authority, 'authorityId')
  const authorityEpoch = field(authority, 'authorityEpoch')
  if (id(organizationId) && id(projectId) && id(authorityId) && revision(authorityEpoch)) {
    return { scope: { organizationId, projectId }, authority: { authorityId, authorityEpoch } }
  }
}

function cloudTransferTargetFrom(value: unknown): CloudTransferTarget | undefined {
  const target = targetFrom(value)
  const account = field(value, 'account')
  const chain = field(account, 'chain')
  const wallet = field(account, 'wallet')
  if (target && (chain === 'evm' || chain === 'solana' || chain === 'stellar') && id(wallet)) {
    return { ...target, account: { chain, wallet: chain === 'evm' ? wallet.toLowerCase() : wallet } }
  }
}

function profileAt(file: string): Profile | undefined {
  const value = readJson(file, null)
  if (value === null) return
  const record = value as Record<string, unknown>
  const { runtimeProjectId, runtimeOrgId, principalId, configurationRef, certificate, token } = record
  const target = targetFrom(record)
  if (!id(runtimeProjectId) || !id(runtimeOrgId) || !id(principalId) || !id(configurationRef) || !target
    || typeof certificate !== 'string' || typeof token !== 'string' || !/^[!-~]{1,4096}$/.test(token)
    || typeof record.origin !== 'string') throw new Error('The local Kernel binding is invalid.')
  const origin = new URL(record.origin)
  if (origin.protocol !== 'https:' || !['127.0.0.1', '[::1]'].includes(origin.hostname) || origin.pathname !== '/'
    || origin.username || origin.password || origin.search || origin.hash) throw new Error('The local Kernel origin is invalid.')
  return { runtimeProjectId, runtimeOrgId, principalId, configurationRef, origin: origin.origin, certificate, token,
    fingerprint: new X509Certificate(certificate).fingerprint256, ...target,
    cloudTransferTarget: cloudTransferTargetFrom(record.cloudTransferPreview) }
}

export function localCloudReservationBinding(dataDir: string, enrollment: {
  accountId: string; principalId: string; sourceOrigin: string; source: KernelProjectTarget; destination: KernelProjectTarget
}, project?: { id: string; orgId: string }): string | undefined {
  const profile = profileAt(join(dataDir, 'kernel-execution.json'))
  const destination = profile?.cloudTransferTarget
  if (profile && destination && destination.account.chain === 'evm' && destination.account.wallet === enrollment.accountId
    && (project === undefined || (profile.runtimeProjectId === project.id && profile.runtimeOrgId === project.orgId))
    && profile.principalId === enrollment.principalId && profile.origin === enrollment.sourceOrigin
    && isDeepStrictEqual({ scope: profile.scope, authority: profile.authority }, enrollment.source)
    && isDeepStrictEqual({ scope: destination.scope, authority: destination.authority }, enrollment.destination)) {
    return digest([profile])
  }
}

function matchesTarget(value: unknown, profile: Profile): boolean {
  const scope = field(value, 'scope')
  const authority = field(value, 'authority')
  return field(scope, 'organizationId') === profile.scope.organizationId && field(scope, 'projectId') === profile.scope.projectId
    && field(authority, 'authorityId') === profile.authority.authorityId && field(authority, 'authorityEpoch') === profile.authority.authorityEpoch
}

function tls(profile: Profile, cloudLeaf = false) {
  return {
    ca: profile.certificate,
    ...(cloudLeaf && { allowPartialTrustChain: true }),
    minVersion: 'TLSv1.3' as const,
    checkServerIdentity: (host: string, certificate: Parameters<typeof checkServerIdentity>[1]) =>
      checkServerIdentity(host, certificate) ?? (certificate.fingerprint256 === profile.fingerprint ? undefined
        : new Error('Kernel certificate does not match its binding.')),
  }
}

function post(profile: Profile, token: string, body: object, cloudLeaf: boolean,
  route: 'runs.start' | 'runs.retryDetails' = 'runs.start'): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const outgoing = request(new URL('/v1alpha1/' + route, profile.origin), {
      ...tls(profile, cloudLeaf), method: 'POST', signal: AbortSignal.timeout(8_000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    }, response => {
      if (response.statusCode !== 200 && route === 'runs.start') {
        response.resume()
        reject(new Error('Kernel did not return an admission receipt.'))
        return
      }
      void (async () => {
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of response) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          size += bytes.length
          if (size > maxFrame) throw new Error('Kernel reply exceeded the limit.')
          chunks.push(bytes)
        }
        return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown
      })().then(resolve, reject)
    })
    outgoing.once('error', reject)
    outgoing.end(JSON.stringify(body))
  })
}

function reservationJournal(file: string): unknown {
  try { return readJson(file, undefined) }
  // Silent: parser errors can disclose file contents. The operator can restore the local record.
  catch { throw new Error('The Cloud reservation record is unreadable.') }
}

function checkedReservation(journal: unknown, intentKey: string, binding: string):
  KernelCloudReservationReceipt | { state: 'request-started' } {
  if (field(journal, 'binding') !== binding || field(journal, 'intentKey') !== intentKey) {
    throw new Error('This Cloud reservation has a different binding. Recover it using the original enrolled authorities.')
  }
  const state = field(journal, 'state')
  if (state === 'request-started') return { state }
  const receiptId = field(journal, 'receiptId')
  const sourceReceiptId = field(journal, 'sourceReceiptId')
  const recordedAt = field(journal, 'recordedAt')
  if (state === 'pending-import' && id(receiptId) && id(sourceReceiptId)
    && typeof recordedAt === 'string' && Number.isFinite(Date.parse(recordedAt))) {
    return { state, intentKey, receiptId, sourceReceiptId, recordedAt }
  }
  throw new Error('The Cloud reservation record is invalid. Recover it before trying again.')
}

type StageReceipt = Extract<KernelCloudStagingState, { state: 'staged' }>
type StageRecord = { proof: string; proofs?: MaterializationProofs; result: { state: 'request-started' } | StageReceipt }
type MaterializationReceipt = Extract<KernelCloudMaterializationState, { state: 'materialized' }>

type ActivationReceipt = Extract<KernelCloudActivationState, { state: 'activated' }>
type ActivationRecord = { archiveDigest: string; activationRequestDigest?: string; result: ActivationReceipt | { state: 'request-started' } }

function readActivationRecord(file: string, key: string): ActivationRecord | undefined {
  const value = reservationJournal(file)
  if (value === undefined) return
  const archiveDigest = field(value, 'archiveDigest')
  const activationRequestDigest = field(value, 'activationRequestDigest')
  if (field(value, 'key') === key && typeof archiveDigest === 'string' && /^sha256:[a-f0-9]{64}$/.test(archiveDigest) &&
    (activationRequestDigest === undefined || typeof activationRequestDigest === 'string' && /^sha256:[a-f0-9]{64}$/.test(activationRequestDigest))) {
    const state = field(value, 'state')
    const receiptId = field(value, 'receiptId')
    const attempt = { archiveDigest, activationRequestDigest }
    if (state === 'request-started') return { ...attempt, result: { state } }
    if (state === 'activated' && id(receiptId)) return { ...attempt, result: { state, receiptId } }
  }
  throw new Error('Restore the original activation record for this materialized task.')
}

function readMaterializationRecord(file: string, key: string): KernelCloudMaterializationState | undefined {
  const value = reservationJournal(file)
  if (value === undefined) return
  if (field(value, 'key') === key) {
    const state = field(value, 'state')
    const receiptId = field(value, 'receiptId')
    if (state === 'request-started') return { state }
    if (state === 'materialized' && id(receiptId)) return { state, receiptId }
  }
  throw new Error('Restore the original materialization record for this staged task.')
}

function stageKey(binding: string, reservation: KernelCloudReservationReceipt, selection: KernelCloudTransferTaskSelection) {
  return digest([binding, reservation.intentKey, reservation.sourceReceiptId, reservation.receiptId, selection.taskId, selection.taskRevision])
}

function readStageRecord(file: string, key: string): StageRecord | undefined {
  const value = reservationJournal(file)
  if (value === undefined) return
  const proof = field(value, 'proof')
  const state = field(value, 'state')
  const receiptId = field(value, 'receiptId')
  if (field(value, 'key') === key && typeof proof === 'string' && /^sha256:[a-f0-9]{64}$/.test(proof)) {
    if (state === 'request-started') return { proof, result: { state } }
    if (state === 'staged' && id(receiptId)) {
      const savedProofs = field(value, 'proofs')
      const proofs = materializationProofs(savedProofs, proof)
      if (savedProofs === undefined || (proofs && field(value, 'proofsDigest') === kernelPayloadDigest(proofs))) {
        return { proof, proofs, result: { state, receiptId } }
      }
    }
  }
  throw new Error('The local staging record belongs to a different archive or is unreadable.')
}

export class KernelExecution extends Service {
  static readonly inject = ['projects']
  private readonly profile: Profile | undefined
  private readonly cloudBoard: Omit<CloudBoardEnrollment, 'token'> | undefined
  private readonly loadCloudBoard?: CloudBoardEnrollmentLoader
  private readonly cloudCredentials?: CloudBoardAccountCredentials
  private readonly journals = new Map<Profile, { file: string; data: Journal }>()
  private readonly bindingFile: string
  private readonly cloudReceipts: string
  private readonly cloudReservation?: CloudReservationConnector
  private readonly reservationDirectory: string
  private readonly archivedTaskFile: string
  private readonly reservationAbort = new AbortController()
  private readonly reservations = new Map<string, ActiveReservation>()
  private archiveRead?: { revision: string; controller: AbortController; result: Promise<boolean> }
  private archiveApproval?: { revision: string; controller: AbortController; result: Promise<boolean> }
  private readonly stageRequests = new Map<string, Promise<StageReceipt>>()
  private readonly activationRequests = new Map<string, Promise<ActivationReceipt>>()
  private readonly materializationRequests = new Map<string, Promise<MaterializationReceipt>>()
  private materializationAccess = new AbortController()
  private loadedArchive?: { revision: string; archive: Awaited<ReturnType<typeof readKernelCloudArchive>>; expiry: AbortSignal }
  private readonly cloudConfirmations = new Map<string, Promise<KernelCloudTransferReceipt | null>>()
  private readonly active = new Map<string, ActiveWatch>()
  private readonly starts = new Map<string, Promise<KernelAdmissionView>>()
  private cloudReviewAbort = new AbortController()
  private cloudReviewGeneration = 1
  private cloudReviewAccessed = false
  private cloudReviewHistory?: { anchor: string; session: string }
  private stopped = false

  constructor(ctx: Context, { dataDir, cloudReservation, cloudBoard, loadCloudBoard, cloudCredentials }: {
    dataDir: string; cloudReservation?: CloudReservationConnector; cloudBoard?: CloudBoardEnrollment
    loadCloudBoard?: CloudBoardEnrollmentLoader; cloudCredentials?: CloudBoardAccountCredentials
  }) {
    super(ctx, 'kernelExecution')
    this.bindingFile = join(dataDir, 'kernel-execution.json')
    this.cloudReceipts = join(dataDir, 'kernel-cloud-transfer-intents')
    this.reservationDirectory = join(dataDir, 'kernel-cloud-reservations')
    this.archivedTaskFile = join(dataDir, 'kernel-cloud-archived-task.json')
    this.cloudReservation = cloudReservation
    if (cloudBoard && loadCloudBoard) {
      const { token: _token, ...binding } = cloudBoard
      this.cloudBoard = binding
      this.loadCloudBoard = loadCloudBoard
      this.cloudCredentials = cloudCredentials
    }
    try { this.profile = profileAt(this.bindingFile) }
    catch { this.profile = undefined }
    for (const profile of [this.profile, this.cloudBoard]) {
      if (!profile) continue
      const binding = this.cloudBoard && profile === this.cloudBoard ? 'cloud-' + this.cloudBoard.intent : digest([
        profile.runtimeProjectId, profile.runtimeOrgId, profile.scope, profile.authority,
        profile.principalId, profile.configurationRef, profile.origin, profile.fingerprint,
      ])
      const file = join(dataDir, 'kernel-executions', binding + '.json')
      try {
        const saved = readJson(file, { admissions: {}, runs: {} }) as Journal
        if (saved?.admissions && saved.runs) this.journals.set(profile, { file, data: saved })
      } catch {
        // Preserve unreadable admissions. Only the affected authority is unavailable.
      }
    }
    ctx.effect(() => () => {
      this.stopped = true
      this.reservationAbort.abort()
      this.clearCloudArchive()
      this.cloudReviewAbort.abort()
      for (const { socket, retry } of this.active.values()) {
        clearTimeout(retry)
        socket?.terminate()
      }
    })
    ctx.on('account/changed', () => {
      this.clearCloudArchive()
      this.invalidateCloudReview()
    })
    ctx.on('knowledge/privacy', () => this.clearCloudArchive())
    ctx.on('board/changed', ({ projectId }) => {
      const cloud = this.cloudBoard
      if (cloud?.runtimeProjectId === projectId && !this.watchAllowed(cloud)) this.invalidateCloudReview()
    })
    for (const [profile, { data }] of this.journals) {
      if (!this.watchAllowed(profile)) continue
      for (const run of Object.values(data.runs)) if (!terminal.has(run.state) && run.problem !== 'access' && run.problem !== 'cursor') this.watch(profile, run.runId)
    }
  }

  private enabled(projectId: string): Profile | undefined {
    const profile = this.profile
    return profile?.runtimeProjectId === projectId && this.journals.has(profile) && this.ctx.projects.projectMadeHere(projectId)
      && this.ctx.projects.project(projectId)?.orgId === profile.runtimeOrgId ? profile : undefined
  }

  private require(projectId: string): Profile {
    const profile = this.enabled(projectId)
    if (!profile) throw new Error('Set up a local Kernel binding for this project.')
    return profile
  }

  private save(profile: Profile, journal: Journal, viewChanged: boolean): void {
    const stored = this.journals.get(profile)!
    writeJson(stored.file, journal)
    stored.data = journal
    const projectId = profile.runtimeProjectId
    if (viewChanged && this.enabled(projectId) === profile) this.ctx.emit('kernel-execution/view-changed', projectId)
  }

  private cloudRun(profile: NonNullable<KernelExecution['cloudBoard']>): Run | undefined {
    const journal = this.journals.get(profile)?.data
    const admission = journal?.admissions[profile.intent]
    return journal && admission?.state === 'committed' && admission.runId ? journal.runs[admission.runId] : undefined
  }

  private cloudAccountCurrent(profile: NonNullable<KernelExecution['cloudBoard']>): string | undefined {
    const session = this.cloudCredentials?.sessionKey(profile)
    const previous = this.journals.get(profile)?.data.cloudAccountSession
    if (previous === undefined || previous === session) return session
  }

  private cloudGrant(profile: NonNullable<KernelExecution['cloudBoard']>, run?: Run, replace?: string) {
    if (this.stopped || !this.enrolledTask(profile) || !this.cloudAccountCurrent(profile) || (run && !id(run.attemptId))) return
    const reference = run && id(run.attemptId) ? { runId: run.runId, attemptId: run.attemptId } : undefined
    return this.cloudCredentials?.ensure(profile, this.journals.get(profile)?.data.cloudStartRequestId,
      reference, this.reservationAbort.signal, replace)
  }

  private async cloudToken(profile: NonNullable<KernelExecution['cloudBoard']>, run?: Run): Promise<string | undefined> {
    if ((profile.startRequestId || profile.approval) && run && !id(run.attemptId)) return
    try {
      const reference = run && id(run.attemptId) ? { runId: run.runId, attemptId: run.attemptId } : undefined
      if (profile.approval) {
        const session = this.cloudAccountCurrent(profile)
        if (!session) return
        const grant = await this.cloudCredentials?.read(profile, this.journals.get(profile)?.data.cloudStartRequestId, reference)
        if (!this.stopped && this.enrolledTask(profile) && this.cloudAccountCurrent(profile) === session) return grant?.token
        return
      }
      const current = await this.loadCloudBoard?.(reference)
      if (!this.stopped && current?.intent === profile.intent && this.enrolledTask(profile)) return current.token
    } catch { /* A rotated or unavailable keychain grant closes the Cloud path. */ }
  }

  private enrolledTask(profile: NonNullable<KernelExecution['cloudBoard']>) {
    const { runtimeProjectId, runtimeOrgId, localTaskId, planningRevision, accountId } = profile
    const account = this.ctx.get('account')?.get()
    const task = this.ctx.projects.task(localTaskId, runtimeProjectId)
    const stage = task && this.ctx.projects.taskStage(task).kind
    if (task && account?.chain === 'evm' && account.wallet.toLowerCase() === accountId
      && this.journals.has(profile) && this.ctx.projects.localWorkflowOrigin(runtimeProjectId)
      && this.ctx.projects.project(runtimeProjectId)?.orgId === runtimeOrgId
      && this.ctx.projects.owns(task) && task.status === 'Backlog' && !task.linkedInference
      && (stage === 'legacy' || stage === 'build')
      && this.ctx.projects.planningRevision(task) === planningRevision
      && waitingForTask(task, id => this.ctx.projects.task(id, runtimeProjectId)).length === 0) return task
  }

  private watchAllowed(profile: Profile): boolean {
    const cloud = this.cloudBoard
    return cloud && profile === cloud
      ? this.enrolledTask(cloud)?.cloudRunIntent === cloud.intent && (!cloud.approval || this.cloudAccountCurrent(cloud) !== undefined)
      : this.enabled(profile.runtimeProjectId) === profile
  }

  async cloudBoardView(projectId: string, taskId: string): Promise<KernelCloudBoardView | undefined> {
    const profile = this.cloudBoard
    if (profile?.runtimeProjectId === projectId && profile.localTaskId === taskId) {
      const run = this.cloudRun(profile)
      if (profile.approval && !run) {
        if (!this.stopped && this.cloudAccountCurrent(profile) && await this.cloudCredentials?.available(profile)) {
          return this.cloudBoardState(projectId, taskId)
        }
        return { state: 'unavailable' }
      }
      let token = await this.cloudToken(profile, run)
      if (!token && profile.approval && run && this.watchAllowed(profile)) {
        token = (await this.cloudGrant(profile, run))?.token
      }
      const credential = token && digest([token])
      const journal = this.journals.get(profile)
      for (const [key, watch] of this.active) {
        if (!journal || !key.startsWith(journal.file + '/')) continue
        if (!credential || (watch.credential !== undefined && watch.credential !== credential)) {
          watch.invalidated = true
          watch.socket?.terminate()
        }
      }
      if (!token) return { state: 'unavailable' }
    }
    return this.cloudBoardState(projectId, taskId)
  }

  private cloudBoardState(projectId: string, taskId: string): KernelCloudBoardView | undefined {
    const task = this.ctx.projects.task(taskId, projectId)
    const profile = this.cloudBoard
    if (!profile || profile.runtimeProjectId !== projectId || profile.localTaskId !== taskId) {
      return task?.cloudRunIntent !== undefined ? { state: 'unavailable' } : undefined
    }
    const eligible = this.enrolledTask(profile)
    if (!eligible || (eligible.cloudRunIntent !== undefined && eligible.cloudRunIntent !== profile.intent)) return { state: 'unavailable' }
    if (eligible.cloudRunIntent === undefined) {
      return neverStarted(eligible)
        && (eligible.dispatchState === undefined || eligible.dispatchState === 'held')
        && !this.ctx.get('work')?.states().some(state => state.taskId === taskId)
        ? { state: 'ready', revision: profile.intent } : undefined
    }
    const { data, file } = this.journals.get(profile)!
    const admission = data.admissions[profile.intent]
    const run = admission?.runId ? data.runs[admission.runId] : undefined
    if (!run) return { state: admission?.state ?? 'pending', revision: profile.intent, receiptId: admission?.receiptId }

    const watch = this.active.get(file + '/' + run.runId)
    const finished = terminal.has(run.state)
    if (!finished && run.problem !== 'cursor' && run.problem !== 'access') this.watch(profile, run.runId)
    const current = watch?.confirmed && !watch.invalidated && watch.socket?.readyState === WebSocket.OPEN
    const problem = run.problem ?? (!finished && !current ? 'connection' : undefined)
    return { state: admission!.state, revision: profile.intent, receiptId: admission!.receiptId,
      run: { runId: run.runId, attemptId: run.attemptId, state: run.state, problem } }
  }

  private invalidateCloudReview(): void {
    if (!this.cloudBoard || !this.cloudReviewAccessed) return
    this.cloudReviewAccessed = false
    this.cloudReviewAbort.abort()
    this.cloudReviewAbort = new AbortController()
    this.cloudReviewGeneration++
    this.cloudReviewHistory = undefined
    this.ctx.emit('kernel-execution/view-changed', this.cloudBoard.runtimeProjectId, true)
  }

  private cloudPlanContext(projectId: string, taskId: string) {
    const profile = this.cloudBoard
    const approval = profile?.approval
    if (this.stopped || !profile || !approval || profile.runtimeProjectId !== projectId || profile.localTaskId !== taskId ||
      !this.watchAllowed(profile)) return
    const session = this.cloudAccountCurrent(profile)
    const journal = this.journals.get(profile)?.data
    const view = this.cloudBoardState(projectId, taskId)
    const run = this.cloudRun(profile)
    const attemptId = run?.attemptId
    if (!session || !journal || journal.cloudAccountSession !== session || !id(journal.cloudStartRequestId) ||
      view?.state !== 'committed' || !id(view.receiptId) || view.run?.problem !== undefined ||
      !id(run?.runId) || !id(attemptId) || !Array.isArray(run.cloudReviews)) return
    const reviews = run.cloudReviews.filter(ref => ref?.attemptId === attemptId && id(ref.stepId) &&
      id(ref.approvalId) && revision(ref.reviewRevision))
    const anchor = reviews.at(-1)
    if (!anchor || anchor.invalidated) return
    return { profile, approval, session, receiptId: view.receiptId, runId: run.runId, attemptId, reviews, anchor }
  }

  async openCloudReviewPlan(projectId: string, taskId: string, selection?: KernelCloudReviewSelection): Promise<KernelCloudReviewPlan | undefined> {
    const current = this.cloudPlanContext(projectId, taskId)
    const account = this.ctx.get('account')
    const credentials = this.cloudCredentials
    if (!current || !account || !credentials) return
    const generation = this.cloudReviewGeneration
    const { profile, approval, session, receiptId, anchor, reviews, runId, attemptId } = current
    const history = this.cloudReviewHistory
    const sameStep = reviews.filter(ref => ref.stepId === anchor.stepId)
    if (selection && (selection.generation !== generation || history?.anchor !== anchor.approvalId ||
      history?.session !== session || selection.revision >= anchor.reviewRevision)) return
    const chosen = selection ? sameStep.find(ref => ref.reviewRevision === selection.revision) : anchor
    if (!chosen) return
    this.cloudReviewAccessed = true
    const signal = this.cloudReviewAbort.signal
    const stillCurrent = () => {
      const live = this.cloudPlanContext(projectId, taskId)
      return !signal.aborted && live?.session === session && live.receiptId === receiptId &&
        live.runId === runId && live.attemptId === attemptId && live.anchor.approvalId === anchor.approvalId
    }
    if (!await credentials.available(profile) || !stillCurrent()) return
    const request: CloudReviewArtifactRequest = {
      requestId: randomUUID(), bindingId: approval.bindingId, executionApprovalId: approval.approvalId,
      targetDigest: cloudExecutionTargetDigest(profile), receiptId, stepId: chosen.stepId,
      reviewApprovalId: chosen.approvalId, reviewRevision: chosen.reviewRevision, part: 'plan',
    }
    const reply = await account.cloudReviewArtifact(profile.accountId, request, signal)
    if (!stillCurrent() || !await credentials.available(profile) || !stillCurrent()) return
    const text = verifiedCloudReviewPlan(reply, request, { runId, attemptId })
    if (text === undefined) { this.invalidateCloudReview(); return }
    this.cloudReviewHistory = { anchor: anchor.approvalId, session }
    const previousRevision = Math.max(0, ...sameStep.filter(ref => ref.reviewRevision < chosen.reviewRevision).map(ref => ref.reviewRevision))
    return { text, generation, revision: chosen.reviewRevision, ...(previousRevision > 0 && { previousRevision }) }
  }

  async startCloudBoard(projectId: string, taskId: string, revision: string): Promise<KernelCloudBoardView> {
    const unavailable = () => new Error('The Cloud task binding changed or its credential is unavailable. Reopen the card.')
    const profile = this.cloudBoard
    if (!profile || profile.runtimeProjectId !== projectId || profile.localTaskId !== taskId || revision !== profile.intent) throw unavailable()
    const accountSession = profile.approval ? this.cloudAccountCurrent(profile) : undefined
    if (profile.approval && !accountSession) throw unavailable()
    const before = this.cloudBoardState(projectId, taskId)
    if (!before || before.revision !== revision) throw unavailable()
    const run = this.cloudRun(profile)
    const startKey = this.journals.get(profile)!.file + '/' + profile.intent
    const retry = before.run?.problem === 'access' || (before.state === 'pending' && !this.starts.has(startKey))
    const replace = profile.approval && retry ? await this.cloudToken(profile, run) : undefined
    const grant = profile.approval ? await this.cloudGrant(profile, run, replace) : undefined
    const token = profile.approval ? grant?.token : await this.cloudToken(profile, run)
    const view = this.cloudBoardState(projectId, taskId)
    if (!token || !view || view.revision !== revision || (accountSession && this.cloudAccountCurrent(profile) !== accountSession)) {
      throw unavailable()
    }
    if (view.state === 'ready') {
      // The shared owner write fences local Start before a network request or a restart.
      this.ctx.projects.record(taskId, { cloudRunIntent: profile.intent, dispatchState: 'held',
        waitNotice: 'This task has a Kernel Cloud execution.' })
    }
    if (!this.watchAllowed(profile)) throw new Error('The Cloud task binding changed. Reopen the card.')
    if (view.state === 'committed') {
      if (view.run?.problem === 'access') this.watch(profile, view.run.runId, true)
    } else {
      const clientRequestId = grant?.startRequestId ?? profile.startRequestId ?? profile.intent
      await this.startAdmission(profile, token, profile.kernelTaskId, profile.kernelTaskRevision, profile.intent, { clientRequestId, accountSession })
      const committed = this.cloudRun(profile)
      if (profile.approval && committed) await this.cloudGrant(profile, committed)
    }
    return await this.cloudBoardView(projectId, taskId) ?? { state: 'unavailable' }
  }

  view(projectId: string): KernelExecutionView {
    const profile = this.enabled(projectId)
    if (!profile) return { available: false, admissions: [], runs: [] }
    const { data } = this.journals.get(profile)!
    const admissions = Object.values(data.admissions)
    const tasks = new Map(admissions.filter(admission => admission.state === 'committed')
      .map(admission => [admission.runId, admission.taskId]))
    const runs = Object.values(data.runs).map(run => {
      const { runId, attemptId, state, problem } = run
      const taskId = kernelRunCanRetry(run) ? tasks.get(runId) : undefined
      return { runId, attemptId, state, problem, ...(taskId === undefined ? {} : { taskId }) }
    })
    return { available: true, runs, admissions,
      ...(profile.cloudTransferTarget ? { cloudTransferPreview: true,
        ...(this.cloudReservation ? { cloudTransferReservation: true } : {}) } : {}) }
  }

  previewCloudTransfer(projectId: string): KernelCloudTransferPreview {
    const profile = this.require(projectId)
    // Re-read the binding so the operator can revoke it during a confirmation.
    const binding = profileAt(this.bindingFile)
    const preview = this.cloudTransferPreview(profile, binding)
    const { reservation, taskSelection, staging, materialization, materializationNeedsArchive, activation } = this.reservationStatus(preview, binding)
    const active = this.reservations.get(preview.key)
    const approvalPending = active?.revision === preview.revision &&
      active.approval.awaiting && !active.approval.controller.signal.aborted
    const archiveAvailable = taskSelection?.selected && Boolean(this.cloudReservation?.requestArchiveGrant)
    const archiveApprovalAvailable = archiveAvailable && Boolean(this.cloudReservation?.archiveApproval)
    const archiveLoaded = archiveAvailable && this.loadedArchive?.revision === taskSelection?.revision && !this.loadedArchive?.expiry.aborted
    return { ...preview, ...(reservation && { reservation }), ...(approvalPending && { approvalPending: true }),
      ...(taskSelection?.selected && this.cloudReservation?.stagingApproval && { stagingApprovalAvailable: true }),
      ...(taskSelection && { taskSelection }), ...(archiveAvailable && { archiveAvailable: true }), ...(staging && { staging }),
      ...(archiveLoaded && { archiveLoaded: true }), ...(archiveApprovalAvailable && { archiveApprovalAvailable: true }),
      ...(staging?.state === 'staged' && this.cloudReservation?.requestMaterializationGrant && { materializationAvailable: true }),
      ...(staging?.state === 'staged' && this.cloudReservation?.requestMaterializationGrant &&
        this.cloudReservation.openMaterializationApproval && materialization?.state !== 'materialized' &&
        materialization?.state !== 'needs-recovery' && { materializationApprovalAvailable: true }),
      ...(materialization && { materialization }), ...(materializationNeedsArchive && { materializationNeedsArchive }),
      ...(materialization?.state === 'materialized' && this.cloudReservation?.requestActivationGrant && { activationAvailable: true }),
      ...(archiveLoaded && materialization?.state === 'materialized' && this.cloudReservation?.requestActivationGrant &&
        this.cloudReservation.openActivationApproval && activation?.state !== 'activated' &&
        activation?.state !== 'needs-recovery' && { activationApprovalAvailable: true }),
      ...(activation && { activation }) }
  }

  private reservationStatus(preview: KernelCloudTransferPreview, profile: Profile | undefined): {
    reservation?: KernelCloudReservationStatus; taskSelection?: KernelCloudTransferTaskSelection; staging?: KernelCloudStagingState
    materialization?: KernelCloudMaterializationState; materializationNeedsArchive?: true; activation?: KernelCloudActivationState
  } {
    try {
      const saved = reservationJournal(join(this.reservationDirectory, preview.key + '.json'))
      if (saved === undefined) return {}
      if (!preview.receipt || !profile?.cloudTransferTarget || !this.cloudReservation) return { reservation: { state: 'needs-recovery' } }
      const { binding } = this.prepareReservation(preview, profile, this.cloudReservation)
      const reservation = checkedReservation(saved, preview.key, binding)
      const task = reservation.state === 'pending-import' ? readCloudTransferTask(this.archivedTaskFile, reservation) : undefined
      if (!task || reservation.state !== 'pending-import') return { reservation }
      const revision = digest([preview.revision, binding, reservation.sourceReceiptId, reservation.receiptId, task.taskId, task.taskRevision])
      const taskSelection = { ...task, revision, ...(field(saved, 'selectedTask') === revision && { selected: true as const }) }
      if (!taskSelection.selected) return { reservation, taskSelection }
      const key = stageKey(binding, reservation, taskSelection)
      let stage: StageRecord | undefined
      try { stage = readStageRecord(this.stageFile(reservation.intentKey), key) }
      catch { return { reservation, taskSelection, staging: { state: 'needs-recovery' } } }
      const staging = stage?.result
      if (!stage || staging?.state !== 'staged' || !this.cloudReservation.requestMaterializationGrant) return { reservation, taskSelection, staging }
      const materializationKey = digest([key, staging.receiptId, stage.proof])
      const status = { reservation, taskSelection, staging, ...(!stage.proofs && { materializationNeedsArchive: true as const }) }
      let materialization: KernelCloudMaterializationState | undefined
      try { materialization = readMaterializationRecord(this.materializationFile(reservation.intentKey), materializationKey) }
      catch { return { ...status, materialization: { state: 'needs-recovery' } } }
      if (materialization?.state !== 'materialized' || !this.cloudReservation.requestActivationGrant) return { ...status, materialization }
      try {
        const activationKey = digest([materializationKey, materialization.receiptId])
        const activation = readActivationRecord(this.activationFile(reservation.intentKey), activationKey)?.result
        return { ...status, materialization, activation }
      } catch { return { ...status, materialization, activation: { state: 'needs-recovery' } } }
    } catch { // Silent: Preserve the preview and ask the operator to restore a matching reservation record.
      return { reservation: { state: 'needs-recovery' } }
    }
  }

  async selectCloudTransferTask(projectId: string, expectedRevision: string,
    confirm: (details: KernelCloudTransferTaskConfirmation) => Promise<boolean>): Promise<KernelCloudTransferTaskSelection | null> {
    const connector = this.cloudReservation
    if (!connector) throw new Error('Cloud transfer requires an enrolled reservation connector.')
    const read = () => {
      const { projectName, reservation, taskSelection, revision } = this.previewCloudTransfer(projectId)
      if (reservation?.state !== 'pending-import' || taskSelection?.revision !== expectedRevision) {
        throw new Error('The archived task or Cloud reservation changed. Refresh the Cloud preview.')
      }
      return { projectName, receipt: reservation, taskSelection, revision }
    }
    const { projectName, receipt, taskSelection } = read()
    if (this.stopped) return null
    if (taskSelection.selected) return taskSelection
    const { taskId, taskRevision } = taskSelection
    if (!await confirm({ projectName, receipt, taskId, taskRevision }) || this.stopped) return null
    const current = read()
    if (current.taskSelection.selected) return current.taskSelection
    const { binding } = this.reservationPlan(projectId, current.revision, connector)
    const file = join(this.reservationDirectory, current.receipt.intentKey + '.json')
    const saved = checkedReservation(reservationJournal(file), current.receipt.intentKey, binding)
    if (!isDeepStrictEqual(saved, current.receipt)) throw new Error('The Cloud reservation changed. Refresh the Cloud preview.')
    writeJson(file, { ...saved, binding, selectedTask: expectedRevision })
    return { ...current.taskSelection, selected: true }
  }

  private clearCloudArchive(): void {
    this.materializationAccess.abort()
    this.materializationAccess = new AbortController()
    this.archiveRead?.controller.abort()
    this.archiveApproval?.controller.abort()
    this.archiveRead = undefined
    this.archiveApproval = undefined
    this.loadedArchive = undefined
  }

  private cloudArchiveSelection(projectId: string, revision: string) {
    const preview = this.previewCloudTransfer(projectId)
    const { reservation, taskSelection } = preview
    if (reservation?.state !== 'pending-import' || taskSelection?.revision !== revision || !taskSelection.selected) {
      throw new Error('Select the archived task for the current Cloud reservation.')
    }
    return { preview, subject: { sourceReceiptId: reservation.sourceReceiptId,
      taskId: taskSelection.taskId, taskRevision: taskSelection.taskRevision } }
  }

  async openCloudArchiveApproval(projectId: string, revision: string): Promise<boolean> {
    const connector = this.cloudReservation
    if (!connector?.archiveApproval || this.stopped) throw new Error('This desktop is not enrolled to approve an archived export.')
    const { archiveApproval } = connector
    const { preview, subject } = this.cloudArchiveSelection(projectId, revision)
    if (this.archiveApproval?.revision === revision) return this.archiveApproval.result
    this.archiveApproval?.controller.abort()
    const { plan } = this.reservationPlan(projectId, preview.revision, connector)
    const controller = new AbortController()
    const { signal } = controller
    const { intent, source, destination, accountId, principalId } = plan
    const result = archiveApproval.request({ intent, accountId, principalId, sourceOrigin: source.origin,
      destinationOrigin: destination.origin, subject }, signal).then(url => {
      signal.throwIfAborted()
      this.cloudArchiveSelection(projectId, revision)
      archiveApproval.open(url)
      return true
    }).finally(() => {
      if (this.archiveApproval?.controller === controller) this.archiveApproval = undefined
    })
    this.archiveApproval = { revision, controller, result }
    return result
  }

  async loadCloudTransferArchive(projectId: string, revision: string): Promise<boolean> {
    const connector = this.cloudReservation
    if (!connector?.requestArchiveGrant || this.stopped) throw new Error('This desktop is not enrolled to read an approved archive.')
    const requestGrant = connector.requestArchiveGrant
    const read = () => this.cloudArchiveSelection(projectId, revision)
    const { preview, subject } = read()
    if (this.archiveRead?.revision === revision) return this.archiveRead.result
    this.clearCloudArchive()
    const { plan, binding } = this.reservationPlan(projectId, preview.revision, connector)
    const controller = new AbortController()
    const { signal } = controller
    const check = () => {
      signal.throwIfAborted()
      if (this.reservationPlan(projectId, read().preview.revision, connector).binding !== binding) throw new Error(cloudPreviewChanged)
    }
    const result = (async () => {
      const { intent, source, destination, accountId, principalId } = plan
      const grant = await requestGrant({ intent, accountId, principalId, sourceOrigin: source.origin, destinationOrigin: destination.origin, subject }, signal)
      check()
      const archive = await readKernelCloudArchive({ intent, source, accountId, principalId, deviceIdentity: connector.deviceIdentity, subject, grant }, signal)
      check()
      const remaining = Date.parse(grant.expiresAt) - Date.now()
      if (remaining <= 0) throw new Error('Approval to read this archived task expired.')
      const expiry = AbortSignal.timeout(remaining)
      expiry.addEventListener('abort', () => {
        if (this.loadedArchive?.expiry === expiry) this.loadedArchive = undefined
      }, { once: true })
      this.loadedArchive = { revision, archive, expiry }
      return true
    })().finally(() => {
      if (this.archiveRead?.controller === controller) this.archiveRead = undefined
    })
    this.archiveRead = { revision, controller, result }
    return result
  }

  async cloudStagingApproval(projectId: string, revision: string, action: 'open' | 'check'): Promise<KernelCloudStagingApproval> {
    const connector = this.cloudReservation
    if (!connector?.stagingApproval || this.stopped) throw new Error('Cloud staging approval is unavailable.')
    const signal = this.reservationAbort.signal
    const read = () => this.stagingSelection(projectId, revision, connector, action === 'open')
    const current = read()
    const check = () => {
      signal.throwIfAborted()
      if (!isDeepStrictEqual(read(), current)) throw new Error(cloudPreviewChanged)
    }
    if (action === 'open') return { state: 'opened', expiresAt: await connector.stagingApproval.open(current.plan, revision, check, signal) }
    const { expiresAt } = await connector.stagingApproval.requestGrant(current.plan, signal)
    check()
    const expiry = Date.parse(expiresAt)
    if (!(expiry > Date.now())) throw new Error('The staging approval expired. Check it again.')
    return { state: 'verified', expiresAt: expiry }
  }

  private stagingSelection(projectId: string, revision: string, connector: CloudReservationConnector, needsArchive: boolean) {
    const preview = this.previewCloudTransfer(projectId)
    const { reservation, taskSelection } = preview
    if (reservation?.state !== 'pending-import' || taskSelection?.revision !== revision || !taskSelection.selected ||
      (needsArchive && !preview.archiveLoaded)) throw new Error('Refresh the archived task and destination in the Cloud preview.')
    const { plan, binding } = this.reservationPlan(projectId, preview.revision, connector)
    const { intent, accountId, principalId, source, destination } = plan
    return { key: stageKey(binding, reservation, taskSelection), sourceReceiptId: reservation.sourceReceiptId, plan: { intent, accountId, principalId,
      sourceOrigin: source.origin, destinationOrigin: destination.origin,
      subject: { destinationReceiptId: reservation.receiptId, taskId: taskSelection.taskId, taskRevision: taskSelection.taskRevision } } }
  }

  private stageFile(intentKey: string): string {
    return join(this.reservationDirectory, intentKey + '.stage.json')
  }

  async stageCloudTransferArchive(projectId: string, revision: string): Promise<StageReceipt> {
    const connector = this.cloudReservation
    if (!connector?.stagingApproval || this.stopped) throw new Error('Cloud staging is unavailable.')
    const issue = connector.stagingApproval.requestGrant
    const { key, plan } = this.stagingSelection(projectId, revision, connector, false)
    const file = this.stageFile(plan.intent.intentKey)
    const stored = readStageRecord(file, key)
    if (stored?.result.state === 'staged') return stored.result
    const loaded = this.loadedArchive
    if (!loaded || loaded.revision !== revision || loaded.expiry.aborted) throw new Error('Load the approved archive before staging it.')
    const proof = cloudStagingAttestationDigest(loaded.archive)
    if (stored && stored.proof !== proof) throw new Error('Retry staging with the original archived task.')
    const active = this.stageRequests.get(key)
    if (active) return active
    const signal = AbortSignal.any([this.reservationAbort.signal, loaded.expiry])
    const check = () => {
      signal.throwIfAborted()
      if (this.loadedArchive !== loaded || this.stagingSelection(projectId, revision, connector, true).key !== key) throw new Error(cloudPreviewChanged)
    }
    const run = (async () => {
      check()
      const grant = await issue(plan, signal)
      check()
      writeJson(file, { key, proof, state: 'request-started' })
      const receipt = await stageKernelCloudArchive({ intent: plan.intent, destination: connector.destination, deviceIdentity: connector.deviceIdentity,
        subject: plan.subject, archive: loaded.archive, grant }, signal)
      check()
      const proofs = archiveMaterializationProofs(loaded.archive, proof)
      writeJson(file, { key, proof, ...receipt, ...(proofs && { proofs, proofsDigest: kernelPayloadDigest(proofs) }) })
      return receipt
    })().finally(() => this.stageRequests.delete(key))
    this.stageRequests.set(key, run)
    return run
  }

  private materializationFile(intentKey: string) {
    return join(this.reservationDirectory, intentKey + '.materialize.json')
  }

  private materializationSelection(projectId: string, revision: string, stagedReceiptId: string, connector: CloudReservationConnector) {
    const { key, plan } = this.stagingSelection(projectId, revision, connector, false)
    const stage = readStageRecord(this.stageFile(plan.intent.intentKey), key)
    if (stage?.result.state !== 'staged' || stage.result.receiptId !== stagedReceiptId) throw new Error('Refresh the exact staged task and receipt.')
    return { key: digest([key, stagedReceiptId, stage.proof]), plan: { ...plan, subject: { ...plan.subject, stagedReceiptId } }, stage }
  }

  async openCloudMaterializationApproval(projectId: string, revision: string, stagedReceiptId: string): Promise<void> {
    const connector = this.cloudReservation
    const open = connector?.openMaterializationApproval
    if (!connector?.requestMaterializationGrant || !open || this.stopped) throw new Error('Cloud materialization approval is unavailable.')
    const signal = this.materializationAccess.signal
    const current = this.materializationSelection(projectId, revision, stagedReceiptId, connector)
    const file = this.materializationFile(current.plan.intent.intentKey)
    const check = () => {
      signal.throwIfAborted()
      const latest = this.materializationSelection(projectId, revision, stagedReceiptId, connector)
      if (latest.key !== current.key || readMaterializationRecord(file, current.key)?.state === 'materialized') throw new Error(cloudPreviewChanged)
    }
    await open(current.plan, current.key, check, signal)
  }

  async materializeCloudTransferTask(projectId: string, revision: string, stagedReceiptId: string): Promise<MaterializationReceipt> {
    const connector = this.cloudReservation
    const issue = connector?.requestMaterializationGrant
    if (!connector || !issue || this.stopped) throw new Error('Cloud task materialization is unavailable.')
    const read = () => this.materializationSelection(projectId, revision, stagedReceiptId, connector)
    const current = read()
    const file = this.materializationFile(current.plan.intent.intentKey)
    const stored = readMaterializationRecord(file, current.key)
    if (stored?.state === 'materialized') return stored
    const loaded = this.loadedArchive
    const proofs = current.stage.proofs ?? (loaded?.revision === revision && !loaded.expiry.aborted
      ? archiveMaterializationProofs(loaded.archive, current.stage.proof) : undefined)
    if (!proofs) throw new Error('Load the exact approved archive again to recover its signed proofs.')
    const active = this.materializationRequests.get(current.key)
    if (active) return active
    const signal = AbortSignal.any([this.reservationAbort.signal, this.materializationAccess.signal])
    const check = () => {
      signal.throwIfAborted()
      if (!isDeepStrictEqual(read(), current)) throw new Error(cloudPreviewChanged)
    }
    const run = (async () => {
      const grant = await issue(current.plan, signal)
      check()
      writeJson(file, { key: current.key, state: 'request-started' })
      const receipt = await materializeKernelCloudTask({ intent: current.plan.intent, destination: connector.destination,
        deviceIdentity: connector.deviceIdentity, subject: current.plan.subject, proofs, grant }, signal)
      check()
      writeJson(file, { key: current.key, ...receipt })
      return receipt
    })().finally(() => this.materializationRequests.delete(current.key))
    this.materializationRequests.set(current.key, run)
    return run
  }

  private activationFile(intentKey: string) {
    return join(this.reservationDirectory, intentKey + '.activate.json')
  }

  private activationSelection(projectId: string, revision: string, materializedReceiptId: string, connector: CloudReservationConnector) {
    const { key, sourceReceiptId, plan } = this.stagingSelection(projectId, revision, connector, false)
    const stage = readStageRecord(this.stageFile(plan.intent.intentKey), key)
    if (stage?.result.state !== 'staged') throw new Error('Refresh the exact materialized task and receipt.')
    const materializationKey = digest([key, stage.result.receiptId, stage.proof])
    const materialized = readMaterializationRecord(this.materializationFile(plan.intent.intentKey), materializationKey)
    if (materialized?.state !== 'materialized' || materialized.receiptId !== materializedReceiptId) {
      throw new Error('Refresh the exact materialized task and receipt.')
    }
    return { key: digest([materializationKey, materializedReceiptId]), attestationDigest: stage.proof, sourceReceiptId, plan }
  }

  private activationSubject(current: ReturnType<KernelExecution['activationSelection']>, revision: string,
    materializedReceiptId: string, stored: ActivationRecord | undefined) {
    const loaded = this.loadedArchive
    if (!loaded || loaded.revision !== revision || loaded.expiry.aborted ||
      cloudStagingAttestationDigest(loaded.archive) !== current.attestationDigest) {
      throw new Error('Load the exact approved archive again before activating the task.')
    }
    const archiveDigest = cloudActivationArchiveDigest(loaded.archive)
    if (stored && stored.archiveDigest !== archiveDigest) throw new Error('Recover activation with the original approved archive.')
    const subject = { ...current.plan.subject, sourceReceiptId: current.sourceReceiptId, materializedReceiptId, archiveDigest }
    const activationRequestDigest = cloudActivationRequestDigest(loaded.archive, subject)
    if (stored?.activationRequestDigest && stored.activationRequestDigest !== activationRequestDigest) {
      throw new Error('Recover activation with the original approved archive coverage.')
    }
    return { loaded, subject, activationRequestDigest }
  }

  async openCloudActivationApproval(projectId: string, revision: string, materializedReceiptId: string): Promise<void> {
    const connector = this.cloudReservation
    const open = connector?.openActivationApproval
    if (!connector?.requestActivationGrant || !open || this.stopped) throw new Error('Cloud activation approval is unavailable.')
    const read = () => this.activationSelection(projectId, revision, materializedReceiptId, connector)
    const current = read()
    const file = this.activationFile(current.plan.intent.intentKey)
    const stored = readActivationRecord(file, current.key)
    if (stored?.result.state === 'activated') throw new Error(cloudPreviewChanged)
    const { loaded, subject, activationRequestDigest } = this.activationSubject(current, revision, materializedReceiptId, stored)
    const signal = this.materializationAccess.signal
    const check = () => {
      signal.throwIfAborted()
      loaded.expiry.throwIfAborted()
      if (this.loadedArchive !== loaded || !isDeepStrictEqual(read(), current) ||
        !isDeepStrictEqual(readActivationRecord(file, current.key), stored)) throw new Error(cloudPreviewChanged)
    }
    await open({ ...current.plan, subject }, digest([current.key, activationRequestDigest]), check, signal)
  }

  async activateCloudTransferTask(projectId: string, revision: string, materializedReceiptId: string): Promise<ActivationReceipt> {
    const connector = this.cloudReservation
    const issue = connector?.requestActivationGrant
    if (!connector || !issue || this.stopped) throw new Error('Cloud task activation is unavailable.')
    const read = () => this.activationSelection(projectId, revision, materializedReceiptId, connector)
    const current = read()
    const file = this.activationFile(current.plan.intent.intentKey)
    const stored = readActivationRecord(file, current.key)
    if (stored?.result.state === 'activated') return stored.result
    const { loaded, subject, activationRequestDigest } = this.activationSubject(current, revision, materializedReceiptId, stored)
    const { archiveDigest } = subject
    const active = this.activationRequests.get(current.key)
    if (active) return active
    const signal = AbortSignal.any([this.reservationAbort.signal, this.materializationAccess.signal, loaded.expiry])
    const check = () => {
      signal.throwIfAborted()
      if (this.loadedArchive !== loaded || !isDeepStrictEqual(read(), current)) throw new Error(cloudPreviewChanged)
    }
    const run = (async () => {
      const grant = await issue({ ...current.plan, subject }, signal)
      check()
      if (!isDeepStrictEqual(readActivationRecord(file, current.key), stored)) throw new Error(cloudPreviewChanged)
      const attempt = { key: current.key, archiveDigest, activationRequestDigest }
      writeJson(file, { ...attempt, state: 'request-started' })
      const receipt = await activateKernelCloudTask({ intent: current.plan.intent, destination: connector.destination,
        deviceIdentity: connector.deviceIdentity, subject, archive: loaded.archive, grant }, signal)
      check()
      writeJson(file, { ...attempt, ...receipt })
      return receipt
    })().finally(() => this.activationRequests.delete(current.key))
    this.activationRequests.set(current.key, run)
    return run
  }

  private cloudTransferPreview(profile: Profile, binding: Profile | undefined): KernelCloudTransferPreview {
    const projectId = profile.runtimeProjectId
    const project = this.ctx.projects.project(projectId)
    if (!project || this.ctx.projects.isLocalOnly(projectId)) throw new Error('This project stays on this computer.')
    const destination = binding?.cloudTransferTarget
    if (!destination || binding.runtimeProjectId !== projectId || binding.runtimeOrgId !== profile.runtimeOrgId) {
      throw new Error('Set up a Cloud preview destination for this project.')
    }
    const signedIn = this.ctx.get('account')?.get()
    const wallet = signedIn?.chain === 'evm' ? signedIn.wallet.toLowerCase() : signedIn?.wallet
    const account = destination.account
    if (!signedIn || signedIn.chain !== account.chain || wallet !== account.wallet) {
      throw new Error('Sign in with the PerkOS account configured for this Cloud preview.')
    }
    const privacy = this.ctx.get('knowledge')?.syncPolicy(projectScope(projectId))
    if (!privacy || privacy.orgId !== project.orgId || (privacy.scopeLabel ?? 'open') !== 'open') {
      throw new Error('This Cloud preview requires an Open project scope.')
    }
    const metadata: KernelCloudTransferPreview['metadata'] = {
      intent: 'transfer-project',
      source: { organizationId: project.orgId, projectId },
      scope: destination.scope,
      authority: destination.authority,
    }
    const key = digest(['cloud-transfer-intent-v1', account, metadata,
      binding.scope, binding.authority, binding.principalId, binding.origin, binding.fingerprint])
    const receipt = this.cloudTransferReceipt(key)
    return { account, projectName: project.name, metadata, key, revision: digest([key, signedIn.signedInAt, project.name]),
      ...(receipt && { receipt }) }
  }

  private cloudTransferReceipt(key: string): KernelCloudTransferReceipt | undefined {
    const saved = readJson(join(this.cloudReceipts, key + '.json'), undefined)
    if (saved === undefined) return
    const recordedAt = field(saved, 'recordedAt')
    if (field(saved, 'intentKey') !== key || field(saved, 'state') !== 'recorded-locally'
      || typeof recordedAt !== 'string' || !Number.isFinite(Date.parse(recordedAt))) {
      throw new Error('The local Cloud transfer receipt is invalid.')
    }
    return { intentKey: key, state: 'recorded-locally', recordedAt }
  }

  async confirmCloudTransferPreview(projectId: string, expectedRevision: string,
    confirm: (preview: KernelCloudTransferPreview) => Promise<boolean>): Promise<KernelCloudTransferReceipt | null> {
    const preview = this.previewCloudTransfer(projectId)
    if (preview.revision !== expectedRevision) throw new Error(cloudPreviewChanged)
    if (preview.receipt) return preview.receipt
    const pending = this.cloudConfirmations.get(expectedRevision)
    if (pending) return pending
    const recording = this.recordCloudTransferIntent(projectId, preview, confirm)
      .finally(() => { this.cloudConfirmations.delete(expectedRevision) })
    this.cloudConfirmations.set(expectedRevision, recording)
    return recording
  }

  private async recordCloudTransferIntent(projectId: string, preview: KernelCloudTransferPreview,
    confirm: (preview: KernelCloudTransferPreview) => Promise<boolean>): Promise<KernelCloudTransferReceipt | null> {
    if (!await confirm(preview) || this.stopped) return null
    const current = this.previewCloudTransfer(projectId)
    if (current.revision !== preview.revision) throw new Error(cloudPreviewChanged)
    if (current.receipt) return current.receipt
    // The key binds the intent to its account and authorities without storing the preview or its contents.
    const receipt: KernelCloudTransferReceipt = {
      intentKey: current.key, state: 'recorded-locally', recordedAt: new Date().toISOString(),
    }
    writeJson(join(this.cloudReceipts, current.key + '.json'), receipt)
    return receipt
  }

  /** Separately authorizes a reservation that can close the source to new work. */
  async reserveCloudTransfer(projectId: string, expectedRevision: string,
    confirm: ReservationConfirmation): Promise<KernelCloudReservationReceipt | null> {
    const connector = this.cloudReservation
    if (!connector) throw new Error('Cloud transfer requires an enrolled reservation connector.')
    const { preview, plan, binding } = this.reservationPlan(projectId, expectedRevision, connector)
    const file = join(this.reservationDirectory, preview.key + '.json')
    const journal = reservationJournal(file)
    if (journal !== undefined) {
      const existing = checkedReservation(journal, preview.key, binding)
      if (existing.state === 'pending-import') return existing
    }
    const active = this.reservations.get(preview.key)
    if (active) return active.run
    const approval = { controller: new AbortController(), awaiting: true }
    const run = (async () => {
      const shutdown = this.reservationAbort.signal
      const signal = AbortSignal.any([shutdown, approval.controller.signal])
      const { intent, accountId, principalId, source, destination } = plan
      let grant: ReservationRequest['grant']
      const check = () => {
        signal.throwIfAborted()
        if (this.reservationPlan(projectId, expectedRevision, connector).binding !== binding) throw new Error(cloudPreviewChanged)
      }
      try {
        if (signal.aborted || !await confirm({ account: { ...preview.account }, projectName: preview.projectName,
          intent: structuredClone(intent), sourceOrigin: source.origin, destinationOrigin: destination.origin }) || signal.aborted) return null
        check()
        grant = await connector.requestGrant({ intent: structuredClone(intent), accountId, principalId,
          sourceOrigin: source.origin, destinationOrigin: destination.origin }, signal)
        check()
      } catch (error) {
        if (approval.controller.signal.aborted) return null
        throw error
      }
      // Finish the cancellable approval before Kernel can fence the source.
      approval.awaiting = false
      writeJson(file, { state: 'request-started', intentKey: preview.key, binding })
      const result = await reserveKernelCloudTransfer({ ...plan, grant, deviceIdentity: connector.deviceIdentity }, shutdown)
      writeJson(file, { ...result, binding })
      return result
    })().finally(() => this.reservations.delete(preview.key))
    this.reservations.set(preview.key, { projectId, revision: expectedRevision, approval, run })
    return run
  }

  cancelCloudTransferApproval(projectId: string, revision: string): boolean {
    for (const active of this.reservations.values()) {
      const { controller, awaiting } = active.approval
      if (active.projectId !== projectId || active.revision !== revision || !awaiting || controller.signal.aborted) continue
      controller.abort()
      return true
    }
    return false
  }

  private reservationPlan(projectId: string, expectedRevision: string, connector: CloudReservationConnector) {
    const enabled = this.require(projectId)
    const profile = profileAt(this.bindingFile)
    const preview = this.cloudTransferPreview(enabled, profile)
    if (preview.revision !== expectedRevision) throw new Error(cloudPreviewChanged)
    if (!preview.receipt) throw new Error('Record the Cloud transfer intent before reserving a destination.')
    if (!profile?.cloudTransferTarget) throw new Error(cloudPreviewChanged)
    return { preview, ...this.prepareReservation(preview, profile, connector) }
  }

  private prepareReservation(preview: KernelCloudTransferPreview, profile: Profile, connector: CloudReservationConnector) {
    if (!profile.cloudTransferTarget) throw new Error(cloudPreviewChanged)
    const destination = { ...connector.destination, origin: new URL(connector.destination.origin).origin }
    if (destination.origin !== connector.destination.origin || !destination.origin.startsWith('https://') ||
      destination.origin === profile.origin || preview.account.chain !== 'evm' || !/^0x[a-f0-9]{40}$/.test(preview.account.wallet)) {
      throw new Error('The enrolled Cloud reservation connector is invalid.')
    }
    const { scope, authority } = profile.cloudTransferTarget
    if (scope.organizationId !== profile.scope.organizationId || scope.projectId !== profile.scope.projectId ||
      (authority.authorityId === profile.authority.authorityId && authority.authorityEpoch === profile.authority.authorityEpoch)) {
      throw new Error('The Cloud reservation must transfer the same project to a different authority.')
    }
    const plan: ReservationPlan = {
      intent: { intentKey: preview.key, source: { scope: profile.scope, authority: profile.authority }, destination: { scope, authority } },
      source: { origin: profile.origin, certificate: profile.certificate }, destination,
      accountId: preview.account.wallet, principalId: profile.principalId,
    }
    const binding = digest([preview.key, destination.origin, new X509Certificate(destination.certificate).fingerprint256])
    return { plan, binding }
  }

  start(projectId: string, taskId: string, taskRevision: number): Promise<KernelAdmissionView> {
    const profile = this.require(projectId)
    if (!id(taskId) || !revision(taskRevision)) throw new Error('Enter a Kernel task ID and its current revision.')
    const key = digest([profile.scope, profile.authority, profile.principalId, profile.configurationRef, taskId, taskRevision])
    return this.startAdmission(profile, profile.token!, taskId, taskRevision, key)
  }

  private retryProfile(projectId: string, originalRunId: string): Profile {
    const profile = this.require(projectId)
    const { data } = this.journals.get(profile)!
    const run = Object.hasOwn(data.runs, originalRunId) ? data.runs[originalRunId] : undefined
    if (!id(originalRunId) || this.stopped || !kernelRunCanRetry(run)) {
      throw new Error('Kernel must confirm that the original run failed or was interrupted.')
    }
    return profile
  }

  async retryDetails(projectId: string, originalRunId: string): Promise<KernelRetryDetails | null> {
    const profile = this.retryProfile(projectId, originalRunId)
    const requestId = randomUUID()
    const response = await post(profile, profile.token!, { apiVersion: version, requestId, query: 'runs.retryDetails',
      scope: profile.scope, authority: profile.authority, params: { runId: originalRunId },
    }, false, 'runs.retryDetails')
    if (this.retryProfile(projectId, originalRunId) !== profile) throw new Error('The Kernel project binding changed.')
    if (field(response, 'apiVersion') === version && field(response, 'kind') === 'ExecutionProtocolError'
      && field(field(response, 'error'), 'code') === 'UNKNOWN_COMMAND') return null
    const taskId = field(response, 'taskId')
    const taskRevision = field(response, 'taskRevision')
    if (field(response, 'apiVersion') !== version || field(response, 'requestId') !== requestId
      || field(response, 'kind') !== 'RunRetryDetails' || field(response, 'runId') !== originalRunId
      || !matchesTarget(response, profile) || !id(taskId) || !revision(taskRevision)) {
      throw new Error('Kernel could not confirm the current task and revision for retry.')
    }
    return { taskId, taskRevision }
  }

  retry(projectId: string, originalRunId: string, taskId: string, taskRevision: number): Promise<KernelAdmissionView> {
    const profile = this.retryProfile(projectId, originalRunId)
    if (!id(taskId) || !revision(taskRevision)) throw new Error('Enter the Kernel task and its current revision.')
    const admissions = Object.values(this.journals.get(profile)!.data.admissions)
    const original = admissions.find(admission => admission.state === 'committed' && admission.runId === originalRunId)
    if (original && original.taskId !== taskId) throw new Error('Use the task associated with the original run.')
    const previous = admissions.find(admission => admission.retryOfRunId === originalRunId && admission.state !== 'rejected')
    if (previous && (previous.taskId !== taskId || previous.taskRevision !== taskRevision)) {
      throw new Error('Recover the recorded retry for this run with the same task and revision.')
    }
    const key = digest([profile.scope, profile.authority, profile.principalId, profile.configurationRef,
      'retry', originalRunId, taskId, taskRevision])
    return this.startAdmission(profile, profile.token!, taskId, taskRevision, key, { retryOfRunId: originalRunId })
  }

  private startAdmission(profile: Profile, token: string, taskId: string, taskRevision: number, key: string,
    { clientRequestId = key, accountSession, retryOfRunId }: {
      clientRequestId?: string; accountSession?: string; retryOfRunId?: string
    } = {}): Promise<KernelAdmissionView> {
    const startKey = this.journals.get(profile)!.file + '/' + key
    const running = this.starts.get(startKey)
    if (running) return running
    const journal = this.journals.get(profile)!.data
    if (accountSession && journal.cloudStartRequestId !== undefined && (journal.cloudStartRequestId !== clientRequestId
      || journal.cloudAccountSession !== accountSession)) {
      throw new Error('The Cloud credential does not match this card’s durable admission.')
    }
    const current = journal.admissions[key]
    const before: KernelAdmissionView = current ?? { taskId, taskRevision, state: 'pending',
      ...(retryOfRunId === undefined ? {} : { retryOfRunId }),
    }
    if (before.state !== 'pending') return Promise.resolve(before)
    this.save(profile, { ...journal, ...(accountSession && { cloudStartRequestId: clientRequestId, cloudAccountSession: accountSession }),
      admissions: { ...journal.admissions, [key]: before } }, current === undefined)
    const result = this.admit(profile, token, key, clientRequestId, before).finally(() => { this.starts.delete(startKey) })
    this.starts.set(startKey, result)
    return result
  }

  private async admit(profile: Profile, token: string, key: string, clientRequestId: string, before: KernelAdmissionView): Promise<KernelAdmissionView> {
    const requestId = randomUUID()
    const cloud = profile === this.cloudBoard ? this.cloudBoard : undefined
    const fromCloud = cloud !== undefined
    const command = { apiVersion: version, command: 'runs.start', scope: profile.scope, authority: profile.authority,
      params: { taskId: before.taskId, expectedTaskRevision: before.taskRevision, configurationRef: profile.configurationRef,
        inputRefs: [], retryOfRunId: before.retryOfRunId ?? null, retryPolicy: { mode: 'manual', maxAttempts: 1 } } }
    let response: unknown
    try { response = await post(profile, token, { ...command, requestId, clientRequestId }, fromCloud) }
    catch { return before }
    const receipt = field(response, 'receipt')
    if (field(response, 'apiVersion') !== version || field(response, 'requestId') !== requestId || !matchesTarget(receipt, profile)
      || field(receipt, 'kind') !== 'ExecutionCommandReceipt' || field(receipt, 'command') !== 'runs.start'
      || field(receipt, 'clientRequestId') !== clientRequestId || field(receipt, 'actorPrincipalId') !== profile.principalId) return before
    const retry = before.retryOfRunId !== undefined
    const retainReceipt = fromCloud || retry
    const receiptId = field(receipt, 'receiptId')
    if (retainReceipt && !id(receiptId)) return before
    if (retry && (field(receipt, 'payloadDigest') !== kernelPayloadDigest(command) || !this.watchAllowed(profile) || this.stopped)) return before
    if (fromCloud && (await this.cloudToken(cloud) !== token || !this.watchAllowed(profile))) return before
    const journal = this.journals.get(profile)!.data
    const status = field(receipt, 'status')
    let settled: KernelAdmissionView
    let run: Run | undefined
    if (status === 'rejected') {
      const error = field(receipt, 'error')
      if (retry && (!id(field(error, 'code')) || field(error, 'retryable') !== false)) return before
      settled = { ...before, state: 'rejected', ...(retainReceipt && id(receiptId) ? { receiptId } : {}) }
    } else {
      const resources = field(receipt, 'resources')
      const after = field(receipt, 'eventCursor')
      if (status !== 'committed' || !Array.isArray(resources) || !cursor(after)
        || !resources.some(item => field(item, 'kind') === 'Task' && field(item, 'id') === before.taskId
          && (!retainReceipt || field(item, 'revision') === before.taskRevision + 1))) return before
      const runId = field(resources.find(item => field(item, 'kind') === 'Run'), 'id')
      const attemptId = field(resources.find(item => field(item, 'kind') === 'Attempt'), 'id')
      if (!id(runId) || !id(attemptId) || runId === before.retryOfRunId) return before
      settled = { ...before, state: 'committed', runId, ...(retainReceipt && id(receiptId) ? { receiptId } : {}) }
      // A scoped subscription starts within the Run and never resumes from the project cursor of admission.
      run = Object.hasOwn(journal.runs, runId) ? journal.runs[runId]! :
        { runId, attemptId, state: 'queued', cursor: cloud?.startRequestId || cloud?.approval ? null : after }
    }
    this.save(profile, { ...journal, admissions: { ...journal.admissions, [key]: settled },
      runs: run === undefined ? journal.runs : { ...journal.runs, [run.runId]: run } }, true)
    if (run) this.watch(profile, run.runId)
    return settled
  }

  follow(projectId: string, runId: string, replay = false): void {
    const profile = this.require(projectId)
    if (!id(runId)) throw new Error('Enter a Kernel run ID.')
    const journal = this.journals.get(profile)!.data
    const current = Object.hasOwn(journal.runs, runId) ? journal.runs[runId]! : { runId, cursor: null }
    const next = replay && current.problem === 'cursor' ? { runId, cursor: null } : { ...current, problem: undefined }
    this.updateRun(profile, next)
    this.watch(profile, runId)
  }

  private updateRun(profile: Profile, run: Run): void {
    const journal = this.journals.get(profile)!.data
    const previous = Object.hasOwn(journal.runs, run.runId) ? journal.runs[run.runId] : undefined
    const viewChanged = previous === undefined || previous.attemptId !== run.attemptId
      || previous.state !== run.state || previous.problem !== run.problem
    this.save(profile, { ...journal, runs: { ...journal.runs, [run.runId]: run } }, viewChanged)
    if (profile === this.cloudBoard && (previous?.cloudReviews !== run.cloudReviews ||
      previous?.attemptId !== run.attemptId || previous?.problem !== run.problem)) this.invalidateCloudReview()
  }

  private watch(profile: Profile, runId: string, retryAccess = false): void {
    const stored = this.journals.get(profile)!
    const watchKey = stored.file + '/' + runId
    const run = stored.data.runs[runId]
    if (this.stopped || !run || terminal.has(run.state)) return
    const active = this.active.get(watchKey)
    if (active) {
      if (retryAccess && active.accessDenied && !active.retryAccess) {
        active.retryAccess = true
        active.socket?.terminate()
      }
      return
    }
    const cloud = this.cloudBoard
    if (!cloud || profile !== cloud) {
      this.openWatch(profile, runId, watchKey)
      return
    }
    const watch: ActiveWatch = {}
    this.active.set(watchKey, watch)
    const token = cloud.approval ? Promise.resolve(this.cloudGrant(cloud, run)).then(grant => grant?.token) : this.cloudToken(cloud, run)
    void token.then(value => {
      if (value && !watch.invalidated && this.watchAllowed(profile)) this.openWatch(profile, runId, watchKey, cloud)
      else this.active.delete(watchKey)
    })
  }

  private openWatch(profile: Profile, runId: string, watchKey: string, cloud?: NonNullable<KernelExecution['cloudBoard']>): void {
    const stored = this.journals.get(profile)!
    const run = stored.data.runs[runId]!
    const endpoint = new URL('/v1alpha1/events', profile.origin)
    endpoint.protocol = 'wss:'
    const socket = new WebSocket(endpoint, { agent: new Agent(tls(profile, cloud !== undefined)), maxPayload: maxFrame, handshakeTimeout: 8_000 })
    const watch: ActiveWatch = { socket }
    this.active.set(watchKey, watch)
    const subscriptionTimeout = setTimeout(() => socket.terminate(), 8_000).unref()
    const requestId = randomUUID()
    let streamId: string | undefined
    let replayPending = false
    socket.on('open', () => {
      const subscribe = (token: string | undefined) => {
        if (!token || watch.invalidated || !this.watchAllowed(profile) || socket.readyState !== WebSocket.OPEN) { socket.terminate(); return }
        if (cloud) watch.credential = digest([token])
        socket.send(JSON.stringify({ apiVersion: version, type: 'subscribe', requestId,
          scope: profile.scope, authority: profile.authority, token, afterCursor: run.cursor, replayCheckpoint: true }))
      }
      if (cloud) void this.cloudToken(cloud, run).then(subscribe)
      else subscribe(profile.token)
    })
    socket.on('error', () => socket.terminate())
    const handleFrame = (data: RawData, binary: boolean): boolean => {
      try {
        if (!this.watchAllowed(profile)) { socket.close(); return false }
        if (binary) throw new Error('Invalid Kernel frame')
        const message: unknown = JSON.parse(data.toString())
        const code = field(field(message, 'error'), 'code')
        const type = field(message, 'type')
        const current = stored.data.runs[runId]!
        if (field(message, 'kind') === 'ExecutionProtocolError' && field(message, 'requestId') === requestId) {
          const problem = code === 'CURSOR_EXPIRED' || code === 'AUTHORITY_EPOCH_STALE' ? 'cursor'
            : code === 'UNAUTHENTICATED' || code === 'FORBIDDEN' ? 'access' : 'connection'
          this.updateRun(profile, { ...current, problem })
          if (cloud && problem === 'access') watch.accessDenied = true
          socket.close()
          return false
        }
        if (streamId === undefined && type === 'subscribed' && field(message, 'apiVersion') === version
          && field(message, 'requestId') === requestId && field(message, 'cursor') === run.cursor) {
          const value = field(message, 'streamId')
          if (!id(value) || (current.streamId !== undefined && current.streamId !== value)) throw new Error('Unexpected Kernel stream')
          streamId = value
          clearTimeout(subscriptionTimeout)
          replayPending = field(message, 'replayCheckpoint') === true
          const problem = replayPending ? 'connection' : undefined
          if (current.problem !== problem) this.updateRun(profile, { ...current, problem })
          return true
        }
        if (type === 'caught-up') {
          if (!replayPending || field(message, 'apiVersion') !== version || field(message, 'requestId') !== requestId
            || field(message, 'streamId') !== streamId) throw new Error('Unexpected Kernel replay checkpoint')
          replayPending = false
          if (cloud) watch.confirmed = true
          if (current.problem) this.updateRun(profile, { ...current, problem: undefined })
          return true
        }
        const event = field(message, 'event')
        const after = field(event, 'cursor')
        const sequence = field(event, 'sequence')
        if (type !== 'event' || streamId === undefined || field(event, 'streamId') !== streamId || !matchesTarget(event, profile)
          || field(event, 'apiVersion') !== version || !cursor(after) || typeof sequence !== 'string' || !/^\d{1,32}$/.test(sequence)) throw new Error('Invalid Kernel event')
        const matchesRun = field(event, 'runId') === runId
        const attemptId = field(event, 'attemptId')
        const matchesCloudRun = !cloud || (matchesRun && field(event, 'taskId') === cloud.kernelTaskId && attemptId === current.attemptId)
        if ((cloud?.startRequestId || cloud?.approval) && !matchesCloudRun) throw new Error('Unexpected scoped Cloud event')
        if (current.sequence !== undefined && BigInt(sequence) <= BigInt(current.sequence)) return true
        const eventType = field(event, 'type')
        const state = field(field(event, 'payload'), 'state') as KernelRunView['state']
        const relevant = matchesRun && (eventType === 'run.created' || eventType === 'run.state_changed') && state !== undefined && states.includes(state)
        if (relevant && !matchesCloudRun) throw new Error('Unexpected Cloud task or attempt')
        const stateAfterEvent = relevant ? state : current.state
        const problem = replayPending && !terminal.has(stateAfterEvent) ? 'connection' : undefined
        const next: Run = { ...current, cursor: after, streamId, sequence, problem,
          ...(relevant ? { state, ...(id(attemptId) ? { attemptId } : {}) } : {}) }
        const review = cloud && matchesCloudRun ? cloudReviewReference(event) : undefined
        if (review) {
          const previous = Array.isArray(current.cloudReviews) ? current.cloudReviews : []
          const recorded = previous.some(entry => entry.approvalId === review.approvalId
            || (entry.attemptId === review.attemptId && entry.stepId === review.stepId && entry.reviewRevision === review.reviewRevision))
          // The locator and cursor are saved together. Cached locators carry no current permissions.
          if (!recorded) next.cloudReviews = [...previous, review]
        }
        if (cloud && matchesCloudRun && eventType === 'approval.invalidated' && Array.isArray(next.cloudReviews)) {
          const revoked = field(field(event, 'payload'), 'resource')
          const approvalId = field(revoked, 'id')
          const locator = next.cloudReviews.find(ref => ref.approvalId === approvalId && ref.attemptId === attemptId &&
            ref.stepId === field(event, 'stepId') && ref.invalidated === undefined)
          if (field(revoked, 'kind') === 'ExecutionApproval' && locator) {
            next.cloudReviews = next.cloudReviews.map(ref => ref === locator ? { ...ref, invalidated: true } : ref)
          }
        }
        this.updateRun(profile, next)
        if (relevant && cloud && !replayPending) watch.confirmed = true
        if (terminal.has(next.state)) { socket.close(); return false }
        return true
      } catch {
        try { this.updateRun(profile, { ...stored.data.runs[runId]!, problem: 'cursor' }) }
        catch { /* Leave the last durable cursor available after a storage failure. */ }
        socket.terminate()
        return false
      }
    }
    let draining: Promise<void> | undefined
    if (!cloud) socket.on('message', handleFrame)
    else {
      const frames: { data: RawData; binary: boolean }[] = []
      let bytes = 0
      let overflow = false
      const drain = async () => {
        try {
          const token = await this.cloudToken(cloud, run)
          if (!token || watch.invalidated || digest([token]) !== watch.credential) { socket.terminate(); return }
          for (const frame of frames) if (!handleFrame(frame.data, frame.binary)) break
        } finally {
          frames.length = 0
          bytes = 0
          draining = undefined
          // Drain the accepted prefix before retrying from the durable cursor.
          if (overflow) socket.terminate()
          else if (socket.readyState === WebSocket.OPEN) socket.resume()
        }
      }
      socket.on('message', (data, binary) => {
        if (overflow || watch.invalidated || socket.readyState !== WebSocket.OPEN) return
        const size = Array.isArray(data) ? data.reduce((total, chunk) => total + chunk.byteLength, 0) : data.byteLength
        if (frames.length === cloudBatchFrames || bytes + size > cloudBatchBytes) { overflow = true; return }
        bytes += size
        frames.push({ data, binary })
        if (!draining) {
          socket.pause()
          draining = drain()
        }
      })
    }
    const finishWatch = () => {
      clearTimeout(subscriptionTimeout)
      this.active.delete(watchKey)
      const current = stored.data.runs[runId]
      if (this.stopped || !this.watchAllowed(profile) || !current || terminal.has(current.state)) return
      if (current.problem === 'access' && watch.retryAccess) {
        this.watch(profile, runId)
        return
      }
      if (current.problem === 'access' || current.problem === 'cursor') return
      if (cloud) this.invalidateCloudReview()
      if (!cloud) {
        try { this.updateRun(profile, { ...current, problem: 'connection' }) } catch { return }
      }
      const retry = setTimeout(() => {
        this.active.delete(watchKey)
        if (this.watchAllowed(profile)) this.watch(profile, runId)
      }, 2_000).unref()
      this.active.set(watchKey, { retry })
    }
    socket.on('close', () => {
      if (draining) void draining.then(finishWatch, finishWatch)
      else finishWatch()
    })
  }
}
