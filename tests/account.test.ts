import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getCACertificates, setDefaultCACertificates, TLSSocket } from 'node:tls'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Account, ACCOUNT_CLIENT, CONFIRM_WALLET_MS, readCodeAnswer, shownName, type AccountView } from '../src/main/core/account'
import { fileBox } from '../src/main/core/file-box'
import { proofKey, signedBy, thumbprintOf } from '../src/main/core/node-key'
import { Secrets } from '../src/main/core/secrets'
import { PERKOS_API } from '../src/shared/perkos-addresses'

vi.mock('node:https', async importOriginal => {
  const actual = await importOriginal<typeof import('node:https')>()
  return { ...actual, request: vi.fn(actual.request) }
})

const EVM = '0x52908400098527886e0f7030069857d2e4169ee7'
/** A Solana address has capitals and small letters that are not the same address when changed. */
const SOLANA = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU'

let dataDir: string
let ctx: Context
let service: Server
let issuer = ''
let key: KeyObject
let jwk: Record<string, unknown>
/** What the fake service puts in the identity it signs; a test changes it to try a bad one. */
let identity: Record<string, unknown>
let supportTokenSubject: string | undefined
let cloudTokens: ((proof: string | undefined) => Record<string, unknown>) | undefined
/** The key the fake service signs with; a test swaps it for one the service never published. */
let signer: KeyObject
/** What the fake service says about itself; a test changes it to a service with no sign-in page. */
let metadata: Record<string, unknown>
/** What the token endpoint was sent, by code. */
const exchanged: Array<Record<string, string>> = []
/** Codes the fake page handed out, with the challenge each was asked with. */
const codes = new Map<string, string>()

// Signing in a computer with no window, renewing and signing out, as the real service answers them.
const CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
/** What a computer sent when it asked for a code. */
const asked: Array<Record<string, unknown>> = []
/**
 * What the service answers each time the computer asks for its session; when it runs out, "not yet". A
 * "nameless" answer is an approved one with its session and no identity token in it.
 */
let decisions: Array<'pending' | 'slow_down' | 'denied' | 'expired' | 'approved' | 'nameless' | 'trouble'> = []
/** How many times the computer asked for its session. */
let asks = 0
/** What the service says when a code is asked for; a test changes it. */
let codeAnswer: Record<string, unknown>
/** The refresh tokens that still renew a session. Each is good once. */
const live = new Set<string>()
let minted = 0
/** How the service answers a renewal: normally, with trouble, or with a token missing. */
let renewals: 'ok' | 'trouble' | 'no-token' | 'lost' = 'ok'
/** Refresh tokens the service already exchanged, and when: for a few seconds it gives another successor to whoever presents one again. */
const spent = new Map<string, number>()
/** How long that is, as at the service. */
let graceMs = 10_000
/** How many renewals reached the service. */
let renewAsks = 0
/** What was sent to the service to end a session. */
const ended: string[] = []
/** How the service answers being told to end a session. */
let ending: 'ok' | 'trouble' = 'ok'
/** How long the service takes to answer being told to end a session. */
let endingTakesMs = 0

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')

function idToken(claims: Record<string, unknown>): string {
  const body = `${b64({ alg: 'ES256', kid: 'test-key', typ: 'JWT' })}.${b64(claims)}`
  return `${body}.${sign('sha256', Buffer.from(body), { key: signer, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-account-'))
  exchanged.length = 0
  codes.clear()
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  key = pair.privateKey
  signer = key
  jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'ES256', use: 'sig' }
  service = createServer((request, response) => {
    const send = (status: number, body: unknown): void => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
    if (request.url === '/jwks.json') return send(200, { keys: [jwk] })
    if (request.url === '/.well-known/oauth-authorization-server') return send(200, metadata)
    if (request.method !== 'POST' || !['/oauth2/token', '/oauth2/device_authorization', '/oauth2/revoke'].includes(request.url ?? '')) return send(404, { error: 'not_found' })
    let raw = ''
    request.on('data', chunk => { raw += String(chunk) })
    request.on('end', () => {
      const body = JSON.parse(raw) as Record<string, string>
      if (request.url === '/oauth2/device_authorization') {
        asked.push(body)
        return body['client_id'] === ACCOUNT_CLIENT && typeof body['node_name'] === 'string' && body['node_name'] !== ''
          ? send(200, codeAnswer)
          : send(400, { error: 'invalid_request', error_description: 'node_name is required.' })
      }
      if (request.url === '/oauth2/revoke') {
        ended.push(body['token'] ?? '')
        if (ending === 'trouble') return send(503, { error: 'temporarily_unavailable' })
        const end = (): void => { live.delete(body['token'] ?? ''); send(200, {}) }
        if (endingTakesMs > 0) setTimeout(end, endingTakesMs)
        else end()
        return
      }
      if (body['grant_type'] === CODE_GRANT) {
        asks += 1
        if (body['device_code'] !== 'the-long-code-only-this-computer-has' || body['client_id'] !== ACCOUNT_CLIENT) return send(400, { error: 'invalid_grant', error_description: 'The device code is not valid for this app, or was already used.' })
        const decision = decisions.shift() ?? 'pending'
        if (decision === 'approved' || decision === 'nameless') {
          live.add('refresh-from-a-code')
          return send(200, { ...(decision === 'approved' ? { id_token: idToken(identity) } : {}), access_token: 'access', refresh_token: 'refresh-from-a-code', expires_in: 900 })
        }
        if (decision === 'trouble') return send(503, { error: 'temporarily_unavailable', error_description: 'The sign-in service cannot reach its store right now. Try again in a moment.' })
        const errors = { pending: 'authorization_pending', slow_down: 'slow_down', denied: 'access_denied', expired: 'expired_token' } as const
        return send(400, { error: errors[decision], error_description: 'Not yet, or not at all.' })
      }
      if (body['grant_type'] === 'refresh_token') {
        renewAsks += 1
        if (renewals === 'trouble') return send(503, { error: 'temporarily_unavailable' })
        const presented = body['refresh_token'] ?? ''
        // A refresh token is good once: the one presented is spent whatever comes next. Presented again inside
        // the grace it gets another successor, as the service gives for an answer that was lost on the way.
        const again = !live.has(presented) && Date.now() - (spent.get(presented) ?? Number.NEGATIVE_INFINITY) < graceMs
        if (!again && !live.delete(presented)) return send(400, { error: 'invalid_grant', error_description: 'The refresh token is not valid, was already used, or its session has ended. Sign in again.' })
        spent.set(presented, spent.get(presented) ?? Date.now())
        if (renewals === 'lost') {
          // The service did its part and the answer never arrives: the connection drops.
          renewals = 'ok'
          minted += 1
          live.add(`refresh-${minted}`)
          return request.socket.destroy()
        }
        if (renewals === 'no-token') return send(200, { access_token: 'access', expires_in: 900 })
        minted += 1
        live.add(`refresh-${minted}`)
        return send(200, { id_token: idToken(identity), access_token: 'access', refresh_token: `refresh-${minted}`, expires_in: 900,
          ...cloudTokens?.(typeof request.headers.dpop === 'string' ? request.headers.dpop : undefined) })
      }
      exchanged.push(body)
      const challenge = codes.get(body['code'] ?? '')
      // The service's own check: the code is only worth something with the answer to its challenge.
      if (body['grant_type'] !== 'authorization_code' || challenge === undefined || createHash('sha256').update(body['code_verifier'] ?? '').digest('base64url') !== challenge) {
        return send(400, { error: 'invalid_grant', error_description: 'The sign-in code was not accepted.' })
      }
      codes.delete(body['code'] ?? '')
      live.add('refresh-token-kept-in-the-keychain')
      const access = supportTokenSubject === undefined ? { access_token: 'access' } : {
        access_token: idToken({ ...identity, sub: supportTokenSubject }), token_type: 'DPoP',
      }
      send(200, { id_token: idToken(identity), ...access, refresh_token: 'refresh-token-kept-in-the-keychain', expires_in: 900,
        ...cloudTokens?.(typeof request.headers.dpop === 'string' ? request.headers.dpop : undefined) })
    })
  })
  await new Promise<void>(resolve => service.listen(0, '127.0.0.1', () => resolve()))
  issuer = `http://127.0.0.1:${(service.address() as AddressInfo).port}`
  identity = { iss: issuer, aud: ACCOUNT_CLIENT, sub: EVM, wallet_chain: 'evm', exp: Math.floor(Date.now() / 1000) + 600 }
  supportTokenSubject = undefined
  cloudTokens = undefined
  metadata = { issuer, authorization_endpoint: `${issuer}/authorize`, grant_types_supported: ['refresh_token', 'authorization_code'] }
  asked.length = 0
  ended.length = 0
  decisions = []
  asks = 0
  live.clear()
  minted = 0
  renewals = 'ok'
  spent.clear()
  graceMs = 10_000
  renewAsks = 0
  ending = 'ok'
  endingTakesMs = 0
  codeAnswer = { device_code: 'the-long-code-only-this-computer-has', user_code: 'KDWP-RTXN', verification_uri: `${issuer}/device`, expires_in: 600, interval: 5 }
  ctx = new Context()
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
})

/** Stop the stand-in service, as when there is no connection. Stopping it twice is fine. */
const stopService = (done: (value?: unknown) => void): void => { service.closeAllConnections(); service.close(() => done()) }

afterEach(async () => {
  await ctx.fiber.dispose()
  await new Promise(resolve => stopService(resolve))
  rmSync(dataDir, { recursive: true, force: true })
})

/**
 * Start the account service with a browser the test drives.
 * @param browser - what the person's browser does with the sign-in address.
 */
async function account(browser: (url: URL) => void, waitMs?: number, confirmWalletMs?: number): Promise<Account> {
  await ctx.plugin(Account, { dataDir, issuer, authorizeUrl: `${issuer}/authorize`, openUrl: url => browser(new URL(url)), ...(waitMs === undefined ? {} : { waitMs }), ...(confirmWalletMs === undefined ? {} : { confirmWalletMs }), codePollMs: 15, renewEveryMs: 0 })
  return ctx.account
}

