import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { request } from 'node:https'
import { checkServerIdentity } from 'node:tls'
import { isDeepStrictEqual } from 'node:util'
import type { KernelProjectTarget } from '../../shared/kernel-execution'
import { field } from './json'

const apiVersion = 'perkos.execution/v1alpha1'
const proofType = 'perkos.source-transfer-proof/v1'
const maxReplySize = 32 * 1024
const maxArchiveBytes = 128 * 1024
export const archivedTaskExportCommand = 'transfers.source.exportTaskContent'
const stageCommand = 'transfers.destination.stageTaskContent'
export const materializeTaskCommand = 'transfers.destination.materializeTask'
export const activateTaskCommand = 'transfers.destination.activateTask'
type TransferCommand = Command | typeof archivedTaskExportCommand | typeof stageCommand | typeof materializeTaskCommand | typeof activateTaskCommand
export interface ArchivedTaskSubject { sourceReceiptId: string; taskId: string; taskRevision: number }
export interface ArchivedTaskExportGrant {
  token: string; expiresAt: string; intent: Intent; command: typeof archivedTaskExportCommand; subject: ArchivedTaskSubject
}
const replyKinds = {
  'transfers.source.fence': 'SourceTransferFenceReceipt',
  'transfers.source.prove': 'SourceTransferProof',
  'transfers.destination.receive': 'DestinationTransferReceipt',
} as const
type Command = keyof typeof replyKinds

interface Intent {
  intentKey: string
  source: KernelProjectTarget
  destination: KernelProjectTarget
}

interface Endpoint {
  origin: string
  certificate: string
}

interface DeviceIdentity {
  cert: string | Buffer
  key: string | Buffer
}

interface Reservation {
  intent: Intent
  accountId: string
  principalId: string
  source: Endpoint
  destination: Endpoint
  deviceIdentity: DeviceIdentity
  grant: { token: string; expiresAt: string; intent: Intent }
}

function endpoint({ origin, certificate }: Endpoint, { cert, key }: DeviceIdentity) {
  const url = new URL(origin)
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('The Kernel transfer endpoint is invalid.')
  }
  const fingerprint = new X509Certificate(certificate).fingerprint256
  return {
    origin: url.origin,
    tls: { ca: certificate, cert, key, allowPartialTrustChain: true, rejectUnauthorized: true,
      minVersion: 'TLSv1.3' as const },
    checkServerIdentity: (host: string, peer: Parameters<typeof checkServerIdentity>[1]) =>
      checkServerIdentity(host, peer) ?? (peer.fingerprint256 === fingerprint ? undefined :
        new Error('The Kernel transfer certificate changed.')),
  }
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)
}

function validTarget({ scope, authority }: KernelProjectTarget) {
  return identifier(scope.organizationId) && identifier(scope.projectId) && identifier(authority.authorityId) &&
    Number.isSafeInteger(authority.authorityEpoch) && authority.authorityEpoch > 0
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

// Kernel hashes the signed receipt as JSON with recursively sorted object keys.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value !== 'object' || value === null) return JSON.stringify(value)
  const record = value as Record<string, unknown>
  return '{' + Object.keys(record).sort().map(key => JSON.stringify(key) + ':' + canonical(record[key])).join(',') + '}'
}

export function kernelPayloadDigest(value: unknown) {
  return 'sha256:' + createHash('sha256').update(canonical(value)).digest('hex')
}

function post(target: ReturnType<typeof endpoint>, command: TransferCommand, token: string,
  body: object, signal?: AbortSignal, limit = maxReplySize) {
  return new Promise<unknown>((resolve, reject) => {
    const timeout = AbortSignal.timeout(8_000)
    const outgoing = request(new URL('/v1alpha1/' + command, target.origin), {
      ...target.tls, checkServerIdentity: target.checkServerIdentity, agent: false,
      method: 'POST', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    }, response => {
      void (async () => {
        if (response.statusCode !== 200 || Number(response.headers['content-length']) > limit) {
          response.destroy()
          throw new Error('The Kernel did not accept the request.')
        }
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of response) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          size += bytes.length
          if (size > limit) throw new Error('The Kernel transfer reply exceeded the limit.')
          chunks.push(bytes)
        }
        return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown
      })().then(resolve, reject)
    })
    outgoing.once('error', reject)
    outgoing.end(JSON.stringify(body))
  })
}

