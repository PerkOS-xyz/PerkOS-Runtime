import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TLSSocket } from 'node:tls'
import { expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { startCore, type CoreOptions } from '../src/main/core/app'
import type { CloudBrowserRequest } from '../src/main/core/kernel-cloud-browser-approval'
import { createCloudReservationGrantClient, type CloudReservationRequest } from '../src/main/core/kernel-cloud-grant'
import * as CloudReservation from '../src/main/core/kernel-cloud-reservation'
import { fileBox } from '../src/main/core/file-box'
import { writeJson } from '../src/main/core/store'

const scope = { organizationId: 'org', projectId: 'project' }
const plan: CloudReservationRequest = {
  accountId: '0x' + '2'.repeat(40), principalId: 'registered-owner',
  sourceOrigin: 'https://source.fixture.invalid', destinationOrigin: 'https://destination.fixture.invalid',
  intent: { intentKey: 'approved-transfer', source: { scope, authority: { authorityId: 'runtime', authorityEpoch: 1 } },
    destination: { scope, authority: { authorityId: 'cloud', authorityEpoch: 2 } } },
}
const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const json64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
function humanToken(extra: object = {}) {
  const header = json64({ alg: 'ES256' })
  const body = json64({ sub: plan.accountId, wallet_chain: 'evm', exp: Math.floor(Date.now() / 1_000) + 90, ...extra })
  const input = header + '.' + body
  return input + '.' + sign('sha256', Buffer.from(input), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
}

function tlsIdentity(dir: string, name: string, usage: string) {
  const certPath = join(dir, name + '.pem')
  const keyPath = join(dir, name + '-key.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-sha256', '-days', '1', '-subj', '/CN=' + name, '-addext', 'extendedKeyUsage=' + usage,
    '-addext', 'subjectAltName=IP:127.0.0.1', '-out', certPath, '-keyout', keyPath], { stdio: 'ignore', timeout: 10_000 })
  return { cert: readFileSync(certPath), key: readFileSync(keyPath) }
}

it('issues the exact approved reservation with independent human and enrolled mTLS identities', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-reservation-issuer-'))
  try {
    const serverIdentity = tlsIdentity(dir, 'private-issuer', 'serverAuth')
    const enrolled = tlsIdentity(dir, 'runtime-host', 'clientAuth')
    const unregistered = tlsIdentity(dir, 'unregistered-host', 'clientAuth')
    const owner = humanToken()
    const grantId = randomBytes(16).toString('hex')
    const token = 'pt_' + grantId + '_' + randomBytes(32).toString('base64url')
    const grant = { grantId, token, intent: plan.intent, expiresAt: new Date(Date.now() + 45_000).toISOString() }
    const observed: object[] = []
    let reply: object = grant
    let issuerStatus = 201
    const server = createServer({ ...serverIdentity, ca: enrolled.cert, minVersion: 'TLSv1.3', requestCert: true,
      rejectUnauthorized: true }, (req, res) => {
      const socket = req.socket as TLSSocket
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        observed.push({ path: req.url, method: req.method, tls: socket.getProtocol(),
          peer: socket.getPeerCertificate().fingerprint256, ownerVerified: req.headers.authorization === 'Bearer ' + owner,
          dpop: req.headers.dpop, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
        res.writeHead(issuerStatus, { 'content-type': 'application/json', Location: 'https://redirect.fixture.invalid' })
        res.end(JSON.stringify(reply))
      })
    })
    try {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing TLS listener.')
      const resolveHumanConsent = vi.fn<(plan: CloudReservationRequest, signal: AbortSignal) => Promise<string | undefined>>(async () => owner)
      const enrollment = { bindingId: 'registered-binding', accountId: plan.accountId, principalId: plan.principalId,
        sourceOrigin: plan.sourceOrigin, destinationOrigin: plan.destinationOrigin, source: plan.intent.source, destination: plan.intent.destination }
      const config = { origin: 'https://127.0.0.1:' + address.port, ca: serverIdentity.cert,
        ...enrolled, enrollment, resolveHumanConsent }
      const requestGrant = createCloudReservationGrantClient(config)
      const signal = new AbortController().signal

      expect(await requestGrant(plan, signal)).toEqual({ token, expiresAt: grant.expiresAt, intent: plan.intent })
      expect(resolveHumanConsent).toHaveBeenCalledWith(plan, signal)
      expect(observed).toEqual([{ path: '/v1alpha1/grants', method: 'POST', tls: 'TLSv1.3',
        peer: new X509Certificate(enrolled.cert).fingerprint256, ownerVerified: true, dpop: undefined,
        body: { bindingId: enrollment.bindingId, intent: plan.intent } }])
      await expect(requestGrant({ ...plan, destinationOrigin: 'https://other.fixture.invalid' }, signal)).rejects.toThrow('enrollment')
      expect(() => createCloudReservationGrantClient({ ...config, origin: config.origin + '/other' })).toThrow('enrollment')

      for (const invalid of [undefined, humanToken({ cnf: { jkt: 'device' } }), humanToken({ agent_id: 'agent' }),
        humanToken({ sub: '0x' + '3'.repeat(40) }), humanToken({ exp: 1 })]) {
        resolveHumanConsent.mockResolvedValueOnce(invalid)
        await expect(requestGrant(plan, signal)).rejects.toThrow('human approval')
      }
      await expect(createCloudReservationGrantClient({ ...config, ...unregistered })(plan, signal)).rejects.toThrow('did not confirm')
      await expect(createCloudReservationGrantClient({ ...config, ca: unregistered.cert })(plan, signal)).rejects.toThrow('did not confirm')
      expect(observed).toHaveLength(1)

      for (const invalid of [{ ...grant, grantId: 'f'.repeat(32) }, { ...grant, subject: { taskId: 'other' } },
        { ...grant, intent: { ...plan.intent, intentKey: 'other' } },
        { ...grant, expiresAt: new Date(Date.now() + 100_000).toISOString() },
        { ...grant, expiresAt: new Date(Date.now() - 1).toISOString() }, { extra: 'x'.repeat(9_000) }]) {
        reply = invalid
        await expect(requestGrant(plan, signal)).rejects.toThrow('did not confirm')
      }
      reply = grant
      issuerStatus = 307
      await expect(requestGrant(plan, signal)).rejects.toThrow('did not confirm')
      const stopped = new AbortController()
      resolveHumanConsent.mockImplementationOnce(async () => {
        stopped.abort()
        return owner
      })
      const previousRequests = observed.length
      await expect(requestGrant(plan, stopped.signal)).rejects.toMatchObject({ name: 'AbortError' })
      expect(observed).toHaveLength(previousRequests)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each(['human session', 'provided browser approval', 'account browser approval', 'profile browser approval', 'trial profile browser approval'])(
  'enables the %s through desktop core and keeps headless and malformed enrollment inactive', async mode => {
  const throughBrowser = mode !== 'human session'
  const trialProfile = mode === 'trial profile browser approval'
  const fromProfile = trialProfile || mode === 'profile browser approval'
  const throughAccount = fromProfile || mode === 'account browser approval'
  const dir = mkdtempSync(join(tmpdir(), 'perkos-cloud-core-enrollment-'))
  const serverIdentity = tlsIdentity(dir, 'core-issuer', 'serverAuth')
  const identity = tlsIdentity(dir, 'core-desktop', 'clientAuth')
  const human = humanToken()
  const handle = 'pcra_' + randomBytes(32).toString('base64url')
  const grantId = randomBytes(16).toString('hex')
  const token = 'pt_' + grantId + '_' + randomBytes(32).toString('base64url')
  const issue = vi.fn()
  const server = createServer({ ...serverIdentity, ca: identity.cert, minVersion: 'TLSv1.3',
    requestCert: true, rejectUnauthorized: true }, (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const accepted = throughBrowser ? req.url === '/v1alpha1/grants/reserve' && req.headers.authorization === undefined
        : req.url === '/v1alpha1/grants' && req.headers.authorization === 'Bearer ' + human
      issue(accepted, body)
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ grantId, token, intent: body.intent, expiresAt: new Date(Date.now() + 40_000).toISOString() }))
    })
  })
  const openUrl = vi.fn<(url: string) => void>()
  const sealed = new Map<string, string>()
  const profileKeychain = {
    available: async () => true,
    encrypt: async (plain: string) => {
      const ciphertext = randomBytes(32)
      sealed.set(ciphertext.toString('hex'), plain)
      return ciphertext
    },
    decrypt: vi.fn(async (ciphertext: Buffer) => {
      const plain = sealed.get(ciphertext.toString('hex'))
      if (!plain) throw new Error('No matching fixture secret.')
      return plain
    }),
  }
  const boot = (extra: Partial<CoreOptions> = {}) => startCore({
    dataDir: dir, defaultName: 'Test Cloud desktop', box: fromProfile ? profileKeychain : fileBox(dir), remote: { webRoot: dir },
    nodeLoad: false, router: false, openUrl, ...extra,
  })
  let core: Awaited<ReturnType<typeof boot>> | undefined
  const closeCore = async () => {
    const current = core
    core = undefined
    if (current) {
      await current.remote.dispose()
      await current.ctx.fiber.dispose()
    }
  }
  const simulateReservation = vi.spyOn(CloudReservation, 'reserveKernelCloudTransfer').mockImplementation(async input => ({
    intentKey: input.intent.intentKey, state: 'pending-import', receiptId: 'destination_receipt', sourceReceiptId: 'source_receipt',
    recordedAt: new Date().toISOString(),
  }))
  try {
    if (fromProfile) {
      vi.stubEnv('PERKOS_ACCOUNT_ISSUER', trialProfile ? 'https://issuer.fixture.invalid' : 'https://oauth.perkos.xyz')
      vi.stubEnv('PERKOS_ACCOUNT_AUTHORIZE_URL', 'https://signin.fixture.invalid/authorize')
    }
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing enrolled issuer fixture.')
    const sourceOrigin = 'https://127.0.0.1:1'
    const destinationOrigin = 'https://127.0.0.1:2'
    const { accountId, principalId } = plan
    const { source, destination } = plan.intent
    const resolveHumanConsent = vi.fn(async () => human)
    const enrollment = { bindingId: 'desktop-binding', accountId, principalId, sourceOrigin, destinationOrigin, source, destination }
    const certificate = serverIdentity.cert.toString()
    const account = { chain: 'evm' as const, wallet: accountId, signedInAt: 1 }
    const issuer = { origin: 'https://127.0.0.1:' + address.port, ...identity, ca: serverIdentity.cert, enrollment }
    const browserOrigin = fromProfile && !trialProfile ? 'https://auth.perkos.xyz' : 'https://signin.fixture.invalid'
    const browserRequest = vi.fn(async ({ action }: CloudBrowserRequest): Promise<unknown> => action === 'start'
      ? { expiresAt: new Date(Date.now() + 80_000).toISOString() }
      : { status: 'approved', handle, expiresAt: new Date(Date.now() + 40_000).toISOString() })
    const cloudReservationEnrollment: NonNullable<CoreOptions['cloudReservationEnrollment']> = throughBrowser
      ? { destinationCertificate: certificate, issuer, browserApproval: { browserOrigin,
        deviceId: 'enrolled-desktop', deviceEpoch: 2, ...(throughAccount ? {} : { request: browserRequest }) } }
      : { destinationCertificate: certificate, issuer: { ...issuer, resolveHumanConsent } }
    core = await boot()
    if (fromProfile) expect(core.ctx.account.cloudBrowserOrigin()).toBe(browserOrigin)
    const project = core.ctx.projects.create({ orgId: core.ctx.orgs.active(), name: 'Enrolled desktop project' })
    await closeCore()
    writeJson(join(dir, 'kernel-execution.json'), { ...source, runtimeProjectId: project.id, runtimeOrgId: project.orgId,
      principalId, configurationRef: 'fixture', origin: sourceOrigin, token: 'fixture-kernel', certificate,
      cloudTransferPreview: { ...destination, account } })

    const noReservation = () => {
      expect(core!.ctx.kernelExecution.view(project.id)).toMatchObject({ available: true, cloudTransferPreview: true })
      expect(core!.ctx.kernelExecution.view(project.id).cloudTransferReservation).toBeUndefined()
      expect(openUrl).not.toHaveBeenCalled()
      expect(issue).not.toHaveBeenCalled()
    }
    let issuerCiphertext: Buffer | undefined
    if (fromProfile) {
      const file = join(dir, 'kernel-cloud-reservation.json')
      const profile = { ...enrollment, deviceId: 'enrolled-desktop', deviceEpoch: 2, destinationCertificate: certificate,
        issuer: { origin: issuer.origin, ca: issuer.ca.toString(), certificate: identity.cert.toString() } }
      core = await boot()
      noReservation()
      await closeCore()
      writeJson(file, profile)
      core = await boot()
      noReservation()
      const ref = 'kernel-cloud-reservation/desktop-binding/issuer-key'
      await core.ctx.secrets.set(ref, serverIdentity.key.toString())
      await closeCore()
      core = await boot()
      noReservation()
      await core.ctx.secrets.set(ref, identity.key.toString())
      await closeCore()
      const store = readFileSync(join(dir, 'secrets.json'), 'utf8')
      expect(store).not.toContain('PRIVATE KEY')
      issuerCiphertext = Buffer.from(JSON.parse(store)[ref], 'base64')
      for (const broken of [{ ...profile, browserOrigin: 'https://untrusted.fixture.invalid' },
        { ...profile, source: { ...profile.source, scope: { ...profile.source.scope, projectId: 'other' } } },
        { ...profile, issuer: { ...profile.issuer, origin: profile.issuer.origin + '/' } }]) {
        writeJson(file, broken)
        core = await boot()
        noReservation()
        await closeCore()
      }
      rmSync(file)
      const symlinkTarget = join(dir, 'enrollment-other.json')
      writeJson(symlinkTarget, profile)
      symlinkSync(symlinkTarget, file)
      core = await boot()
      noReservation()
      await closeCore()
      rmSync(file)
      writeJson(file, profile)
      core = await boot({ box: { ...profileKeychain, protection: 'same-disk' } })
      noReservation()
      await closeCore()
    }

    core = await boot({ headless: true, ...(fromProfile ? {} : { cloudReservationEnrollment }) })
    noReservation()
    if (issuerCiphertext) expect(profileKeychain.decrypt).not.toHaveBeenCalledWith(issuerCiphertext)
    await closeCore()
    core = fromProfile
      ? await boot({ openUrl: undefined })
      : await boot({ cloudReservationEnrollment: { ...cloudReservationEnrollment, destinationCertificate: 'invalid' } })
    noReservation()
    await closeCore()
    core = await boot(fromProfile ? {} : { cloudReservationEnrollment })
    vi.spyOn(core.ctx.account, 'get').mockReturnValue(account)
    const fromAccount = vi.spyOn(core.ctx.account, 'cloudBrowserReservation').mockImplementation(async (action, wallet, body) => {
      expect(wallet).toBe(accountId)
      return browserRequest({ action, body } as CloudBrowserRequest)
    })
    expect(core.ctx.kernelExecution.view(project.id).cloudTransferReservation).toBe(true)
    expect(openUrl).not.toHaveBeenCalled()
    expect(issue).not.toHaveBeenCalled()
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const api = createApi(core.ctx, {
      local: true, pickFolder: async () => undefined, openExternal: async () => undefined,
      confirmCloudTransferPreview: async () => true, confirmCloudTransferReservation: confirm,
    })
    try {
      const preview = core.ctx.kernelExecution.previewCloudTransfer(project.id)
      await api.handlers['kernelExecution.confirmCloudTransferPreview']!(project.id, preview.revision)
      const reserve = () => api.handlers['kernelExecution.reserveCloudTransfer']!(project.id, preview.revision)
      await expect(reserve()).resolves.toBeNull()
      expect(resolveHumanConsent).not.toHaveBeenCalled()
      expect(browserRequest).not.toHaveBeenCalled()
      expect(fromAccount).not.toHaveBeenCalled()
      expect(openUrl).not.toHaveBeenCalled()
      expect(issue).not.toHaveBeenCalled()
      await expect(reserve()).resolves.toMatchObject({ state: 'pending-import', receiptId: 'destination_receipt' })
      const intent = { intentKey: preview.key, source, destination }
      if (throughBrowser) {
        expect(resolveHumanConsent).not.toHaveBeenCalled()
        expect(openUrl).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(browserOrigin + '/cloud-reservation#crb_'))
        expect(browserRequest).toHaveBeenCalledTimes(2)
        expect(fromAccount).toHaveBeenCalledTimes(throughAccount ? 2 : 0)
        expect(browserRequest.mock.calls[0]![0]).toMatchObject({ action: 'start', body: {
          subject: { accountId, principalId, sourceOrigin, destinationOrigin, intent, bindingId: enrollment.bindingId,
            deviceId: 'enrolled-desktop', deviceEpoch: 2 },
        } })
      } else {
        expect(resolveHumanConsent).toHaveBeenCalledExactlyOnceWith({ accountId, principalId, sourceOrigin, destinationOrigin, intent },
          expect.any(AbortSignal))
        expect(browserRequest).not.toHaveBeenCalled()
        expect(openUrl).not.toHaveBeenCalled()
      }
      expect(issue).toHaveBeenCalledExactlyOnceWith(true, { bindingId: enrollment.bindingId, intent, ...(throughBrowser && { handle }) })
      expect(simulateReservation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        destination: { origin: destinationOrigin, certificate }, grant: expect.objectContaining({ token }),
      }), expect.any(AbortSignal))
      const [{ deviceIdentity }] = simulateReservation.mock.calls[0]!
      expect(new X509Certificate(deviceIdentity.cert).fingerprint256).toBe(new X509Certificate(identity.cert).fingerprint256)
      expect(Buffer.from(deviceIdentity.key).equals(identity.key)).toBe(true)
    } finally { api.dispose() }
  } finally {
    if (fromProfile) vi.unstubAllEnvs()
    await closeCore()
    simulateReservation.mockRestore()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reserves with one exact approval handle and no identity headers or legacy fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-reservation-handle-'))
  try {
    const serverIdentity = tlsIdentity(dir, 'private-issuer', 'serverAuth')
    const enrolled = tlsIdentity(dir, 'runtime-host', 'clientAuth')
    const handle = 'pcra_' + randomBytes(32).toString('base64url')
    const grantId = randomBytes(16).toString('hex')
    const token = 'pt_' + grantId + '_' + randomBytes(32).toString('base64url')
    const grant = { grantId, token, intent: plan.intent, expiresAt: new Date(Date.now() + 100_000).toISOString() }
    const observed: object[] = []
    let reply: object = grant
    let issuerStatus = 201
    let drop = false
    const server = createServer({ ...serverIdentity, ca: enrolled.cert, minVersion: 'TLSv1.3', requestCert: true,
      rejectUnauthorized: true }, (req, res) => {
      const socket = req.socket as TLSSocket
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk)).on('end', () => {
        observed.push({ path: req.url, method: req.method, tls: socket.getProtocol(),
          peer: socket.getPeerCertificate().fingerprint256, headers: Object.keys(req.headers).filter(key => key !== 'host' &&
            key !== 'connection' && key !== 'content-length' && key !== 'transfer-encoding').sort(),
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
        if (drop) req.socket.destroy()
        else res.writeHead(issuerStatus, { 'content-type': 'application/json', Location: '/v1alpha1/grants' }).end(JSON.stringify(reply))
      })
    })
    try {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing TLS listener.')
      const resolveApprovalHandle = vi.fn<(plan: CloudReservationRequest, signal: AbortSignal) => Promise<string | undefined>>(async () => handle)
      const resolveHumanConsent = vi.fn(async () => humanToken())
      const enrollment = { bindingId: 'registered-binding', accountId: plan.accountId, principalId: plan.principalId,
        sourceOrigin: plan.sourceOrigin, destinationOrigin: plan.destinationOrigin, source: plan.intent.source, destination: plan.intent.destination }
      const config = { origin: 'https://127.0.0.1:' + address.port, ca: serverIdentity.cert,
        ...enrolled, enrollment, mode: 'approval-handle' as const, resolveApprovalHandle }
      type Config = Parameters<typeof createCloudReservationGrantClient>[0]
      expect(() => createCloudReservationGrantClient({ ...config, resolveHumanConsent } as unknown as Config)).toThrow('enrollment')
      expect(() => createCloudReservationGrantClient({ ...config, mode: undefined } as unknown as Config)).toThrow('enrollment')
      expect(() => createCloudReservationGrantClient({ ...config, resolveApprovalHandle: undefined, resolveHumanConsent } as unknown as Config))
        .toThrow('enrollment')

      const requestGrant = createCloudReservationGrantClient(config)
      const signal = new AbortController().signal
      await expect(requestGrant({ ...plan, principalId: 'other-principal' }, signal)).rejects.toThrow('enrollment')
      expect(resolveApprovalHandle).not.toHaveBeenCalled()
      for (const invalid of [undefined, humanToken(), 'pcra_short', handle + '=']) {
        resolveApprovalHandle.mockResolvedValueOnce(invalid)
        await expect(requestGrant(plan, signal)).rejects.toThrow('valid approval reference')
      }
      resolveApprovalHandle.mockImplementationOnce(() => { throw new Error(handle) })
      await expect(requestGrant(plan, signal)).rejects.toThrow('valid approval reference')
      expect(observed).toEqual([])

      expect(await requestGrant(plan, signal)).toEqual({ token, expiresAt: grant.expiresAt, intent: plan.intent })
      expect(resolveApprovalHandle).toHaveBeenLastCalledWith(plan, signal)
      expect(observed).toEqual([{ path: '/v1alpha1/grants/reserve', method: 'POST', tls: 'TLSv1.3',
        peer: new X509Certificate(enrolled.cert).fingerprint256, headers: ['accept', 'content-type'],
        body: { bindingId: enrollment.bindingId, intent: plan.intent, handle } }])
      for (const status of [403, 503, 307]) {
        issuerStatus = status
        const sent = observed.length
        await expect(requestGrant(plan, signal)).rejects.toThrow('did not confirm')
        expect(observed).toHaveLength(sent + 1)
      }
      issuerStatus = 201
      for (const invalid of [{ ...grant, grantId: 'f'.repeat(32) }, { ...grant, intent: { ...plan.intent, intentKey: 'other' } },
        { ...grant, expiresAt: new Date(Date.now() + 121_000).toISOString() }]) {
        reply = invalid
        await expect(requestGrant(plan, signal)).rejects.toThrow('did not confirm')
      }
      drop = true
      const sent = observed.length
      await expect(requestGrant(plan, signal)).rejects.toThrow('did not confirm')
      expect(observed).toHaveLength(sent + 1)
      expect(observed.every(entry => 'path' in entry && entry.path === '/v1alpha1/grants/reserve')).toBe(true)
      expect(resolveHumanConsent).not.toHaveBeenCalled()
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
