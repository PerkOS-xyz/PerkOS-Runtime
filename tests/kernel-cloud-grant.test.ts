import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TLSSocket } from 'node:tls'
import { expect, it, vi } from 'vitest'
import { createCloudReservationGrantClient, type CloudReservationRequest } from '../src/main/core/kernel-cloud-grant'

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
