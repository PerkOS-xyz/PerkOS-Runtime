import { randomBytes } from 'node:crypto'
import type { CloudStagingRequest } from './kernel-cloud-grant'
import { field } from './json'

export type CloudStagingLinkInput = CloudStagingRequest['subject'] & { bindingId: string; intentKey: string; code: string }
type Request = (expectedWallet: string, body: CloudStagingLinkInput, signal: AbortSignal) => Promise<unknown>
const lifetime = 5 * 60_000
const unavailable = () => new Error('The destination staging approval link is unavailable. Try again from Runtime.')

/** A link may be requested again for the same selected task after an interrupted reply. */
export function createCloudStagingBrowser(origin: string, bindingId: string, request: Request, openUrl: (url: string) => void) {
  const parsed = URL.parse(origin)
  if (parsed?.protocol !== 'https:' || parsed.origin !== origin) throw unavailable()
  const page = new URL('/cloud-destination-staging', parsed)
  let pending: { revision: string; code: string; expiry: number } | undefined
  return async (plan: CloudStagingRequest, revision: string, check: () => void, signal: AbortSignal) => {
    check()
    if (pending?.revision !== revision || pending.expiry <= Date.now()) {
      pending = { revision, code: 'stb_' + randomBytes(32).toString('base64url'), expiry: Date.now() + lifetime }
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
    return expiry
  }
}
