import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TLSSocket } from 'node:tls'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { LINK_ACTIONS, type AccountView, type LinkPermission } from '../src/shared/contract'
import type { KernelCloudTransferPreview } from '../src/shared/kernel-execution'
import { readyToRoute } from '../src/shared/routing'
import { businessScope } from '../src/shared/knowledge-privacy'
import { createApi } from '../src/main/api'
import { linkCall, linkEvent } from '../src/main/link-permission'
import type { Account, CloudExecutionGrantAction } from '../src/main/core/account'
import { Bots } from '../src/main/core/bots'
import * as CloudReservation from '../src/main/core/kernel-cloud-reservation'
import { createCloudActivationBrowser, createCloudMaterializationBrowser, createCloudStagingBrowser } from '../src/main/core/kernel-cloud-staging'
import { cloudExecutionTargetDigest, CloudBoardAccountCredentials } from '../src/main/core/kernel-cloud-account-credentials'
import { readCloudBoardEnrollment, type CloudBoardEnrollmentLoader } from '../src/main/core/kernel-cloud-profile'
import type { Secrets } from '../src/main/core/secrets'
import { Work } from '../src/main/core/work'
import { KernelExecution } from '../src/main/core/kernel-execution'
import { Knowledge } from '../src/main/core/knowledge'
import { KNOWLEDGE_PRIVACY_FILE, saveKnowledgePrivacy } from '../src/main/core/knowledge-privacy'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { readJson, writeJson } from '../src/main/core/store'
import { sharedData } from './shared-data'

const kernelModule = process.env.PERKOS_TEST_KERNEL_MODULE
const actor = { principalId: 'desktop_reviewer', sessionRef: 'desktop_session' }
const token = 'synthetic-' + randomBytes(24).toString('hex')
const target = { scope: { organizationId: 'local_org', projectId: 'local_project' },
  authority: { authorityId: 'local_kernel', authorityEpoch: 1 } }

async function boot(dataDir: string): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  return ctx
}