/** The person at the computer says at once that the wallet that approved the code is theirs. */
const mine = (): void => { ctx.account.answerSignIn(true) }

/** The service also signs in a computer with no window, and says where a session is ended. */
const offersCodes = (): void => {
  metadata = { ...metadata, grant_types_supported: ['refresh_token', 'authorization_code', CODE_GRANT], device_authorization_endpoint: `${issuer}/oauth2/device_authorization`, revocation_endpoint: `${issuer}/oauth2/revoke` }
}

/** The person signs in on the page, and the page sends the browser back with a code. */
const signsIn = (url: URL): void => {
  const code = `code-${codes.size + 1}`
  codes.set(code, url.searchParams.get('code_challenge') ?? '')
  void fetch(`${url.searchParams.get('redirect_uri')}?code=${code}&state=${url.searchParams.get('state')}`).catch(() => undefined)
}

/** Ask the listener by a name instead of its number, as a page of another site that points here would. */
const byName = (address: string, host: string): Promise<number> => new Promise((resolve, reject) => {
  const asked = httpRequest(address, { headers: { host } }, response => { response.resume(); resolve(response.statusCode ?? 0) })
  asked.on('error', reject)
  asked.end()
})

it('signs in through the browser and keeps only who signed in outside the keychain', async () => {
  const asked: URL[] = []
  const changes: Array<AccountView | undefined> = []
  const service = await account(url => { asked.push(url); signsIn(url) })
  ctx.on('account/changed', next => changes.push(next))
  expect(service.get()).toBeUndefined()

  const signedIn = await service.signIn()
  expect(signedIn).toMatchObject({ wallet: EVM, chain: 'evm' })
  expect(service.get()).toEqual(signedIn)
  expect(changes).toEqual([signedIn])

  // What the page was asked: this app, a challenge it only sees the digest of, and a way back that is this computer.
  const params = asked[0]!.searchParams
  expect(params.get('client_id')).toBe(ACCOUNT_CLIENT)
  expect(params.get('response_type')).toBe('code')
  expect(params.get('code_challenge_method')).toBe('S256')
  expect(params.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
  expect(exchanged[0]).toMatchObject({ grant_type: 'authorization_code', client_id: ACCOUNT_CLIENT, redirect_uri: params.get('redirect_uri') })
  expect(createHash('sha256').update(exchanged[0]!['code_verifier'] ?? '').digest('base64url')).toBe(params.get('code_challenge'))

  // The refresh token is in the keychain; the file beside it names the person and holds no token.
  expect(await ctx.secrets.get('account/refresh')).toBe('refresh-token-kept-in-the-keychain')
  const saved = readFileSync(join(dataDir, 'account.json'), 'utf8')
  expect(JSON.parse(saved)).toEqual(signedIn)
  expect(saved).not.toContain('refresh')
  expect(readFileSync(join(dataDir, 'secrets.json'), 'utf8')).not.toContain('refresh-token-kept-in-the-keychain')
  // The listener is gone once the sign-in ends.
  await expect(fetch(`${params.get('redirect_uri')}?code=again&state=${params.get('state')}`)).rejects.toThrow()
})

it('still knows who signed in after the app restarts, with no connection, and forgets on sign out', async () => {
  const first = await account(signsIn)
  const signedIn = await first.signIn()
  await ctx.fiber.dispose()

  ctx = new Context()
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  // No browser and a service nobody can reach: reading who signed in asks nobody.
  await ctx.plugin(Account, { dataDir, issuer: 'http://127.0.0.1:9', authorizeUrl: 'http://127.0.0.1:9/authorize' })
  expect(ctx.account.get()).toEqual(signedIn)
  await expect(ctx.account.signIn()).rejects.toThrow('This computer cannot open a browser to sign in.')

  const changes: Array<AccountView | undefined> = []
  ctx.on('account/changed', next => changes.push(next))
  await ctx.account.signOut()
  expect(ctx.account.get()).toBeUndefined()
  expect(changes).toEqual([undefined])
  expect(await ctx.secrets.get('account/refresh')).toBeUndefined()
  expect(existsSync(join(dataDir, 'account.json'))).toBe(false)
})

it('keeps a Solana address exactly as it is written', async () => {
  identity = { ...identity, sub: SOLANA, wallet_chain: 'solana' }
  const service = await account(signsIn)
  expect(await service.signIn()).toMatchObject({ wallet: SOLANA, chain: 'solana' })
  expect(JSON.parse(readFileSync(join(dataDir, 'account.json'), 'utf8'))).toMatchObject({ wallet: SOLANA })
})

it('binds each Support request to the live session, HTTP method, and verification URL', async () => {
  supportTokenSubject = EVM
  const service = await account(signsIn)
  await service.signIn()
  const owner = service.supportAccount()!
  const submitted = await service.supportHeaders('POST', owner)
  const listed = await service.supportHeaders('GET', owner)
  expect(submitted.authorization).toMatch(/^DPoP /)
  expect(listed.authorization).toBe(submitted.authorization)
  const ath = createHash('sha256').update(submitted.authorization!.slice(5)).digest('base64url')
  for (const [method, headers] of [['POST', submitted], ['GET', listed]] as const) {
    const key = proofKey(headers.dpop)!
    expect(signedBy(headers.dpop, key, 'dpop+jwt')).toMatchObject({ htm: method, htu: `${issuer}/oauth2/runtime-support/session`, ath })
  }
  expect(submitted.dpop).not.toBe(listed.dpop)
  await service.signOut()
  await expect(service.supportHeaders('GET', owner)).rejects.toThrow('Sign in')
})

it.each(['http://signin.fixture.invalid/authorize', 'https://user@signin.fixture.invalid/authorize'])(
  'rejects the Cloud browser page %s', async authorizeUrl => {
  await ctx.plugin(Account, { dataDir, issuer: 'https://issuer.fixture.invalid', authorizeUrl, renewEveryMs: 0 })
  expect(() => ctx.account.cloudBrowserOrigin()).toThrow('could not confirm')
})

it('sends Cloud approvals and execution requests over TLS with a fresh proof for the exact action', async () => {
  const keyFile = join(dataDir, 'cloud-oauth-key.pem')
  const certFile = join(dataDir, 'cloud-oauth-cert.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-sha256',
    '-days', '1', '-subj', '/CN=Runtime Cloud Fixture', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyFile, '-out', certFile],
  { stdio: 'ignore', timeout: 10_000 })
  const cert = readFileSync(certFile)
  const trusted = getCACertificates('default')
  const calls: Array<{ url: string; method: string; protocol: string | null; authorization: string; dpop: string; body: unknown }> = []
  const handle = 'pcra_' + 'h'.repeat(43)
  const grantPrefix = '/kernel-execution/v1alpha1/grants/'
  const reviewPath = '/kernel-reviews/v1alpha1/runtime/artifact'
  const stagingPath = '/oauth2/runtime-transfer/destination/staging/start'
  const materializationPath = '/oauth2/runtime-transfer/destination/materialization/start'
  const activationPath = '/oauth2/runtime-transfer/destination/activation/start'
  const grantRequestId = 's'.repeat(43)
  const grantTarget = 'sha256:' + 'e'.repeat(64)
  let wrongGrant = false
  let wrongTarget = false
  let wrongArchiveOrigin = false
  const archivePath = '/oauth2/runtime-transfer/archive/export/start'
  let mode: 'ok' | 'redirect' | 'oversize' | 'secret-error' | 'wait' = 'ok'
  const tls = createHttpsServer({ cert, key: readFileSync(keyFile), minVersion: 'TLSv1.3' }, (request, response) => {
    let raw = ''
    request.setEncoding('utf8').on('data', chunk => { raw += chunk }).on('end', () => {
      calls.push({ url: request.url!, method: request.method!, protocol: (request.socket as TLSSocket).getProtocol(), authorization: request.headers.authorization!,
        dpop: request.headers.dpop as string, body: JSON.parse(raw) })
      const expiresAt = new Date(Date.now() + 10_000).toISOString()
      if (mode === 'wait') return
      if (mode === 'redirect') return response.writeHead(307, { location: '/redirected' }).end()
      if (mode === 'oversize') return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify('x'.repeat(9_000)))
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      if (mode === 'secret-error') return response.end(JSON.stringify({ rejected: handle }))
      if (request.url?.startsWith(grantPrefix)) {
        const kind = request.url.endsWith('/start') && !wrongGrant ? 'start' : 'follow'
        return response.end(JSON.stringify({ startRequestId: grantRequestId, targetDigest: wrongTarget ? 'sha256:' + 'f'.repeat(64) : grantTarget,
          token: 'pks_' + kind + '_' + 'T'.repeat(43), expiresAt: Date.now() + 10_000 }))
      }
      if (request.url === reviewPath) return response.end(JSON.stringify({ text: 'Plan '.repeat(2_000) }))
      if (request.url === activationPath) {
        return response.end(JSON.stringify({ approvalUrl: issuer + '/cloud-destination-activation#' + JSON.parse(raw).code, expiresAt }))
      }
      if (request.url === archivePath) {
        const code = JSON.parse(raw).code
        const page = wrongArchiveOrigin ? 'https://untrusted.fixture.invalid' : issuer
        return response.end(JSON.stringify({ approvalUrl: page + '/cloud-archive-export#' + code, expiresAt }))
      }
      return response.end(JSON.stringify(request.url?.endsWith('/start') ? { expiresAt } : { status: 'approved', handle, expiresAt }))
    })
  })
  const fakeIssuer = issuer
  const actualHttps = await vi.importActual<typeof import('node:https')>('node:https')
  const wire = vi.mocked(httpsRequest)
  wire.mockImplementation((url, options, handleResponse) => {
    const target = url instanceof URL && url.origin === PERKOS_API ? new URL(url.pathname, issuer) : url
    return actualHttps.request(target, options, handleResponse)
  })
  const actualFetch = globalThis.fetch
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    // The existing sign-in and token fixture uses loopback HTTP. Reservation requests below use real TLS.
    const address = typeof input === 'string' && input.startsWith(issuer + '/') ? fakeIssuer + input.slice(issuer.length) : input
    return actualFetch(address, init)
  })
  setDefaultCACertificates([...trusted, cert])
  try {
    await new Promise<void>(resolve => tls.listen(0, '127.0.0.1', () => resolve()))
    issuer = `https://127.0.0.1:${(tls.address() as AddressInfo).port}`
    identity = { ...identity, iss: issuer, sid: 'session-1' }
    metadata = { ...metadata, issuer, authorization_endpoint: `${issuer}/authorize` }
    let claimsOverride: Record<string, unknown> = {}
    let tokenType = 'DPoP'
    cloudTokens = proof => ({
      access_token: idToken({ ...identity, aud: issuer, typ: 'account', client_id: ACCOUNT_CLIENT,
        cnf: { jkt: thumbprintOf(proofKey(proof)!) }, ...claimsOverride }),
      token_type: tokenType, device_id: 'registered-device', expires_in: renewAsks === 0 ? 1 : 900,
    })
    const service = await account(signsIn)
    await service.signIn()
    const signal = new AbortController().signal
    const collectorSecret = 'crs_' + 'c'.repeat(43)
    const start = { subject: { accountId: EVM, deviceId: 'registered-device', deviceEpoch: 1 }, code: 'crb_' + 'b'.repeat(43), collectorSecret }
    const collect = { collectorSecret }
    const prefix = '/oauth2/runtime-transfer/approval/'
    await expect(service.cloudBrowserReservation('start', EVM, { ...start, subject: { ...start.subject, deviceEpoch: 0 } }, signal)).rejects.toThrow('invalid')
    await expect(service.cloudBrowserReservation('start', EVM, { ...start, subject: { ...start.subject, deviceId: 'another' } }, signal)).rejects.toThrow('invalid')
    await expect(service.cloudBrowserReservation('collect', '0x' + 'a'.repeat(40), collect, signal)).rejects.toThrow('matching PerkOS wallet')
    await expect(service.cloudBrowserReservation('collect', EVM, { collectorSecret: 'x'.repeat(9_000) }, signal)).rejects.toThrow('invalid')
    expect(calls).toHaveLength(0)
    await expect(service.cloudBrowserReservation('start', '0x' + EVM.slice(2).toUpperCase(), start, signal)).resolves.toEqual({ expiresAt: expect.any(String) })
    await expect(service.cloudBrowserReservation('collect', EVM, collect, signal)).resolves.toMatchObject({ status: 'approved', handle })
    expect(renewAsks).toBe(1)
    expect(calls.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
      { method: 'POST', url: prefix + 'start', body: start }, { method: 'POST', url: prefix + 'collect', body: collect },
    ])
    for (const call of calls) {
      expect(call.protocol).toBe('TLSv1.3')
      expect(call.authorization).toMatch(/^DPoP /)
      expect(signedBy(call.dpop, proofKey(call.dpop)!, 'dpop+jwt')).toMatchObject({ htm: 'POST', htu: issuer + call.url,
        ath: createHash('sha256').update(call.authorization.slice(5)).digest('base64url') })
    }
    expect(calls[0]!.dpop).not.toBe(calls[1]!.dpop)
    for (const failure of ['redirect', 'oversize', 'secret-error'] as const) {
      mode = failure
      const before = calls.length
      await expect(service.cloudBrowserReservation('collect', EVM, collect, signal)).rejects.toThrow('could not confirm')
      expect(calls).toHaveLength(before + 1)
      expect(calls.at(-1)?.url).toBe(prefix + 'collect')
    }
    mode = 'wait'
    const abort = new AbortController()
    const wait = service.cloudBrowserReservation('collect', EVM, collect, abort.signal)
    const failed = expect(wait).rejects.toThrow(/aborted/i)
    await vi.waitFor(() => expect(calls).toHaveLength(6))
    abort.abort()
    await failed
    expect(calls).toHaveLength(6)
    tokenType = 'Bearer'
    await expect(service.renew()).resolves.toBe('renewed')
    await expect(service.cloudBrowserReservation('collect', EVM, collect, signal)).rejects.toThrow('matching PerkOS wallet')
    tokenType = 'DPoP'
    claimsOverride = { sid: undefined }
    await expect(service.renew()).resolves.toBe('renewed')
    await expect(service.cloudBrowserReservation('collect', EVM, collect, signal)).rejects.toThrow('matching PerkOS wallet')
    const approval = { bindingId: 'binding', approvalId: 'approval', targetDigest: grantTarget }
    await expect(service.cloudExecutionGrant('start', EVM, approval, signal)).rejects.toThrow('matching PerkOS wallet')
    expect(calls).toHaveLength(6)
    claimsOverride = {}
    mode = 'ok'
    await expect(service.renew()).resolves.toBe('renewed')
    await expect(service.cloudExecutionGrant('start', EVM, { ...approval, approvalId: 'broken/id' }, signal)).rejects.toThrow('could not issue')
    await expect(service.cloudExecutionGrant('start', EVM, { ...approval, targetDigest: 'bad' }, signal)).rejects.toThrow('could not issue')
    expect(calls).toHaveLength(6)
    for (const action of ['start', 'follow'] as const) {
      await expect(service.cloudExecutionGrant(action, EVM, approval, signal)).resolves.toMatchObject({
        startRequestId: grantRequestId, targetDigest: grantTarget, token: 'pks_' + action + '_' + 'T'.repeat(43), expiresAt: expect.any(Number),
      })
      const call = calls.at(-1)!
      expect({ url: call.url, method: call.method, protocol: call.protocol, body: call.body }).toEqual({
        url: grantPrefix + action, method: 'POST', protocol: 'TLSv1.3', body: approval,
      })
      const ath = createHash('sha256').update(call.authorization.slice(5)).digest('base64url')
      expect(signedBy(call.dpop, proofKey(call.dpop)!, 'dpop+jwt')).toMatchObject({ htm: 'POST', htu: PERKOS_API + call.url, ath })
    }
    expect(calls.at(-2)?.dpop).not.toBe(calls.at(-1)?.dpop)
    wrongTarget = true
    await expect(service.cloudExecutionGrant('start', EVM, approval, signal)).rejects.toThrow('could not issue')
    wrongTarget = false
    wrongGrant = true
    await expect(service.cloudExecutionGrant('start', EVM, approval, signal)).rejects.toThrow('could not issue')
    const review = { requestId: 'local-request', bindingId: 'binding', executionApprovalId: 'approval', targetDigest: grantTarget,
      receiptId: 'receipt', stepId: 'step', reviewApprovalId: 'review-approval', reviewRevision: 7, part: 'plan' as const }
    await expect(service.cloudReviewArtifact(EVM, review, signal)).resolves.toEqual({ text: 'Plan '.repeat(2_000) })
    const reviewCall = calls.at(-1)!
    expect(reviewCall).toMatchObject({ url: reviewPath, method: 'POST', protocol: 'TLSv1.3', body: review })
    expect(signedBy(reviewCall.dpop, proofKey(reviewCall.dpop)!, 'dpop+jwt')).toMatchObject({
      htm: 'POST', htu: PERKOS_API + reviewPath,
      ath: createHash('sha256').update(reviewCall.authorization.slice(5)).digest('base64url'),
    })
    const staging = { bindingId: 'binding', intentKey: 'intent', destinationReceiptId: 'pending',
      taskId: 'archived', taskRevision: 7, code: 'stb_' + 'a'.repeat(43) }
    await expect(service.cloudStagingLink(EVM, staging, signal)).resolves.toHaveProperty('expiresAt')
    const staged = calls.at(-1)!
    expect(staged).toMatchObject({ url: stagingPath, method: 'POST', protocol: 'TLSv1.3', body: staging })
    expect(signedBy(staged.dpop, proofKey(staged.dpop)!, 'dpop+jwt')).toMatchObject({
      htm: 'POST', htu: issuer + stagingPath, ath: createHash('sha256').update(staged.authorization.slice(5)).digest('base64url'),
    })
    const materialization = { ...staging, stagedReceiptId: 'sealed', code: 'mtb_' + 'b'.repeat(43) }
    await expect(service.cloudMaterializationLink(EVM, materialization, signal)).resolves.toHaveProperty('expiresAt')
    const sealed = calls.at(-1)!
    expect(sealed).toMatchObject({ url: materializationPath, method: 'POST', protocol: 'TLSv1.3', body: materialization })
    expect(signedBy(sealed.dpop, proofKey(sealed.dpop)!, 'dpop+jwt')).toMatchObject({
      htm: 'POST', htu: issuer + materializationPath, ath: createHash('sha256').update(sealed.authorization.slice(5)).digest('base64url'),
    })
    await expect(service.cloudMaterializationLink('0x' + '1'.repeat(40), materialization, signal)).rejects.toThrow('matching PerkOS wallet')
    const activation = { ...staging, materializedReceiptId: 'materialized', sourceReceiptId: 'source-receipt',
      archiveDigest: 'sha256:' + 'a'.repeat(64), code: 'acb_' + Buffer.alloc(32, 1).toString('base64url') }
    await expect(service.cloudActivationLink(EVM, activation, signal)).resolves.toMatchObject({
      approvalUrl: issuer + '/cloud-destination-activation#' + activation.code,
    })
    const activating = calls.at(-1)!
    expect(activating).toMatchObject({ url: activationPath, method: 'POST', protocol: 'TLSv1.3', body: activation })
    expect(signedBy(activating.dpop, proofKey(activating.dpop)!, 'dpop+jwt')).toMatchObject({
      htm: 'POST', htu: issuer + activationPath, ath: createHash('sha256').update(activating.authorization.slice(5)).digest('base64url'),
    })
    const archive = { bindingId: 'binding', intentKey: 'intent', sourceReceiptId: 'source-receipt', taskId: 'task', taskRevision: 1 }
    const approvalUrl = await service.cloudArchivedExportApproval(archive, EVM, signal)
    const archiveCall = calls.at(-1)!
    expect(archiveCall).toMatchObject({ url: archivePath, method: 'POST', protocol: 'TLSv1.3',
      body: { ...archive, code: expect.stringMatching(/^exb_[A-Za-z0-9_-]{43}$/) } })
    const { code } = archiveCall.body as { code: string }
    expect(approvalUrl).toBe(issuer + '/cloud-archive-export#' + code)
    expect(signedBy(archiveCall.dpop, proofKey(archiveCall.dpop)!, 'dpop+jwt')).toMatchObject({
      htm: 'POST', htu: issuer + archivePath, ath: createHash('sha256').update(archiveCall.authorization.slice(5)).digest('base64url'),
    })
    wrongArchiveOrigin = true
    await expect(service.cloudArchivedExportApproval(archive, EVM, signal)).rejects.toThrow('could not open approval')
    await service.signOut()
    await expect(service.cloudArchivedExportApproval(archive, EVM, signal)).rejects.toThrow('matching PerkOS wallet')
    await expect(service.cloudStagingLink(EVM, staging, signal)).rejects.toThrow('matching PerkOS wallet')
    await expect(service.cloudMaterializationLink(EVM, materialization, signal)).rejects.toThrow('matching PerkOS wallet')
    await expect(service.cloudBrowserReservation('collect', EVM, collect, signal)).rejects.toThrow('matching PerkOS wallet')
    await expect(service.cloudExecutionGrant('follow', EVM, approval, signal)).rejects.toThrow('matching PerkOS wallet')
    await expect(service.cloudReviewArtifact(EVM, review, signal)).resolves.toBeUndefined()
    await expect(service.cloudActivationLink(EVM, activation, signal)).rejects.toThrow('matching PerkOS wallet')
    expect(calls).toHaveLength(16)
  } finally {
    wire.mockImplementation(actualHttps.request)
    fetch.mockRestore()
    tls.closeAllConnections()
    await new Promise<void>(resolve => tls.close(() => resolve()))
    setDefaultCACertificates(trusted)
  }
})

