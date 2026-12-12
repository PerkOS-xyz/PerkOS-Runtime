import { createHash } from 'node:crypto'
import type { Account, CloudExecutionGrant } from './account'
import { field } from './json'
import { scopedCloudToken, startRequestIdPattern, type CloudBoardEnrollment, type CloudBoardEnrollmentLoader, type CloudBoardRunRef } from './kernel-cloud-profile'
import type { Secrets } from './secrets'

type Enrollment = Omit<CloudBoardEnrollment, 'token'>
type Grant = Readonly<CloudExecutionGrant>

export function cloudExecutionTargetDigest(profile: Enrollment): string {
  return 'sha256:' + createHash('sha256').update(JSON.stringify([
    'kernel-execution-target-v1', profile.origin, profile.fingerprint, profile.scope.organizationId, profile.scope.projectId,
    profile.authority.authorityId, profile.authority.authorityEpoch, profile.kernelTaskId, profile.kernelTaskRevision,
    profile.principalId, profile.configurationRef,
  ])).digest('hex')
}

function parseGrant(value: unknown, profile: Enrollment, kind: 'start' | 'follow', expected?: string): Grant | undefined {
  const startRequestId = field(value, 'startRequestId')
  const token = field(value, 'token')
  const expiresAt = field(value, 'expiresAt')
  const targetDigest = cloudExecutionTargetDigest(profile)
  if (typeof startRequestId !== 'string' || !startRequestIdPattern.test(startRequestId)
    || (expected !== undefined && startRequestId !== expected) || field(value, 'targetDigest') !== targetDigest
    || typeof token !== 'string' || !scopedCloudToken[kind].test(token)
    || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return
  return { startRequestId, token, expiresAt, targetDigest }
}

function secretRef(profile: Enrollment, run?: CloudBoardRunRef): string {
  const base = 'kernel-cloud-board/' + profile.intent + '/account'
  return run ? base + '/runs/' + run.runId + '/attempts/' + run.attemptId + '/follow' : base + '/start'
}

/** Account grants are tied to the exact local enrollment and kept in the system keychain. */
export class CloudBoardAccountCredentials {
  private readonly pending = new Map<string, Promise<Grant | undefined>>()

  constructor(
    private readonly account: Pick<Account, 'get' | 'device' | 'cloudExecutionGrant'>,
    private readonly secrets: Secrets,
    private readonly enrollment: CloudBoardEnrollmentLoader,
  ) {}

  sessionKey(profile: Enrollment): string | undefined {
    const account = this.account.get()
    const device = this.account.device()
    if (account?.chain !== 'evm' || account.wallet.toLowerCase() !== profile.accountId || !device) return
    return createHash('sha256').update(JSON.stringify([profile.accountId, account.signedInAt, device.deviceId])).digest('hex')
  }

  private async authorized(profile: Enrollment, session: string): Promise<boolean> {
    if (!profile.approval || this.secrets.storesKeyOnSameDisk() || this.sessionKey(profile) !== session) return false
    const current = await this.enrollment()
    return current?.intent === profile.intent && this.sessionKey(profile) === session
  }

  async available(profile: Enrollment): Promise<boolean> {
    const session = this.sessionKey(profile)
    try { return session !== undefined && await this.authorized(profile, session) }
    catch { /* An unreadable enrollment or missing keychain leaves the binding unavailable. */ return false }
  }

  async read(profile: Enrollment, expected?: string, run?: CloudBoardRunRef): Promise<Grant | undefined> {
    try {
      const session = this.sessionKey(profile)
      if (!session || (run && !expected) || !await this.authorized(profile, session)) return
      const saved = await this.secrets.get(secretRef(profile, run))
      if (!saved || !await this.authorized(profile, session)) return
      const value: unknown = JSON.parse(saved)
      if (field(value, 'session') === session) return parseGrant(value, profile, run ? 'follow' : 'start', expected)
    } catch { /* An unreadable keychain record is treated as missing. */ }
  }

  async ensure(profile: Enrollment, expected: string | undefined, run: CloudBoardRunRef | undefined,
    signal: AbortSignal, replace?: string): Promise<Grant | undefined> {
    const approval = profile.approval
    const session = this.sessionKey(profile)
    if (!approval || !session || (run && !expected) || signal.aborted) return
    const ref = secretRef(profile, run)
    const live = this.pending.get(ref)
    if (live) {
      const granted = await live
      if (signal.aborted || !granted) return
      return granted.token === replace ? await this.ensure(profile, expected, run, signal, replace) : await this.read(profile, expected, run)
    }
    const pending = (async () => {
      try {
        const cached = await this.read(profile, expected, run)
        if (signal.aborted) return
        if (cached && cached.token !== replace) return cached
        if (!await this.authorized(profile, session)) return
        const action = run ? 'follow' : 'start'
        const selection = { ...approval, targetDigest: cloudExecutionTargetDigest(profile) }
        const grant = parseGrant(await this.account.cloudExecutionGrant(action, profile.accountId, selection, signal),
          profile, action, expected)
        if (!grant || grant.token === replace || signal.aborted || !await this.authorized(profile, session)) return
        await this.secrets.set(ref, JSON.stringify({ ...grant, session }))
        let confirmed: Grant | undefined
        try {
          if (!signal.aborted && await this.authorized(profile, session)) confirmed = parseGrant(grant, profile, action, expected)
          return confirmed
        } finally {
          if (!confirmed) this.secrets.delete(ref)
        }
      } catch { /* An unavailable enrolment, session or keychain leaves the credential unavailable. */ }
    })().finally(() => { this.pending.delete(ref) })
    this.pending.set(ref, pending)
    return await pending
  }
}