function disposableCertificate(dir: string, name = 'Test Kernel') {
  const config = join(dir, 'tls.conf')
  const certificateFile = join(dir, 'tls.crt')
  const keyFile = join(dir, 'tls.key')
  writeFileSync(config, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=' + name + '\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:true\n')
  execFileSync('openssl', ['req', '-new', '-x509', '-nodes', '-days', '1', '-newkey', 'rsa:2048',
    '-keyout', keyFile, '-out', certificateFile, '-config', config], { stdio: 'ignore' })
  return { certificate: readFileSync(certificateFile, 'utf8'), keyFile }
}

it('does not offer admission without a local operator binding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-kernel-disabled-'))
  const ctx = await boot(dir)
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Local board' })
    await ctx.plugin(KernelExecution, { dataDir: dir })
    expect(ctx.kernelExecution.view(project.id)).toEqual({ available: false, runs: [], admissions: [] })
    expect(() => ctx.kernelExecution.start(project.id, 'task_id', 1)).toThrow('local Kernel binding')
  } finally {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('records an explicit local Cloud intent and revalidates its scope and authority on retry after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-cloud-preview-'))
  let ctx = await boot(dir)
  const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
  const confirm = vi.fn(async (_preview: KernelCloudTransferPreview) => true)
  let desktop = createApi(ctx, { ...host, local: true, confirmCloudTransferPreview: confirm })
  const signedIn: AccountView = { chain: 'evm', wallet: '0xA123', signedInAt: 1 }
  let account: AccountView | undefined = signedIn
  async function configureAccountAndPrivacy() {
    ctx.provide('account')
    ctx.set('account', { get: () => account } as unknown as Account)
    await ctx.plugin(Knowledge, { dir: join(dir, 'knowledge') })
  }
  try {
    const { certificate } = disposableCertificate(dir)
    await configureAccountAndPrivacy()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Local project name', goal: 'Project goal remains local' })
    const other = ctx.projects.create({ orgId: project.orgId, name: 'Other project' })
    const saved = {
      ...target, runtimeProjectId: project.id, runtimeOrgId: project.orgId, principalId: actor.principalId,
      configurationRef: 'config-local', origin: 'https://127.0.0.1:1', token, certificate,
      cloudTransferPreview: {
        account: { chain: signedIn.chain, wallet: signedIn.wallet },
        scope: { organizationId: 'cloud_org', projectId: 'destination' },
        authority: { authorityId: 'cloud_authority', authorityEpoch: 3 },
        ignored: ['synthetic-note', '/ignored/private/path'],
      },
    }
    const bindingFile = join(dir, 'kernel-execution.json')
    writeJson(bindingFile, saved)
    await ctx.plugin(KernelExecution, { dataDir: dir })
    expect(ctx.kernelExecution.view(project.id)).toMatchObject({ available: true, cloudTransferPreview: true })

    const preview = (): KernelCloudTransferPreview =>
      desktop.handlers['kernelExecution.previewCloudTransfer']!(project.id) as KernelCloudTransferPreview
    const approve = (revision: string) => desktop.handlers['kernelExecution.confirmCloudTransferPreview']!(project.id, revision)
    const first = preview()
    expect(first).toEqual({
      account: { chain: 'evm', wallet: '0xa123' },
      projectName: project.name,
      metadata: {
        intent: 'transfer-project', source: { organizationId: project.orgId, projectId: project.id },
        scope: saved.cloudTransferPreview.scope, authority: saved.cloudTransferPreview.authority,
      },
      key: expect.stringMatching(/^[a-f0-9]{64}$/),
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    const { scope, authority } = saved.cloudTransferPreview
    const receiptDir = join(dir, 'kernel-cloud-transfer-intents')
    const agent = createApi(ctx, { ...host, local: false, scope: 'coordinate', mcp: true, confirmCloudTransferPreview: confirm })
    try {
      expect(() => agent.handlers['kernelExecution.previewCloudTransfer']!(project.id)).toThrow()
      expect(() => agent.handlers['kernelExecution.confirmCloudTransferPreview']!(project.id, first.revision)).toThrow()
    } finally { agent.dispose() }
    expect(() => ctx.kernelExecution.previewCloudTransfer(other.id)).toThrow('local Kernel binding')
    expect(confirm).not.toHaveBeenCalled()

    writeJson(bindingFile, { ...saved, token: 'rotated-token' })
    expect(preview()).toEqual(first)
    confirm.mockResolvedValueOnce(false)
    expect(await approve(first.revision)).toBeNull()
    expect(confirm).toHaveBeenLastCalledWith(first)
    expect(existsSync(receiptDir)).toBe(false)

    account = { ...signedIn, wallet: '0xOTHER' }
    expect(() => preview()).toThrow('Sign in')
    await expect(approve(first.revision)).rejects.toThrow('Sign in')
    account = { ...signedIn, chain: 'solana' }
    expect(() => preview()).toThrow('Sign in')
    account = undefined
    expect(() => preview()).toThrow('Sign in')
    account = { ...signedIn, signedInAt: 2 }
    expect(preview()).toMatchObject({ key: first.key })
    await expect(approve(first.revision)).rejects.toThrow('preview changed')
    account = signedIn

    confirm.mockImplementationOnce(async () => {
      writeJson(bindingFile, { ...saved, cloudTransferPreview: { ...saved.cloudTransferPreview, scope: { ...scope, projectId: 'new_destination' } } })
      return true
    })
    await expect(approve(first.revision)).rejects.toThrow('preview changed')
    expect(preview().key).not.toBe(first.key)
    writeJson(bindingFile, { ...saved, cloudTransferPreview: { ...saved.cloudTransferPreview, authority: { ...authority, authorityEpoch: 4 } } })
    expect(preview().key).not.toBe(first.key)
    writeJson(bindingFile, saved)

    const business = { kind: 'scope', id: businessScope(project.orgId) } as const
    confirm.mockImplementationOnce(async () => {
      saveKnowledgePrivacy(dir, business, 'private')
      return true
    })
    await expect(approve(first.revision)).rejects.toThrow('Open project scope')
    expect(() => preview()).toThrow('Open project scope')
    saveKnowledgePrivacy(dir, business, 'trusted')
    expect(() => preview()).toThrow('Open project scope')
    saveKnowledgePrivacy(dir, business, 'open')
    expect(existsSync(receiptDir)).toBe(false)

    confirm.mockClear()
    let accept!: (value: boolean) => void
    confirm.mockImplementationOnce(() => new Promise(resolve => { accept = resolve }))
    const pending = approve(first.revision)
    const duplicate = approve(first.revision)
    expect(existsSync(receiptDir)).toBe(false)
    accept(true)
    const receipt = await pending
    expect(receipt).toEqual({ intentKey: first.key, state: 'recorded-locally', recordedAt: expect.any(String) })
    expect(await duplicate).toEqual(receipt)
    expect(confirm).toHaveBeenCalledExactlyOnceWith(first)
    const receiptFile = join(receiptDir, first.key + '.json')
    expect(readdirSync(receiptDir)).toEqual([first.key + '.json'])
    expect(JSON.parse(readFileSync(receiptFile, 'utf8'))).toEqual(receipt)
    expect(statSync(receiptFile).mode & 0o777).toBe(0o600)
    expect(existsSync(join(dir, 'kernel-executions'))).toBe(false)

    desktop.dispose()
    await ctx.fiber.dispose()
    ctx = await boot(dir)
    await configureAccountAndPrivacy()
    await ctx.plugin(KernelExecution, { dataDir: dir })
    desktop = createApi(ctx, { ...host, local: true, confirmCloudTransferPreview: confirm })
    confirm.mockClear()
    expect(preview()).toEqual({ ...first, receipt })
    expect(await approve(first.revision)).toEqual(receipt)
    await expect(desktop.handlers['kernelExecution.confirmCloudTransferPreview']!(other.id, first.revision))
      .rejects.toThrow('local Kernel binding')
    account = { ...signedIn, signedInAt: 2 }
    await expect(approve(first.revision)).rejects.toThrow('preview changed')
    expect(await approve(preview().revision)).toEqual(receipt)
    account = signedIn
    expect(confirm).not.toHaveBeenCalled()

    writeJson(bindingFile, { ...saved, authority: { ...saved.authority, authorityEpoch: 2 } })
    expect(preview().receipt).toBeUndefined()
    await expect(approve(first.revision)).rejects.toThrow('preview changed')
    writeJson(bindingFile, { ...saved, cloudTransferPreview: { ...saved.cloudTransferPreview, authority: { ...authority, authorityEpoch: 4 } } })
    expect(preview().receipt).toBeUndefined()
    await expect(approve(first.revision)).rejects.toThrow('preview changed')
    writeJson(bindingFile, { ...saved, cloudTransferPreview: { ...saved.cloudTransferPreview, scope: { ...scope, projectId: 'new_destination' } } })
    expect(preview().receipt).toBeUndefined()
    await expect(approve(first.revision)).rejects.toThrow('preview changed')
    writeJson(bindingFile, saved)
    account = { ...signedIn, wallet: '0xOTHER' }
    await expect(approve(first.revision)).rejects.toThrow('Sign in')
    account = signedIn
    saveKnowledgePrivacy(dir, business, 'private')
    await expect(approve(first.revision)).rejects.toThrow('Open project scope')
    writeFileSync(join(dir, KNOWLEDGE_PRIVACY_FILE), 'broken settings')
    expect(() => preview()).toThrow('privacy settings are invalid')
    expect(confirm).not.toHaveBeenCalled()
    expect(JSON.parse(readFileSync(receiptFile, 'utf8'))).toEqual(receipt)
  } finally {
    desktop.dispose()
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('records separate Cloud consent and reconciles an uncertain reservation without saving the permit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-cloud-journal-'))
  let ctx = await boot(dir)
  const { certificate, keyFile } = disposableCertificate(dir)
  const account: AccountView = { chain: 'evm', wallet: '0x' + '2'.repeat(40), signedInAt: 1 }
  type Plan = Parameters<typeof CloudReservation.reserveKernelCloudTransfer>[0]
  const permit = 'pt_' + randomBytes(16).toString('hex') + '_' + randomBytes(32).toString('base64url')
  const endpoint = { origin: 'https://127.0.0.1:2', certificate }
  const requestArchiveGrant = vi.fn<NonNullable<NonNullable<ConstructorParameters<typeof KernelExecution>[1]['cloudReservation']>['requestArchiveGrant']>>()
  const openUrl = vi.fn()
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  const requestLink = vi.fn<Parameters<typeof createCloudStagingBrowser>[2]>(async (_wallet, body) =>
    ({ approvalUrl: 'https://signin.fixture.invalid/cloud-destination-staging#' + body.code, expiresAt }))
  const requestStaging = vi.fn(async () => ({ token: permit, expiresAt }))
  const stagingApproval = { open: createCloudStagingBrowser('https://signin.fixture.invalid', 'binding', requestLink, openUrl),
    requestGrant: requestStaging }
  const archiveApproval = { request: vi.fn<NonNullable<NonNullable<ConstructorParameters<typeof KernelExecution>[1]['cloudReservation']>['archiveApproval']>['request']>(),
    open: vi.fn() }
  const materializationPage = 'https://signin.fixture.invalid/cloud-destination-materialization'
  const requestMaterializationLink = vi.fn<Parameters<typeof createCloudMaterializationBrowser>[2]>(async (_wallet, body) =>
    ({ approvalUrl: materializationPage + '#' + body.code, expiresAt }))
  const openMaterializationUrl = vi.fn()
  const openMaterializationApproval = createCloudMaterializationBrowser('https://signin.fixture.invalid', 'binding',
    requestMaterializationLink, openMaterializationUrl)
  const requestMaterializationGrant = vi.fn(async () => ({ token: permit, expiresAt }))
  const requestActivationGrant = vi.fn(async () => ({ token: permit, expiresAt }))
  const activationPage = 'https://signin.fixture.invalid/cloud-destination-activation'
  const requestActivationLink = vi.fn<Parameters<typeof createCloudActivationBrowser>[2]>(async (_wallet, body) =>
    ({ approvalUrl: activationPage + '#' + body.code, expiresAt }))
  const openActivationUrl = vi.fn()
  const openActivationApproval = createCloudActivationBrowser('https://signin.fixture.invalid', 'binding', requestActivationLink, openActivationUrl)
  const connector = { destination: endpoint, deviceIdentity: { cert: certificate, key: readFileSync(keyFile) }, requestArchiveGrant, archiveApproval, stagingApproval, requestMaterializationGrant, openMaterializationApproval, requestActivationGrant, openActivationApproval, requestGrant: vi.fn(async ({ intent }: Pick<Plan, 'intent'>) =>
    ({ intent, token: permit, expiresAt: new Date(Date.now() + 60_000).toISOString() })) }
  const reserve = vi.spyOn(CloudReservation, 'reserveKernelCloudTransfer')
    .mockRejectedValueOnce(new Error('The Kernel did not confirm transfers.destination.receive.'))
    .mockImplementation(async ({ intent }) => ({ state: 'pending-import', intentKey: intent.intentKey,
      sourceReceiptId: 'source_receipt', receiptId: 'destination_receipt', recordedAt: new Date().toISOString() }))
  const sourceReceipt = { receiptId: 'source_receipt' }
  const sourceReceiptDigest = CloudReservation.kernelPayloadDigest(sourceReceipt)
  const attestation = { taskId: 'archived_task', taskRevision: 1, sourceReceiptId: sourceReceipt.receiptId,
    sourceReceiptDigest, payloadDigest: 'sha256:' + 'a'.repeat(64) }
  const signature = 'p'.repeat(86)
  const manifest = { sourceReceiptId: sourceReceipt.receiptId, sourceReceiptDigest, recordedAt: new Date(0).toISOString() }
  const proofs = { source: { type: 'perkos.source-transfer-proof/v1', accountId: account.wallet, receipt: sourceReceipt, signature },
    manifest: { manifest, signature }, content: { attestation, signature }, provenance: { signature, provenance: {
    format: 'perkos.source-task-provenance/v1', sourceReceiptId: attestation.sourceReceiptId, sourceReceiptDigest: attestation.sourceReceiptDigest,
    contentAttestationDigest: CloudReservation.kernelPayloadDigest(attestation),
    createdMs: 0, updatedMs: 0, sourceCommitId: 'commit', creationEventId: 'creation_event', creationEventAt: new Date(0).toISOString(),
    creationReceipt: { receiptId: 'creation_receipt', commandKeyDigest: 'sha256:' + 'c'.repeat(64),
      payloadDigest: attestation.payloadDigest, body: { status: 'retired' } },
  } } }
  const archiveDigest = 'sha256:' + 'd'.repeat(64)
  const coverage = { format: 'perkos.single-task-source-coverage/v1', archiveDigest,
    sourceReceiptId: sourceReceipt.receiptId, sourceReceiptDigest, taskId: attestation.taskId,
    manifestDigest: CloudReservation.kernelPayloadDigest(manifest),
    materializationDigest: CloudReservation.kernelPayloadDigest({ taskId: attestation.taskId, taskRevision: 1,
      createdMs: 0, updatedMs: 0, payloadDigest: attestation.payloadDigest, provenance: proofs.provenance.provenance }),
    principalContinuity: 'unverified' }
  const content = { contentBase64Url: 'YWJj', proofs, coverageProof: { coverage, signature } }
  const loadArchive = vi.spyOn(CloudReservation, 'readKernelCloudArchive').mockResolvedValue(content)
  const staged = { state: 'staged' as const, receiptId: 'kernel-stage-receipt' }
  const stageSend = vi.spyOn(CloudReservation, 'stageKernelCloudArchive').mockResolvedValue(staged)
  const materialized = { state: 'materialized' as const, receiptId: 'materialized-exact-task' }
  const materializeSend = vi.spyOn(CloudReservation, 'materializeKernelCloudTask').mockResolvedValue(materialized)
  const activated = { state: 'activated' as const, receiptId: 'activation-exact-task' }
  const activateSend = vi.spyOn(CloudReservation, 'activateKernelCloudTask').mockResolvedValue(activated)
  const confirm = vi.fn(async (_details: import('../src/shared/kernel-execution').KernelCloudReservationConfirmation) => true)
  const confirmTask = vi.fn<(details: import('../src/shared/kernel-execution').KernelCloudTransferTaskConfirmation) => Promise<boolean>>(async () => true)
  const host = { pickFolder: async () => undefined, openExternal: async () => undefined, confirmCloudTransferReservation: confirm,
    confirmCloudTransferTask: confirmTask }
  let desktop: ReturnType<typeof createApi> | undefined
  async function load() {
    ctx.provide('account')
    ctx.set('account', { get: () => account } as unknown as Account)
    await ctx.plugin(Knowledge, { dir: join(dir, 'knowledge') })
    await ctx.plugin(KernelExecution, { dataDir: dir, cloudReservation: connector })
    desktop = createApi(ctx, { ...host, local: true })
  }
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cloud journal fixture' })
    writeJson(join(dir, 'kernel-execution.json'), {
      ...target, runtimeProjectId: project.id, runtimeOrgId: project.orgId, principalId: actor.principalId,
      configurationRef: 'fixture', origin: 'https://127.0.0.1:1', certificate, token,
      cloudTransferPreview: { ...target, authority: { authorityId: 'cloud_kernel', authorityEpoch: 2 }, account },
    })
    await load()
    const preview = ctx.kernelExecution.previewCloudTransfer(project.id)
    const path = join(dir, 'kernel-cloud-reservations', preview.key + '.json')
    const method = 'kernelExecution.reserveCloudTransfer'
    const display = () => desktop!.handlers['kernelExecution.previewCloudTransfer']!(project.id) as typeof preview
    const start = () => desktop!.handlers[method]!(project.id, preview.revision) as Promise<unknown>
    expect(ctx.kernelExecution.view(project.id).cloudTransferReservation).toBe(true)
    const agent = createApi(ctx, { ...host, local: false, scope: 'coordinate', mcp: true })
    try { expect(() => agent.handlers[method]!(project.id, preview.revision)).toThrow() }
    finally { agent.dispose() }
    expect(confirm).not.toHaveBeenCalled()
    await expect(start()).rejects.toThrow('Record the Cloud transfer intent')
    await ctx.kernelExecution.confirmCloudTransferPreview(project.id, preview.revision, async () => true)
    expect(connector.requestGrant).not.toHaveBeenCalled()
    expect(reserve).not.toHaveBeenCalled()
    confirm.mockResolvedValueOnce(false)
    await expect(start()).resolves.toBeNull()
    expect(existsSync(path)).toBe(false)
    expect(connector.requestGrant).not.toHaveBeenCalled()
    const first = start()
    const duplicate = start()
    for (const outcome of await Promise.allSettled([first, duplicate])) {
      expect(outcome).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('did not confirm') } })
    }
    expect(connector.requestGrant).toHaveBeenCalledTimes(1)
    expect(reserve).toHaveBeenCalledTimes(1)
    expect(confirm.mock.lastCall?.[0]).toEqual({
      projectName: project.name, account: preview.account, sourceOrigin: 'https://127.0.0.1:1',
      destinationOrigin: endpoint.origin, intent: { intentKey: preview.key, source: target,
        destination: { ...target, authority: { authorityId: 'cloud_kernel', authorityEpoch: 2 } } },
    })
    expect(readFileSync(path, 'utf8')).not.toContain(permit)
    expect(readJson(path, null)).toMatchObject({ intentKey: preview.key, state: 'request-started' })
    expect(display()).toMatchObject({ receipt: { state: 'recorded-locally' }, reservation: { state: 'request-started' } })
    desktop?.dispose()
    await ctx.fiber.dispose()
    ctx = await boot(dir)
    await load()
    expect(display().reservation).toEqual({ state: 'request-started' })
    expect(connector.requestGrant).toHaveBeenCalledTimes(1)
    endpoint.origin = 'https://127.0.0.1:3'
    expect(display().reservation).toEqual({ state: 'needs-recovery' })
    await expect(start()).rejects.toThrow('different binding')
    endpoint.origin = 'https://127.0.0.1:2'
    const recovered = await start()
    expect(recovered).toMatchObject({ intentKey: preview.key, state: 'pending-import', receiptId: 'destination_receipt' })
    const showed = display()
    expect(showed.reservation).toEqual(recovered)
    expect(showed.reservation).not.toHaveProperty('binding')
    expect(JSON.stringify(showed)).not.toContain(permit)
    await expect(start()).resolves.toEqual(recovered)
    const selectMethod = 'kernelExecution.selectCloudTransferTask'
    const loadMethod = 'kernelExecution.loadCloudTransferArchive'
    const stageMethod = 'kernelExecution.cloudStagingApproval'
    const submitStage = (selection: string) => desktop!.handlers['kernelExecution.stageCloudTransferArchive']!(project.id, selection)
    const materializationApprovalMethod = 'kernelExecution.openCloudMaterializationApproval'
    const approveMaterialization = (selection: string, stagedId: string) =>
      desktop!.handlers[materializationApprovalMethod]!(project.id, selection, stagedId)
    const submitMaterialization = (selection: string, stagedId: string) => desktop!.handlers['kernelExecution.materializeCloudTransferTask']!(project.id, selection, stagedId)
    const activationApprovalMethod = 'kernelExecution.openCloudActivationApproval'
    const approveActivation = (selection: string, receiptId: string) =>
      desktop!.handlers[activationApprovalMethod]!(project.id, selection, receiptId)
    const submitActivation = (selection: string, materializedId: string) =>
      desktop!.handlers['kernelExecution.activateCloudTransferTask']!(project.id, selection, materializedId)
    const staging = (selection: string, action: 'open' | 'check') => desktop!.handlers[stageMethod]!(project.id, selection, action)
    const approveExport = (selection: string) => desktop!.handlers['kernelExecution.openCloudArchiveApproval']!(project.id, selection)
    const select = (selection: string) => desktop!.handlers[selectMethod]!(project.id, selection)
    const readArchive = (selection: string) => desktop!.handlers[loadMethod]!(project.id, selection)
    const archivePath = join(dir, 'kernel-cloud-archived-task.json')
    const archive = { intentKey: preview.key, sourceReceiptId: 'source_receipt', destinationReceiptId: 'destination_receipt',
      taskId: 'archived_task', taskRevision: 1 }
    expect(display().taskSelection).toBeUndefined()
    writeJson(archivePath, { ...archive, destinationReceiptId: 'another_reservation' })
    expect(display().taskSelection).toBeUndefined()
    const registryCopy = join(dir, 'symlink-archive.json')
    writeJson(registryCopy, archive)
    rmSync(archivePath)
    symlinkSync(registryCopy, archivePath)
    expect(display().taskSelection).toBeUndefined()
    rmSync(archivePath)
    writeJson(archivePath, archive)
    const eligible = display().taskSelection!
    expect(eligible).toEqual({ taskId: 'archived_task', taskRevision: 1, revision: expect.any(String) })
    const mcp = createApi(ctx, { ...host, local: false, scope: 'coordinate', mcp: true })
    try {
      expect(() => mcp.handlers[selectMethod]!(project.id, eligible.revision)).toThrow()
      expect(() => mcp.handlers[loadMethod]!(project.id, eligible.revision)).toThrow()
      expect(() => mcp.handlers[stageMethod]!(project.id, eligible.revision, 'open')).toThrow()
      expect(() => mcp.handlers['kernelExecution.openCloudArchiveApproval']!(project.id, eligible.revision)).toThrow()
      expect(() => mcp.handlers['kernelExecution.stageCloudTransferArchive']!(project.id, eligible.revision)).toThrow()
      expect(() => mcp.handlers[materializationApprovalMethod]!(project.id, eligible.revision, staged.receiptId)).toThrow()
      expect(() => mcp.handlers['kernelExecution.materializeCloudTransferTask']!(project.id, eligible.revision, staged.receiptId)).toThrow()
      expect(() => mcp.handlers[activationApprovalMethod]!(project.id, eligible.revision, materialized.receiptId)).toThrow()
      expect(() => mcp.handlers['kernelExecution.activateCloudTransferTask']!(project.id, eligible.revision, materialized.receiptId)).toThrow()
      expect(() => mcp.handlers['kernelExecution.previewCloudTransfer']!(project.id)).toThrow()
    } finally { mcp.dispose() }
    expect(confirmTask).not.toHaveBeenCalled()
    await expect(approveExport(eligible.revision)).rejects.toThrow('Select the archived task')
    await expect(readArchive(eligible.revision)).rejects.toThrow('Select the archived task')
    expect(requestArchiveGrant).not.toHaveBeenCalled()
    expect(readJson(path, null)).not.toHaveProperty('selectedTask')
    await expect(select('stale')).rejects.toThrow('archived task or Cloud reservation changed')
    confirmTask.mockResolvedValueOnce(false)
    await expect(select(eligible.revision)).resolves.toBeNull()
    expect(readJson(path, null)).not.toHaveProperty('selectedTask')
    confirmTask.mockImplementationOnce(async () => {
      writeJson(archivePath, { ...archive, taskId: 'different_task' })
      return true
    })
    await expect(select(eligible.revision)).rejects.toThrow('archived task or Cloud reservation changed')
    expect(readJson(path, null)).not.toHaveProperty('selectedTask')
    writeJson(archivePath, archive)
    const business = { kind: 'scope', id: businessScope(project.orgId) } as const
    confirmTask.mockImplementationOnce(async () => {
      saveKnowledgePrivacy(dir, business, 'private')
      return true
    })
    await expect(select(eligible.revision)).rejects.toThrow('Open project scope')
    expect(readJson(path, null)).not.toHaveProperty('selectedTask')
    saveKnowledgePrivacy(dir, business, 'open')
    await expect(select(eligible.revision)).resolves.toEqual({ ...eligible, selected: true })
    expect(confirmTask.mock.lastCall?.[0]).toEqual({ projectName: project.name, receipt: recovered, taskId: 'archived_task', taskRevision: 1 })
    expect(readFileSync(path, 'utf8')).not.toContain(permit)
    await ctx.fiber.dispose()
    desktop?.dispose()
    ctx = await boot(dir)
    await load()
    expect(display()).toMatchObject({ reservation: recovered, taskSelection: { ...eligible, selected: true } })
    await expect(select(eligible.revision)).resolves.toEqual({ ...eligible, selected: true })
    expect(confirmTask).toHaveBeenCalledTimes(4)
    expect(display()).toMatchObject({ archiveAvailable: true, archiveApprovalAvailable: true, stagingApprovalAvailable: true })
    const exportUrl = 'https://fixture.invalid/cloud-archive-export#exb_' + 'x'.repeat(43)
    let completeApproval!: (url: string) => void
    archiveApproval.request.mockReturnValueOnce(new Promise(resolve => { completeApproval = resolve }))
    const delayedApproval = approveExport(eligible.revision)
    ctx.emit('account/changed', undefined)
    completeApproval(exportUrl)
    await expect(delayedApproval).rejects.toThrow(/aborted/i)
    expect(archiveApproval.open).not.toHaveBeenCalled()
    archiveApproval.request.mockResolvedValueOnce(exportUrl)
    await expect(approveExport(eligible.revision)).resolves.toBe(true)
    expect(archiveApproval.open).toHaveBeenCalledExactlyOnceWith(exportUrl)
    expect(archiveApproval.request.mock.lastCall?.[0].subject).toEqual({ sourceReceiptId: archive.sourceReceiptId,
      taskId: archive.taskId, taskRevision: archive.taskRevision })
    expect(JSON.stringify(display())).not.toContain('exb_')
    await expect(staging(eligible.revision, 'open')).rejects.toThrow('Refresh the archived task')
    await expect(staging('stale', 'check')).rejects.toThrow('Refresh the archived task')
    expect(requestLink).not.toHaveBeenCalled()
    expect(requestStaging).not.toHaveBeenCalled()
    const { intent } = connector.requestGrant.mock.lastCall![0]
    const { sourceReceiptId, taskId, taskRevision } = archive
    const subject = { sourceReceiptId, taskId, taskRevision }
    const grant: CloudReservation.ArchivedTaskExportGrant = { token: permit, intent, subject, command: CloudReservation.archivedTaskExportCommand, expiresAt: new Date(Date.now() + 60_000).toISOString() }
    requestArchiveGrant.mockRejectedValueOnce(new Error('The required export approval is unavailable.'))
    await expect(readArchive(eligible.revision)).rejects.toThrow('export approval is unavailable')
    expect(loadArchive).not.toHaveBeenCalled()
    expect(display().archiveLoaded).toBeUndefined()
    let issueArchive!: (value: typeof grant) => void
    requestArchiveGrant.mockReturnValueOnce(new Promise(resolve => { issueArchive = resolve }))
    const one = readArchive(eligible.revision)
    const sameArchive = readArchive(eligible.revision)
    issueArchive(grant)
    await expect(Promise.all([one, sameArchive])).resolves.toEqual([true, true])
    expect(requestArchiveGrant).toHaveBeenCalledTimes(2)
    expect(loadArchive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ subject, grant }), expect.any(AbortSignal))
    expect(display().archiveLoaded).toBe(true)
    expect(JSON.stringify(display())).not.toContain('YWJj')
    requestLink.mockRejectedValueOnce(new Error('The response was lost.'))
    await expect(staging(eligible.revision, 'open')).rejects.toThrow('response was lost')
    expect(openUrl).not.toHaveBeenCalled()
    await expect(staging(eligible.revision, 'open')).resolves.toEqual({ state: 'opened', expiresAt: Date.parse(expiresAt) })
    const opened = requestLink.mock.lastCall![1]
    expect(opened).toEqual({ bindingId: 'binding', intentKey: preview.key, destinationReceiptId: archive.destinationReceiptId,
      taskId, taskRevision, code: expect.stringMatching(/^stb_/) })
    expect(opened.code).toBe(requestLink.mock.calls[0]![1].code)
    expect(openUrl).toHaveBeenCalledExactlyOnceWith('https://signin.fixture.invalid/cloud-destination-staging#' + opened.code)
    requestLink.mockResolvedValueOnce({ approvalUrl: 'https://elsewhere.fixture.invalid/cloud-destination-staging#' + opened.code, expiresAt })
    await expect(staging(eligible.revision, 'open')).rejects.toThrow('approval link is unavailable')
    expect(openUrl).toHaveBeenCalledTimes(1)
    await expect(staging(eligible.revision, 'check')).resolves.toEqual({ state: 'verified', expiresAt: Date.parse(expiresAt) })
    expect(requestStaging).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ subject: { destinationReceiptId: archive.destinationReceiptId,
      taskId, taskRevision } }), expect.any(AbortSignal))
    expect(readFileSync(path, 'utf8')).not.toContain(opened.code)
    requestStaging.mockImplementationOnce(async () => {
      saveKnowledgePrivacy(dir, business, 'private')
      return { token: permit, expiresAt }
    })
    await expect(staging(eligible.revision, 'check')).rejects.toThrow('Open project scope')
    saveKnowledgePrivacy(dir, business, 'open')
    desktop?.dispose()
    await ctx.fiber.dispose()
    ctx = await boot(dir)
    await load()
    expect(display().archiveLoaded).toBeUndefined()
    await expect(staging(eligible.revision, 'open')).rejects.toThrow('Refresh the archived task')
    await expect(staging(eligible.revision, 'check')).resolves.toEqual({ state: 'verified', expiresAt: Date.parse(expiresAt) })
    await expect(submitStage(eligible.revision)).rejects.toThrow('Load the approved archive')
    requestArchiveGrant.mockResolvedValueOnce(grant)
    await expect(readArchive(eligible.revision)).resolves.toBe(true)
    stageSend.mockRejectedValueOnce(new Error('Lost staging response'))
    await expect(submitStage(eligible.revision)).rejects.toThrow('Lost staging response')
    const stageFile = join(dir, 'kernel-cloud-reservations', preview.key + '.stage.json')
    expect(display().staging).toEqual({ state: 'request-started' })
    expect(readFileSync(stageFile, 'utf8')).not.toContain(permit)
    expect(readFileSync(stageFile, 'utf8')).not.toContain(content.contentBase64Url)
    desktop?.dispose()
    await ctx.fiber.dispose()
    ctx = await boot(dir)
    await load()
    expect(display()).toMatchObject({ staging: { state: 'request-started' } })
    expect(display().archiveLoaded).toBeUndefined()
    requestArchiveGrant.mockResolvedValueOnce(grant)
    loadArchive.mockResolvedValueOnce({ ...content, proofs: { content: { attestation: { taskId, taskRevision, payloadDigest: 'different' } } } })
    await expect(readArchive(eligible.revision)).resolves.toBe(true)
    await expect(submitStage(eligible.revision)).rejects.toThrow('original archived task')
    requestArchiveGrant.mockResolvedValueOnce(grant)
    await expect(readArchive(eligible.revision)).resolves.toBe(true)
    await expect(Promise.all([submitStage(eligible.revision), submitStage(eligible.revision)])).resolves.toEqual([staged, staged])
    expect(display().staging).toEqual(staged)
    expect(stageSend).toHaveBeenCalledTimes(2)
    await expect(submitStage(eligible.revision)).resolves.toEqual(staged)
    expect(stageSend).toHaveBeenCalledTimes(2)
    const savedStage = readJson(stageFile, undefined) as Record<string, unknown>
    expect(savedStage.proofs).toEqual({ sourceProof: proofs.source, contentProof: proofs.content, provenanceProof: proofs.provenance })
    expect(readFileSync(stageFile, 'utf8')).not.toContain(permit)
    expect(readFileSync(stageFile, 'utf8')).not.toContain(content.contentBase64Url)
    expect(JSON.stringify(display())).not.toContain(signature)
    await expect(submitMaterialization(eligible.revision, 'another_staged_receipt')).rejects.toThrow('exact staged task')
    expect(requestMaterializationGrant).not.toHaveBeenCalled()
    desktop?.dispose()
    await ctx.fiber.dispose()
    ctx = await boot(dir)
    await load()
    expect(display()).toMatchObject({ staging: staged, materializationAvailable: true, materializationApprovalAvailable: true })
    expect(display().archiveLoaded).toBeUndefined()
    const materializationFile = join(dir, 'kernel-cloud-reservations', preview.key + '.materialize.json')
    await expect(approveMaterialization('stale', staged.receiptId)).rejects.toThrow('Refresh the archived task')
    await expect(approveMaterialization(eligible.revision, 'another_staged_receipt')).rejects.toThrow('exact staged task')
    expect(requestMaterializationLink).not.toHaveBeenCalled()
    requestMaterializationLink.mockRejectedValueOnce(new Error('Browser link response lost'))
    await expect(approveMaterialization(eligible.revision, staged.receiptId)).rejects.toThrow('response lost')
    const exactLink = requestMaterializationLink.mock.lastCall![1]
    requestMaterializationLink.mockResolvedValueOnce({ approvalUrl: 'https://wrong.fixture.invalid#' + exactLink.code, expiresAt })
    await expect(approveMaterialization(eligible.revision, staged.receiptId)).rejects.toThrow('approval link is unavailable')
    expect(requestMaterializationLink.mock.lastCall![1].code).toBe(exactLink.code)
    requestMaterializationLink.mockImplementationOnce(async (_wallet, { code }) => {
      writeJson(stageFile, { ...savedStage, receiptId: 'other_staged_receipt' })
      return { approvalUrl: materializationPage + '#' + code, expiresAt }
    })
    await expect(approveMaterialization(eligible.revision, staged.receiptId)).rejects.toThrow('exact staged task')
    writeJson(stageFile, savedStage)
    requestMaterializationLink.mockImplementationOnce(async (_wallet, { code }) => {
      ctx.emit('account/changed', undefined)
      return { approvalUrl: materializationPage + '#' + code, expiresAt }
    })
    await expect(approveMaterialization(eligible.revision, staged.receiptId)).rejects.toThrow(/aborted/i)
    expect(openMaterializationUrl).not.toHaveBeenCalled()
    await expect(approveMaterialization(eligible.revision, staged.receiptId)).resolves.toBeUndefined()
    const freshCode = requestMaterializationLink.mock.lastCall![1].code
    expect(freshCode).not.toBe(exactLink.code)
    expect(requestMaterializationLink.mock.lastCall).toEqual([account.wallet, { bindingId: 'binding', intentKey: preview.key,
      destinationReceiptId: archive.destinationReceiptId, taskId, taskRevision, stagedReceiptId: staged.receiptId, code: freshCode },
    expect.any(AbortSignal)])
    expect(exactLink.code).toMatch(/^mtb_[A-Za-z0-9_-]{43}$/)
    expect(openMaterializationUrl).toHaveBeenCalledExactlyOnceWith(materializationPage + '#' + freshCode)
    expect(readFileSync(stageFile, 'utf8')).not.toContain(freshCode)
    expect(materializeSend).not.toHaveBeenCalled()
    expect(requestMaterializationGrant).not.toHaveBeenCalled()
    expect(existsSync(materializationFile)).toBe(false)
    const { proofs: _proofs, proofsDigest: _digest, ...legacyStage } = savedStage
    writeJson(stageFile, legacyStage)
    expect(display()).toMatchObject({ staging: staged, materializationNeedsArchive: true })
    await expect(submitMaterialization(eligible.revision, staged.receiptId)).rejects.toThrow('Load the exact approved archive')
    expect(requestMaterializationGrant).not.toHaveBeenCalled()
    writeJson(stageFile, savedStage)
    requestMaterializationGrant.mockRejectedValueOnce(new Error('Separate approval is required.'))
    await expect(submitMaterialization(eligible.revision, staged.receiptId)).rejects.toThrow('Separate approval')
    expect(materializeSend).not.toHaveBeenCalled()
    expect(existsSync(materializationFile)).toBe(false)
    requestMaterializationGrant.mockImplementationOnce(async () => {
      ctx.emit('account/changed', undefined)
      return { token: permit, expiresAt }
    })
    await expect(submitMaterialization(eligible.revision, staged.receiptId)).rejects.toThrow(/aborted/i)
    expect(materializeSend).not.toHaveBeenCalled()
    materializeSend.mockRejectedValueOnce(new Error('Lost materialization response.'))
    await expect(submitMaterialization(eligible.revision, staged.receiptId)).rejects.toThrow('Lost materialization')
    expect(display().materialization).toEqual({ state: 'request-started' })
    desktop?.dispose()
    await ctx.fiber.dispose()
    ctx = await boot(dir)
    await load()
    const retry = () => submitMaterialization(eligible.revision, staged.receiptId)
    await expect(Promise.all([retry(), retry()])).resolves.toEqual([materialized, materialized])
    expect(requestMaterializationGrant).toHaveBeenLastCalledWith(expect.objectContaining({ subject: {
      destinationReceiptId: archive.destinationReceiptId, taskId, taskRevision, stagedReceiptId: staged.receiptId,
    } }), expect.any(AbortSignal))
    expect(materializeSend).toHaveBeenCalledTimes(2)
    expect(display()).toMatchObject({ reservation: recovered, staging: staged, materialization: materialized })
    expect(display().materializationApprovalAvailable).toBeUndefined()
    await expect(approveMaterialization(eligible.revision, staged.receiptId)).rejects.toThrow('preview')
    expect(JSON.stringify(display())).not.toContain(signature)
    expect(readFileSync(materializationFile, 'utf8')).not.toContain(permit)
    await expect(retry()).resolves.toEqual(materialized)
    expect(materializeSend).toHaveBeenCalledTimes(2)
    const activate = () => submitActivation(eligible.revision, materialized.receiptId)
    expect(display()).toMatchObject({ materialization: materialized, activationAvailable: true })
    await expect(submitActivation(eligible.revision, staged.receiptId)).rejects.toThrow('exact materialized task')
    await expect(activate()).rejects.toThrow('Load the exact approved archive')
    expect(requestActivationGrant).not.toHaveBeenCalled()
    const approve = () => approveActivation(eligible.revision, materialized.receiptId)
    await expect(approve()).rejects.toThrow('Load the exact approved archive')
    expect(display().activationApprovalAvailable).toBeUndefined()
    requestArchiveGrant.mockResolvedValueOnce(grant)
    await expect(readArchive(eligible.revision)).resolves.toBe(true)
    expect(display().activationApprovalAvailable).toBe(true)
    await expect(approveActivation('obsolete', materialized.receiptId)).rejects.toThrow('Refresh the archived task')
    await expect(approveActivation(eligible.revision, staged.receiptId)).rejects.toThrow('exact materialized task')
    expect(requestActivationLink).not.toHaveBeenCalled()
    requestActivationLink.mockImplementationOnce(async (_wallet, { code }) => ({
      approvalUrl: activationPage + '#' + code + 'wrong', expiresAt,
    }))
    await expect(approve()).rejects.toThrow('approval link is unavailable')
    const pendingCode = requestActivationLink.mock.lastCall![1].code
    const savedMaterialization = readJson(materializationFile, undefined) as Record<string, unknown>
    requestActivationLink.mockImplementationOnce(async (_wallet, { code }) => {
      writeJson(materializationFile, { ...savedMaterialization, receiptId: 'replaced_materialization' })
      return { approvalUrl: activationPage + '#' + code, expiresAt }
    })
    await expect(approve()).rejects.toThrow('exact materialized task')
    expect(requestActivationLink.mock.lastCall![1].code).toBe(pendingCode)
    writeJson(materializationFile, savedMaterialization)
    requestActivationLink.mockImplementationOnce(async (_wallet, { code }) => {
      ctx.emit('account/changed', undefined)
      return { approvalUrl: activationPage + '#' + code, expiresAt }
    })
    await expect(approve()).rejects.toThrow(/aborted/i)
    expect(openActivationUrl).not.toHaveBeenCalled()
    const rejectedCode = requestActivationLink.mock.lastCall![1].code
    requestArchiveGrant.mockResolvedValueOnce(grant)
    await expect(readArchive(eligible.revision)).resolves.toBe(true)
    await expect(approve()).resolves.toBeUndefined()
    const code = requestActivationLink.mock.lastCall![1].code
    expect(code).not.toBe(rejectedCode)
    expect(code).toMatch(/^acb_[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(code.slice(4), 'base64url')).toHaveLength(32)
    expect(Buffer.from(code.slice(4), 'base64url').toString('base64url')).toBe(code.slice(4))
    expect(requestActivationLink.mock.lastCall).toEqual([account.wallet, {
      bindingId: 'binding', intentKey: preview.key, destinationReceiptId: archive.destinationReceiptId,
      materializedReceiptId: materialized.receiptId, sourceReceiptId, taskId, taskRevision, archiveDigest, code,
    }, expect.any(AbortSignal)])
    expect(openActivationUrl).toHaveBeenCalledExactlyOnceWith(activationPage + '#' + code)
    expect(requestActivationGrant).not.toHaveBeenCalled()
    expect(activateSend).not.toHaveBeenCalled()
    const activationFile = join(dir, 'kernel-cloud-reservations', preview.key + '.activate.json')
    expect(existsSync(activationFile)).toBe(false)
    requestActivationGrant.mockImplementationOnce(async () => {
      ctx.emit('account/changed', undefined)
      return { token: permit, expiresAt }
    })
    await expect(activate()).rejects.toThrow(/aborted/i)
    expect(activateSend).not.toHaveBeenCalled()
    requestArchiveGrant.mockResolvedValueOnce(grant)
    await expect(readArchive(eligible.revision)).resolves.toBe(true)
    const expectedRequestDigest = CloudReservation.kernelPayloadDigest({
      destinationReceiptId: archive.destinationReceiptId, materializedReceiptId: materialized.receiptId, coverage,
    })
    activateSend.mockImplementationOnce(async () => {
      expect(readJson(activationFile, undefined)).toMatchObject({ state: 'request-started', archiveDigest,
        activationRequestDigest: expectedRequestDigest })
      throw new Error('Lost activation response.')
    })
    await expect(activate()).rejects.toThrow('Lost activation')
    const pendingActivation = readJson(activationFile, undefined) as Record<string, unknown>
    expect(display().activation).toEqual({ state: 'request-started' })
    desktop?.dispose()
    await ctx.fiber.dispose()
    ctx = await boot(dir)
    await load()
    expect(display().activation).toEqual({ state: 'request-started' })
    expect(readJson(activationFile, undefined)).toEqual(pendingActivation)
    await expect(activate()).rejects.toThrow('Load the exact approved archive')
    requestArchiveGrant.mockResolvedValueOnce(grant)
    loadArchive.mockResolvedValueOnce({ ...content, coverageProof: { coverage: { ...coverage, archiveDigest: 'sha256:' + 'e'.repeat(64) }, signature } })
    await expect(readArchive(eligible.revision)).resolves.toBe(true)
    await expect(activate()).rejects.toThrow('original approved archive')
    await expect(approve()).rejects.toThrow('original approved archive')
    const anotherManifest = { ...manifest, recordedAt: new Date(1).toISOString() }
    requestArchiveGrant.mockResolvedValueOnce(grant)
    loadArchive.mockResolvedValueOnce({ ...content, proofs: { ...proofs, manifest: { manifest: anotherManifest, signature } },
      coverageProof: { coverage: { ...coverage, manifestDigest: CloudReservation.kernelPayloadDigest(anotherManifest) }, signature } })
    await expect(readArchive(eligible.revision)).resolves.toBe(true)
    await expect(activate()).rejects.toThrow('original approved archive coverage')
    expect(readJson(activationFile, undefined)).toEqual(pendingActivation)
    expect(activateSend).toHaveBeenCalledTimes(1)
    writeJson(activationFile, { ...pendingActivation, activationRequestDigest: null })
    expect(display().activation).toEqual({ state: 'needs-recovery' })
    const { activationRequestDigest: _legacyDigest, ...legacyActivation } = pendingActivation
    writeJson(activationFile, legacyActivation)
    expect(display().activation).toEqual({ state: 'request-started' })
    expect(readJson(activationFile, undefined)).toEqual(legacyActivation)
    requestArchiveGrant.mockResolvedValueOnce(grant)
    await expect(readArchive(eligible.revision)).resolves.toBe(true)
    await expect(Promise.all([activate(), activate()])).resolves.toEqual([activated, activated])
    expect(requestActivationGrant).toHaveBeenLastCalledWith(expect.objectContaining({ subject: {
      destinationReceiptId: archive.destinationReceiptId, materializedReceiptId: materialized.receiptId,
      sourceReceiptId, taskId, taskRevision, archiveDigest,
    } }), expect.any(AbortSignal))
    expect(activateSend).toHaveBeenCalledTimes(2)
    expect(display()).toMatchObject({ materialization: materialized, activation: activated })
    expect(display().activationApprovalAvailable).toBeUndefined()
    await expect(approve()).rejects.toThrow('preview')
    expect(openActivationUrl).toHaveBeenCalledTimes(1)
    const activationRecord = readFileSync(activationFile, 'utf8')
    expect(JSON.parse(activationRecord)).toEqual({ key: pendingActivation.key, archiveDigest,
      activationRequestDigest: expectedRequestDigest, ...activated })
    for (const secret of [permit, content.contentBase64Url, signature]) expect(activationRecord).not.toContain(secret)
    const legacyCompleted = { ...legacyActivation, ...activated }
    writeJson(activationFile, legacyCompleted)
    ctx.emit('account/changed', undefined)
    expect(display().activation).toEqual(activated)
    await expect(activate()).resolves.toEqual(activated)
    expect(readJson(activationFile, undefined)).toEqual(legacyCompleted)
    expect(activateSend).toHaveBeenCalledTimes(2)
    requestArchiveGrant.mockResolvedValueOnce(grant)
    loadArchive.mockImplementationOnce(async () => {
      ctx.emit('account/changed', undefined)
      return { contentBase64Url: 'YWJj', proofs: {}, coverageProof: {} }
    })
    await expect(readArchive(eligible.revision)).rejects.toThrow()
    expect(display().archiveLoaded).toBeUndefined()
    rmSync(archivePath)
    expect(display().taskSelection).toBeUndefined()
    await expect(select(eligible.revision)).rejects.toThrow('archived task or Cloud reservation changed')
    endpoint.origin = 'https://127.0.0.1:3'
    expect(display().reservation).toEqual({ state: 'needs-recovery' })
    endpoint.origin = 'https://127.0.0.1:2'
    writeFileSync(path, '{invalid')
    expect(display().reservation).toEqual({ state: 'needs-recovery' })
    await expect(start()).rejects.toThrow('record is unreadable')
    expect(reserve).toHaveBeenCalledTimes(2)
    expect(connector.requestGrant).toHaveBeenCalledTimes(2)
    expect(display().receipt?.state).toBe('recorded-locally')
  } finally {
    desktop?.dispose()
    reserve.mockRestore()
    loadArchive.mockRestore()
    stageSend.mockRestore()
    materializeSend.mockRestore()
    activateSend.mockRestore()
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('cancels a pending Cloud approval before the Kernel request starts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-cloud-cancel-'))
  const ctx = await boot(dir)
  const { certificate, keyFile } = disposableCertificate(dir)
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cloud approval fixture' })
  const account: AccountView = { chain: 'evm', wallet: '0x' + '2'.repeat(40), signedInAt: 1 }
  type Plan = Parameters<typeof CloudReservation.reserveKernelCloudTransfer>[0]
  let approve!: (grant: Plan['grant']) => void
  const pending = new Promise<Plan['grant']>(resolve => { approve = resolve })
  type Receipt = Awaited<ReturnType<typeof CloudReservation.reserveKernelCloudTransfer>>
  let receive!: (receipt: Receipt) => void
  const received = new Promise<Receipt>(resolve => { receive = resolve })
  const requestGrant = vi.fn((_details: Pick<Plan, 'intent'>, _signal: AbortSignal) => pending)
  const send = vi.spyOn(CloudReservation, 'reserveKernelCloudTransfer').mockReturnValue(received)
  const host = { pickFolder: async () => undefined, openExternal: async () => undefined,
    confirmCloudTransferReservation: async () => true }
  try {
    writeJson(join(dir, 'kernel-execution.json'), {
      ...target, runtimeProjectId: project.id, runtimeOrgId: project.orgId, principalId: actor.principalId,
      configurationRef: 'fixture', origin: 'https://127.0.0.1:1', certificate, token,
      cloudTransferPreview: { ...target, authority: { authorityId: 'cloud_kernel', authorityEpoch: 2 }, account },
    })
    ctx.provide('account')
    ctx.set('account', { get: () => account } as unknown as Account)
    await ctx.plugin(Knowledge, { dir: join(dir, 'knowledge') })
    await ctx.plugin(KernelExecution, { dataDir: dir, cloudReservation: {
      destination: { origin: 'https://127.0.0.1:2', certificate },
      deviceIdentity: { cert: certificate, key: readFileSync(keyFile) }, requestGrant,
    } })
    const display = () => ctx.kernelExecution.previewCloudTransfer(project.id)
    const { key, revision } = display()
    const path = join(dir, 'kernel-cloud-reservations', key + '.json')
    await ctx.kernelExecution.confirmCloudTransferPreview(project.id, revision, async () => true)
    const desktop = createApi(ctx, { ...host, local: true })
    const agent = createApi(ctx, { ...host, local: false, scope: 'coordinate', mcp: true })
    const cancel = 'kernelExecution.cancelCloudTransferApproval'
    const start = () => desktop.handlers['kernelExecution.reserveCloudTransfer']!(project.id, revision)
    try {
      const first = start()
      await vi.waitFor(() => expect(requestGrant).toHaveBeenCalledTimes(1))
      expect(display().approvalPending).toBe(true)
      expect(() => agent.handlers[cancel]!(project.id, revision)).toThrow()
      expect(desktop.handlers[cancel]!('another-project', revision)).toBe(false)
      expect(desktop.handlers[cancel]!(project.id, 'earlier-revision')).toBe(false)
      expect(desktop.handlers[cancel]!(project.id, revision)).toBe(true)
      expect(desktop.handlers[cancel]!(project.id, revision)).toBe(false)
      const [{ intent }, approvalSignal] = requestGrant.mock.lastCall!
      expect(approvalSignal.aborted).toBe(true)
      approve({ intent,
        token: 'synthetic-permit', expiresAt: new Date(Date.now() + 60_000).toISOString() })
      await expect(first).resolves.toBeNull()
      expect(send).not.toHaveBeenCalled()
      expect(existsSync(path)).toBe(false)
      expect(display().approvalPending).toBeUndefined()

      const retry = start()
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      expect(display()).toMatchObject({ reservation: { state: 'request-started' } })
      expect(display().approvalPending).toBeUndefined()
      expect(desktop.handlers[cancel]!(project.id, revision)).toBe(false)
      expect(send.mock.lastCall?.[1]?.aborted).toBe(false)
      const receipt = { state: 'pending-import' as const, intentKey: key,
        sourceReceiptId: 'source', receiptId: 'destination', recordedAt: new Date().toISOString() }
      receive(receipt)
      await expect(retry).resolves.toEqual(receipt)
      expect(display().reservation).toEqual(receipt)
    } finally {
      agent.dispose()
      desktop.dispose()
    }
  } finally {
    send.mockRestore()
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('presents the enrolled device to both pinned Kernel peers and sends the grant only on their transfer paths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-transfer-mtls-'))
  const identity = (name: string) => {
    const folder = join(dir, name)
    mkdirSync(folder)
    const { certificate, keyFile } = disposableCertificate(folder)
    return { cert: certificate, key: readFileSync(keyFile) }
  }
  const deviceIdentity = identity('device')
  const otherDevice = identity('unregistered')
  const sourceIdentity = identity('source')
  const ca = identity('destination-ca')
  const leafCert = join(dir, 'receiver.crt'), leafKey = join(dir, 'receiver.key'), ext = join(dir, 'receiver.ext')
  const csr = join(dir, 'receiver.csr')
  writeFileSync(ext, 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:false\n')
  execFileSync('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-subj', '/CN=Transfer receiver', '-keyout', leafKey, '-out', csr], { stdio: 'ignore' })
  execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', join(dir, 'destination-ca', 'tls.crt'), '-CAkey',
    join(dir, 'destination-ca', 'tls.key'), '-CAcreateserial', '-days', '1', '-extfile', ext, '-out', leafCert], { stdio: 'ignore' })
  const destinationIdentity = { cert: readFileSync(leafCert, 'utf8'), key: readFileSync(leafKey) }
  const destination = { ...target, authority: { authorityId: 'cloud_kernel', authorityEpoch: 2 } }
  const intent = { intentKey: 'transfer-fixture', source: target, destination }
  const accountId = '0x' + 'd'.repeat(40)
  const grant = { intent, token: 'pt_' + randomBytes(16).toString('hex') + '_' + randomBytes(32).toString('base64url'),
    expiresAt: new Date(Date.now() + 45_000).toISOString() }
  const recordedAt = new Date().toISOString()
  const fenceReceipt = { ...intent, receiptId: 'source', recordedAt, actorPrincipalId: actor.principalId,
    authorityBindingDigest: 'sha256:' + 'a'.repeat(64),
    payloadDigest: CloudReservation.kernelPayloadDigest({ intent, actorPrincipalId: actor.principalId }) }
  const proof = { type: 'perkos.source-transfer-proof/v1', accountId, receipt: fenceReceipt, signature: 'A'.repeat(86) }
  const destinationReceipt = { ...intent, accountId, recordedAt, status: 'pending-import', receiptId: 'destination',
    sourceReceiptId: fenceReceipt.receiptId, sourceReceiptDigest: CloudReservation.kernelPayloadDigest(fenceReceipt) }
  const seen: Array<{ role: string; path?: string; session: string | null; fingerprint: string; bearer?: string; body: object }> = []
  const servers: ReturnType<typeof createServer>[] = []
  async function listen(role: string, identity: typeof sourceIdentity) {
    const server = createServer({ ...identity, ca: deviceIdentity.cert, requestCert: true, rejectUnauthorized: true,
      minVersion: 'TLSv1.3' }, (req, res) => {
      const socket = req.socket as TLSSocket
      let bytes = ''
      req.setEncoding('utf8').on('data', chunk => { bytes += chunk }).on('end', () => {
        const body = JSON.parse(bytes)
        seen.push({ role, path: req.url, session: socket.getProtocol(), fingerprint: socket.getPeerCertificate().fingerprint256,
          bearer: req.headers.authorization, body })
        const replies: Record<string, object> = {
          'source:/v1alpha1/transfers.source.fence': { kind: 'SourceTransferFenceReceipt', receipt: fenceReceipt },
          'source:/v1alpha1/transfers.source.prove': { kind: 'SourceTransferProof', proof },
          'destination:/v1alpha1/transfers.destination.receive': { kind: 'DestinationTransferReceipt', receipt: destinationReceipt },
        }
        const reply = replies[role + ':' + req.url]
        if (!reply) return res.writeHead(404).end()
        res.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ apiVersion: body.apiVersion, requestId: body.requestId, ...reply }))
      })
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await new Promise<void>((resolve, reject) => server.once('listening', resolve).once('error', reject))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing fixture address.')
    return { origin: 'https://127.0.0.1:' + address.port, certificate: identity.cert }
  }
  try {
    const source = await listen('source', sourceIdentity)
    const destination = await listen('destination', destinationIdentity)
    const options = { intent, accountId, principalId: actor.principalId, grant, source, destination, deviceIdentity }
    await expect(CloudReservation.reserveKernelCloudTransfer({ ...options, deviceIdentity: otherDevice }))
      .rejects.toThrow('did not confirm transfers.source.fence')
    await expect(CloudReservation.reserveKernelCloudTransfer({ ...options, source: { ...source, certificate: ca.cert } }))
      .rejects.toThrow('did not confirm transfers.source.fence')
    expect(seen).toEqual([])
    await expect(CloudReservation.reserveKernelCloudTransfer({ ...options, destination: { ...destination, certificate: ca.cert } }))
      .rejects.toThrow('did not confirm transfers.destination.receive')
    expect(seen.map(({ role }) => role)).toEqual(['source', 'source'])
    seen.length = 0
    await expect(CloudReservation.reserveKernelCloudTransfer(options)).resolves.toEqual({
      state: 'pending-import', intentKey: intent.intentKey, receiptId: 'destination', sourceReceiptId: 'source', recordedAt,
    })
    const fingerprint = new X509Certificate(deviceIdentity.cert).fingerprint256
    const expected = (role: string, command: string, fields = {}) => ({
      role, path: '/v1alpha1/' + command, session: 'TLSv1.3', fingerprint, bearer: 'Bearer ' + grant.token,
      body: { apiVersion: 'perkos.execution/v1alpha1', command, intent, requestId: expect.any(String), ...fields },
    })
    expect(seen).toEqual([expected('source', 'transfers.source.fence'), expected('source', 'transfers.source.prove'),
      expected('destination', 'transfers.destination.receive', { proof })])
  } finally {
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    rmSync(dir, { recursive: true, force: true })
  }
})