it('only finishes with the answer to its own sign-in, reached by this computer\'s number', async () => {
  let redirect = ''
  const answers: number[] = []
  const service = await account(url => {
    redirect = url.searchParams.get('redirect_uri') ?? ''
    void (async () => {
      // Another page on the computer calls the address without knowing this sign-in's state.
      answers.push((await fetch(`${redirect}?code=stolen&state=guessed`)).status)
      // A name that points at this computer is another site's page.
      const port = new URL(redirect).port
      answers.push(await byName(`${redirect}?code=stolen&state=${url.searchParams.get('state')}`, `evil.test:${port}`))
      answers.push((await fetch(`${redirect.replace('/callback', '/other')}?code=stolen&state=${url.searchParams.get('state')}`)).status)
      signsIn(url)
    })()
  })
  expect(await service.signIn()).toMatchObject({ wallet: EVM })
  expect(answers).toEqual([400, 404, 404])
  expect(exchanged.map(body => body['code'])).toEqual(['code-1'])
})

it.each([
  ['signed with a key the service never published', () => { signer = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey }],
  ['made for another app', () => { identity = { ...identity, aud: 'another-app' } }],
  ['from another issuer', () => { identity = { ...identity, iss: 'https://example.test' } }],
  ['already expired', () => { identity = { ...identity, exp: Math.floor(Date.now() / 1000) - 5 } }],
  ['without a wallet', () => { identity = { ...identity, sub: '' } }],
  ['of a wallet family it does not know', () => { identity = { ...identity, wallet_chain: 'bitcoin' } }],
])('signs nobody in on an identity %s', async (_name, spoil) => {
  spoil()
  const service = await account(signsIn)
  await expect(service.signIn()).rejects.toThrow('PerkOS answered with an identity this app cannot verify. Nobody was signed in.')
  expect(service.get()).toBeUndefined()
  expect(await ctx.secrets.get('account/refresh')).toBeUndefined()
  expect(existsSync(join(dataDir, 'account.json'))).toBe(false)
})

