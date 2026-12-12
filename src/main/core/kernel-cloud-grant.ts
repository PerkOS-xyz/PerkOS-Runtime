import { request } from 'node:https'
import { isDeepStrictEqual } from 'node:util'
import type { KernelProjectTarget } from '../../shared/kernel-execution'
import { field } from './json'
import { archivedTaskExportCommand, validArchivedTaskSubject, type ArchivedTaskExportGrant, type ArchivedTaskSubject,
  activateTaskCommand, materializeTaskCommand, validActivationSubject, validMaterializationSubject,
  type ActivationSubject, type MaterializationSubject, type reserveKernelCloudTransfer } from './kernel-cloud-reservation'

type Reservation = Parameters<typeof reserveKernelCloudTransfer>[0]
type Grant = Reservation['grant']
export type CloudReservationRequest = Pick<Reservation, 'accountId' | 'principalId' | 'intent'> &
  { sourceOrigin: string; destinationOrigin: string }
export type CloudArchiveExportRequest = CloudReservationRequest & { subject: ArchivedTaskSubject }
export type CloudStagingRequest = CloudReservationRequest & {
  subject: { destinationReceiptId: string; taskId: string; taskRevision: number }
}

type CloudMaterializationRequest = CloudReservationRequest & { subject: MaterializationSubject }

type CloudActivationRequest = CloudReservationRequest & { subject: ActivationSubject }

interface Enrollment extends Omit<CloudReservationRequest, 'intent'> {
  bindingId: string
  source: KernelProjectTarget
  destination: KernelProjectTarget
}

interface IssuerTransport {
  origin: string
  ca: string | Buffer
  cert: string | Buffer
  key: string | Buffer
  enrollment: Enrollment
}

type ResolveApproval = (plan: CloudReservationRequest, signal: AbortSignal) => Promise<string | undefined>
type Issuer = IssuerTransport & (
  | { mode?: 'human-consent'
    /** Obtain the human API session from a trusted host, outside the Runtime device session. */
    resolveHumanConsent: ResolveApproval
    resolveApprovalHandle?: never }
  | { mode: 'approval-handle'
    /** Obtain the short-lived reservation approval for this exact plan from a trusted host. */
    resolveApprovalHandle: ResolveApproval
    resolveHumanConsent?: never }
)

const issuePath = '/v1alpha1/grants'
const reservePath = '/v1alpha1/grants/reserve'
const grantLifetimeMs = 120_000
const maxReplyBytes = 8 * 1024
const unavailable = () => new Error('The private Cloud reservation issuer did not confirm a grant.')
const consentRequired = () => new Error('Cloud reservation requires the separate human approval session.')
const approvalHandleRequired = () => new Error('Cloud reservation requires a valid approval reference.')
const invalidEnrollment = () => new Error('The private Cloud reservation enrollment is invalid.')

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)
}

function httpsOrigin(value: string) {
  const parsed = URL.parse(value)
  return parsed?.protocol === 'https:' && parsed.origin === value
}

function validTarget(target: KernelProjectTarget) {
  const { scope, authority } = target
  return identifier(scope.organizationId) && identifier(scope.projectId) && identifier(authority.authorityId) &&
    Number.isSafeInteger(authority.authorityEpoch) && authority.authorityEpoch > 0
}

// This is a local guard against sending a device or agent token as the human session.
// The private API still verifies the signature, issuer, audience, ownership and current device enrollment.
function humanExpiry(token: string | undefined, accountId: string): number | undefined {
  if (!token || token.length > 8_192 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'))
    const subject = field(claims, 'sub')
    const chain = field(claims, 'wallet_chain')
    const exp = field(claims, 'exp')
    if (typeof subject === 'string' && subject.toLowerCase() === accountId && (chain === undefined || chain === 'evm') &&
      field(claims, 'cnf') === undefined && field(claims, 'agent_id') === undefined &&
      typeof exp === 'number' && Number.isSafeInteger(exp) && exp * 1_000 > Date.now()) return exp * 1_000
  } catch { return }
}

function issue(endpoint: URL, tls: Pick<IssuerTransport, 'ca' | 'key' | 'cert'>, owner: string | undefined, body: object, signal: AbortSignal) {
  return new Promise<unknown>((resolve, reject) => {
    const outgoing = request(endpoint, {
      ...tls, agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.3', method: 'POST',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      headers: { 'content-type': 'application/json', accept: 'application/json',
        ...(owner === undefined ? {} : { authorization: 'Bearer ' + owner }) },
    }, response => {
      void (async () => {
        if (response.statusCode !== 201 || Number(response.headers['content-length']) > maxReplyBytes ||
          !/^application\/json(?:\s*;|\s*$)/i.test(response.headers['content-type'] ?? '')) {
          response.destroy()
          throw unavailable()
        }
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of response as AsyncIterable<Buffer>) {
          size += chunk.length
          if (size > maxReplyBytes) throw unavailable()
          chunks.push(chunk)
        }
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))) as unknown
      })().then(resolve, reject)
    })
    outgoing.once('error', reject)
    outgoing.end(JSON.stringify(body))
  })
}