it.skipIf(kernelModule === undefined)('reserves the exact destination across two TLS Kernel hosts and safely replays the receipt', async () => {
  const { reserveKernelCloudTransfer } = CloudReservation
  const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-kernel-reserve-'))
  const { startKernelServer } = await import(pathToFileURL(kernelModule!).href) as {
    startKernelServer(config: unknown): Promise<{ address: { port: number }; close(): Promise<void> }>
  }
  const listen = (name: string) => {
    const tlsDir = join(dir, name)
    mkdirSync(tlsDir)
    const { certificate, keyFile } = disposableCertificate(tlsDir, 'Kernel fixture ' + name)
    return { port: 0, tls: { cert: certificate, key: readFileSync(keyFile, 'utf8') } }
  }
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const destination = { scope: target.scope,
    authority: { authorityId: 'cloud_kernel', authorityEpoch: 2 } }
  const intent = { intentKey: 'transfer-fixture', source: target, destination }
  const accountId = '0x' + 'd'.repeat(40)
  const authority = { source: target, destination, accountId, principalId: actor.principalId }
  const grantId = randomBytes(16).toString('hex')
  const grant = { intent, token: 'pt_' + grantId + '_' + randomBytes(32).toString('base64url'),
    expiresAt: new Date(Date.now() + 45_000).toISOString() }
  const enrollment = { ...authority, deviceId: 'fixture_device', deviceEpoch: 1,
    sourceOrigin: 'https://source.fixture.invalid', destinationOrigin: 'https://destination.fixture.invalid' }
  const { source: _source, destination: _destination, ...identity } = enrollment
  const fingerprint = (cert: string) => new X509Certificate(cert).fingerprint256
  const requests: string[] = []
  let receiveGranted = true
  let broker: ReturnType<typeof createServer> | undefined
  const ports = { authorize: () => false, resolveStart: () => null, sealContent: () => 'fixture' }
  const policy = { authenticate: () => null, authorizeSubscription: () => false, authorizeEvent: () => false }
  const execution = { mode: 'startup', migrate: true }
  let source: Awaited<ReturnType<typeof startKernelServer>> | undefined
  let receiver: Awaited<ReturnType<typeof startKernelServer>> | undefined
  try {
    const sourceListen = listen('source')
    const destinationListen = listen('destination')
    const brokerTls = listen('broker').tls
    const sourceWorkload = listen('source-workload').tls
    const destinationWorkload = listen('destination-workload').tls
    const deviceIdentity = listen('device').tls
    broker = createServer({ ...brokerTls, minVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: true,
      ca: [sourceWorkload.cert, destinationWorkload.cert] }, async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { command: string }
      const receive = input.command === 'transfers.destination.receive'
      const enrolled = receive ? destinationWorkload : sourceWorkload
      if (req.url !== '/v1alpha1/grants/validate' || req.method !== 'POST' ||
        (req.socket as TLSSocket).getPeerX509Certificate()?.fingerprint256 !== fingerprint(enrolled.cert) ||
        req.headers.authorization !== 'Bearer ' + grant.token) {
        res.writeHead(401).end()
        return
      }
      requests.push(input.command)
      if (receive && !receiveGranted) {
        res.writeHead(403).end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ ...input, ...identity, grantId, expiresAt: grant.expiresAt }))
    })
    const brokerPort = await new Promise<number>((resolve, reject) => {
      const server = broker!
      server.once('error', reject).listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (!address || typeof address === 'string') reject(new Error('Missing broker address'))
        else resolve(address.port)
      })
    })
    const cloudReservationGrantBroker = (role: 'source' | 'destination', workload: typeof sourceWorkload) => ({
      role, origin: 'https://127.0.0.1:' + brokerPort, ...workload, ca: brokerTls.cert, fingerprint256: fingerprint(brokerTls.cert),
      client: { ca: deviceIdentity.cert, fingerprint256: fingerprint(deviceIdentity.cert) }, enrollment,
    })
    source = await startKernelServer({ databasePath: join(dir, 'source.db'), listen: sourceListen, execution,
      projects: [target], ports: { ...ports, authorizeSourceTransfer: () => true,
        resolveSourceTransferSigner: () => ({ ...authority, privateKey }) }, policy,
      cloudReservationGrantBroker: cloudReservationGrantBroker('source', sourceWorkload) })
    const receiverOptions = { databasePath: join(dir, 'receiver.db'), listen: destinationListen, execution, projects: [],
      ports: { ...ports, authorizeDestinationTransfer: () => true,
        resolveTransferDestination: () => ({ ...authority, publicKey }) }, policy,
      cloudReservationGrantBroker: cloudReservationGrantBroker('destination', destinationWorkload) }
    receiver = await startKernelServer(receiverOptions)
    const bound = (server: NonNullable<typeof source>, certificate: string) =>
      ({ origin: 'https://127.0.0.1:' + server.address.port, certificate })
    const options = { intent, accountId, principalId: actor.principalId, grant, deviceIdentity,
      source: bound(source, sourceListen.tls.cert), destination: bound(receiver, destinationListen.tls.cert) }
    await expect(reserveKernelCloudTransfer({ ...options, source: bound(source, destinationListen.tls.cert) }))
      .rejects.toThrow('did not confirm transfers.source.fence')
    await expect(reserveKernelCloudTransfer({ ...options, grant: { ...grant, expiresAt: new Date(0).toISOString() } }))
      .rejects.toThrow('expired before transfers.source.fence')
    await expect(reserveKernelCloudTransfer({ ...options, grant: { ...grant, intent: { ...intent, intentKey: 'other' } } }))
      .rejects.toThrow('reservation is invalid')
    const otherScope = { ...intent, destination: { ...intent.destination, scope: { ...target.scope, projectId: 'other' } } }
    await expect(reserveKernelCloudTransfer({ ...options, intent: otherScope, grant: { ...grant, intent: otherScope } }))
      .rejects.toThrow('reservation is invalid')
    expect(requests).toEqual([])

    await expect(reserveKernelCloudTransfer({ ...options, accountId: '0x' + 'e'.repeat(40) }))
      .rejects.toThrow('unexpected transfer receipt for transfers.source.prove')
    await expect(reserveKernelCloudTransfer({ ...options, destination: bound(receiver, sourceListen.tls.cert) }))
      .rejects.toThrow('did not confirm transfers.destination.receive')
    expect(requests).not.toContain('transfers.destination.receive')

    const receipt = await reserveKernelCloudTransfer(options)
    expect(receipt).toEqual({ state: 'pending-import', intentKey: intent.intentKey, receiptId: expect.any(String),
      sourceReceiptId: expect.any(String), recordedAt: expect.any(String) })
    await receiver.close()
    receiver = await startKernelServer({ ...receiverOptions, execution: { mode: 'startup' } })
    const restarted = { ...options, destination: bound(receiver, destinationListen.tls.cert) }
    receiveGranted = false
    await expect(reserveKernelCloudTransfer(restarted)).rejects.toThrow('did not confirm transfers.destination.receive')
    receiveGranted = true
    await expect(reserveKernelCloudTransfer(restarted)).resolves.toEqual(receipt)
    expect(JSON.stringify(receipt)).not.toContain(grant.token)
  } finally {
    await Promise.all([source?.close(), receiver?.close()])
    if (broker?.listening) {
      broker.closeAllConnections()
      await new Promise<void>(resolve => broker!.close(() => resolve()))
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

it.skipIf(kernelModule === undefined)('admits once in real TLS Kernel, retakes a lost receipt and follows an independently admitted run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-kernel-'))
  const { certificate, keyFile } = disposableCertificate(dir)
  const { startKernelServer } = await import(pathToFileURL(kernelModule!).href) as {
    startKernelServer(config: unknown): Promise<{ address: { port: number }; close(): Promise<void> }>
  }
  const workerMarker = join(dir, 'worker-marker')
  const releaseFile = join(dir, 'release')
  const worker = "const fs=require('node:fs');fs.appendFileSync(process.argv[1],'started\\n');const timer=setInterval(()=>{if(fs.existsSync(process.argv[2])){clearInterval(timer);process.exit(0)}},20)"
  let subscriptionAllowed = true
  const kernel = await startKernelServer({
    databasePath: join(dir, 'kernel.db'), projects: [target],
    execution: { mode: 'startup', migrate: true, localWorker: { authorize: () => true,
      unsealConfiguration: (_target: unknown, _ref: string, sealed: string) => Buffer.from(sealed, 'base64').toString('utf8'),
      resolveCommand: () => ({ executable: process.execPath, cwd: dir, args: ['-e', worker, workerMarker, releaseFile] }), pollMs: 20 } },
    ports: {
      authorize: (_actor: unknown, value: typeof target) => value.scope.projectId === target.scope.projectId,
      resolveStart: (_actor: unknown, command: { params: { configurationRef: string } }) => command.params.configurationRef === 'fixture'
        ? { configurationRevisionRef: 'fixture_revision', inputRevisionRefs: [] } : null,
      sealContent: (_target: unknown, _id: string, text: string) => Buffer.from(text).toString('base64'),
    },
    policy: { authenticate: (value: string) => value === token ? actor : null,
      authorizeSubscription: () => subscriptionAllowed, authorizeEvent: () => true, allowedOrigins: [] },
    listen: { port: 0, tls: { cert: certificate, key: readFileSync(keyFile, 'utf8') } },
  })
  let ctx = await boot(dir)
  const origin = 'https://127.0.0.1:' + kernel.address.port
  const invoke = (command: string, params: object): Promise<{ receipt: { resources: { kind: string; id: string }[] } }> =>
    new Promise((resolve, reject) => {
      const outgoing = request(new URL('/v1alpha1/' + command, origin), { method: 'POST', ca: certificate,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } }, response => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
        response.on('error', reject)
      })
      outgoing.on('error', reject)
      outgoing.end(JSON.stringify({ ...target, apiVersion: 'perkos.execution/v1alpha1', requestId: randomUUID(),
        clientRequestId: randomUUID(), command, params }))
    })
  const address = { pickFolder: async () => undefined, openExternal: async () => undefined }
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime local board' })
    const binding = { ...target, runtimeProjectId: project.id, runtimeOrgId: project.orgId, principalId: actor.principalId,
      configurationRef: 'fixture', origin, token, certificate }
    writeJson(join(dir, 'kernel-execution.json'), binding)
    await ctx.plugin(KernelExecution, { dataDir: dir })
    const notices = vi.fn()
    ctx.on('kernel-execution/view-changed', projectId => {
      const file = join(dir, 'kernel-executions', readdirSync(join(dir, 'kernel-executions'))[0]!)
      notices(projectId, ctx.kernelExecution.view(projectId), readJson(file, {}))
    })
    expect(ctx.kernelExecution.view('other_project').available).toBe(false)
    const desktop = createApi(ctx, { ...address, local: true })
    const paired = createApi(ctx, { ...address, local: false, scope: 'act' })
    const first = await invoke('tasks.create', { title: 'Synthetic task', description: 'A private Kernel task' })
    const taskId = first.receipt.resources.find(item => item.kind === 'Task')!.id
    expect(() => paired.handlers['kernelExecution.start']!(project.id, taskId, 1)).toThrow()
    const original = await desktop.handlers['kernelExecution.start']!(project.id, taskId, 1) as { state: string; runId: string }
    expect(original).toMatchObject({ state: 'committed', runId: expect.any(String) })
    expect(ctx.projects.board(project.id)).toEqual([])
    const stateOf = (runId: string) => ctx.kernelExecution.view(project.id).runs.find(run => run.runId === runId)
    await vi.waitFor(() => expect(stateOf(original.runId)?.state).toBe('running'), { timeout: 6_000 })
    const attemptId = stateOf(original.runId)?.attemptId
    expect(attemptId).toEqual(expect.any(String))
    const running = { runId: original.runId, attemptId, state: 'running' }
    expect(notices).toHaveBeenCalledWith(project.id, expect.objectContaining({ runs: [expect.objectContaining(running)] }),
      expect.objectContaining({ runs: { [original.runId]: expect.objectContaining(running) } }))

    notices.mockClear()
    const journal = join(dir, 'kernel-executions', readdirSync(join(dir, 'kernel-executions'))[0]!)
    const readJournal = () => JSON.parse(readFileSync(journal, 'utf8'))
    const lastCursor = readJournal().runs[original.runId].cursor
    await invoke('tasks.create', { title: 'Unrelated event while tracking a Run', description: '' })
    await vi.waitFor(() => expect(readJournal().runs[original.runId].cursor).not.toBe(lastCursor))
    expect(notices).not.toHaveBeenCalled()

    subscriptionAllowed = false
    await vi.waitFor(() => expect(stateOf(original.runId)?.problem).toBe('access'))
    expect(notices).toHaveBeenCalledWith(project.id,
      expect.objectContaining({ runs: [expect.objectContaining({ ...running, problem: 'access' })] }),
      expect.objectContaining({ runs: { [original.runId]: expect.objectContaining({ ...running, problem: 'access' }) } }))
    subscriptionAllowed = true
    ctx.kernelExecution.follow(project.id, original.runId)
    await vi.waitFor(() => expect(stateOf(original.runId)?.problem).toBeUndefined())
    const durable = readJournal()
    expect(JSON.stringify(durable)).not.toContain(token)
    expect(durable.runs[original.runId].cursor).toEqual(expect.any(String))
    desktop.dispose()
    paired.dispose()
    await ctx.fiber.dispose()

    // Keep the durable cursor but restore the pending admission to model a reply lost before the receipt was recorded.
    const key = createHash('sha256').update(JSON.stringify([target.scope, target.authority, actor.principalId, 'fixture', taskId, 1])).digest('hex')
    durable.admissions[key] = { taskId, taskRevision: 1, state: 'pending' }
    writeJson(journal, durable)
    writeFileSync(releaseFile, 'release')
    ctx = await boot(dir)
    await ctx.plugin(KernelExecution, { dataDir: dir })
    expect(await ctx.kernelExecution.start(project.id, taskId, 1)).toEqual(original)
    await vi.waitFor(() => expect(stateOf(original.runId)).toMatchObject({ runId: original.runId, attemptId, state: 'succeeded' }), { timeout: 6_000 })
    expect(readFileSync(workerMarker, 'utf8').trim().split('\n')).toEqual(['started'])

    const other = await invoke('tasks.create', { title: 'Admitted from another client', description: '' })
    const otherTask = other.receipt.resources.find(item => item.kind === 'Task')!.id
    const independent = await invoke('runs.start', { taskId: otherTask, expectedTaskRevision: 1, configurationRef: 'fixture',
      inputRefs: [], retryOfRunId: null, retryPolicy: { mode: 'manual', maxAttempts: 1 } })
    const externalRun = independent.receipt.resources.find(item => item.kind === 'Run')!.id
    const externalAttempt = independent.receipt.resources.find(item => item.kind === 'Attempt')!.id
    ctx.kernelExecution.follow(project.id, externalRun)
    await vi.waitFor(() => expect(stateOf(externalRun)).toMatchObject({ runId: externalRun, attemptId: externalAttempt, state: 'succeeded' }), { timeout: 6_000 })
    expect(readFileSync(workerMarker, 'utf8').trim().split('\n')).toEqual(['started', 'started'])

    await ctx.fiber.dispose()
    const stale = JSON.parse(readFileSync(journal, 'utf8'))
    stale.runs[externalRun] = { runId: externalRun, state: 'queued', cursor: 'invalid_retained_cursor' }
    writeJson(journal, stale)
    ctx = await boot(dir)
    await ctx.plugin(KernelExecution, { dataDir: dir })
    await vi.waitFor(() => expect(stateOf(externalRun)?.problem).toBe('cursor'))
    ctx.kernelExecution.follow(project.id, externalRun, true)
    await vi.waitFor(() => expect(stateOf(externalRun)).toMatchObject({ runId: externalRun, attemptId: externalAttempt, state: 'succeeded' }))
  } finally {
    if (!existsSync(releaseFile)) writeFileSync(releaseFile, 'release')
    await ctx.fiber.dispose()
    await kernel.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 25_000)