it('says so when the person leaves the page, when the code is refused, and when nobody comes back', async () => {
  const leaves = (url: URL): void => { void fetch(`${url.searchParams.get('redirect_uri')}?error=access_denied&state=${url.searchParams.get('state')}`).catch(() => undefined) }
  const refused = (url: URL): void => { void fetch(`${url.searchParams.get('redirect_uri')}?code=never-issued&state=${url.searchParams.get('state')}`).catch(() => undefined) }
  let browser = leaves
  const service = await account(url => browser(url), 150)
  await expect(service.signIn()).rejects.toThrow('You did not finish signing in. Nothing changed on this computer.')
  browser = refused
  await expect(service.signIn()).rejects.toThrow('The sign-in code was not accepted.')
  browser = () => undefined
  await expect(service.signIn()).rejects.toThrow('The sign-in was not finished in the browser in time.')
  // Giving up is the person's to do too, and a second ask while one waits joins it.
  const stop = new AbortController()
  const one = service.signIn(stop.signal)
  const two = service.signIn()
  expect(two).toBe(one)
  stop.abort()
  await expect(one).rejects.toThrow('The sign-in was cancelled.')
  expect(service.get()).toBeUndefined()
})

it('offers to sign in only where the service says it has a sign-in page, and goes to the page it names', async () => {
  const asked: URL[] = []
  // No page is configured here: the app learns it from the service.
  await ctx.plugin(Account, { dataDir, issuer, openUrl: url => { const parsed = new URL(url); asked.push(parsed); signsIn(parsed) } })
  expect(await ctx.account.status()).toEqual({ canSignIn: true, canSignInWithCode: false, signingIn: false })
  const signedIn = await ctx.account.signIn()
  expect(`${asked[0]!.origin}${asked[0]!.pathname}`).toBe(`${issuer}/authorize`)
  expect(await ctx.account.status()).toEqual({ account: signedIn, canSignIn: true, canSignInWithCode: false, signingIn: false })
})

it.each([
  ['lists no page', () => { metadata = { issuer, grant_types_supported: ['refresh_token'] } }],
  ['names a page but not the grant', () => { metadata = { issuer, authorization_endpoint: `${issuer}/authorize`, grant_types_supported: ['refresh_token'] } }],
  ['answers something that is not its description', () => { metadata = { hello: 'world' } }],
])('does not offer to sign in when the service %s', async (_name, change) => {
  change()
  await ctx.plugin(Account, { dataDir, issuer, openUrl: () => undefined })
  expect(await ctx.account.status()).toEqual({ canSignIn: false, canSignInWithCode: false, signingIn: false })
  await expect(ctx.account.signIn()).rejects.toThrow('Signing in to PerkOS is not available right now. Try again later.')
})

it('names the account page the service gives, when it is on the site of the page a person signs in on', async () => {
  metadata = { ...metadata, account_page: `${issuer}/account` }
  await ctx.plugin(Account, { dataDir, issuer, openUrl: () => undefined })
  expect(await ctx.account.status()).toEqual({ canSignIn: true, canSignInWithCode: false, signingIn: false, accountPage: `${issuer}/account` })
})

it.each([
  ['names none', () => undefined],
  ['names one on another site', () => { metadata = { ...metadata, account_page: 'http://127.0.0.1:9/account' } }],
  ['names one with a name and a password in it', () => { metadata = { ...metadata, account_page: `${issuer.replace('http://', 'http://someone:secret@')}/account` } }],
  ['names one but no page to sign in on', () => { metadata = { issuer, grant_types_supported: ['refresh_token'], account_page: `${issuer}/account` } }],
  ['names something that is no address', () => { metadata = { ...metadata, account_page: 42 } }],
])('names no account page when the service %s', async (_name, change) => {
  change()
  await ctx.plugin(Account, { dataDir, issuer, openUrl: () => undefined })
  expect((await ctx.account.status()).accountPage).toBeUndefined()
})

it('does not offer to sign in with no connection or no browser, and still says who signed in', async () => {
  const first = await account(signsIn)
  const signedIn = await first.signIn()
  await ctx.fiber.dispose()
  ctx = new Context()
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  await ctx.plugin(Account, { dataDir, issuer: 'http://127.0.0.1:9', openUrl: () => undefined })
  expect(await ctx.account.status()).toEqual({ account: signedIn, canSignIn: false, canSignInWithCode: false, signingIn: false })
  await ctx.fiber.dispose()
  ctx = new Context()
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  // The service is there, but this computer has no way to open a browser.
  await ctx.plugin(Account, { dataDir, issuer })
  expect((await ctx.account.status()).canSignIn).toBe(false)
})

it('never takes a sign-in page over an unencrypted address from a service on the network', async () => {
  // The same answer a far service would give: only its own claim that the page is plain http.
  const far = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ authorization_endpoint: 'http://auth.example.test/authorize', grant_types_supported: ['authorization_code'] }))
  })
  await new Promise<void>(resolve => far.listen(0, '127.0.0.1', () => resolve()))
  try {
    // Reached by a name, so it does not count as a service on this computer.
    await ctx.plugin(Account, { dataDir, issuer: `http://localhost:${(far.address() as AddressInfo).port}`, openUrl: () => undefined })
    expect((await ctx.account.status()).canSignIn).toBe(false)
  } finally {
    await new Promise(resolve => far.close(resolve))
  }
})

it('gives up a waiting sign-in when the person cancels it, and says it is waiting meanwhile', async () => {
  const service = await account(() => undefined)
  const said: boolean[] = []
  ctx.on('account/waiting', waiting => said.push(waiting))
  const waiting = service.signIn()
  expect((await service.status()).signingIn).toBe(true)
  expect(said).toEqual([true])
  // A second view asking joins the same sign-in: nothing new started waiting.
  void service.signIn().catch(() => undefined)
  expect(said).toEqual([true])
  service.cancelSignIn()
  await expect(waiting).rejects.toThrow('The sign-in was cancelled.')
  expect((await service.status()).signingIn).toBe(false)
  expect(said).toEqual([true, false])
  // Cancelling with nothing waiting does nothing.
  service.cancelSignIn()
  expect(said).toEqual([true, false])
})