function requireReceipt(matches: boolean, command: TransferCommand): asserts matches {
  if (!matches) throw new Error('Kernel returned an unexpected transfer receipt for ' + command + '.')
}

export function validArchivedTaskSubject(subject: ArchivedTaskSubject): boolean {
  return Object.keys(subject).length === 3 && identifier(subject.sourceReceiptId) && identifier(subject.taskId) &&
    Number.isSafeInteger(subject.taskRevision) && subject.taskRevision > 0
}

const sha256 = (value: unknown): value is string => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
const signed = (proof: unknown) => {
  const signature = field(proof, 'signature')
  return typeof signature === 'string' && /^[A-Za-z0-9_-]{86}$/.test(signature)
}

/** Read only the selected revision from the enrolled source. The destination verifies every signature again. */
export async function readKernelCloudArchive(options: Omit<Reservation, 'grant' | 'destination'> &
  { subject: ArchivedTaskSubject; grant: ArchivedTaskExportGrant }, signal: AbortSignal) {
  const { source, deviceIdentity, accountId, principalId, intent, subject, grant } = options
  const command = archivedTaskExportCommand
  const expiry = Date.parse(grant.expiresAt)
  signal.throwIfAborted()
  if (!validArchivedTaskSubject(subject) || grant.command !== command || !isDeepStrictEqual(grant.intent, intent) ||
    !isDeepStrictEqual(grant.subject, subject) || !/^pt_[a-f0-9]{32}_[A-Za-z0-9_-]{43}$/.test(grant.token) ||
    !(expiry > Date.now() && expiry <= Date.now() + 120_000)) throw new Error('The archived task export grant is invalid.')
  const requestId = randomUUID()
  const reply = await post(endpoint(source, deviceIdentity), command, grant.token, { apiVersion, requestId, command, intent, subject },
    signal, 256 * 1024).catch(() => { throw new Error('The Kernel source did not confirm archive export.') })
  signal.throwIfAborted()
  const contentBase64Url = field(reply, 'contentBase64Url')
  const proofs = field(reply, 'proofs')
  const coverageProof = field(reply, 'coverageProof')
  const sourceProof = field(proofs, 'source')
  const fence = field(sourceProof, 'receipt')
  const content = field(proofs, 'content')
  const attestation = field(content, 'attestation')
  const coverage = field(coverageProof, 'coverage')
  requireReceipt(typeof fence === 'object' && fence !== null && !Array.isArray(fence), command)
  const sourceReceiptDigest = kernelPayloadDigest(fence)
  requireReceipt(field(reply, 'apiVersion') === apiVersion && field(reply, 'requestId') === requestId &&
    field(reply, 'kind') === 'ArchivedTaskContent' && expiry > Date.now() &&
    field(sourceProof, 'type') === proofType && field(sourceProof, 'accountId') === accountId &&
    field(fence, 'actorPrincipalId') === principalId && field(fence, 'receiptId') === subject.sourceReceiptId &&
    field(fence, 'intentKey') === intent.intentKey && isDeepStrictEqual(field(fence, 'source'), intent.source) &&
    isDeepStrictEqual(field(fence, 'destination'), intent.destination) &&
    field(fence, 'payloadDigest') === kernelPayloadDigest({ intent, actorPrincipalId: principalId }) &&
    field(attestation, 'format') === 'perkos.source-task-content/v1' && field(attestation, 'sourceReceiptId') === subject.sourceReceiptId &&
    field(attestation, 'sourceReceiptDigest') === sourceReceiptDigest && field(attestation, 'taskId') === subject.taskId &&
    field(attestation, 'taskRevision') === subject.taskRevision &&
    field(coverage, 'format') === 'perkos.single-task-source-coverage/v1' && field(coverage, 'sourceReceiptId') === subject.sourceReceiptId &&
    field(coverage, 'sourceReceiptDigest') === sourceReceiptDigest && field(coverage, 'taskId') === subject.taskId &&
    sha256(field(coverage, 'archiveDigest')) && [sourceProof, content, field(proofs, 'manifest'),
      field(proofs, 'provenance'), coverageProof].every(signed) &&
    typeof contentBase64Url === 'string' && /^[A-Za-z0-9_-]+$/.test(contentBase64Url), command)
  const bytes = Buffer.from(contentBase64Url as string, 'base64url')
  requireReceipt(bytes.length <= maxArchiveBytes && bytes.toString('base64url') === contentBase64Url &&
    'sha256:' + createHash('sha256').update(bytes).digest('hex') === field(attestation, 'payloadDigest'), command)
  return { contentBase64Url: contentBase64Url as string, proofs, coverageProof }
}