it.each([
  'exact checkpoint', 'legacy acknowledgement', 'wrong request', 'wrong stream', 'wrong protocol version', 'terminal before checkpoint',
])('handles a reconnect with %s without admitting another Run', async (outcome) => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-kernel-checkpoint-'))
  const { certificate, keyFile } = disposableCertificate(dir)
  const ctx = await boot(dir)
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Checkpoint test project' })
  const version = 'perkos.execution/v1alpha1'
  const runId = 'checkpoint-run'
  const attemptId = 'checkpoint-attempt'
  const streamId = 'checkpoint-stream'
  const start = vi.fn()
  const server = createServer({ cert: certificate, key: readFileSync(keyFile), minVersion: 'TLSv1.3' }, (request, response) => {
    start(request.url)
    response.writeHead(500).end()
  })
  const ws = new WebSocketServer({ server, path: '/v1alpha1/events' })
  const visits: { socket: WebSocket; requestId: string; after: unknown; requestedCheckpoint: unknown; closed: boolean }[] = []
  ws.on('connection', socket => {
    socket.once('message', raw => {
      const payload = JSON.parse(raw.toString())
      const visit = { socket, requestId: payload.requestId, after: payload.afterCursor,
        requestedCheckpoint: payload.replayCheckpoint, closed: false }
      visits.push(visit)
      socket.once('close', () => { visit.closed = true })
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const ack = (visit: typeof visits[number], negotiated = false) => ({
    apiVersion: version, type: 'subscribed', requestId: visit.requestId, streamId, cursor: visit.after,
    ...(negotiated ? { replayCheckpoint: true } : {}),
  })
  const event = (sequence: number, state: string, tracked = runId) => ({
    type: 'event', event: { ...target, apiVersion: version, type: 'run.state_changed', streamId, runId: tracked, attemptId,
      taskId: 'checkpoint-task', sequence: String(sequence), cursor: 'cursor-' + sequence, payload: { state } },
  })
  const send = (visit: typeof visits[number], frame: object) => visit.socket.send(JSON.stringify(frame))
  const view = () => ctx.kernelExecution.view(project.id)
  const run = () => view().runs[0]
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing loopback address')
    writeJson(join(dir, 'kernel-execution.json'), { ...target, runtimeProjectId: project.id, runtimeOrgId: project.orgId,
      principalId: actor.principalId, configurationRef: 'fixture', origin: 'https://127.0.0.1:' + address.port, token, certificate })
    await ctx.plugin(KernelExecution, { dataDir: dir })
    ctx.kernelExecution.follow(project.id, runId)
    await vi.waitFor(() => expect(visits).toHaveLength(1))
    const first = visits[0]!
    expect(first.after).toBeNull()
    send(first, ack(first))
    send(first, event(1, 'running'))
    await vi.waitFor(() => expect(run()).toEqual({ runId, attemptId, state: 'running', problem: undefined }))
    first.socket.terminate()
    await vi.waitFor(() => expect(run()).toEqual({ runId, attemptId, state: 'running', problem: 'connection' }))

    await vi.waitFor(() => expect(visits).toHaveLength(2), { timeout: 5_000 })
    const next = visits[1]!
    expect(next).toMatchObject({ after: 'cursor-1', requestedCheckpoint: true })
    if (outcome === 'legacy acknowledgement') {
      send(next, ack(next))
      await vi.waitFor(() => expect(run()).toEqual({ runId, attemptId, state: 'running', problem: undefined }))
    } else {
      const directory = join(dir, 'kernel-executions')
      const journal = join(directory, readdirSync(directory)[0]!)
      const durableRun = () => JSON.parse(readFileSync(journal, 'utf8')).runs[runId]
      const notices: (string | undefined)[] = []
      ctx.on('kernel-execution/view-changed', (id) => {
        if (id === project.id) notices.push(run()?.problem)
      })
      send(next, ack(next, true))
      send(next, event(2, 'succeeded', 'unrelated-run'))
      await vi.waitFor(() => expect(durableRun().cursor).toBe('cursor-2'))
      expect(run()).toEqual({ runId, attemptId, state: 'running', problem: 'connection' })
      send(next, event(3, 'reconciling'))
      await vi.waitFor(() => expect(durableRun().cursor).toBe('cursor-3'))
      expect(run()).toEqual({ runId, attemptId, state: 'reconciling', problem: 'connection' })
      expect(notices).not.toContain(undefined)

      const checkpoint = { apiVersion: version, type: 'caught-up', requestId: next.requestId, streamId }
      if (outcome === 'exact checkpoint') {
        send(next, checkpoint)
        await vi.waitFor(() => expect(run()).toEqual({ runId, attemptId, state: 'reconciling', problem: undefined }))
        expect(durableRun().cursor).toBe('cursor-3')
      } else if (outcome === 'terminal before checkpoint') {
        send(next, event(4, 'succeeded'))
        await vi.waitFor(() => expect(run()).toEqual({ runId, attemptId, state: 'succeeded', problem: undefined }))
        await vi.waitFor(() => expect(next.closed).toBe(true))
      } else {
        const invalid = outcome === 'wrong request' ? { requestId: first.requestId }
          : outcome === 'wrong stream' ? { streamId: 'another-stream' }
            : { apiVersion: 'perkos.execution/unknown' }
        send(next, { ...checkpoint, ...invalid })
        await vi.waitFor(() => expect(next.closed).toBe(true))
        expect(run()).toEqual({ runId, attemptId, state: 'reconciling', problem: 'cursor' })
        expect(durableRun().cursor).toBe('cursor-3')
      }
    }
    expect(view().admissions).toEqual([])
    expect(start).not.toHaveBeenCalled()
  } finally {
    await ctx.fiber.dispose()
    for (const socket of ws.clients) socket.terminate()
    await new Promise<void>(resolve => ws.close(() => resolve()))
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)

it.skipIf(!kernelModule || (process.platform !== 'darwin' && process.platform !== 'linux'))(
  'follows a worker across lost observation and recovery over real Kernel TLS without starting it', async () => {
    await followLocalWorker('recover observation')
  }, 25_000)

it.skipIf(!kernelModule || (process.platform !== 'darwin' && process.platform !== 'linux'))(
  'recovers a confirmed worker exit over real Kernel TLS and waits for an explicit retry', async () => {
    await followLocalWorker('confirm exit')
  }, 25_000)

async function followLocalWorker(scenario: 'recover observation' | 'confirm exit') {
    const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-kernel-reobserve-'))
    const { certificate, keyFile } = disposableCertificate(dir)
    const { startKernelServer } = await import(pathToFileURL(kernelModule!).href) as {
      startKernelServer(config: unknown): Promise<{ address: { port: number }; secure: boolean; close(): Promise<void> }>
    }
    const databasePath = join(dir, 'worker.db')
    const marker = join(dir, 'worker-marker')
    const release = join(dir, 'release')
    const stop = join(dir, 'stop')
    const sentSignal = join(dir, 'worker-sent-signal')
    const supervisorFile = join(kernelModule!, '..', 'execution', 'local-worker-process.js')
    const worker = `
      const fs = require('node:fs')
      const [marker, release, stop, sentSignal, runId] = process.argv.slice(1)
      const directory = process.cwd()
      fs.appendFileSync(marker, JSON.stringify({ pid: process.pid, supervisor: process.ppid, runId }) + '\\n')
      setInterval(() => {
        if (fs.existsSync(stop)) {
          fs.writeFileSync(sentSignal, runId)
          process.kill(process.pid, 'SIGKILL')
        }
        if (fs.existsSync(release) || !fs.existsSync(directory)) process.exit(0)
      }, 20)
    `
    const resolveCommand = vi.fn(({ runId }: { runId: string }) => ({ executable: process.execPath, cwd: dir,
      args: ['-e', worker, marker, release, stop, sentSignal, runId] }))
    function startKernel(migrate: boolean, port: number) {
      return startKernelServer({ databasePath, projects: [target],
        execution: { mode: 'startup', migrate, localWorker: { authorize: () => true, resolveCommand,
          unsealConfiguration: (_target: unknown, _ref: string, sealed: string) => Buffer.from(sealed, 'base64').toString('utf8'), pollMs: 20 } },
        ports: {
          authorize: (_actor: unknown, value: typeof target) => value.scope.projectId === target.scope.projectId,
          resolveStart: (_actor: unknown, command: { params: { configurationRef: string } }) => command.params.configurationRef === 'fixture'
            ? { configurationRevisionRef: 'fixture_revision', inputRevisionRefs: [] } : null,
          sealContent: (_target: unknown, _id: string, text: string) => Buffer.from(text).toString('base64'),
        },
        policy: { authenticate: (value: string) => value === token ? actor : null,
          authorizeSubscription: () => true, authorizeEvent: () => true, allowedOrigins: [] },
        listen: { host: '127.0.0.1', port, tls: { cert: certificate, key: readFileSync(keyFile, 'utf8') } },
      })
    }
    const ctx = await boot(dir)
    let kernel: Awaited<ReturnType<typeof startKernel>> | undefined
    let stopped = false
    let fixtureWorker: { supervisor: number; pid: number } | undefined

    function verifiedSupervisorState() {
      const pid = fixtureWorker?.supervisor
      if (pid === undefined || !Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === fixtureWorker?.pid || !process.getuid) return
      try {
        const parsed = execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'pid=,ppid=,uid=,state=,command='],
          { encoding: 'utf8' }).trim().match(/^([0-9]+)\s+([0-9]+)\s+([0-9]+)\s+(\S+)\s+(.*)$/)
        if (!parsed || Number(parsed[1]) !== pid || Number(parsed[2]) !== process.pid || Number(parsed[3]) !== process.getuid()
            || parsed[5] !== `${process.execPath} ${supervisorFile} ${databasePath}`) return
        return parsed[4]
      } catch { return undefined }
    }

    function signal(action: 'SIGSTOP' | 'SIGCONT') {
      expect(verifiedSupervisorState(), 'signal target must be this fixture’s child with its exact database').toBeDefined()
      expect(process.kill(fixtureWorker!.supervisor, action)).toBe(true)
    }

    try {
      kernel = await startKernel(true, 0)
      expect(kernel.secure).toBe(true)
      const port = kernel.address.port
      const origin = 'https://127.0.0.1:' + port
      function invoke(command: string, params: object, clientRequestId: string = randomUUID()): Promise<{
        receipt: { receiptId: string; resources: { kind: string; id: string }[] }; status: number;
      }> {
        return new Promise((resolve, reject) => {
          const outgoing = request(new URL('/v1alpha1/' + command, origin), { method: 'POST', ca: certificate,
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } }, response => {
            const chunks: Buffer[] = []
            response.on('data', chunk => chunks.push(chunk))
            response.on('end', () => resolve({ ...JSON.parse(Buffer.concat(chunks).toString('utf8')), status: response.statusCode }))
            response.on('error', reject)
          })
          outgoing.on('error', reject)
          outgoing.end(JSON.stringify({ ...target, apiVersion: 'perkos.execution/v1alpha1', requestId: randomUUID(),
            clientRequestId, command, params }))
        })
      }

      const created = await invoke('tasks.create', { title: 'Synthetic recovery observer', description: '' })
      expect(created.status).toBe(200)
      const taskId = created.receipt.resources.find(resource => resource.kind === 'Task')!.id
      const firstParams = { taskId, expectedTaskRevision: 1, configurationRef: 'fixture',
        inputRefs: [], retryOfRunId: null, retryPolicy: { mode: 'manual', maxAttempts: 1 } }
      const admitted = await invoke('runs.start', firstParams, 'original-start')
      expect(admitted.status).toBe(200)
      const runId = admitted.receipt.resources.find(resource => resource.kind === 'Run')!.id
      const attemptId = admitted.receipt.resources.find(resource => resource.kind === 'Attempt')!.id
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Synthetic Runtime observer' })
      writeJson(join(dir, 'kernel-execution.json'), { ...target, runtimeProjectId: project.id, runtimeOrgId: project.orgId,
        principalId: actor.principalId, configurationRef: 'fixture', origin, token, certificate })
      await ctx.plugin(KernelExecution, { dataDir: dir })
      ctx.kernelExecution.follow(project.id, runId)
      const reported = () => ctx.kernelExecution.view(project.id).runs[0]
      const identity = { runId, attemptId }
      await vi.waitFor(() => expect(reported()).toEqual({ ...identity, state: 'running' }), { timeout: 5_000 })
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true))
      fixtureWorker = JSON.parse(readFileSync(marker, 'utf8').trim())
      if (scenario === 'confirm exit') {
        await kernel.close()
        kernel = undefined
        await vi.waitFor(() => expect(reported()).toEqual({ ...identity, state: 'running', problem: 'connection' }))

        // Only the synthetic worker receives the signal. Its surviving supervisor records the exit.
        writeFileSync(stop, '')
        const database = new DatabaseSync(databasePath, { readOnly: true })
        try {
          const state = database.prepare('SELECT state, generation FROM kx_local_workers WHERE attempt_id=?')
          await vi.waitFor(() => expect(state.get(attemptId)).toEqual({ state: 'failed', generation: 1 }))
          expect(readFileSync(sentSignal, 'utf8')).toBe(runId)
          expect(reported()).toEqual({ ...identity, state: 'running', problem: 'connection' })

          kernel = await startKernel(false, port)
          const failed = { ...identity, state: 'failed' }
          await vi.waitFor(() => expect(reported()).toEqual(failed), { timeout: 6_000 })
          expect((await invoke('runs.start', firstParams, 'original-start')).receipt).toEqual(admitted.receipt)
          const launches = () => readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line).runId)
          const admissions = () => database.prepare("SELECT receipt_id FROM kx_receipts WHERE command='runs.start' ORDER BY recorded_ms").all()
          expect(admissions()).toEqual([{ receipt_id: admitted.receipt.receiptId }])
          expect(resolveCommand).toHaveBeenCalledTimes(1)
          expect(launches()).toEqual([runId])

          rmSync(stop)
          const retry = await invoke('runs.start', { ...firstParams, expectedTaskRevision: 3, retryOfRunId: runId }, 'explicit-retry')
          expect(retry.status).toBe(200)
          const retryRunId = retry.receipt.resources.find(resource => resource.kind === 'Run')!.id
          const retryAttemptId = retry.receipt.resources.find(resource => resource.kind === 'Attempt')!.id
          expect(retryRunId).not.toBe(runId)
          expect(retryAttemptId).not.toBe(attemptId)
          expect(database.prepare('SELECT retry_of_run_id FROM kx_runs WHERE run_id=?').get(retryRunId))
            .toEqual({ retry_of_run_id: runId })
          ctx.kernelExecution.follow(project.id, retryRunId)
          writeFileSync(release, '')
          const succeeded = { runId: retryRunId, attemptId: retryAttemptId, state: 'succeeded' }
          await vi.waitFor(() => expect(ctx.kernelExecution.view(project.id)).toEqual({ available: true,
            runs: [failed, succeeded], admissions: [] }), { timeout: 5_000 })
          expect(admissions()).toEqual([{ receipt_id: admitted.receipt.receiptId }, { receipt_id: retry.receipt.receiptId }])
          expect(resolveCommand).toHaveBeenCalledTimes(2)
          expect(launches()).toEqual([runId, retryRunId])
        } finally { database.close() }
        return
      }

      signal('SIGSTOP')
      stopped = true
      await vi.waitFor(() => expect(verifiedSupervisorState()).toMatch(/^T/))

      await kernel.close()
      kernel = undefined
      await vi.waitFor(() => expect(reported()).toEqual({ ...identity, state: 'running', problem: 'connection' }))
      const journal = new DatabaseSync(databasePath)
      try {
        expect(journal.prepare("UPDATE kx_local_workers SET observed_ms=0 WHERE attempt_id=? AND generation=1 AND state='accepted'")
          .run(attemptId).changes).toBe(1)
      } finally { journal.close() }
      kernel = await startKernel(false, port)
      await vi.waitFor(() => expect(reported()).toEqual({ ...identity, state: 'reconciling' }), { timeout: 6_000 })
      signal('SIGCONT')
      stopped = false
      await vi.waitFor(() => expect(reported()).toEqual({ ...identity, state: 'running' }), { timeout: 5_000 })
      writeFileSync(release, '')
      await vi.waitFor(() => expect(reported()).toEqual({ ...identity, state: 'succeeded' }), { timeout: 5_000 })
      expect(ctx.kernelExecution.view(project.id)).toEqual({ available: true, runs: [{ ...identity, state: 'succeeded' }], admissions: [] })
      expect(resolveCommand).toHaveBeenCalledOnce()
      expect(readFileSync(marker, 'utf8').trim().split('\n')).toHaveLength(1)
      const receipts = new DatabaseSync(databasePath, { readOnly: true })
      try {
        expect(receipts.prepare("SELECT receipt_id FROM kx_receipts WHERE command='runs.start'").all())
          .toEqual([{ receipt_id: admitted.receipt.receiptId }])
      } finally { receipts.close() }
      await vi.waitFor(() => expect(verifiedSupervisorState()).toBeUndefined())
      console.log(JSON.stringify({ point: 27, runtimeWss: {
        sameRun: true, sameAttempt: true, workerLaunches: 1, kernelAdmissionReceipts: 1, runtimeAdmissions: 0,
        localTls: true, states: ['running', 'last confirmed running (connection)', 'reconciling', 'running', 'succeeded'],
      } }))
    } finally {
      if (stopped && verifiedSupervisorState() !== undefined) signal('SIGCONT')
      if (!existsSync(release)) writeFileSync(release, '')
      await ctx.fiber.dispose()
      await kernel?.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
}