it('says when a sign-in starts and stops waiting, however it ends', async () => {
  const said: boolean[] = []
  ctx.on('account/waiting', waiting => said.push(waiting))
  // It finishes.
  const service = await account(signsIn)
  await service.signIn()
  expect(said).toEqual([true, false])
  // Nobody comes back in time.
  await service.signOut()
  await ctx.fiber.dispose()
  ctx = new Context()
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  ctx.on('account/waiting', waiting => said.push(waiting))
  const impatient = await account(() => undefined, 30)
  await expect(impatient.signIn()).rejects.toThrow('in time')
  expect(said).toEqual([true, false, true, false])
  expect((await impatient.status()).signingIn).toBe(false)
})

// A computer with no window: it shows a code, and a person approves it from another device.

it('signs in with a code: shows it, asks until the person approves, and keeps the same session a browser gives', async () => {
  offersCodes()
  decisions = ['pending', 'pending', 'approved']
  const service = await account(() => { throw new Error('a computer with no window opens no browser') })
  const said: boolean[] = []
  const changes: Array<AccountView | undefined> = []
  ctx.on('account/waiting', waiting => said.push(waiting))
  ctx.on('account/changed', next => changes.push(next))
  expect(await service.status()).toMatchObject({ canSignInWithCode: true, signingIn: false })

  const shown: Array<{ userCode: string; page: string; expiresAt: number }> = []
  let whileWaiting: Awaited<ReturnType<Account['status']>> | undefined
  const signedIn = await service.signInWithCode(code => { shown.push(code); void service.status().then(status => { whileWaiting = status }) }, mine)

  // The person is shown the short code and the page, once. The long code stays in this computer.
  expect(shown).toHaveLength(1)
  expect(shown[0]).toMatchObject({ userCode: 'KDWP-RTXN', page: `${issuer}/device` })
  // With the name this computer gave the service, which the page shows before the person approves.
  expect((shown[0] as { computer?: string }).computer).toBe(asked[0]!['node_name'])
  // The service gave no link with the code in it, so there is none: this app builds none.
  expect(shown[0]).not.toHaveProperty('link')
  expect(shown[0]!.expiresAt - Date.now()).toBeGreaterThan(590_000)
  expect(JSON.stringify(shown)).not.toContain('the-long-code')
  // While it waits, anyone asking is told a sign-in is under way and which code is showing.
  expect(whileWaiting).toMatchObject({ signingIn: true, code: { userCode: 'KDWP-RTXN', page: `${issuer}/device` } })
  // What the service was asked: this app, and a name for the person to recognise this computer by.
  expect(asked).toHaveLength(1)
  expect(asked[0]).toMatchObject({ client_id: ACCOUNT_CLIENT, scope: 'openid' })
  expect(typeof asked[0]!['node_name']).toBe('string')
  expect(String(asked[0]!['node_name']).length).toBeGreaterThan(0)
  expect(String(asked[0]!['node_name']).length).toBeLessThanOrEqual(64)
  expect(asks).toBe(3)

  expect(signedIn).toMatchObject({ wallet: EVM, chain: 'evm' })
  expect(service.get()).toEqual(signedIn)
  expect(changes).toEqual([signedIn])
  expect(await ctx.secrets.get('account/refresh')).toBe('refresh-from-a-code')
  expect(JSON.parse(readFileSync(join(dataDir, 'account.json'), 'utf8'))).toEqual(signedIn)
  // It said when it started waiting, again when there was a code to show, again when a wallet had approved and
  // the person here was asked about it, again when their answer was in and it was finishing, and when it stopped.
  expect(said).toEqual([true, true, true, true, false])
  expect(await service.status()).toMatchObject({ signingIn: false, account: signedIn })
  expect((await service.status()).code).toBeUndefined()
})

it('asks more slowly when told to, and keeps asking through trouble at the service', async () => {
  offersCodes()
  decisions = ['slow_down', 'trouble', 'pending', 'approved']
  const service = await account(() => undefined)
  const started = Date.now()
  await service.signInWithCode(() => undefined, mine)
  expect(asks).toBe(4)
  // 15 ms, then 30 ms three times once it was told to slow down: never as fast as before.
  expect(Date.now() - started).toBeGreaterThanOrEqual(15 + 30 * 3 - 10)
})

it('says so when the person refuses, when nobody approves in time, and when the service names another code', async () => {
  offersCodes()
  const service = await account(() => undefined)
  decisions = ['pending', 'denied']
  await expect(service.signInWithCode(() => undefined, mine)).rejects.toThrow('The sign-in was refused on the page. Nothing changed on this computer.')
  decisions = ['expired']
  await expect(service.signInWithCode(() => undefined, mine)).rejects.toThrow('Nobody approved the code in time. Start again to get a new one.')
  // A code that runs out while this computer is still asking ends the same way.
  codeAnswer = { ...codeAnswer, expires_in: 0.05 }
  decisions = []
  await expect(service.signInWithCode(() => undefined, mine)).rejects.toThrow('Nobody approved the code in time.')
  // An answer the service cannot mean: said as the service said it.
  codeAnswer = { ...codeAnswer, expires_in: 600, device_code: 'another-code' }
  await expect(service.signInWithCode(() => undefined, mine)).rejects.toThrow('The device code is not valid for this app, or was already used.')
  expect(service.get()).toBeUndefined()
  expect(await ctx.secrets.get('account/refresh')).toBeUndefined()
  expect((await service.status()).signingIn).toBe(false)
})

it('gives up a code that waits when the person cancels, and takes one sign-in at a time', async () => {
  offersCodes()
  const service = await account(() => undefined)
  const waiting = service.signInWithCode(() => undefined, mine)
  // Until the code is on screen it is one sign-in under way; then it is a code that waits.
  await expect.poll(async () => (await service.status()).code?.userCode).toBe('KDWP-RTXN')
  await expect(service.signIn()).rejects.toThrow('already signing in with a code')
  await expect(service.signInWithCode(() => undefined, mine)).rejects.toThrow('already signing in with a code')
  service.cancelSignIn()
  await expect(waiting).rejects.toThrow('The sign-in was cancelled.')
  expect((await service.status()).signingIn).toBe(false)
  expect((await service.status()).code).toBeUndefined()
  // And the other way round: a browser sign-in that waits is not replaced by a code.
  const browser = service.signIn()
  await expect(service.signInWithCode(() => undefined, mine)).rejects.toThrow('already signing in through the browser')
  service.cancelSignIn()
  await expect(browser).rejects.toThrow('The sign-in was cancelled.')
  expect(asked).toHaveLength(1)
})

it('does not offer a code where the service does not list it', async () => {
  const service = await account(() => undefined)
  // Not listed at all.
  expect((await service.status()).canSignInWithCode).toBe(false)
  await expect(service.signInWithCode(() => undefined, mine)).rejects.toThrow('Signing in with a code is not available right now.')
  expect(asked).toHaveLength(0)
})

it('does not send a code request to an address that is not the service\'s own', async () => {
  // The document names another site as the place to ask: this computer's code would be sent there.
  const far = createServer((_request, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(codeAnswer)) })
  await new Promise<void>(resolve => far.listen(0, '127.0.0.1', () => resolve()))
  try {
    const other = `http://127.0.0.1:${(far.address() as AddressInfo).port}`
    offersCodes()
    metadata = { ...metadata, device_authorization_endpoint: `${other}/oauth2/device_authorization`, revocation_endpoint: `${other}/oauth2/revoke` }
    const service = await account(signsIn)
    expect((await service.status()).canSignInWithCode).toBe(false)
    await expect(service.signInWithCode(() => undefined, mine)).rejects.toThrow('not available right now')
    // Nor is another site told which session to end.
    await service.signIn()
    expect(await service.signOut()).toBe(false)
    expect(ended).toEqual([])
  } finally {
    await new Promise(resolve => far.close(resolve))
  }
})

it('does not show a page on another site, even when the service answers with one', async () => {
  offersCodes()
  codeAnswer = { ...codeAnswer, verification_uri: 'http://127.0.0.1:9/device' }
  const service = await account(() => undefined)
  const shown: unknown[] = []
  await expect(service.signInWithCode(code => shown.push(code), mine)).rejects.toThrow('a page this app does not trust')
  expect(shown).toEqual([])
  expect(asks).toBe(0)
  // And an answer with no code to show is not shown either.
  codeAnswer = { device_code: 'the-long-code-only-this-computer-has', verification_uri: `${issuer}/device`, expires_in: 600, interval: 5 }
  await expect(service.signInWithCode(code => shown.push(code), mine)).rejects.toThrow('without a code to show')
  expect(shown).toEqual([])
})

// A code can be approved by whoever sees it. The computer keeps a session only once the person at it says the
// wallet that approved is theirs.

/** Start a sign-in with a code that the page approves at once, and stop at the question. */
async function untilAsked(service: Account): Promise<{ waiting: Promise<AccountView>; wallets: AccountView[]; until: number[] }> {
  decisions = ['approved']
  const wallets: AccountView[] = []
  const until: number[] = []
  const waiting = service.signInWithCode(() => undefined, (wallet, answerBy) => { wallets.push(wallet); until.push(answerBy) })
  // Nobody may be waiting on it when a test looks elsewhere first.
  waiting.catch(() => undefined)
  await expect.poll(() => wallets.length).toBe(1)
  return { waiting, wallets, until }
}

/** Nothing of a session is on this computer. */
async function nothingKept(service: Account): Promise<void> {
  expect(service.get()).toBeUndefined()
  expect(await ctx.secrets.get('account/refresh')).toBeUndefined()
  expect(existsSync(join(dataDir, 'account.json'))).toBe(false)
  expect(existsSync(join(dataDir, 'account-device.json'))).toBe(false)
}