type CloudArchive = Awaited<ReturnType<typeof readKernelCloudArchive>>
type StagingSubject = { destinationReceiptId: string; taskId: string; taskRevision: number }
export type MaterializationSubject = StagingSubject & { stagedReceiptId: string }
export type ActivationSubject = StagingSubject & { materializedReceiptId: string; sourceReceiptId: string; archiveDigest: string }
export type MaterializationProofs = { sourceProof: unknown; contentProof: unknown; provenanceProof: unknown }

export function validMaterializationSubject(subject: MaterializationSubject) {
  return Object.keys(subject).length === 4 && identifier(subject.destinationReceiptId) && identifier(subject.stagedReceiptId) &&
    identifier(subject.taskId) && Number.isSafeInteger(subject.taskRevision) && subject.taskRevision > 0
}

function hasProofFields(value: unknown, ...keys: string[]) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

export function materializationProofs(value: unknown, attestationDigest: string): MaterializationProofs | undefined {
  const sourceProof = field(value, 'sourceProof')
  const contentProof = field(value, 'contentProof')
  const provenanceProof = field(value, 'provenanceProof')
  const attestation = field(contentProof, 'attestation')
  const provenance = field(provenanceProof, 'provenance')
  const recordedAt = field(provenance, 'creationEventAt')
  const createdMs = field(provenance, 'createdMs')
  const creation = field(provenance, 'creationReceipt')
  const body = field(creation, 'body')
  const hasReceiptDigest = field(body, 'status') === 'retained' && hasProofFields(body, 'status', 'digest') && sha256(field(body, 'digest'))
  const retiredReceipt = field(body, 'status') === 'retired' && hasProofFields(body, 'status')
  if (!hasProofFields(sourceProof, 'type', 'accountId', 'receipt', 'signature') || !hasProofFields(contentProof, 'attestation', 'signature') ||
    !hasProofFields(provenanceProof, 'provenance', 'signature') || !hasProofFields(provenance, 'format', 'sourceReceiptId',
      'sourceReceiptDigest', 'contentAttestationDigest', 'createdMs', 'updatedMs', 'sourceCommitId', 'creationEventId', 'creationEventAt', 'creationReceipt') ||
    !hasProofFields(creation, 'receiptId', 'commandKeyDigest', 'payloadDigest', 'body') || (!hasReceiptDigest && !retiredReceipt) ||
    !identifier(field(creation, 'receiptId')) || !sha256(field(creation, 'commandKeyDigest')) || !sha256(field(creation, 'payloadDigest')) ||
    !identifier(field(provenance, 'sourceCommitId')) || !identifier(field(provenance, 'creationEventId')) ||
    !timestamp(recordedAt) || Date.parse(recordedAt) !== createdMs || field(provenance, 'updatedMs') !== createdMs ||
    ![sourceProof, contentProof, provenanceProof].every(signed) || !attestation ||
    kernelPayloadDigest(attestation) !== attestationDigest || field(provenance, 'contentAttestationDigest') !== attestationDigest ||
    field(provenance, 'format') !== 'perkos.source-task-provenance/v1' ||
    field(provenance, 'sourceReceiptId') !== field(attestation, 'sourceReceiptId') ||
    field(provenance, 'sourceReceiptDigest') !== field(attestation, 'sourceReceiptDigest')) return
  // Only the bounded signed transport proofs, separate from the archive bytes and broker grant.
  const proofs = { sourceProof, contentProof, provenanceProof }
  if (Buffer.byteLength(JSON.stringify(proofs)) <= 8 * 1024) return proofs
}

