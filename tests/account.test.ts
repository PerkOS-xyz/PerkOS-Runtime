import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Account, ACCOUNT_CLIENT, CONFIRM_WALLET_MS, readCodeAnswer, type AccountView } from '../src/main/core/account'
import { fileBox } from '../src/main/core/file-box'
import { Secrets } from '../src/main/core/secrets'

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
/** What the service answers each time the computer asks for its session; when it runs out, "not yet". */
let decisions: Array<'pending' | 'slow_down' | 'denied' | 'expired' | 'approved' | 'trouble'> = []
/** How many times the computer asked for its session. */
let asks = 0
/** What the service says when a code is asked for; a test changes it. */
let codeAnswer: Record<string, unknown>
/** The refresh tokens that still renew a session. Each is good once. */
const live = new Set<string>()
let minted = 0
/** How the service answers a renewal: normally, with trouble, or with a token missing. */
let renewals: 'ok' | 'trouble' | 'no-token' = 'ok'
/** What was sent to the service to end a session. */
const ended: string[] = []
/** How the service answers being told to end a session. */
let ending: 'ok' | 'trouble' = 'ok'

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
        live.delete(body['token'] ?? '')
        return send(200, {})
      }
      if (body['grant_type'] === CODE_GRANT) {
        asks += 1
        if (body['device_code'] !== 'the-long-code-only-this-computer-has' || body['client_id'] !== ACCOUNT_CLIENT) return send(400, { error: 'invalid_grant', error_description: 'The device code is not valid for this app, or was already used.' })
        const decision = decisions.shift() ?? 'pending'
        if (decision === 'approved') {
          live.add('refresh-from-a-code')
          return send(200, { id_token: idToken(identity), access_token: 'access', refresh_token: 'refresh-from-a-code', expires_in: 900 })
        }
        if (decision === 'trouble') return send(503, { error: 'temporarily_unavailable', error_description: 'The sign-in service cannot reach its store right now. Try again in a moment.' })
        const errors = { pending: 'authorization_pending', slow_down: 'slow_down', denied: 'access_denied', expired: 'expired_token' } as const
        return send(400, { error: errors[decision], error_description: 'Not yet, or not at all.' })
      }
      if (body['grant_type'] === 'refresh_token') {
        if (renewals === 'trouble') return send(503, { error: 'temporarily_unavailable' })
        // A refresh token is good once: the one presented is spent whatever comes next.
        if (!live.delete(body['refresh_token'] ?? '')) return send(400, { error: 'invalid_grant', error_description: 'The refresh token is not valid, was already used, or its session has ended. Sign in again.' })
        if (renewals === 'no-token') return send(200, { access_token: 'access', expires_in: 900 })
        minted += 1
        live.add(`refresh-${minted}`)
        return send(200, { id_token: idToken(identity), access_token: 'access', refresh_token: `refresh-${minted}`, expires_in: 900 })
      }
      exchanged.push(body)
      const challenge = codes.get(body['code'] ?? '')
      // The service's own check: the code is only worth something with the answer to its challenge.
      if (body['grant_type'] !== 'authorization_code' || challenge === undefined || createHash('sha256').update(body['code_verifier'] ?? '').digest('base64url') !== challenge) {
        return send(400, { error: 'invalid_grant', error_description: 'The sign-in code was not accepted.' })
      }
      codes.delete(body['code'] ?? '')
      live.add('refresh-token-kept-in-the-keychain')
      send(200, { id_token: idToken(identity), access_token: 'access', refresh_token: 'refresh-token-kept-in-the-keychain', expires_in: 900 })
    })
  })
  await new Promise<void>(resolve => service.listen(0, '127.0.0.1', () => resolve()))
  issuer = `http://127.0.0.1:${(service.address() as AddressInfo).port}`
  identity = { iss: issuer, aud: ACCOUNT_CLIENT, sub: EVM, wallet_chain: 'evm', exp: Math.floor(Date.now() / 1000) + 600 }
  metadata = { issuer, authorization_endpoint: `${issuer}/authorize`, grant_types_supported: ['refresh_token', 'authorization_code'] }
  asked.length = 0
  ended.length = 0
  decisions = []
  asks = 0
  live.clear()
  minted = 0
  renewals = 'ok'
  ending = 'ok'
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
  // the person here was asked about it, and when it stopped.
  expect(said).toEqual([true, true, true, false])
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

it('offers a code only where the service lists it at its own address, and shows only its own page', async () => {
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
async function untilAsked(service: Account): Promise<{ waiting: Promise<AccountView>; wallets: AccountView[] }> {
  decisions = ['approved']
  const wallets: AccountView[] = []
  const waiting = service.signInWithCode(() => undefined, wallet => wallets.push(wallet))
  // Nobody may be waiting on it when a test looks elsewhere first.
  waiting.catch(() => undefined)
  await expect.poll(() => wallets.length).toBe(1)
  return { waiting, wallets }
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
  const { waiting, wallets } = await untilAsked(service)

  // The person is shown the wallet that approved, whole and as the service wrote it.
  expect(wallets[0]).toMatchObject({ wallet: SOLANA, chain: 'solana' })
  // The service handed the session over, and this computer holds it without keeping it.
  expect(live.has('refresh-from-a-code')).toBe(true)
  await nothingKept(service)
  expect(changes).toEqual([])
  const status = await service.status()
  expect(status).toMatchObject({ signingIn: true, asked: { wallet: SOLANA, chain: 'solana' } })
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
  await expect(waiting).rejects.toThrow('This computer was not signed in. That sign-in was ended at PerkOS.')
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
  await expect(silent.waiting).rejects.toThrow('Nobody answered in time, so this computer was not signed in. That sign-in was ended at PerkOS.')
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
  await expect(cancelled.waiting).rejects.toThrow('The sign-in was cancelled. That sign-in was ended at PerkOS.')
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
  await expect(waiting).rejects.toThrow('This computer was not signed in. PerkOS could not be reached to end that sign-in there: nothing on this computer keeps it, and it runs out on its own.')
  expect(ended).toEqual(['refresh-from-a-code'])
  await nothingKept(service)
})

it('asks nobody about a wallet it cannot verify', async () => {
  offersCodes()
  signer = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
  decisions = ['approved']
  const service = await account(() => undefined)
  const wallets: AccountView[] = []
  await expect(service.signInWithCode(() => undefined, wallet => wallets.push(wallet))).rejects.toThrow('an identity this app cannot verify')
  expect(wallets).toEqual([])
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