it('keeps nothing of a session a code brought until the person at this computer says the wallet is theirs', async () => {
  offersCodes()
  identity = { ...identity, sub: SOLANA, wallet_chain: 'solana' }
  const service = await account(() => undefined)
  const changes: Array<AccountView | undefined> = []
  ctx.on('account/changed', next => changes.push(next))
  // With nothing asked there is no answer to take.
  expect(service.answerSignIn(true)).toBe(false)
  const { waiting, wallets, until } = await untilAsked(service)

  // The person is shown the wallet that approved, whole and as the service wrote it, and until when they may answer.
  expect(wallets[0]).toMatchObject({ wallet: SOLANA, chain: 'solana' })
  expect(until[0]! - Date.now()).toBeGreaterThan(CONFIRM_WALLET_MS - 5_000)
  expect(until[0]! - Date.now()).toBeLessThanOrEqual(CONFIRM_WALLET_MS)
  // The service handed the session over, and this computer holds it without keeping it.
  expect(live.has('refresh-from-a-code')).toBe(true)
  await nothingKept(service)
  expect(changes).toEqual([])
  const status = await service.status()
  expect(status).toMatchObject({ signingIn: true, asked: { wallet: SOLANA, chain: 'solana' }, answerBy: until[0] })
  // Nothing is finishing yet: the answer is still waited for.
  expect(status.finishing).toBeUndefined()
  // The code did its work: it is no longer what waits.
  expect(status.code).toBeUndefined()
  expect(status.account).toBeUndefined()
  // One sign-in at a time, also while the question waits.
  await expect(service.signIn()).rejects.toThrow('already signing in with a code')
  await expect(service.signInWithCode(() => undefined, mine)).rejects.toThrow('already signing in with a code')

  expect(service.answerSignIn(true)).toBe(true)
  const signedIn = await waiting
  expect(signedIn).toMatchObject({ wallet: SOLANA, chain: 'solana' })
  expect(service.get()).toEqual(signedIn)
  expect(changes).toEqual([signedIn])
  expect(await ctx.secrets.get('account/refresh')).toBe('refresh-from-a-code')
  expect(ended).toEqual([])
  expect((await service.status()).asked).toBeUndefined()
  expect((await service.status()).answerBy).toBeUndefined()
  expect((await service.status()).finishing).toBeUndefined()
  // Answered once: a second answer has nothing to answer.
  expect(service.answerSignIn(false)).toBe(false)
  expect(service.get()).toEqual(signedIn)
})

it('ends the session at the service and keeps nothing when the person says the wallet is not theirs', async () => {
  offersCodes()
  const service = await account(() => undefined)
  const said: boolean[] = []
  ctx.on('account/waiting', waiting => said.push(waiting))
  const { waiting } = await untilAsked(service)
  expect(service.answerSignIn(false)).toBe(true)
  await expect(waiting).rejects.toThrow('This computer was not signed in. Its session was ended at PerkOS.')
  // The service was told which session to end, and it is over there.
  expect(ended).toEqual(['refresh-from-a-code'])
  expect(live.has('refresh-from-a-code')).toBe(false)
  await nothingKept(service)
  expect(await service.status()).toMatchObject({ signingIn: false })
  expect((await service.status()).asked).toBeUndefined()
  expect(said.at(-1)).toBe(false)
  expect(service.answerSignIn(true)).toBe(false)
})

it('does not sign in when nobody answers in time, or when the sign-in is cancelled while it asks', async () => {
  offersCodes()
  expect(CONFIRM_WALLET_MS).toBe(120_000)
  const service = await account(() => undefined, undefined, 60)
  const silent = await untilAsked(service)
  await expect(silent.waiting).rejects.toThrow('Nobody answered in time, so this computer was not signed in. Its session was ended at PerkOS.')
  expect(ended).toEqual(['refresh-from-a-code'])
  await nothingKept(service)
  // An answer that comes after that answers nothing.
  expect(service.answerSignIn(true)).toBe(false)
  await nothingKept(service)

  await ctx.fiber.dispose()
  ctx = new Context()
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  ended.length = 0
  const patient = await account(() => undefined)
  const cancelled = await untilAsked(patient)
  patient.cancelSignIn()
  await expect(cancelled.waiting).rejects.toThrow('The sign-in was cancelled. Its session was ended at PerkOS.')
  expect(ended).toEqual(['refresh-from-a-code'])
  await nothingKept(patient)
  expect((await patient.status()).signingIn).toBe(false)
})

it('says so when the service could not be told to end a session nobody vouched for', async () => {
  offersCodes()
  ending = 'trouble'
  const service = await account(() => undefined)
  const { waiting } = await untilAsked(service)
  service.answerSignIn(false)
  await expect(waiting).rejects.toThrow('This computer was not signed in. PerkOS could not be told to end its session: nothing on this computer keeps it, and it runs out on its own.')
  expect(ended).toEqual(['refresh-from-a-code'])
  await nothingKept(service)
})

it('asks nobody about a wallet it cannot verify, and ends the session that came with it', async () => {
  offersCodes()
  signer = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
  decisions = ['approved']
  const service = await account(() => undefined)
  const wallets: AccountView[] = []
  await expect(service.signInWithCode(() => undefined, wallet => wallets.push(wallet))).rejects.toThrow('an identity this app cannot verify')
  expect(wallets).toEqual([])
  await nothingKept(service)
  // The service handed a session over: it is not left there for nobody.
  expect(ended).toEqual(['refresh-from-a-code'])
  expect(live.has('refresh-from-a-code')).toBe(false)
})

it('ends the session when the question cannot be shown, and leaves nothing behind for the next sign-in', async () => {
  offersCodes()
  // The person has 400 ms to answer in this test.
  const service = await account(() => undefined, undefined, 400)
  decisions = ['approved']
  const failedAt = Date.now()
  await expect(service.signInWithCode(() => undefined, () => { throw new Error('the screen is gone') })).rejects.toThrow('the screen is gone')
  expect(ended).toEqual(['refresh-from-a-code'])
  await nothingKept(service)
  expect(await service.status()).toMatchObject({ signingIn: false })
  expect((await service.status()).asked).toBeUndefined()
  // The next sign-in's question is its own. It is asked 300 ms later, and looked at 500 ms after the first one
  // failed: had the first one's wait been left running, it would have ended by then and taken this one down.
  ended.length = 0
  await new Promise(resolve => setTimeout(resolve, Math.max(0, failedAt + 300 - Date.now())))
  const next = await untilAsked(service)
  await new Promise(resolve => setTimeout(resolve, Math.max(0, failedAt + 500 - Date.now())))
  expect((await service.status()).asked).toMatchObject({ wallet: EVM })
  expect(service.answerSignIn(true)).toBe(true)
  await expect(next.waiting).resolves.toMatchObject({ wallet: EVM })
  expect(ended).toEqual([])
})

it('ends a session that came with a refresh token and no identity token', async () => {
  offersCodes()
  decisions = ['nameless']
  const service = await account(() => undefined)
  const wallets: AccountView[] = []
  await expect(service.signInWithCode(() => undefined, wallet => wallets.push(wallet))).rejects.toThrow('PerkOS answered the sign-in without a session. Try again.')
  expect(wallets).toEqual([])
  // A refresh token is a session at the service, whoever it is for: it is not left there for nobody.
  expect(ended).toEqual(['refresh-from-a-code'])
  expect(live.has('refresh-from-a-code')).toBe(false)
  await nothingKept(service)
})

it('says the sign-in is finishing, with no code and nothing to cancel, while it ends a session it did not take', async () => {
  offersCodes()
  // The service takes half a second to end a session.
  endingTakesMs = 500
  const service = await account(() => undefined)
  const said: boolean[] = []
  ctx.on('account/waiting', waiting => said.push(waiting))
  /** The status once the service has been told to end the session, before it has answered. */
  const whileEnding = async (): Promise<Awaited<ReturnType<Account['status']>>> => {
    await expect.poll(() => ended.length).toBe(1)
    const status = await service.status()
    expect(live.has('refresh-from-a-code')).toBe(true)
    return status
  }

  // An identity that does not verify: the code was still showing when it arrived.
  signer = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
  decisions = ['approved']
  const unverified = service.signInWithCode(() => undefined, mine)
  unverified.catch(() => undefined)
  const first = await whileEnding()
  expect(first).toMatchObject({ signingIn: true, finishing: true })
  expect(first.code).toBeUndefined()
  expect(first.asked).toBeUndefined()
  await expect(unverified).rejects.toThrow('an identity this app cannot verify')
  expect(live.has('refresh-from-a-code')).toBe(false)
  // Said when it started, when the code was shown, when it began to end the session, and when it stopped.
  expect(said).toEqual([true, true, true, false])
  expect((await service.status()).finishing).toBeUndefined()

  // A question that cannot be shown.
  signer = key
  ended.length = 0
  said.length = 0
  decisions = ['approved']
  const unasked = service.signInWithCode(() => undefined, () => { throw new Error('the screen is gone') })
  unasked.catch(() => undefined)
  const second = await whileEnding()
  expect(second).toMatchObject({ signingIn: true, finishing: true })
  expect(second.code).toBeUndefined()
  expect(second.asked).toBeUndefined()
  await expect(unasked).rejects.toThrow('the screen is gone')
  // As before, with the question it tried to show in between.
  expect(said).toEqual([true, true, true, true, false])
})

it('takes back what it kept when the file beside the keychain cannot be written, and ends the session', async () => {
  offersCodes()
  const service = await account(() => undefined)
  const { waiting } = await untilAsked(service)
  // A folder stands where the file that says who signed in is written: the keychain takes the token first, then the file fails.
  mkdirSync(join(dataDir, 'account.json.tmp'))
  expect(service.answerSignIn(true)).toBe(true)
  await expect(waiting).rejects.toThrow()
  expect(ended).toEqual(['refresh-from-a-code'])
  expect(live.has('refresh-from-a-code')).toBe(false)
  // Ended there and not kept here: the token is out of the keychain again.
  await nothingKept(service)
  expect((await service.status()).signingIn).toBe(false)
})