it('recovers the exact Cloud admission and history after replay, idle revocation and a denied subscription', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-kernel-cloud-board-'))
  const ca = disposableCertificate(dir)
  const keyFile = join(dir, 'cloud.key')
  const csr = join(dir, 'cloud.csr')
  const certFile = join(dir, 'cloud.crt')
  const extFile = join(dir, 'cloud.ext')
  writeFileSync(extFile, 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:false\n')
  execFileSync('openssl', ['req', '-new', '-nodes', '-newkey', 'rsa:2048', '-subj', '/CN=Cloud Kernel',
    '-keyout', keyFile, '-out', csr], { stdio: 'ignore' })
  execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', join(dir, 'tls.crt'), '-CAkey', ca.keyFile,
    '-CAcreateserial', '-days', '1', '-extfile', extFile, '-out', certFile], { stdio: 'ignore' })
  const certificate = readFileSync(certFile, 'utf8')
  let ctx = await boot(dir)
  const version = 'perkos.execution/v1alpha1'
  const cloud = { ...target, authority: { authorityId: 'cloud_kernel', authorityEpoch: 2 } }
  const profileFile = join(dir, 'kernel-cloud-board.json')
  const account: AccountView = { chain: 'evm', wallet: '0x' + 'a'.repeat(40), signedInAt: 1 }
  let credential: string | undefined = token
  const rotated = 'rotated-' + randomBytes(24).toString('hex')
  const renewed = 'renewed-' + randomBytes(24).toString('hex')
  const gets = vi.fn(async () => credential)
  const keychain = { storesKeyOnSameDisk: () => false, available: async () => true, get: gets } as unknown as Secrets
  const requests: Record<string, unknown>[] = []
  let fenceAtSend: unknown
  const serverTokens: (string | undefined)[] = []
  const subscriptionTokens: unknown[] = []
  const subscriptionCursors: unknown[] = []
  const closedSubscriptions: number[] = []
  let lastSocket: import('ws').WebSocket | undefined
  let lastRequest: string | undefined
  const event = (sequence: number, state: string, runId = 'cloud-run') => ({ type: 'event', event: {
    ...cloud, apiVersion: version, type: 'run.state_changed', streamId: 'cloud-stream', runId,
    attemptId: 'cloud-attempt', taskId: 'cloud-task', sequence: String(sequence), cursor: 'cursor-' + sequence,
    payload: { state },
  } })
  const serverFrame = (message: object): Buffer => {
    const payload = Buffer.from(JSON.stringify(message))
    const header = payload.length < 126
      ? Buffer.from([0x81, payload.length])
      : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff])
    return Buffer.concat([header, payload])
  }
  const secured = createServer({ cert: certificate, key: readFileSync(keyFile), minVersion: 'TLSv1.3' }, async (incoming, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
    const command = JSON.parse(Buffer.concat(chunks).toString('utf-8'))
    requests.push(command)
    fenceAtSend = ctx.projects.task(commandCard)
    serverTokens.push(incoming.headers.authorization)
    if (requests.length === 1) { incoming.socket.destroy(); return }
    if (requests.length === 2) credential = undefined
    response.end(JSON.stringify({ apiVersion: version, requestId: command.requestId,
      receipt: { ...cloud, kind: 'ExecutionCommandReceipt', command: 'runs.start', clientRequestId: command.clientRequestId,
        actorPrincipalId: actor.principalId, receiptId: 'receipt-cloud', status: 'committed', eventCursor: 'cursor-1',
        resources: [{ kind: 'Task', id: 'cloud-task', revision: 2 }, { kind: 'Run', id: 'cloud-run' }, { kind: 'Attempt', id: 'cloud-attempt' }] } }))
  })
  const ws = new WebSocketServer({ server: secured, path: '/v1alpha1/events' })
  ws.on('connection', (socket, incoming) => socket.on('message', input => {
    const subscribe = JSON.parse(input.toString())
    const count = subscriptionTokens.push(subscribe.token)
    subscriptionCursors.push(subscribe.afterCursor)
    lastRequest = subscribe.requestId
    const ack = { type: 'subscribed', apiVersion: version, requestId: subscribe.requestId,
      cursor: subscribe.afterCursor, streamId: 'cloud-stream' }
    lastSocket = socket
    socket.once('close', () => closedSubscriptions.push(count))
    if (count === 1) {
      const page = Array.from({ length: 64 }, (_, i) => event(i + 2, 'running', i === 63 ? 'cloud-run' : 'another-run'))
      incoming.socket.write(Buffer.concat([ack, ...page].map(serverFrame)))
    } else socket.send(JSON.stringify(ack))
  }))
  await new Promise<void>(resolve => secured.listen(0, '127.0.0.1', resolve))
  const address = secured.address()
  if (!address || typeof address === 'string') throw new Error('Missing loopback address')
  const origin = 'https://127.0.0.1:' + address.port
  let commandCard = ''
  const signIn = () => {
    ctx.provide('account')
    ctx.set('account', { get: () => account } as unknown as Account)
  }
  try {
    const local = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Local authority board' })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cloud authority board' }, true)
    const card = ctx.projects.createTask({ projectId: project.id, name: 'Synthetic Cloud card', prompt: 'local brief',
      ownerNode: ctx.nodes.self().id })
    commandCard = card.id
    const enrollment = { runtimeProjectId: project.id, runtimeOrgId: project.orgId, localTaskId: card.id,
      planningRevision: ctx.projects.planningRevision(card), kernelTaskId: 'cloud-task', kernelTaskRevision: 1,
      accountId: account.wallet, principalId: actor.principalId, configurationRef: 'fixture', origin, certificate, target: cloud }
    writeJson(profileFile, enrollment)
    writeJson(join(dir, 'kernel-execution.json'), { ...target, runtimeProjectId: local.id, runtimeOrgId: local.orgId,
      principalId: actor.principalId, configurationRef: 'existing-local', origin, token, certificate })
    expect(await readCloudBoardEnrollment(dir, ctx.secrets).catch(() => 'unsafe key store')).toBe('unsafe key store')
    const bound = (await readCloudBoardEnrollment(dir, keychain))!
    expect(gets).toHaveBeenCalledWith('kernel-cloud-board/' + bound.intent + '/token')
    signIn()
    const loadCloudBoard = () => readCloudBoardEnrollment(dir, keychain)
    await ctx.plugin(KernelExecution, { dataDir: dir, cloudBoard: bound, loadCloudBoard })
    const grant: LinkPermission = { projects: 'all', agents: 'all', may: [...LINK_ACTIONS], givenAt: 1, givenBy: 'person', completed: 0 }
    const link = (method: string, ...args: unknown[]) => linkCall(ctx, grant, method, args)
    const scope = 'project:' + project.id
    expect(ctx.projects.localWorkflowOrigin(project.id)).toBe(true)
    expect(ctx.projects.localWorkflowOrigin(local.id)).toBe(false)
    expect(link('projects.list').filter?.(ctx.projects.list())).toEqual([expect.objectContaining({ id: local.id })])
    expect(link('projects.adopt', project).allowed).toBe(false)
    expect(link('oplog.apply', scope).allowed).toBe(false)
    expect(link('tasks.start', card.id).allowed).toBe(false)
    expect(linkEvent(ctx, grant, { type: 'oplog', scope })).toBeUndefined()
    const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
    const desktop = createApi(ctx, { ...host, local: true })
    const paired = createApi(ctx, { ...host, local: false, scope: 'coordinate' })
    expect(() => paired.handlers['kernelExecution.startCloudBoard']!(project.id, card.id, bound.intent)).toThrow()
    expect(await desktop.handlers['kernelExecution.cloudBoard']!(project.id, card.id)).toEqual({ state: 'ready', revision: bound.intent })
    const start = () => desktop.handlers['kernelExecution.startCloudBoard']!(project.id, card.id, bound.intent)
    const fullSync = vi.spyOn(ctx.db, 'withFullSync')
    expect(await Promise.all([start(), start()])).toEqual([
      { state: 'pending', revision: bound.intent }, { state: 'pending', revision: bound.intent },
    ])
    expect(fullSync).toHaveBeenCalledTimes(1)
    expect(ctx.db.database.prepare('PRAGMA synchronous').get()).toMatchObject({ synchronous: 1 })
    expect(fenceAtSend).toMatchObject({ cloudRunIntent: bound.intent, status: 'Backlog', dispatchState: 'held' })
    expect(requests).toHaveLength(1)
    expect(serverTokens).toEqual(['Bearer ' + token])
    expect(JSON.stringify(requests)).not.toContain(card.prompt)
    const localWork = Object.assign(Object.create(Work.prototype), {
      ctx, braked: () => false, requireDiskSpace: () => {}, editingTask: () => false,
      logStartRefused: () => {},
    }) as Work
    Object.defineProperty(localWork, 'freshChecks', { value: new Map() })
    expect(() => localWork.start(card.id)).toThrow('reserved for Kernel Cloud')
    expect(localWork.startReadyStage(card.id, () => true, card)).toBeUndefined()
    expect(readyToRoute(ctx.projects.board(project.id))).toEqual([])
    expect(() => ctx.projects.decide(card.id, { status: 'Done', approval: true })).toThrow('reserved for Kernel Cloud')
    expect(ctx.projects.task(card.id)).toMatchObject({ status: 'Backlog', dispatchState: 'held' })
    expect(() => ctx.projects.removeTask(card.id)).toThrow('holds a Cloud execution receipt')
    expect(() => ctx.projects.remove(project.id)).toThrow('holds a Cloud execution receipt')
    await expect(desktop.handlers['tasks.remove']!(card.id)).rejects.toThrow('holds a Cloud execution receipt')
    expect(() => desktop.handlers['projects.remove']!(project.id)).toThrow('holds a Cloud execution receipt')
    writeJson(profileFile, { ...enrollment, configurationRef: 'changed' })
    const changed = (await loadCloudBoard())!
    expect(await ctx.kernelExecution.cloudBoardView(project.id, card.id)).toEqual({ state: 'unavailable' })
    await expect(start()).rejects.toThrow('binding changed')
    await expect(ctx.kernelExecution.startCloudBoard(project.id, card.id, changed.intent)).rejects.toThrow('binding changed')
    writeJson(profileFile, enrollment)
    credential = undefined
    await expect(start()).rejects.toThrow('binding changed')
    expect(requests).toHaveLength(1)
    credential = rotated
    expect(ctx.kernelExecution.view(local.id).available).toBe(true)
    expect(ctx.kernelExecution.view(local.id).admissions).toEqual([])
    desktop.dispose()
    paired.dispose()
    await ctx.fiber.dispose()

    ctx = await boot(dir)
    signIn()
    await ctx.plugin(KernelExecution, { dataDir: dir, cloudBoard: await loadCloudBoard(), loadCloudBoard })
    expect((await ctx.kernelExecution.cloudBoardView(project.id, card.id))?.state).toBe('pending')
    expect(await ctx.kernelExecution.startCloudBoard(project.id, card.id, bound.intent)).toEqual({ state: 'unavailable' })
    expect((await ctx.kernelExecution.cloudBoardView(project.id, card.id))?.state).toBe('unavailable')
    const journalPath = join(dir, 'kernel-executions', 'cloud-' + bound.intent + '.json')
    expect(readFileSync(journalPath, 'utf8')).toContain('"state": "pending"')
    expect(subscriptionTokens).toEqual([])
    credential = rotated
    expect(await ctx.kernelExecution.startCloudBoard(project.id, card.id, bound.intent)).toMatchObject({
      state: 'committed', receiptId: 'receipt-cloud', run: { runId: 'cloud-run', attemptId: 'cloud-attempt' },
    })
    expect(requests).toHaveLength(3)
    expect(requests.map(command => command.clientRequestId)).toEqual([bound.intent, bound.intent, bound.intent])
    expect(requests.every(command => JSON.stringify(command.params) === JSON.stringify(requests[0]?.params))).toBe(true)
    expect(serverTokens).toEqual(['Bearer ' + token, 'Bearer ' + rotated, 'Bearer ' + rotated])
    const view = () => ctx.kernelExecution.cloudBoardView(project.id, card.id)
    await vi.waitFor(async () => expect((await view())?.run).toMatchObject({ state: 'running', problem: undefined }))
    expect(subscriptionTokens).toEqual([rotated])
    const saved = readFileSync(journalPath, 'utf8')
    expect(JSON.parse(saved).runs['cloud-run']).toMatchObject({ cursor: 'cursor-65', sequence: '65' })
    expect(saved).not.toContain(token)
    expect(saved).not.toContain(rotated)

    credential = undefined
    expect(await view()).toEqual({ state: 'unavailable' })
    await vi.waitFor(() => expect(closedSubscriptions).toContain(1))
    expect(readFileSync(journalPath, 'utf8')).toBe(saved)
    credential = rotated
    expect(await view()).toMatchObject({ receiptId: 'receipt-cloud', run: { state: 'running', problem: 'connection' } })
    await vi.waitFor(() => expect(subscriptionTokens).toEqual([rotated, rotated]), { timeout: 4500 })
    expect((await view())?.run).toMatchObject({ state: 'running', problem: 'connection' })
    lastSocket!.send(JSON.stringify(event(66, 'running')))
    await vi.waitFor(async () => expect((await view())?.run).toMatchObject({ state: 'running', problem: undefined }))

    credential = token
    expect((await view())?.run).toMatchObject({ state: 'running', problem: 'connection' })
    await vi.waitFor(() => expect(closedSubscriptions).toContain(2))
    await vi.waitFor(() => expect(subscriptionTokens).toEqual([rotated, rotated, token]), { timeout: 4500 })
    expect((await view())?.run).toMatchObject({ state: 'running', problem: 'connection' })

    // The provider withdraws permission while the old token is still current in the local keychain.
    lastSocket!.send(JSON.stringify({ kind: 'ExecutionProtocolError', apiVersion: version, requestId: lastRequest,
      error: { code: 'UNAUTHENTICATED' } }))
    await vi.waitFor(async () => expect(await view()).toMatchObject({ state: 'committed', receiptId: 'receipt-cloud',
      run: { runId: 'cloud-run', attemptId: 'cloud-attempt', state: 'running', problem: 'access' },
    }))
    const reopened = createApi(ctx, { ...host, local: true })
    try {
      const recover = () => reopened.handlers['kernelExecution.startCloudBoard']!(project.id, card.id, bound.intent)
      credential = undefined
      await expect(recover()).rejects.toThrow('binding changed')
      credential = renewed
      expect((await view())?.run?.problem).toBe('access')
      expect(subscriptionTokens).toHaveLength(3)
      await Promise.all([recover(), recover()])
      await vi.waitFor(() => expect(subscriptionTokens).toEqual([rotated, rotated, token, renewed]), { timeout: 4500 })
      expect(subscriptionCursors.at(-1)).toBe('cursor-66')
      await vi.waitFor(async () => expect(await view()).toMatchObject({
        state: 'committed', receiptId: 'receipt-cloud',
        run: { runId: 'cloud-run', attemptId: 'cloud-attempt', state: 'running', problem: 'connection' },
      }))
      lastSocket!.send(JSON.stringify(event(67, 'succeeded')))
      await vi.waitFor(async () => expect(await view()).toMatchObject({
        state: 'committed', receiptId: 'receipt-cloud',
        run: { runId: 'cloud-run', attemptId: 'cloud-attempt', state: 'succeeded', problem: undefined },
      }))
      expect(requests).toHaveLength(3)
    } finally {
      reopened.dispose()
    }
    expect(ctx.projects.task(card.id)).toMatchObject({ status: 'Backlog', dispatchState: 'held', cloudRunIntent: bound.intent })
    expect(ctx.kernelExecution.view(local.id).runs).toEqual([])
    const journal = readFileSync(journalPath, 'utf8')
    expect(journal).not.toContain(token)
    expect(journal).not.toContain(rotated)
    expect(journal).not.toContain(renewed)
  } finally {
    await ctx.fiber.dispose()
    ws.close()
    await new Promise<void>(resolve => secured.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)


it.each(['manual', 'account'])('separates scoped Cloud admission and following across a Runtime restart (%s)', async mode => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-kernel-scoped-follow-'))
  const { certificate, keyFile } = disposableCertificate(dir)
  let ctx = await boot(dir)
  const version = 'perkos.execution/v1alpha1'
  const cloud = { ...target, authority: { authorityId: 'scoped_cloud_kernel', authorityEpoch: 2 } }
  const account: AccountView = { chain: 'evm', wallet: '0x' + 'b'.repeat(40), signedInAt: 1 }
  const ids = { taskId: 'scoped-task', runId: 'scoped-run', attemptId: 'scoped-attempt' }
  const startRequestId = 's' + randomBytes(32).toString('base64url').slice(1)
  const startToken = 'pks_start_' + randomBytes(32).toString('base64url')
  const followToken = 'pks_follow_' + randomBytes(32).toString('base64url')
  const stored = new Map<string, string>()
  const keychain = { storesKeyOnSameDisk: () => false, available: async () => true, get: async (key: string) => stored.get(key),
    set: async (key: string, value: string) => { stored.set(key, value) }, delete: (key: string) => { stored.delete(key) } } as unknown as Secrets
  const approval = { bindingId: 'selected-binding', approvalId: 'selected-approval' }
  let activeAccount: AccountView | undefined = account
  let issuedStartId = startRequestId
  let issuedTarget: string
  let issuedFollow = followToken
  let denyFollow: string | undefined
  const mint = vi.fn<Account['cloudExecutionGrant']>(async (action: CloudExecutionGrantAction) => ({
    startRequestId: issuedStartId, targetDigest: issuedTarget, token: action === 'start' ? startToken : issuedFollow, expiresAt: Date.now() + 90_000,
  }))
  const artifact = vi.fn<Account['cloudReviewArtifact']>(async (_account, request) => {
    const text = 'Fixture plan at revision ' + request.reviewRevision
    return {
      apiVersion: version, kind: 'ExecutionReviewArtifact', requestId: request.requestId,
      runId: ids.runId, attemptId: ids.attemptId, stepId: request.stepId, reviewId: 'review',
      reviewApprovalId: request.reviewApprovalId, reviewRevision: request.reviewRevision, part: request.part,
      digest: 'sha256:' + createHash('sha256').update(text).digest('hex'), mediaType: 'text/markdown; charset=utf-8', text,
    }
  })
  const accountPort = { get: () => activeAccount, device: () => ({ deviceId: 'desktop-device' }), cloudExecutionGrant: mint,
    cloudReviewArtifact: artifact }
  let loseReceipt = mode === 'account'
  const posts: Array<{ bearer?: string; clientRequestId: string }> = []
  const subscriptions: Array<{ token: string; afterCursor: string | null }> = []
  let lastSocket: import('ws').WebSocket | undefined
  let lastRequest: string
  const catchUp = () => lastSocket!.send(JSON.stringify({ apiVersion: version, type: 'caught-up', requestId: lastRequest,
    streamId: 'scoped-stream' }))
  const publish = (sequence: number, runId = ids.runId) => lastSocket!.send(JSON.stringify({ type: 'event', event: {
    ...cloud, ...ids, apiVersion: version, streamId: 'scoped-stream', type: 'run.state_changed', runId,
    cursor: 'follow-' + sequence, sequence: String(sequence), payload: { state: 'running' },
  } }))
  const publishReview = (sequence: number, approvalId: string, reviewRevision?: number, attemptId = ids.attemptId) =>
    lastSocket!.send(JSON.stringify({ type: 'event', event: {
      ...cloud, ...ids, apiVersion: version, streamId: 'scoped-stream', eventVersion: 1, type: 'approval.created',
      attemptId, stepId: 'verify', cursor: 'follow-' + sequence, sequence: String(sequence),
      payload: { state: 'pending', resource: { kind: 'ExecutionApproval', id: approvalId, revision: 1 }, reviewRevision,
        irrelevant: 'not part of the locator' },
    } }))
  const firstReview = { attemptId: ids.attemptId, stepId: 'verify', approvalId: 'approval-first', reviewRevision: 1 }
  const seventhReview = { ...firstReview, approvalId: 'approval-seventh', reviewRevision: 7 }
  const secured = createServer({ cert: certificate, key: readFileSync(keyFile), minVersion: 'TLSv1.3' }, async (incoming, response) => {
    const bytes: Buffer[] = []
    for await (const chunk of incoming) bytes.push(Buffer.from(chunk))
    const command = JSON.parse(Buffer.concat(bytes).toString('utf-8'))
    posts.push({ bearer: incoming.headers.authorization, clientRequestId: command.clientRequestId })
    if (loseReceipt) {
      loseReceipt = false
      response.destroy()
      return
    }
    response.end(JSON.stringify({ apiVersion: version, requestId: command.requestId, receipt: {
      ...cloud, kind: 'ExecutionCommandReceipt', actorPrincipalId: actor.principalId, command: 'runs.start',
      clientRequestId: command.clientRequestId, receiptId: 'scoped-receipt', status: 'committed', eventCursor: 'project-cursor',
      resources: [{ kind: 'Task', id: ids.taskId, revision: 2 },
        { kind: 'Run', id: ids.runId }, { kind: 'Attempt', id: ids.attemptId }],
    } }))
  })
  const ws = new WebSocketServer({ server: secured, path: '/v1alpha1/events' })
  ws.on('connection', socket => socket.on('message', input => {
    const subscribe = JSON.parse(input.toString())
    lastSocket = socket
    lastRequest = subscribe.requestId
    subscriptions.push({ token: subscribe.token, afterCursor: subscribe.afterCursor })
    if (subscribe.token === denyFollow) {
      socket.send(JSON.stringify({ kind: 'ExecutionProtocolError', requestId: subscribe.requestId, error: { code: 'FORBIDDEN' } }))
      return
    }
    const checkpoint = mode === 'account' && subscribe.replayCheckpoint === true
    socket.send(JSON.stringify({ apiVersion: version, type: 'subscribed', requestId: subscribe.requestId,
      cursor: subscribe.afterCursor, streamId: 'scoped-stream', ...(checkpoint ? { replayCheckpoint: true } : {}) }))
    if (subscribe.afterCursor === null) {
      publish(5)
      if (checkpoint) catchUp()
    }
  }))
  await new Promise<void>(resolve => secured.listen(0, '127.0.0.1', resolve))
  const address = secured.address()
  if (!address || typeof address === 'string') throw new Error('Missing loopback address')
  const loadCloudBoard: CloudBoardEnrollmentLoader = run => readCloudBoardEnrollment(dir, keychain, run)
  const plugin = async () => {
    ctx.provide('account')
    ctx.set('account', accountPort as unknown as Account)
    const cloudCredentials = mode === 'account' ? new CloudBoardAccountCredentials(accountPort, keychain, loadCloudBoard) : undefined
    await ctx.plugin(KernelExecution, { dataDir: dir, cloudBoard: await loadCloudBoard(), loadCloudBoard, cloudCredentials })
  }
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Scoped Cloud board' }, true)
    const card = ctx.projects.createTask({ projectId: project.id, name: 'Synthetic scoped card', prompt: 'local brief',
      ownerNode: ctx.nodes.self().id })
    const file = join(dir, 'kernel-cloud-board.json')
    writeJson(file, { runtimeProjectId: project.id, runtimeOrgId: project.orgId, localTaskId: card.id,
      planningRevision: ctx.projects.planningRevision(card), kernelTaskId: ids.taskId, kernelTaskRevision: 1,
      ...(mode === 'account' ? { approval } : { startRequestId }),
      accountId: account.wallet, principalId: actor.principalId, configurationRef: 'fixture',
      origin: 'https://127.0.0.1:' + address.port, certificate, target: cloud })
    const enrollment = (await loadCloudBoard())!
    const prefix = 'kernel-cloud-board/' + enrollment.intent + (mode === 'account' ? '/account' : '')
    const followRef = prefix + '/runs/' + ids.runId + '/attempts/' + ids.attemptId + '/follow'
    const journalPath = join(dir, 'kernel-executions', 'cloud-' + enrollment.intent + '.json')
    const savedRun = () => JSON.parse(readFileSync(journalPath, 'utf8')).runs[ids.runId]
    await plugin()
    const view = () => ctx.kernelExecution.cloudBoardView(project.id, card.id)
    const start = () => ctx.kernelExecution.startCloudBoard(project.id, card.id, enrollment.intent)

    if (mode === 'manual') {
      stored.set(prefix + '/token', followToken)
      await expect(start()).rejects.toThrow('binding changed')
      expect(posts).toEqual([])
      stored.set(prefix + '/token', startToken)
      stored.set(followRef, startToken)
      await start()
      expect(posts).toEqual([{ bearer: 'Bearer ' + startToken, clientRequestId: startRequestId }])
      expect(await view()).toEqual({ state: 'unavailable' })
      stored.delete(followRef)
      stored.set(prefix + '/runs/another-run/attempts/' + ids.attemptId + '/follow', followToken)
      expect(await view()).toEqual({ state: 'unavailable' })
      expect(subscriptions).toEqual([])
      stored.delete(prefix + '/token')
      stored.set(followRef, followToken)
    } else {
      expect(await view()).toEqual({ state: 'ready', revision: enrollment.intent })
      activeAccount = undefined
      await expect(start()).rejects.toThrow('binding changed')
      expect(mint).not.toHaveBeenCalled()
      activeAccount = account
      issuedTarget = cloudExecutionTargetDigest({ ...enrollment, origin: 'https://different.example' })
      await expect(start()).rejects.toThrow('credential is unavailable')
      expect(posts).toEqual([])
      expect(stored.size).toBe(0)
      issuedTarget = cloudExecutionTargetDigest(enrollment)
      await expect(start()).resolves.toEqual({ state: 'pending', revision: enrollment.intent, receiptId: undefined })
      expect(posts).toEqual([{ bearer: 'Bearer ' + startToken, clientRequestId: startRequestId }])
      expect(readJson(journalPath, undefined)).toMatchObject({ cloudStartRequestId: startRequestId })
      expect(mint.mock.calls.map(([action]) => action)).toEqual(['start', 'start'])

      stored.delete(prefix + '/start')
      issuedStartId = 'u' + startRequestId.slice(1)
      await expect(start()).rejects.toThrow('credential is unavailable')
      expect(posts).toHaveLength(1)
      issuedStartId = startRequestId
      await Promise.all([start(), start()])
      expect(posts).toEqual(Array.from({ length: 2 }, () => ({ bearer: 'Bearer ' + startToken, clientRequestId: startRequestId })))
      expect(mint.mock.calls.map(([action]) => action)).toEqual(['start', 'start', 'start', 'start', 'follow'])
      const selection = { ...approval, targetDigest: cloudExecutionTargetDigest(enrollment) }
      expect(mint).toHaveBeenLastCalledWith('follow', account.wallet, selection, expect.any(AbortSignal))
      expect(mint.mock.calls.map(([, , selected]) => selected)).toEqual(Array(5).fill(selection))
      expect(stored.has(followRef)).toBe(true)
    }
    await vi.waitFor(async () => expect(await view()).toMatchObject({
      receiptId: 'scoped-receipt', run: { runId: ids.runId, attemptId: ids.attemptId, state: 'running', problem: undefined },
    }))
    expect(subscriptions).toEqual([{ token: followToken, afterCursor: null }])
    publishReview(6, firstReview.approvalId, firstReview.reviewRevision)
    await vi.waitFor(() => expect(savedRun()).toMatchObject({
      cursor: 'follow-6', sequence: '6', cloudReviews: [firstReview],
    }))
    await ctx.fiber.dispose()
    if (mode === 'account') {
      stored.delete(prefix + '/start')
      stored.delete(followRef)
      issuedFollow = 'pks_follow_' + randomBytes(32).toString('base64url')
      denyFollow = issuedFollow
    }
    ctx = await boot(dir)
    await plugin()
    await vi.waitFor(() => expect(subscriptions).toEqual([
      { token: followToken, afterCursor: null }, { token: issuedFollow, afterCursor: 'follow-6' },
    ]))
    if (mode === 'account') {
      await vi.waitFor(async () => expect(await view()).toMatchObject({ run: { runId: ids.runId, problem: 'access' } }))
      issuedFollow = 'pks_follow_' + randomBytes(32).toString('base64url')
      await start()
      await vi.waitFor(() => expect(subscriptions).toEqual([
        { token: followToken, afterCursor: null }, { token: denyFollow, afterCursor: 'follow-6' },
        { token: issuedFollow, afterCursor: 'follow-6' },
      ]))
      publish(7)
      await vi.waitFor(() => {
        const journal = JSON.parse(readFileSync(journalPath, 'utf8'))
        expect(journal.runs[ids.runId].cursor).toBe('follow-7')
      })
      expect(await view()).toMatchObject({ receiptId: 'scoped-receipt',
        run: { runId: ids.runId, attemptId: ids.attemptId, state: 'running', problem: 'connection' } })
      expect(ctx.projects.task(card.id)).toMatchObject({ status: 'Backlog', dispatchState: 'held', cloudRunIntent: enrollment.intent })
      catchUp()
      await vi.waitFor(async () => expect(await view()).toMatchObject({ run: { runId: ids.runId, problem: undefined } }))
    }
    expect(savedRun().cloudReviews).toEqual([firstReview])
    publishReview(8, seventhReview.approvalId, seventhReview.reviewRevision)
    publishReview(9, 'legacy-approval')
    publishReview(10, 'unexpected-approval', firstReview.reviewRevision)
    await vi.waitFor(() => expect(savedRun()).toMatchObject({ cursor: 'follow-10', sequence: '10' }))
    expect(savedRun().cloudReviews).toEqual([firstReview, seventhReview])
    expect((await view())?.run).not.toHaveProperty('cloudReviews')
    if (mode === 'account') {
      const open = 'kernelExecution.openCloudReviewPlan'
      const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
      const desktop = createApi(ctx, { ...host, local: true })
      const agent = createApi(ctx, { ...host, local: false, scope: 'coordinate', mcp: true })
      expect(() => agent.handlers[open]!(project.id, card.id)).toThrow()
      expect(await desktop.handlers[open]!(project.id, card.id, { generation: 1, revision: 1 })).toBeUndefined()
      const latest = await ctx.kernelExecution.openCloudReviewPlan(project.id, card.id)
      expect(latest).toEqual({ generation: expect.any(Number), revision: 7, previousRevision: 1, text: 'Fixture plan at revision 7' })
      expect(artifact).toHaveBeenCalledWith(account.wallet, {
        requestId: expect.any(String), bindingId: approval.bindingId, executionApprovalId: approval.approvalId,
        targetDigest: cloudExecutionTargetDigest(enrollment), receiptId: 'scoped-receipt', stepId: 'verify',
        reviewApprovalId: seventhReview.approvalId, reviewRevision: 7, part: 'plan',
      }, expect.any(AbortSignal))
      expect(await ctx.kernelExecution.openCloudReviewPlan(project.id, card.id, { generation: latest!.generation, revision: 1 }))
        .toEqual({ generation: latest!.generation, revision: 1, text: 'Fixture plan at revision 1' })

      const valid = artifact.getMockImplementation()!
      artifact.mockImplementationOnce(async (...args) => ({ ...await valid(...args) as object, digest: 'sha256:' + 'a'.repeat(64) }))
      expect(await ctx.kernelExecution.openCloudReviewPlan(project.id, card.id)).toBeUndefined()
      let releaseRead!: () => void
      let signalRead!: () => void
      const pending = new Promise<void>(resolve => { releaseRead = resolve })
      const started = new Promise<void>(resolve => { signalRead = resolve })
      artifact.mockImplementationOnce(async (...args) => {
        signalRead()
        await pending
        return valid(...args)
      })
      const read = ctx.kernelExecution.openCloudReviewPlan(project.id, card.id)
      await started
      activeAccount = undefined
      ctx.emit('account/changed', undefined)
      releaseRead()
      expect(await read).toBeUndefined()
      activeAccount = account
    }
    if (mode === 'account') publishReview(11, 'another-attempt-approval', 8, 'another-attempt')
    else publish(11, 'another-run')
    await vi.waitFor(async () => expect(await view()).toMatchObject({ receiptId: 'scoped-receipt',
      run: { runId: ids.runId, attemptId: ids.attemptId, state: 'running', problem: 'cursor' } }))
    expect(posts).toHaveLength(mode === 'account' ? 2 : 1)
    if (mode === 'account') {
      const before = mint.mock.calls.length
      activeAccount = { ...account, signedInAt: account.signedInAt + 1 }
      expect(await view()).toEqual({ state: 'unavailable' })
      expect(mint).toHaveBeenCalledTimes(before)
    }
    const journal = readFileSync(journalPath, 'utf8')
    expect(savedRun()).toMatchObject({ cursor: 'follow-10', cloudReviews: [firstReview, seventhReview] })
    expect(journal).not.toContain('not part of the locator')
    for (const secret of [startToken, followToken, issuedFollow]) {
      expect(journal).not.toContain(secret)
      expect(readFileSync(file, 'utf8')).not.toContain(secret)
    }
  } finally {
    await ctx.fiber.dispose()
    ws.close()
    await new Promise<void>(resolve => secured.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
}, 12_000)
