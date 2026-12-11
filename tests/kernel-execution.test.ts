import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import type { AccountView } from '../src/shared/contract'
import type { KernelCloudTransferPreview } from '../src/shared/kernel-execution'
import { businessScope } from '../src/shared/knowledge-privacy'
import { createApi } from '../src/main/api'
import type { Account } from '../src/main/core/account'
import { Bots } from '../src/main/core/bots'
import * as CloudReservation from '../src/main/core/kernel-cloud-reservation'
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

function disposableCertificate(dir: string) {
  const config = join(dir, 'tls.conf')
  const certificateFile = join(dir, 'tls.crt')
  const keyFile = join(dir, 'tls.key')
  writeFileSync(config, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=Test Kernel\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:true\n')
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
  const certificate = disposableCertificate(dir).certificate
  const account: AccountView = { chain: 'evm', wallet: '0x' + '2'.repeat(40), signedInAt: 1 }
  type Plan = Parameters<typeof CloudReservation.reserveKernelCloudTransfer>[0]
  const permit = 'pt_' + randomBytes(16).toString('hex') + '_' + randomBytes(32).toString('base64url')
  const endpoint = { origin: 'https://127.0.0.1:2', certificate }
  const connector = { destination: endpoint, requestGrant: vi.fn(async ({ intent }: Pick<Plan, 'intent'>) =>
    ({ intent, token: permit, expiresAt: new Date(Date.now() + 60_000).toISOString() })) }
  const reserve = vi.spyOn(CloudReservation, 'reserveKernelCloudTransfer')
    .mockRejectedValueOnce(new Error('The Kernel did not confirm transfers.destination.receive.'))
    .mockImplementation(async ({ intent }) => ({ state: 'pending-import', intentKey: intent.intentKey,
      sourceReceiptId: 'source_receipt', receiptId: 'destination_receipt', recordedAt: new Date().toISOString() }))
  const confirm = vi.fn(async (_details: import('../src/shared/kernel-execution').KernelCloudReservationConfirmation) => true)
  const host = { pickFolder: async () => undefined, openExternal: async () => undefined, confirmCloudTransferReservation: confirm }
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
    await ctx.fiber.dispose()
    desktop?.dispose()
    ctx = await boot(dir)
    await load()
    expect(display().reservation).toEqual(recovered)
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
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('cancels a pending Cloud approval before the Kernel request starts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-cloud-cancel-'))
  const ctx = await boot(dir)
  const certificate = disposableCertificate(dir).certificate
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
      destination: { origin: 'https://127.0.0.1:2', certificate }, requestGrant,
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

it.skipIf(kernelModule === undefined)('reserves the exact destination across two TLS Kernel hosts and safely replays the receipt', async () => {
  const { reserveKernelCloudTransfer } = CloudReservation
  const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-kernel-reserve-'))
  const { startKernelServer } = await import(pathToFileURL(kernelModule!).href) as {
    startKernelServer(config: unknown): Promise<{ address: { port: number }; close(): Promise<void> }>
  }
  const listen = (name: string) => {
    const tlsDir = join(dir, name)
    mkdirSync(tlsDir)
    const { certificate, keyFile } = disposableCertificate(tlsDir)
    return { port: 0, tls: { cert: certificate, key: readFileSync(keyFile, 'utf8') } }
  }
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const destination = { scope: target.scope,
    authority: { authorityId: 'cloud_kernel', authorityEpoch: 2 } }
  const intent = { intentKey: 'transfer-fixture', source: target, destination }
  const accountId = '0x' + 'd'.repeat(40)
  const authority = { source: target, destination, accountId, principalId: actor.principalId }
  const grant = { intent, token: 'pt_' + randomBytes(16).toString('hex') + '_' + randomBytes(32).toString('base64url'),
    expiresAt: new Date(Date.now() + 45_000).toISOString() }
  const authenticateSourceTransfer = vi.fn((credential: string) => credential === grant.token ? actor : null)
  let receiveGranted = true
  const authenticateDestinationTransfer = vi.fn((credential: string) => receiveGranted && credential === grant.token ? actor : null)
  const ports = { authorize: () => false, resolveStart: () => null, sealContent: () => 'fixture' }
  const policy = { authenticate: () => null, authorizeSubscription: () => false, authorizeEvent: () => false }
  const execution = { mode: 'startup', migrate: true }
  let source: Awaited<ReturnType<typeof startKernelServer>> | undefined
  let receiver: Awaited<ReturnType<typeof startKernelServer>> | undefined
  try {
    const sourceListen = listen('source')
    const destinationListen = listen('destination')
    source = await startKernelServer({ databasePath: join(dir, 'source.db'), listen: sourceListen, execution,
      projects: [target], ports: { ...ports, authorizeSourceTransfer: () => true,
        resolveSourceTransferSigner: () => ({ ...authority, privateKey }) }, policy: { ...policy, authenticateSourceTransfer } })
    const receiverOptions = { databasePath: join(dir, 'receiver.db'), listen: destinationListen, execution, projects: [],
      ports: { ...ports, authorizeDestinationTransfer: () => true,
        resolveTransferDestination: () => ({ ...authority, publicKey }) }, policy: { ...policy, authenticateDestinationTransfer } }
    receiver = await startKernelServer(receiverOptions)
    const bound = (server: NonNullable<typeof source>, certificate: string) =>
      ({ origin: 'https://127.0.0.1:' + server.address.port, certificate })
    const options = { intent, accountId, principalId: actor.principalId, grant,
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
    expect(authenticateSourceTransfer).not.toHaveBeenCalled()

    await expect(reserveKernelCloudTransfer({ ...options, accountId: '0x' + 'e'.repeat(40) }))
      .rejects.toThrow('unexpected transfer receipt for transfers.source.prove')
    await expect(reserveKernelCloudTransfer({ ...options, destination: bound(receiver, sourceListen.tls.cert) }))
      .rejects.toThrow('did not confirm transfers.destination.receive')
    expect(authenticateDestinationTransfer).not.toHaveBeenCalled()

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