it('takes back a sign-in that failed after it was kept, before the service is told, and ends the session whatever a listener does', async () => {
  offersCodes()
  const service = await account(() => undefined)
  // A listener that fails on every change, and notes whether the service had been told by then.
  const heard: Array<{ wallet: string | undefined; told: number }> = []
  ctx.on('account/changed', next => { heard.push({ wallet: next?.wallet, told: ended.length }); throw new Error('a listener broke') })
  const { waiting } = await untilAsked(service)
  expect(service.answerSignIn(true)).toBe(true)
  await expect(waiting).rejects.toThrow('a listener broke')
  // Signed in for a moment, then forgotten, and only then was the service told.
  expect(heard).toEqual([{ wallet: EVM, told: 0 }, { wallet: undefined, told: 0 }])
  expect(ended).toEqual(['refresh-from-a-code'])
  expect(live.has('refresh-from-a-code')).toBe(false)
  await nothingKept(service)
})

it('checks who the session is for once: a yes given late in the wait still signs in as the wallet that was shown', async () => {
  offersCodes()
  // The identity is good for two seconds: long enough to be checked when it arrives, not when the person answers.
  identity = { ...identity, exp: Math.floor(Date.now() / 1000) + 2 }
  const service = await account(() => undefined)
  const { waiting, wallets } = await untilAsked(service)
  await new Promise(resolve => setTimeout(resolve, 2_200))
  service.answerSignIn(true)
  const signedIn = await waiting
  expect(signedIn).toMatchObject({ wallet: wallets[0]!.wallet })
  expect(await ctx.secrets.get('account/refresh')).toBe('refresh-from-a-code')
  expect(ended).toEqual([])
})

