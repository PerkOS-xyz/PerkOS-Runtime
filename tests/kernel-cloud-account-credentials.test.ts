import { describe, expect, it, vi } from 'vitest'
import type { Account, CloudExecutionGrantAction } from '../src/main/core/account'
import { cloudExecutionTargetDigest, CloudBoardAccountCredentials } from '../src/main/core/kernel-cloud-account-credentials'
import type { CloudBoardEnrollment } from '../src/main/core/kernel-cloud-profile'
import type { Secrets } from '../src/main/core/secrets'

const wallet = '0x' + 'a'.repeat(40)
const startRequestId = 's'.repeat(43)
const run = { runId: 'kernel-run', attemptId: 'kernel-attempt' }
const active = new AbortController().signal

function setup() {
  const profile: CloudBoardEnrollment = {
    runtimeProjectId: 'local-project', runtimeOrgId: 'local-org', localTaskId: 'local-task', planningRevision: 'p'.repeat(64),
    kernelTaskId: 'kernel-task', kernelTaskRevision: 1, accountId: wallet, principalId: 'principal', configurationRef: 'config',
    origin: 'https://fixture.invalid', certificate: 'unused', fingerprint: 'fixture-fingerprint', intent: 'b'.repeat(64),
    scope: { organizationId: 'kernel-org', projectId: 'kernel-project' }, authority: { authorityId: 'kernel', authorityEpoch: 1 },
    approval: { bindingId: 'binding', approvalId: 'approval' },
  }
  const follow = (action: CloudExecutionGrantAction) => ({
    startRequestId, targetDigest: cloudExecutionTargetDigest(profile), token: (action === 'start' ? 'pks_start_' : 'pks_follow_') + 'a'.repeat(43), expiresAt: Date.now() + 60_000,
  })
  const account = {
    get: vi.fn<Account['get']>(() => ({ chain: 'evm', wallet, signedInAt: 1 })),
    device: vi.fn(() => ({ deviceId: 'desktop-device' })),
    cloudExecutionGrant: vi.fn(async (action: CloudExecutionGrantAction) => follow(action)),
  }
  const stored = new Map<string, string>()
  const secrets = {
    storesKeyOnSameDisk: vi.fn(() => false),
    get: vi.fn(async (ref: string) => stored.get(ref)),
    set: vi.fn(async (ref: string, value: string) => { stored.set(ref, value) }),
    delete: vi.fn((ref: string) => { stored.delete(ref) }),
  }
  const load = vi.fn(async () => profile)
  const credentials = new CloudBoardAccountCredentials(account, secrets as unknown as Secrets, load)
  return { credentials, profile, account, follow, load, secrets, stored }
}

describe('account credentials for Cloud task cards', () => {
  it('does not ask for Follow without the durable Start ID or store a grant that names a different admission', async () => {
    const { credentials, profile, account, follow, secrets } = setup()
    await expect(credentials.ensure(profile, undefined, run, active)).resolves.toBeUndefined()
    expect(account.cloudExecutionGrant).not.toHaveBeenCalled()
    account.cloudExecutionGrant.mockResolvedValueOnce({ ...follow('follow'), startRequestId: 'u'.repeat(43) })
    await expect(credentials.ensure(profile, startRequestId, run, active)).resolves.toBeUndefined()
    expect(secrets.set).not.toHaveBeenCalled()
    await expect(credentials.ensure(profile, startRequestId, run, active)).resolves.toMatchObject({ startRequestId })
    await expect(credentials.read(profile, startRequestId, { ...run, attemptId: 'different-attempt' })).resolves.toBeUndefined()
  })

  it('removes a grant if the account changes while the keychain is writing it', async () => {
    const { credentials, profile, account, secrets, stored } = setup()
    const write = secrets.set.getMockImplementation()!
    secrets.set.mockImplementationOnce(async (ref, value) => {
      account.get.mockReturnValue(undefined)
      await write(ref, value)
    })
    await expect(credentials.ensure(profile, undefined, undefined, active)).resolves.toBeUndefined()
    expect(secrets.delete).toHaveBeenCalledExactlyOnceWith('kernel-cloud-board/' + profile.intent + '/account/start')
    expect(stored.size).toBe(0)
  })

  it('leaves an unsupported keychain and a changed approval without a usable or newly issued credential', async () => {
    const { credentials, profile, account, load, secrets } = setup()
    secrets.storesKeyOnSameDisk.mockReturnValueOnce(true)
    expect(await credentials.available(profile)).toBe(false)
    load.mockResolvedValue({ ...profile, approval: { ...profile.approval!, approvalId: 'different-approval' }, intent: 'c'.repeat(64) })
    await expect(credentials.ensure(profile, undefined, undefined, active)).resolves.toBeUndefined()
    expect(account.cloudExecutionGrant).not.toHaveBeenCalled()
  })
})