export function archiveMaterializationProofs(archive: CloudArchive, attestationDigest: string) {
  return materializationProofs({ sourceProof: field(archive.proofs, 'source'), contentProof: field(archive.proofs, 'content'),
    provenanceProof: field(archive.proofs, 'provenance') }, attestationDigest)
}

export function cloudStagingAttestationDigest(archive: CloudArchive) {
  const attestation = field(field(archive.proofs, 'content'), 'attestation')
  if (!attestation || typeof attestation !== 'object' || Array.isArray(attestation)) throw new Error('Load the approved archive again.')
  return kernelPayloadDigest(attestation)
}

/** Stage the attested bytes at the enrolled destination, using its independent current permission. */
export async function stageKernelCloudArchive(options: Pick<Reservation, 'intent' | 'destination' | 'deviceIdentity'> & {
  archive: CloudArchive; subject: StagingSubject; grant: { token: string; expiresAt: string }
}, signal: AbortSignal) {
  const { intent, destination, deviceIdentity, subject, grant, archive } = options
  const requestId = randomUUID()
  const expiry = Date.parse(grant.expiresAt)
  if (!/^pt_[a-f0-9]{32}_[A-Za-z0-9_-]{43}$/.test(grant.token) || !(expiry > Date.now())) throw new Error('The staging grant expired.')
  const { contentBase64Url, proofs } = archive
  const sourceProof = field(proofs, 'source')
  const contentProof = field(proofs, 'content')
  const attestation = field(contentProof, 'attestation')
  const body = { apiVersion, requestId, command: stageCommand, intent, subject, sourceProof, contentProof, contentBase64Url }
  requireReceipt(signed(sourceProof) && signed(contentProof) && field(attestation, 'taskId') === subject.taskId &&
    field(attestation, 'taskRevision') === subject.taskRevision && Buffer.byteLength(JSON.stringify(body)) <= 192 * 1024, stageCommand)
  signal.throwIfAborted()
  const answer = await post(endpoint(destination, deviceIdentity), stageCommand, grant.token, body, signal).catch(() => {
    signal.throwIfAborted()
    throw new Error('Kernel did not confirm staging. Retry with the same archive.')
  })
  signal.throwIfAborted()
  const receipt = field(answer, 'receipt')
  const receiptId = field(receipt, 'receiptId')
  requireReceipt(field(answer, 'apiVersion') === apiVersion && field(answer, 'requestId') === requestId &&
    field(answer, 'kind') === 'StagedTaskContentReceipt' && field(receipt, 'status') === 'staged' && identifier(receiptId) &&
    field(receipt, 'destinationReceiptId') === subject.destinationReceiptId && field(receipt, 'sourceTaskId') === subject.taskId &&
    field(receipt, 'sourceTaskRevision') === subject.taskRevision && identifier(field(receipt, 'destinationContentRef')) &&
    identifier(field(receipt, 'sourceContentRef')) && field(receipt, 'sourceContentRef') === field(attestation, 'contentRef') &&
    sha256(field(receipt, 'payloadDigest')) && field(receipt, 'payloadDigest') === field(attestation, 'payloadDigest'), stageCommand)
  return { state: 'staged' as const, receiptId }
}