it('says when a sign-in that waits has ended, and that it is finishing between the answer and its end', async () => {
  offersCodes()
  const service = await account(() => undefined)
  // Nothing waits: settled at once.
  await service.settled()
  // The service is slow to end a session: between the no and its end the sign-in is finishing.
  const slow = createServer((request, response) => {
    request.resume()
    request.on('end', () => setTimeout(() => { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{}') }, 300))
  })
  await new Promise<void>(resolve => slow.listen(0, '127.0.0.1', () => resolve()))
  try {
    const { waiting } = await untilAsked(service)
    let settled = false
    void service.settled().then(() => { settled = true })
    // Ending goes to the slow stand-in from here on. It is the service's own address as far as the app knows: only the port differs in this test.
    const real = globalThis.fetch
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      real(String(input).endsWith('/oauth2/revoke') ? `http://127.0.0.1:${(slow.address() as AddressInfo).port}/oauth2/revoke` : input, init)) as typeof fetch
    try {
      service.answerSignIn(false)
      await new Promise(resolve => setTimeout(resolve, 80))
      const between = await service.status()
      expect(between).toMatchObject({ signingIn: true, finishing: true })
      expect(between.asked).toBeUndefined()
      expect(between.code).toBeUndefined()
      expect(settled).toBe(false)
      // Nothing is left to cancel, and a second sign-in is told what is really under way.
      service.cancelSignIn()
      await expect(service.signInWithCode(() => undefined, mine)).rejects.toThrow('This computer is already signing in with a code.')
      await expect(service.signIn()).rejects.toThrow('already signing in with a code')
      await expect(waiting).rejects.toThrow('This computer was not signed in. Its session was ended at PerkOS.')
      await service.settled()
      expect(settled).toBe(true)
      expect((await service.status()).finishing).toBeUndefined()
    } finally {
      globalThis.fetch = real
    }
  } finally {
    await new Promise(resolve => slow.close(resolve))
  }
})

it('ends a held session on the way out when the app closes while it asks', async () => {
  offersCodes()
  const service = await account(() => undefined)
  const { waiting } = await untilAsked(service)
  // What the serve console does before it stops: give up, and wait for the end.
  service.cancelSignIn()
  await service.settled()
  await expect(waiting).rejects.toThrow('The sign-in was cancelled. Its session was ended at PerkOS.')
  expect(ended).toEqual(['refresh-from-a-code'])
  await nothingKept(service)
})

// What the service answers when asked for a code is printed in a terminal and drawn as a QR code.

it('reads the answer to "give me a code" strictly, and takes a link only when it is the page, # and the code', () => {
  const good = { device_code: 'long', user_code: 'KDWP-RTXN', verification_uri: 'https://auth.perkos.xyz/device', expires_in: 600, interval: 5 }
  expect(readCodeAnswer(good)).toEqual({ deviceCode: 'long', userCode: 'KDWP-RTXN', page: 'https://auth.perkos.xyz/device', expiresIn: 600, interval: 5 })
  expect(readCodeAnswer({ ...good, interval: 'soon' })).toEqual({ deviceCode: 'long', userCode: 'KDWP-RTXN', page: 'https://auth.perkos.xyz/device', expiresIn: 600 })
  // The link, exactly.
  expect(readCodeAnswer({ ...good, verification_uri_complete: 'https://auth.perkos.xyz/device#KDWP-RTXN' })).toMatchObject({ link: 'https://auth.perkos.xyz/device#KDWP-RTXN' })
  for (const link of [
    // Another code, another page, another site, the code where a server would see it, something after it, not a text.
    'https://auth.perkos.xyz/device#BCDF-GHJK', 'https://auth.perkos.xyz/other#KDWP-RTXN', 'https://auth.perkos.example/device#KDWP-RTXN', 'https://auth.perkos.xyz/device?user_code=KDWP-RTXN',
    'https://auth.perkos.xyz/device#KDWP-RTXN&next=https://elsewhere.example', 'https://auth.perkos.xyz/device#kdwp-rtxn', 'https://auth.perkos.xyz/device#KDWPRTXN', ' https://auth.perkos.xyz/device#KDWP-RTXN',
    'https://auth.perkos.xyz/device', '', 5, null, ['https://auth.perkos.xyz/device#KDWP-RTXN'],
  ]) {
    const read = readCodeAnswer({ ...good, verification_uri_complete: link })
    expect(read, JSON.stringify(link)).toMatchObject({ userCode: 'KDWP-RTXN', page: 'https://auth.perkos.xyz/device' })
    expect(read, JSON.stringify(link)).not.toHaveProperty('link')
  }
  // A code is letters, digits and dashes, 32 at most: nothing that moves a cursor or passes for part of an address.
  for (const code of ['', 'KDWP RTXN', 'KDWP-RTXN\n', '\u001b[2JKDWP', 'KDWP#RTXN', 'KDWP/RTXN', 'KDWP?RTXN', 'KDWP-RTXÑ', 'A'.repeat(33), 5, null, undefined]) {
    expect(readCodeAnswer({ ...good, user_code: code }), JSON.stringify(code)).toBe('no-code')
  }
  expect(readCodeAnswer({ ...good, user_code: 'A'.repeat(32) })).toMatchObject({ userCode: 'A'.repeat(32) })
  // Dashes alone are no code.
  for (const code of ['-', '--------']) expect(readCodeAnswer({ ...good, user_code: code }), code).toBe('no-code')
  // A code that says it lasts for ever is believed for an hour, and the wait between asks is a second to a minute.
  expect(readCodeAnswer({ ...good, expires_in: 1e308 })).toMatchObject({ expiresIn: 3_600 })
  expect(readCodeAnswer({ ...good, expires_in: 3_601 })).toMatchObject({ expiresIn: 3_600 })
  for (const [interval, taken] of [[3_000_000, 60], [61, 60], [60, 60], [5, 5], [0.001, 1], [0, 1], [-5, 1]] as const) expect(readCodeAnswer({ ...good, interval }), String(interval)).toMatchObject({ interval: taken })
  expect(readCodeAnswer({ ...good, interval: Number.POSITIVE_INFINITY })).not.toHaveProperty('interval')
  for (const without of [{ device_code: '' }, { device_code: 5 }, { expires_in: 0 }, { expires_in: -1 }, { expires_in: '600' }, { expires_in: Number.NaN }]) {
    expect(readCodeAnswer({ ...good, ...without }), JSON.stringify(without)).toBe('no-code')
  }
  expect(readCodeAnswer(undefined)).toBe('no-code')
  expect(readCodeAnswer('a code')).toBe('no-code')
  // The page is a plain address as an address parser writes it back: no user, no query, nothing after #.
  for (const page of [
    'https://auth.perkos.xyz/device?next=1', 'https://auth.perkos.xyz/device?', 'https://auth.perkos.xyz/device#KDWP-RTXN', 'https://auth.perkos.xyz/device#', 'https://someone@auth.perkos.xyz/device',
    'https://someone:secret@auth.perkos.xyz/device', 'HTTPS://AUTH.PERKOS.XYZ/device', 'https://auth.perkos.xyz', 'https://auth.perkos.xyz/a/../device', 'https://auth.perkos.xyz/device\n', ' https://auth.perkos.xyz/device',
    'auth.perkos.xyz/device', '/device', '', 5, null, undefined,
    // Not a web address at all, or one too long to print and draw.
    'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'phantom://browse/x', `https://auth.perkos.xyz/${'d'.repeat(180)}`,
  ]) {
    expect(readCodeAnswer({ ...good, verification_uri: page }), JSON.stringify(page)).toBe('no-page')
  }
})

it('shows the link the service gave only when it is exactly its own page and code, and shows no page that is not a plain address', async () => {
  offersCodes()
  const service = await account(() => undefined)
  const shown: Array<{ link?: string; page: string }> = []
  const tried = async (answer: Record<string, unknown>): Promise<void> => {
    codeAnswer = { ...codeAnswer, ...answer }
    decisions = ['approved']
    await service.signInWithCode(code => shown.push(code), mine)
    await service.signOut()
  }
  // While the code waits, the status carries the link too: typing sign-in again draws the same picture.
  codeAnswer = { ...codeAnswer, verification_uri_complete: `${issuer}/device#KDWP-RTXN` }
  decisions = []
  const waits = service.signInWithCode(code => shown.push(code), mine)
  await expect.poll(async () => (await service.status()).code).toMatchObject({ link: `${issuer}/device#KDWP-RTXN`, computer: expect.any(String) })
  service.cancelSignIn()
  await expect(waits).rejects.toThrow('The sign-in was cancelled.')
  shown.length = 0
  await tried({ verification_uri_complete: `${issuer}/device#KDWP-RTXN` })
  expect(shown.at(-1)).toMatchObject({ page: `${issuer}/device`, link: `${issuer}/device#KDWP-RTXN` })
  // A link to somewhere else, or with another code in it, is not shown: the person types the code on the page.
  await tried({ verification_uri_complete: 'https://elsewhere.example/device#KDWP-RTXN' })
  expect(shown.at(-1)).not.toHaveProperty('link')
  await tried({ verification_uri_complete: `${issuer}/device#BCDF-GHJK` })
  expect(shown.at(-1)).not.toHaveProperty('link')
  expect(shown).toHaveLength(3)
  // A page with something after its address is no page to send a person to.
  codeAnswer = { ...codeAnswer, verification_uri: `${issuer}/device?next=https://elsewhere.example`, verification_uri_complete: undefined }
  await expect(service.signInWithCode(code => shown.push(code), mine)).rejects.toThrow('a page this app does not trust')
  codeAnswer = { ...codeAnswer, verification_uri: `${issuer}/device`, user_code: 'KDWP\u001b[2J' }
  await expect(service.signInWithCode(code => shown.push(code), mine)).rejects.toThrow('without a code to show')
  expect(shown).toHaveLength(3)
})

it('shows a page only on the service\'s own site when the service lists no sign-in page of its own', async () => {
  offersCodes()
  // No sign-in page listed, and none set by hand: the page for a code must be the service's own site.
  metadata = { issuer, grant_types_supported: ['refresh_token', CODE_GRANT], device_authorization_endpoint: `${issuer}/oauth2/device_authorization`, revocation_endpoint: `${issuer}/oauth2/revoke` }
  await ctx.plugin(Account, { dataDir, issuer, codePollMs: 15, renewEveryMs: 0 })
  const service = ctx.account
  const shown: unknown[] = []
  codeAnswer = { ...codeAnswer, verification_uri: 'http://127.0.0.1:9/device' }
  await expect(service.signInWithCode(code => shown.push(code), mine)).rejects.toThrow('a page this app does not trust')
  expect(shown).toEqual([])
  codeAnswer = { ...codeAnswer, verification_uri: `${issuer}/device` }
  decisions = ['approved']
  await expect(service.signInWithCode(code => shown.push(code), mine)).resolves.toMatchObject({ wallet: EVM })
  expect(shown).toHaveLength(1)
})

it('cleans this computer\'s name the way the service will, so the name printed is the name the page shows', async () => {
  // The service's own rule (PerkOS-OAuth src/nodeName.ts), kept beside this one: a change there is copied here.
  const service = (raw: string): string => raw.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim()
  for (const name of ['Mac mini in the studio', 'Mac  mini', 'Mac\tmini', ' Julio’s Mac mini ', 'Mac\u001b[2J mini\u009b31m', 'evil\u202egnp.exe', 'a\u200bb\u2066c\ufeff', 'x'.repeat(40)]) {
    expect(shownName(name), JSON.stringify(name)).toBe(service(name))
  }
  // 64 characters at most, which is what the service takes, and never ending on a space.
  expect(shownName(`${'x'.repeat(63)} ${'y'.repeat(20)}`)).toBe('x'.repeat(63))
  expect(shownName('\u001b\u0007')).toBe('')
  // The cut falls between characters: one written as a pair (an emoji) is whole or left out, never halved.
  const emoji = String.fromCodePoint(0x1f600)
  expect(emoji).toHaveLength(2)
  expect(shownName(`${'x'.repeat(63)}${emoji}`)).toBe('x'.repeat(63))
  expect(shownName(`${'x'.repeat(62)}${emoji}y`)).toBe(`${'x'.repeat(62)}${emoji}`)
  expect(shownName(emoji.repeat(40))).toBe(emoji.repeat(32))
  expect(shownName(`x${emoji.repeat(40)}`)).toBe(`x${emoji.repeat(31)}`)
  for (const name of [`${'x'.repeat(63)}${emoji}`, `${'x'.repeat(62)}${emoji}y`, emoji.repeat(40), `x${emoji.repeat(40)}`]) {
    const cut = shownName(name)
    // What the service takes: 64 at most, as a text's length is counted. And no half of a pair in it.
    expect(cut.length, name).toBeLessThanOrEqual(64)
    expect([...cut].every(character => character.length === 2 || character.charCodeAt(0) < 0xd800 || character.charCodeAt(0) > 0xdfff), name).toBe(true)
  }
  // What the app sends is what it shows, for a computer whose name the service would change.
  offersCodes()
  decisions = ['approved']
  ctx.provide('nodes')
  ctx.set('nodes', { self: () => ({ id: 'node-test', name: 'Mac\t  mini\u202e in the\u001b[2J studio' }) })
  const signedIn = await account(() => undefined)
  const shown: Array<{ computer?: string }> = []
  await signedIn.signInWithCode(code => shown.push(code), mine)
  expect(asked[0]!['node_name']).toBe('Mac mini in the [2J studio')
  expect(shown[0]!.computer).toBe('Mac mini in the [2J studio')
})

// A session is renewed by exchanging its refresh token for the next one, and ended at the service on sign out.

it('renews by exchanging the refresh token for the next one, and keeps the newest', async () => {
  const service = await account(signsIn)
  expect(await service.renew()).toBe('none')
  const signedIn = await service.signIn()
  expect(await service.renew()).toBe('renewed')
  expect(await ctx.secrets.get('account/refresh')).toBe('refresh-1')
  expect(await service.renew()).toBe('renewed')
  expect(await ctx.secrets.get('account/refresh')).toBe('refresh-2')
  // The one before is spent at the service: only the newest renews.
  expect([...live]).toEqual(['refresh-2'])
  // Who is signed in did not change, and nobody was told it did.
  expect(service.get()).toEqual(signedIn)
})

it('sends a refresh token once when two renewals are asked for together', async () => {
  const service = await account(signsIn)
  await service.signIn()
  const both = await Promise.all([service.renew(), service.renew()])
  expect(both).toEqual(['renewed', 'renewed'])
  // One exchange: a second one with the same token would have looked like a copy and ended the session.
  expect(minted).toBe(1)
  expect(await ctx.secrets.get('account/refresh')).toBe('refresh-1')
})

it('signs out here when the service no longer has the session', async () => {
  const service = await account(signsIn)
  await service.signIn()
  const changes: Array<AccountView | undefined> = []
  ctx.on('account/changed', next => changes.push(next))
  // Ended somewhere else: signed out from another place, run out, or its token used by a copy.
  live.clear()
  expect(await service.renew()).toBe('ended')
  expect(service.get()).toBeUndefined()
  expect(changes).toEqual([undefined])
  expect(await ctx.secrets.get('account/refresh')).toBeUndefined()
  expect(existsSync(join(dataDir, 'account.json'))).toBe(false)
  expect(await service.renew()).toBe('none')
})

it('sends a renewal again when its answer was lost on the way, and keeps the token the second answer brings', async () => {
  const service = await account(signsIn)
  const signedIn = await service.signIn()
  renewals = 'lost'
  expect(await service.renew()).toBe('renewed')
  // Two requests reached the service with the same token: the second, inside its grace, got the next one.
  expect(renewAsks).toBe(2)
  const kept = await ctx.secrets.get('account/refresh')
  expect(kept).toBe('refresh-2')
  expect(live.has(kept ?? '')).toBe(true)
  expect(service.get()).toEqual(signedIn)
  // And the session goes on from there.
  expect(await service.renew()).toBe('renewed')
})

it('does not send a renewal again once the time for it is over: the same token later would end the session', async () => {
  await ctx.plugin(Account, { dataDir, issuer, authorizeUrl: `${issuer}/authorize`, openUrl: url => signsIn(new URL(url)), renewAgainWithinMs: 0 })
  const signedIn = await ctx.account.signIn()
  const before = await ctx.secrets.get('account/refresh')
  renewals = 'lost'
  expect(await ctx.account.renew()).toBe('unreachable')
  expect(renewAsks).toBe(1)
  // Still signed in here, with the token it had: what the service makes of it next is the service's to say.
  expect(ctx.account.get()).toEqual(signedIn)
  expect(await ctx.secrets.get('account/refresh')).toBe(before)
})

it('keeps the session when the service has trouble or cannot be reached', async () => {
  const service = await account(signsIn)
  const signedIn = await service.signIn()
  renewals = 'trouble'
  expect(await service.renew()).toBe('unreachable')
  renewals = 'no-token'
  expect(await service.renew()).toBe('unreachable')
  expect(service.get()).toEqual(signedIn)
  await new Promise(resolve => stopService(resolve))
  expect(await service.renew()).toBe('unreachable')
  expect(service.get()).toEqual(signedIn)
  expect(await ctx.secrets.get('account/refresh')).toBeDefined()
})

it('signs out for real: this computer forgets at once and the service is told to end the session', async () => {
  offersCodes()
  const service = await account(signsIn)
  await service.signIn()
  await service.renew()
  const signingOut = service.signOut()
  // Signed out here before the service answers.
  expect(service.get()).toBeUndefined()
  expect(await signingOut).toBe(true)
  expect(ended).toEqual(['refresh-1'])
  expect([...live]).toEqual([])
  expect(await ctx.secrets.get('account/refresh')).toBeUndefined()
  // With nobody signed in there is nothing to tell.
  expect(await service.signOut()).toBe(true)
  expect(ended).toEqual(['refresh-1'])
})

it('still signs out here when the service cannot be told, and says it could not', async () => {
  offersCodes()
  const service = await account(signsIn)
  await service.signIn()
  ending = 'trouble'
  expect(await service.signOut()).toBe(false)
  expect(service.get()).toBeUndefined()
  expect(await ctx.secrets.get('account/refresh')).toBeUndefined()
  expect(ended).toEqual(['refresh-token-kept-in-the-keychain'])
})
