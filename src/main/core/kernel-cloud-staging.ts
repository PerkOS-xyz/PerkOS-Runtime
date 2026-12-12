import { randomBytes } from 'node:crypto'
import type { CloudStagingRequest } from './kernel-cloud-grant'
import type { ActivationSubject, MaterializationSubject } from './kernel-cloud-reservation'
import { field } from './json'

type LinkInput<Subject> = Subject & { bindingId: string; intentKey: string; code: string }
export type CloudStagingLinkInput = LinkInput<CloudStagingRequest['subject']>
export type CloudMaterializationLinkInput = LinkInput<MaterializationSubject>
export type CloudActivationLinkInput = LinkInput<ActivationSubject>
type Request<Subject> = (expectedWallet: string, body: LinkInput<Subject>, signal: AbortSignal) => Promise<unknown>
type OpenUrl = (url: string) => void
const lifetime = 5 * 60_000

/** A link may be requested again for the same selected task after an interrupted reply. */
export function createCloudStagingBrowser(origin: string, bindingId: string, request: Request<CloudStagingRequest['subject']>, openUrl: OpenUrl) {
  return createDestinationApprovalBrowser('staging', 'stb_', origin, bindingId, request, openUrl)
}

export function createCloudMaterializationBrowser(origin: string, bindingId: string, request: Request<MaterializationSubject>, openUrl: OpenUrl) {
  return createDestinationApprovalBrowser('materialization', 'mtb_', origin, bindingId, request, openUrl)
}

export function createCloudActivationBrowser(origin: string, bindingId: string, request: Request<ActivationSubject>, openUrl: OpenUrl) {
  return createDestinationApprovalBrowser('activation', 'acb_', origin, bindingId, request, openUrl)
}

function createDestinationApprovalBrowser<Subject extends CloudStagingRequest['subject']>(purpose: 'staging' | 'materialization' | 'activation',
  prefix: string, origin: string, bindingId: string, request: Request<Subject>, openUrl: OpenUrl) {
  const unavailable = () => new Error(`The destination ${purpose} approval link is unavailable. Try again from Runtime.`)
  const parsed = URL.parse(origin)
  if (parsed?.protocol !== 'https:' || parsed.origin !== origin) throw unavailable()
  const page = new URL('/cloud-destination-' + purpose, parsed)
  let pending: { revision: string; code: string; expiry: number; signal: AbortSignal } | undefined
  return async (plan: Pick<CloudStagingRequest, 'intent' | 'accountId'> & { subject: Subject }, revision: string, check: () => void, signal: AbortSignal) => {
    check()
    if (pending?.revision !== revision || pending.expiry <= Date.now() ||
        (purpose !== 'staging' && pending.signal !== signal)) {
      pending = { revision, code: prefix + randomBytes(32).toString('base64url'), expiry: Date.now() + lifetime, signal }
    }
    const turn = pending
    const { code } = turn
    const body = { bindingId, intentKey: plan.intent.intentKey, ...plan.subject, code }
    const reply = await request(plan.accountId, body, signal)
    check()
    const expiresAt = field(reply, 'expiresAt')
    const expiry = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN
    const expected = new URL(page)
    expected.hash = code
    if (pending !== turn || !reply || typeof reply !== 'object' || Object.keys(reply).length !== 2 ||
      field(reply, 'approvalUrl') !== expected.href || !Number.isFinite(expiry) || new Date(expiry).toISOString() !== expiresAt ||
      expiry <= Date.now() || expiry > Date.now() + lifetime) throw unavailable()
    turn.expiry = expiry
    openUrl(expected.href)
    if (purpose !== 'staging') pending = undefined
    return expiry
  }
}