/** Import one authorized staged task while Kernel keeps admission fenced. */
export async function materializeKernelCloudTask(options: Pick<Reservation, 'intent' | 'destination' | 'deviceIdentity'> & {
  subject: MaterializationSubject; proofs: MaterializationProofs; grant: { token: string; expiresAt: string }
}, signal: AbortSignal) {
  const { intent, destination, deviceIdentity, subject, proofs, grant } = options
  const requestId = randomUUID()
  const expiry = Date.parse(grant.expiresAt)
  const command = materializeTaskCommand
  if (!validMaterializationSubject(subject) || !/^pt_[a-f0-9]{32}_[A-Za-z0-9_-]{43}$/.test(grant.token) ||
    !(expiry > Date.now())) throw new Error('The materialization approval is invalid or expired.')
  signal.throwIfAborted()
  const answer = await post(endpoint(destination, deviceIdentity), command, grant.token,
    { apiVersion, requestId, command, intent, subject, ...proofs }, signal).catch(() => {
    signal.throwIfAborted()
    throw new Error('Kernel did not confirm materialization. Recover the same staged task.')
  })
  signal.throwIfAborted()
  const receipt = field(answer, 'receipt')
  const receiptId = field(receipt, 'receiptId')
  const importCommitId = field(receipt, 'importCommitId')
  requireReceipt(field(answer, 'apiVersion') === apiVersion && field(answer, 'requestId') === requestId &&
    field(answer, 'kind') === 'MaterializedTaskReceipt' && field(receipt, 'status') === 'materialized' && identifier(receiptId) &&
    identifier(importCommitId) && Object.entries(subject).every(([key, expected]) => field(receipt, key) === expected), command)
  return { state: 'materialized' as const, receiptId }
}

export function validActivationSubject(subject: ActivationSubject) {
  return Object.keys(subject).length === 6 && identifier(subject.destinationReceiptId) && identifier(subject.materializedReceiptId) &&
    identifier(subject.sourceReceiptId) && identifier(subject.taskId) && Number.isSafeInteger(subject.taskRevision) &&
    subject.taskRevision > 0 && sha256(subject.archiveDigest)
}

export function cloudActivationArchiveDigest(archive: CloudArchive) {
  const digest = field(field(archive.coverageProof, 'coverage'), 'archiveDigest')
  if (typeof digest !== 'string' || !sha256(digest)) throw new Error('Load the approved archive again.')
  return digest
}

/** Match the destination's request digest for the coverage of this exact materialized task. */
export function cloudActivationRequestDigest(archive: CloudArchive, subject: ActivationSubject): string {
  const command = activateTaskCommand
  const { destinationReceiptId, materializedReceiptId, sourceReceiptId, archiveDigest, taskId, taskRevision } = subject
  const { coverageProof } = archive
  const coverage = field(coverageProof, 'coverage')
  const materialization = archiveMaterializationProofs(archive, cloudStagingAttestationDigest(archive))
  const receipt = field(materialization?.sourceProof, 'receipt')
  const attestation = field(materialization?.contentProof, 'attestation')
  const provenance = field(materialization?.provenanceProof, 'provenance')
  const manifestProof = field(archive.proofs, 'manifest')
  const manifest = field(manifestProof, 'manifest')
  requireReceipt(validActivationSubject(subject) && Boolean(materialization) && signed(manifestProof) && signed(coverageProof) &&
    hasProofFields(coverageProof, 'coverage', 'signature') && field(receipt, 'receiptId') === sourceReceiptId &&
    field(attestation, 'sourceReceiptId') === sourceReceiptId && field(attestation, 'taskId') === taskId &&
    field(attestation, 'taskRevision') === taskRevision && sha256(field(attestation, 'payloadDigest')) &&
    field(manifest, 'sourceReceiptId') === sourceReceiptId, command)
  const sourceReceiptDigest = kernelPayloadDigest(receipt)
  requireReceipt(field(attestation, 'sourceReceiptDigest') === sourceReceiptDigest &&
    field(manifest, 'sourceReceiptDigest') === sourceReceiptDigest, command)
  const materializationDigest = kernelPayloadDigest({ taskId, taskRevision,
    createdMs: field(provenance, 'createdMs'), updatedMs: field(provenance, 'updatedMs'),
    payloadDigest: field(attestation, 'payloadDigest'), provenance })
  const expectedCoverage = { format: 'perkos.single-task-source-coverage/v1', sourceReceiptId, sourceReceiptDigest,
    archiveDigest, taskId, manifestDigest: kernelPayloadDigest(manifest), materializationDigest, principalContinuity: 'unverified' }
  requireReceipt(isDeepStrictEqual(coverage, expectedCoverage), command)
  return kernelPayloadDigest({ destinationReceiptId, materializedReceiptId, coverage })
}

