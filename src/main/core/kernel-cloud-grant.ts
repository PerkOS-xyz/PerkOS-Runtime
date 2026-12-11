import { request } from 'node:https'
import { isDeepStrictEqual } from 'node:util'
import type { KernelProjectTarget } from '../../shared/kernel-execution'
import { field } from './json'
import type { reserveKernelCloudTransfer } from './kernel-cloud-reservation'

type Reservation = Parameters<typeof reserveKernelCloudTransfer>[0]
type Grant = Reservation['grant']
export type CloudReservationRequest = Pick<Reservation, 'accountId' | 'principalId' | 'intent'> &
  { sourceOrigin: string; destinationOrigin: string }

interface Enrollment extends Omit<CloudReservationRequest, 'intent'> {
  bindingId: string
  source: KernelProjectTarget
  destination: KernelProjectTarget
}

interface Issuer {
  origin: string
  ca: string | Buffer
  cert: string | Buffer
  key: string | Buffer
  enrollment: Enrollment
  /** Obtain the human API session for this approved plan from a trusted host, outside the Runtime device session. */
  resolveHumanConsent(plan: CloudReservationRequest, signal: AbortSignal): Promise<string | undefined>
}

const issuePath = '/v1alpha1/grants'
const grantLifetimeMs = 120_000
const maxReplyBytes = 8 * 1024
const unavailable = () => new Error('The private Cloud reservation issuer did not confirm a grant.')
const consentRequired = () => new Error('Cloud reservation requires the separate human approval session.')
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

function issue(endpoint: URL, tls: Pick<Issuer, 'ca' | 'key' | 'cert'>, owner: string, body: object, signal: AbortSignal) {
  return new Promise<unknown>((resolve, reject) => {
    const outgoing = request(endpoint, {
      ...tls, agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.3', method: 'POST',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      headers: { authorization: 'Bearer ' + owner, 'content-type': 'application/json', accept: 'application/json' },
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

/** Private issuer client for an explicitly enrolled host. The issuer establishes live device identity through
 * its authenticated host integration; the transport certificate only establishes the peer.
 * Keys and human consent stay in the calling process. This function does not start login or read Account tokens. */
export function createCloudReservationGrantClient({ origin, enrollment, ca, cert, key, resolveHumanConsent }: Issuer) {
  const { bindingId, accountId, principalId, sourceOrigin, destinationOrigin, source, destination } = structuredClone(enrollment)
  if (!httpsOrigin(origin) || !httpsOrigin(sourceOrigin) || !httpsOrigin(destinationOrigin) || sourceOrigin === destinationOrigin ||
    !ca.length || !cert.length || !key.length || !identifier(bindingId) || !identifier(principalId) ||
    !/^0x[a-f0-9]{40}$/.test(accountId) || !validTarget(source) || !validTarget(destination) ||
    !isDeepStrictEqual(source.scope, destination.scope) || isDeepStrictEqual(source, destination)) throw invalidEnrollment()
  const endpoint = new URL(issuePath, origin)
  const copy = (value: string | Buffer) => typeof value === 'string' ? value : Buffer.from(value)
  const tls = { ca: copy(ca), cert: copy(cert), key: copy(key) }

  return async (plan: CloudReservationRequest, signal: AbortSignal): Promise<Grant> => {
    signal.throwIfAborted()
    const approved = structuredClone(plan)
    const { intent } = approved
    if (!identifier(intent.intentKey) || approved.accountId !== accountId || approved.principalId !== principalId ||
      approved.sourceOrigin !== sourceOrigin || approved.destinationOrigin !== destinationOrigin ||
      !isDeepStrictEqual(intent.source, source) || !isDeepStrictEqual(intent.destination, destination)) throw invalidEnrollment()
    // Silent: the consent provider can include human session details in its error; report that approval is required.
    const owner = await resolveHumanConsent(structuredClone(approved), signal).catch(() => {
      signal.throwIfAborted()
      throw consentRequired()
    })
    signal.throwIfAborted()
    const ownerExpiry = humanExpiry(owner, accountId)
    if (!owner || ownerExpiry === undefined) throw consentRequired()
    // Silent: transport or response errors can contain credentials or private issuer details; expose only the stable failure.
    const value = await issue(endpoint, tls, owner, { bindingId, intent }, signal).catch(() => {
      signal.throwIfAborted()
      throw unavailable()
    })
    signal.throwIfAborted()

    const grantId = field(value, 'grantId')
    const token = field(value, 'token')
    const expiresAt = field(value, 'expiresAt')
    const expiry = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN
    const tokenId = typeof token === 'string' ? /^pt_([a-f0-9]{32})_[A-Za-z0-9_-]{43}$/.exec(token)?.[1] : undefined
    const now = Date.now()
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'expiresAt,grantId,intent,token' ||
      typeof token !== 'string' || tokenId === undefined || tokenId !== grantId || !isDeepStrictEqual(field(value, 'intent'), intent) ||
      typeof expiresAt !== 'string' || !Number.isFinite(expiry) || new Date(expiry).toISOString() !== expiresAt ||
      expiry <= now || expiry > Math.min(now + grantLifetimeMs, ownerExpiry)) throw unavailable()
    return { token, expiresAt, intent }
  }
}