function enrolledIssuer({ origin, enrollment, ca, cert, key }: IssuerTransport) {
  const { bindingId, accountId, principalId, sourceOrigin, destinationOrigin, source, destination } = structuredClone(enrollment)
  if (!httpsOrigin(origin) || !httpsOrigin(sourceOrigin) || !httpsOrigin(destinationOrigin) || sourceOrigin === destinationOrigin ||
    !ca.length || !cert.length || !key.length || !identifier(bindingId) || !identifier(principalId) ||
    !/^0x[a-f0-9]{40}$/.test(accountId) || !validTarget(source) || !validTarget(destination) ||
    !isDeepStrictEqual(source.scope, destination.scope) || isDeepStrictEqual(source, destination)) throw invalidEnrollment()
  const copy = (value: string | Buffer) => typeof value === 'string' ? value : Buffer.from(value)
  const tls = { ca: copy(ca), cert: copy(cert), key: copy(key) }
  function verify(plan: CloudReservationRequest) {
    if (!identifier(plan.intent.intentKey) || plan.accountId !== accountId || plan.principalId !== principalId ||
      plan.sourceOrigin !== sourceOrigin || plan.destinationOrigin !== destinationOrigin ||
      !isDeepStrictEqual(plan.intent.source, source) || !isDeepStrictEqual(plan.intent.destination, destination)) throw invalidEnrollment()
  }
  return { bindingId, accountId, origin, tls, verify }
}

function confirmedGrant(value: unknown, expected: Record<string, unknown>, credentialExpiry = Infinity) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unavailable()
  const { grantId, token, expiresAt, ...echo } = value as Record<string, unknown>
  const expiry = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN
  const tokenId = typeof token === 'string' ? /^pt_([a-f0-9]{32})_[A-Za-z0-9_-]{43}$/.exec(token)?.[1] : undefined
  const now = Date.now()
  if (typeof token !== 'string' || tokenId === undefined || tokenId !== grantId || !isDeepStrictEqual(echo, expected) ||
    typeof expiresAt !== 'string' || !Number.isFinite(expiry) || new Date(expiry).toISOString() !== expiresAt ||
    expiry <= now || expiry > Math.min(now + grantLifetimeMs, credentialExpiry)) throw unavailable()
  return { token, expiresAt }
}

/** Private issuer client for an explicitly enrolled host. */
export function createCloudReservationGrantClient(issuer: Issuer) {
  const { bindingId, accountId, origin, tls, verify } = enrolledIssuer(issuer)
  const { mode, resolveHumanConsent, resolveApprovalHandle } = issuer
  const usesHandle = mode === 'approval-handle'
  const resolveApproval = usesHandle ? resolveApprovalHandle : resolveHumanConsent
  if (typeof resolveApproval !== 'function' || (usesHandle
    ? resolveHumanConsent !== undefined
    : (mode !== undefined && mode !== 'human-consent') || resolveApprovalHandle !== undefined)) throw invalidEnrollment()
  const approvalRequired = usesHandle ? approvalHandleRequired : consentRequired
  const endpoint = new URL(usesHandle ? reservePath : issuePath, origin)

  return async (plan: CloudReservationRequest, signal: AbortSignal): Promise<Grant> => {
    signal.throwIfAborted()
    const approved = structuredClone(plan)
    const { intent } = approved
    verify(approved)
    let credential: string | undefined
    try {
      credential = await resolveApproval(structuredClone(approved), signal)
    } catch {
      // A provider may include a private session or reference in its error. Report only what the selected mode needs.
      signal.throwIfAborted()
      throw approvalRequired()
    }
    signal.throwIfAborted()
    if (typeof credential !== 'string') throw approvalRequired()
    const owner = usesHandle ? undefined : credential
    const credentialExpiry = usesHandle
      ? (/^pcra_[A-Za-z0-9_-]{43}$/.test(credential) ? Infinity : undefined)
      : humanExpiry(owner, accountId)
    if (credentialExpiry === undefined) throw approvalRequired()
    const body = usesHandle ? { bindingId, intent, handle: credential } : { bindingId, intent }
    // Silent: transport or response errors can contain credentials or private issuer details; expose only the stable failure.
    const value = await issue(endpoint, tls, owner, body, signal).catch(() => {
      signal.throwIfAborted()
      throw unavailable()
    })
    signal.throwIfAborted()

    return { ...confirmedGrant(value, { intent }, credentialExpiry), intent }
  }
}