/** Open admission only for the approved materialized task. The signed proofs exclude archive bytes. */
export async function activateKernelCloudTask(options: Pick<Reservation, 'intent' | 'destination' | 'deviceIdentity'> & {
  subject: ActivationSubject; archive: CloudArchive; grant: { token: string; expiresAt: string }
}, signal: AbortSignal) {
  const { intent, destination, deviceIdentity, subject, archive, grant } = options
  const requestId = randomUUID()
  const command = activateTaskCommand
  if (!validActivationSubject(subject) || !/^pt_[a-f0-9]{32}_[A-Za-z0-9_-]{43}$/.test(grant.token) ||
    !(Date.parse(grant.expiresAt) > Date.now())) throw new Error('The activation approval is invalid or expired.')
  const { coverageProof } = archive
  const { sourceProof, contentProof, provenanceProof } = archiveMaterializationProofs(archive, cloudStagingAttestationDigest(archive)) ?? {}
  const manifestProof = field(archive.proofs, 'manifest')
  const attestation = field(contentProof, 'attestation')
  const body = { apiVersion, requestId, command, intent, subject, sourceProof, contentProof, provenanceProof, manifestProof, coverageProof }
  requireReceipt(Boolean(sourceProof && contentProof && provenanceProof) && signed(manifestProof) && signed(coverageProof) &&
    cloudActivationArchiveDigest(archive) === subject.archiveDigest && field(attestation, 'sourceReceiptId') === subject.sourceReceiptId &&
    field(attestation, 'taskId') === subject.taskId && field(attestation, 'taskRevision') === subject.taskRevision &&
    Buffer.byteLength(JSON.stringify(body)) <= 24 * 1024, command)
  signal.throwIfAborted()
  const answer = await post(endpoint(destination, deviceIdentity), command, grant.token, body, signal).catch(() => {
    signal.throwIfAborted()
    throw new Error('Kernel did not confirm activation. Recover the same materialized task.')
  })
  signal.throwIfAborted()
  const receipt = field(answer, 'receipt')
  const receiptId = field(receipt, 'receiptId')
  requireReceipt(field(answer, 'apiVersion') === apiVersion && field(answer, 'requestId') === requestId &&
    field(answer, 'kind') === 'SingleTaskActivationReceipt' && identifier(receiptId) && timestamp(field(receipt, 'recordedAt')) &&
    field(receipt, 'destinationReceiptId') === subject.destinationReceiptId &&
    field(receipt, 'materializedReceiptId') === subject.materializedReceiptId &&
    field(receipt, 'sourceReceiptId') === subject.sourceReceiptId, command)
  return { state: 'activated' as const, receiptId }
}

