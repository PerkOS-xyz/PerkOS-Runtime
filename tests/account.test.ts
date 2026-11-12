import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Account, ACCOUNT_CLIENT, type AccountView } from '../src/main/core/account'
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
/** What the token endpoint was sent, by code. */
const exchanged: Array<Record<string, string>> = []
/** Codes the fake page handed out, with the challenge each was asked with. */
const codes = new Map<string, string>()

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
    if (request.url !== '/oauth2/token' || request.method !== 'POST') return send(404, { error: 'not_found' })
    let raw = ''
    request.on('data', chunk => { raw += String(chunk) })
    request.on('end', () => {
      const body = JSON.parse(raw) as Record<string, string>
      exchanged.push(body)
      const challenge = codes.get(body['code'] ?? '')
      // The service's own check: the code is only worth something with the answer to its challenge.
      if (body['grant_type'] !== 'authorization_code' || challenge === undefined || createHash('sha256').update(body['code_verifier'] ?? '').digest('base64url') !== challenge) {
        return send(400, { error: 'invalid_grant', error_description: 'The sign-in code was not accepted.' })
      }
      codes.delete(body['code'] ?? '')
      send(200, { id_token: idToken(identity), access_token: 'access', refresh_token: 'refresh-token-kept-in-the-keychain', expires_in: 900 })
    })
  })
  await new Promise<void>(resolve => service.listen(0, '127.0.0.1', () => resolve()))
  issuer = `http://127.0.0.1:${(service.address() as AddressInfo).port}`
  identity = { iss: issuer, aud: ACCOUNT_CLIENT, sub: EVM, wallet_chain: 'evm', exp: Math.floor(Date.now() / 1000) + 600 }
  ctx = new Context()
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
})

afterEach(async () => {
  await ctx.fiber.dispose()
  await new Promise(resolve => service.close(resolve))
  rmSync(dataDir, { recursive: true, force: true })
})

/**
 * Start the account service with a browser the test drives.
 * @param browser - what the person's browser does with the sign-in address.
 */
async function account(browser: (url: URL) => void, waitMs?: number): Promise<Account> {
  await ctx.plugin(Account, { dataDir, issuer, authorizeUrl: `${issuer}/authorize`, openUrl: url => browser(new URL(url)), ...(waitMs === undefined ? {} : { waitMs }) })
  return ctx.account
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
  ctx.account.signOut()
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