/** The broker consults the existing signed export approval. Only the enrolled device authenticates this request. */
export function createCloudArchiveExportGrantClient(issuer: IssuerTransport) {
  const { bindingId, origin, tls, verify } = enrolledIssuer(issuer)
  const endpoint = new URL('/v1alpha1/grants/export-task-content', origin)
  return async (plan: CloudArchiveExportRequest, signal: AbortSignal): Promise<ArchivedTaskExportGrant> => {
    signal.throwIfAborted()
    const approved = structuredClone(plan)
    verify(approved)
    const { intent, subject } = approved
    if (!validArchivedTaskSubject(subject)) throw new Error('The archived task selection is invalid.')
    const command = archivedTaskExportCommand
    try {
      const reply = await issue(endpoint, tls, undefined, { bindingId, intent, command, subject }, signal)
      signal.throwIfAborted()
      return { ...confirmedGrant(reply, { intent, command, subject }), intent, command, subject }
    } catch {
      signal.throwIfAborted()
      throw new Error('The private issuer did not confirm approval to export this archived task.')
    }
  }
}

/** The broker verifies independent consent against the current enrollment and pending receipt. */
export function createCloudStagingGrantClient(issuer: IssuerTransport) {
  const { bindingId, origin, tls, verify } = enrolledIssuer(issuer)
  const endpoint = new URL('/v1alpha1/grants/stage-task-content', origin)
  return async (plan: CloudStagingRequest, signal: AbortSignal) => {
    const approved = structuredClone(plan)
    verify(approved)
    const { intent, subject } = approved
    if (Object.keys(subject).length !== 3 || !identifier(subject.destinationReceiptId) || !identifier(subject.taskId) ||
      !Number.isSafeInteger(subject.taskRevision) || subject.taskRevision <= 0) throw new Error('The staging selection is invalid.')
    const command = 'transfers.destination.stageTaskContent'
    try {
      signal.throwIfAborted()
      const reply = await issue(endpoint, tls, undefined, { bindingId, intent, command, subject }, signal)
      signal.throwIfAborted()
      return confirmedGrant(reply, { intent, command, subject })
    } catch {
      signal.throwIfAborted()
      throw new Error('PerkOS could not confirm staging approval. Complete the browser approval and check again.')
    }
  }
}

/** Materialization requires its own exact approval at the private issuer. */
export function createCloudMaterializationGrantClient(issuer: IssuerTransport) {
  const { bindingId, origin, tls, verify } = enrolledIssuer(issuer)
  const endpoint = new URL('/v1alpha1/grants/materialize-task', origin)
  return async (plan: CloudMaterializationRequest, signal: AbortSignal) => {
    const approved = structuredClone(plan)
    verify(approved)
    const { intent, subject } = approved
    if (!validMaterializationSubject(subject)) throw new Error('The materialization selection is invalid.')
    const command = materializeTaskCommand
    try {
      signal.throwIfAborted()
      const reply = await issue(endpoint, tls, undefined, { bindingId, intent, command, subject }, signal)
      signal.throwIfAborted()
      return confirmedGrant(reply, { intent, command, subject })
    } catch {
      signal.throwIfAborted()
      throw new Error('PerkOS could not confirm separate approval to materialize this staged task.')
    }
  }
}

/** Activation requires its own exact approval at the private issuer. */
export function createCloudActivationGrantClient(issuer: IssuerTransport) {
  const { bindingId, origin, tls, verify } = enrolledIssuer(issuer)
  const endpoint = new URL('/v1alpha1/grants/activate-task', origin)
  return async (plan: CloudActivationRequest, signal: AbortSignal) => {
    const approved = structuredClone(plan)
    verify(approved)
    const { intent, subject } = approved
    if (!validActivationSubject(subject)) throw new Error('The activation selection is invalid.')
    const command = activateTaskCommand
    try {
      signal.throwIfAborted()
      const reply = await issue(endpoint, tls, undefined, { bindingId, intent, command, subject }, signal)
      signal.throwIfAborted()
      return confirmedGrant(reply, { intent, command, subject })
    } catch {
      signal.throwIfAborted()
      throw new Error('PerkOS could not confirm separate approval to activate this materialized task.')
    }
  }
}