/** Executes an already approved transfer reservation, leaving the destination pending import. */
export async function reserveKernelCloudTransfer(options: Reservation, signal?: AbortSignal) {
  const { accountId, principalId, grant: { token, expiresAt, intent: grantedIntent } } = options
  const intent = structuredClone(options.intent)
  const source = endpoint(options.source, options.deviceIdentity)
  const destination = endpoint(options.destination, options.deviceIdentity)
  const expires = Date.parse(expiresAt)
  if (!identifier(intent.intentKey) || !validTarget(intent.source) || !validTarget(intent.destination) ||
    !isDeepStrictEqual(intent.source.scope, intent.destination.scope) ||
    isDeepStrictEqual(intent.source, intent.destination) || source.origin === destination.origin ||
    !isDeepStrictEqual(grantedIntent, intent) || !/^0x[a-f0-9]{40}$/.test(accountId) ||
    !identifier(principalId) || !/^pt_[a-f0-9]{32}_[A-Za-z0-9_-]{43}$/.test(token) ||
    !Number.isFinite(expires) || expires > Date.now() + 120_000) {
    throw new Error('The approved Kernel transfer reservation is invalid.')
  }

  async function send(target: ReturnType<typeof endpoint>, command: Command, extra: object = {}) {
    signal?.throwIfAborted()
    if (Date.now() >= expires) throw new Error('The transfer grant expired before ' + command + '.')
    const requestId = randomUUID()
    // Silent: transport errors can include upstream details. The caller needs the phase that must be reconciled.
    const response = await post(target, command, token, { apiVersion, requestId, command, intent, ...extra }, signal)
      .catch(() => { throw new Error('The Kernel did not confirm ' + command + '.') })
    requireReceipt(field(response, 'apiVersion') === apiVersion && field(response, 'requestId') === requestId &&
      field(response, 'kind') === replyKinds[command], command)
    return response
  }

  const fence = 'transfers.source.fence'
  const prove = 'transfers.source.prove'
  const receive = 'transfers.destination.receive'
  const matchesIntent = (receipt: unknown) => field(receipt, 'intentKey') === intent.intentKey &&
    isDeepStrictEqual(field(receipt, 'source'), intent.source) && isDeepStrictEqual(field(receipt, 'destination'), intent.destination)

  const fenced = field(await send(source, fence), 'receipt')
  const sourceReceiptId = field(fenced, 'receiptId')
  const binding = field(fenced, 'authorityBindingDigest')
  requireReceipt(matchesIntent(fenced) && identifier(sourceReceiptId) && field(fenced, 'actorPrincipalId') === principalId &&
    timestamp(field(fenced, 'recordedAt')) && typeof binding === 'string' && /^sha256:[a-f0-9]{64}$/.test(binding) &&
    field(fenced, 'payloadDigest') === kernelPayloadDigest({ intent, actorPrincipalId: principalId }), fence)

  // The destination independently verifies the source's signature against its enrolled public key.
  const proof = field(await send(source, prove), 'proof')
  const signature = field(proof, 'signature')
  requireReceipt(field(proof, 'type') === proofType && field(proof, 'accountId') === accountId &&
    isDeepStrictEqual(field(proof, 'receipt'), fenced) && typeof signature === 'string' &&
    /^[A-Za-z0-9_-]{86}$/.test(signature), prove)

  const received = field(await send(destination, receive, { proof }), 'receipt')
  const receiptId = field(received, 'receiptId')
  const recordedAt = field(received, 'recordedAt')
  requireReceipt(matchesIntent(received) && field(received, 'accountId') === accountId &&
    field(received, 'status') === 'pending-import' && field(received, 'sourceReceiptId') === sourceReceiptId &&
    field(received, 'sourceReceiptDigest') === kernelPayloadDigest(fenced) && identifier(receiptId) && timestamp(recordedAt), receive)
  return { state: 'pending-import' as const, intentKey: intent.intentKey, receiptId, sourceReceiptId, recordedAt }
}
