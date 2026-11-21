/**
 * The computer signs its requests for tokens with a key of its own, so its
 * session is tied to it. The stand-in service here checks the proofs the way
 * the real one does and ties sessions to the key that signed in.
 */
import { createHash, createPublicKey, generateKeyPairSync, type KeyObject, sign, verify } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Account, ACCOUNT_CLIENT } from '../src/main/core/account'
import { fileBox } from '../src/main/core/file-box'
import { NodeKey, nodeKey } from '../src/main/core/node-key'
import { Secrets } from '../src/main/core/secrets'
import { writeJson } from '../src/main/core/store'
import { nodeFingerprint } from '../src/shared/key'

const WALLET = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU'
const CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'

const dirs: string[] = []
const contexts: Context[] = []
let service: Server
let issuer = ''
let serviceKey: KeyObject
let jwks: Record<string, unknown>

/** A proof the service accepted: which key signed it and its one-use id. */
interface Seen { jkt: string; jti: string; grant: string; body: Record<string, string> }
const proofs: Seen[] = []
/** Why the service refused a proof, when it did. */
const refusals: string[] = []
/** Sessions the service holds: the refresh token that renews each, and the key it is tied to, if any. */
const sessions = new Map<string, { jkt?: string; deviceId?: string }>()
/** The computers of the account, by the key each proved. */
const devices = new Map<string, string>()
let minted = 0
/** What the service puts in the statement it signs; a test changes it to try a bad one. */
let statement: (claims: Record<string, unknown>) => { claims: Record<string, unknown>; typ?: string; signer?: KeyObject }
/** A test makes the service refuse every proof, as when this computer's clock is off. */
let refuseProofs = false
/** A service from before computers were tied: it ignores proofs and says nothing about the computer. */
let tiesNothing = false
/** How many times the service answers "not yet" before it hands a code's session over. */
let pendingAsks = 0
/** The access tokens the service handed out: whose session each is, and until when it is good. */
const accessTokens = new Map<string, { jkt?: string; deviceId?: string; expiresAt: number }>()
/** Each time a computer asked for the list: how it presented its token. */
const listAsks: Array<{ scheme: string; token: string; proved: boolean }> = []
/** Whether the service says where the list is asked, and where. */
let listAt: string | undefined
/** A test makes the service stop taking tokens for the list. */
let refuseList = false
/** What the service lists; a test replaces it to try entries the app cannot read. */
let listing: ((current: string | undefined) => unknown[]) | undefined

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (header: Record<string, unknown>, claims: Record<string, unknown>, key: KeyObject): string => {
  const body = `${b64(header)}.${b64(claims)}`
  return `${body}.${sign('sha256', Buffer.from(body), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}
const parts = (token: string): { header: Record<string, any>; claims: Record<string, any> } => {
  const [head = '', body = ''] = token.split('.')
  return { header: JSON.parse(Buffer.from(head, 'base64url').toString()), claims: JSON.parse(Buffer.from(body, 'base64url').toString()) }
}

/** Check a proof as the real service does. @returns the thumbprint of the key that signed it, or why it is refused. */
function readProof(header: string | undefined, expect: { method: string; path: string; accessToken?: string } = { method: 'POST', path: '/oauth2/token' }): { jkt: string; jti: string } | string {
  if (header === undefined) return 'missing'
  const [head = '', body = '', signature = ''] = header.split('.')
  let proof: ReturnType<typeof parts>
  try { proof = parts(header) } catch { return 'not a JWT' }
  const { jwk } = proof.header
  if (proof.header['typ'] !== 'dpop+jwt' || proof.header['alg'] !== 'ES256' || jwk?.kty !== 'EC' || jwk?.crv !== 'P-256' || 'd' in jwk) return 'not a proof with a public P-256 key'
  if (Object.keys(jwk).sort().join() !== 'crv,kty,x,y') return 'the key carries more than it is made of'
  if (!verify('sha256', Buffer.from(`${head}.${body}`), { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))) return 'not signed by the key it carries'
  if (proof.claims['htm'] !== expect.method || proof.claims['htu'] !== `${issuer}${expect.path}`) return 'for another request'
  if (expect.accessToken !== undefined && proof.claims['ath'] !== createHash('sha256').update(expect.accessToken).digest('base64url')) return 'for another access token'
  if (Math.abs(Date.now() / 1000 - proof.claims['iat']) > 60) return 'not fresh'
  if (typeof proof.claims['jti'] !== 'string' || proofs.some(each => each.jti === proof.claims['jti'])) return 'used before'
  return { jti: proof.claims['jti'], jkt: createHash('sha256').update(`{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`).digest('base64url') }
}

/** The tokens of a session, tied to a key when the request proved one. */
function tokens(jkt: string | undefined, said: Record<string, string>): Record<string, unknown> {
  minted += 1
  const refresh = `refresh-${minted}`
  const access = `access-${minted}`
  const now = Math.floor(Date.now() / 1000)
  const idToken = jwt({ alg: 'ES256', kid: 'service-key', typ: 'JWT' }, { iss: issuer, aud: ACCOUNT_CLIENT, sub: WALLET, wallet_chain: 'solana', exp: now + 600 }, serviceKey)
  if (jkt === undefined || tiesNothing) {
    sessions.set(refresh, {})
    accessTokens.set(access, { expiresAt: Date.now() + 900_000 })
    return { id_token: idToken, access_token: access, token_type: 'Bearer', refresh_token: refresh, expires_in: 900 }
  }
  const deviceId = devices.get(jkt) ?? `device-${devices.size + 1}`
  devices.set(jkt, deviceId)
  sessions.set(refresh, { jkt, deviceId })
  accessTokens.set(access, { jkt, deviceId, expiresAt: Date.now() + 900_000 })
  const made = statement({ iss: issuer, aud: ACCOUNT_CLIENT, sub: WALLET, wallet_chain: 'solana', typ: 'device', device_id: deviceId, node_id: said['node_id'], node_name: said['node_name'], cnf: { jkt }, iat: now, exp: now + 7 * 24 * 3600, n: minted })
  return {
    id_token: idToken, access_token: access, token_type: 'DPoP', refresh_token: refresh, expires_in: 900, device_id: deviceId,
    device_certificate: jwt({ alg: 'ES256', kid: 'service-key', typ: made.typ ?? 'device+jwt' }, made.claims, made.signer ?? serviceKey),
  }
}

beforeEach(async () => {
  proofs.length = 0
  refusals.length = 0
  sessions.clear()
  devices.clear()
  minted = 0
  refuseProofs = false
  tiesNothing = false
  pendingAsks = 0
  accessTokens.clear()
  listAsks.length = 0
  listAt = '/oauth2/devices'
  refuseList = false
  listing = undefined
  statement = claims => ({ claims })
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  serviceKey = pair.privateKey
  jwks = { keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'service-key', alg: 'ES256', use: 'sig' }] }
  service = createServer((request, response) => {
    const send = (status: number, body: unknown): void => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
    if (request.url === '/jwks.json') return send(200, jwks)
    if (request.url === '/.well-known/oauth-authorization-server') {
      return send(200, {
        issuer, authorization_endpoint: `${issuer}/authorize`, grant_types_supported: ['refresh_token', 'authorization_code', CODE_GRANT], device_authorization_endpoint: `${issuer}/oauth2/device_authorization`, revocation_endpoint: `${issuer}/oauth2/revoke`,
        ...(listAt === undefined ? {} : { devices_endpoint: listAt.startsWith('http') ? listAt : `${issuer}${listAt}` }),
      })
    }
    let raw = ''
    request.on('data', chunk => { raw += String(chunk) })
    request.on('end', () => {
      const body = JSON.parse(raw === '' ? '{}' : raw) as Record<string, string>
      if (request.url === '/oauth2/device_authorization') return send(200, { device_code: 'the-long-code', user_code: 'KDWP-RTXN', verification_uri: `${issuer}/device`, expires_in: 600, interval: 5 })
      if (request.url === '/oauth2/revoke') { sessions.delete(body['token'] ?? ''); return send(200, {}) }
      if (request.url === '/oauth2/devices') {
        // The list, as the real service gives it: for the access token of a live session, with a proof when it is tied.
        const [scheme = '', token = ''] = String(request.headers['authorization'] ?? '').split(' ')
        const access = accessTokens.get(token)
        const proof = request.headers['dpop']
        const proved = access?.jkt === undefined ? undefined : readProof(Array.isArray(proof) ? proof.join(',') : proof, { method: 'GET', path: '/oauth2/devices', accessToken: token })
        listAsks.push({ scheme, token, proved: typeof proved === 'object' })
        if (request.method !== 'GET' || refuseList || access === undefined || access.expiresAt <= Date.now()) return send(401, { error: 'invalid_token' })
        if (access.jkt === undefined ? scheme !== 'Bearer' : scheme !== 'DPoP' || typeof proved !== 'object' || proved.jkt !== access.jkt) {
          refusals.push(typeof proved === 'string' ? `the list: ${proved}` : 'the list: the wrong way to present the token')
          return send(401, { error: 'invalid_dpop_proof' })
        }
        if (typeof proved === 'object') proofs.push({ ...proved, grant: 'list', body: {} })
        const all = listing?.(access.deviceId) ?? [...devices.values()].map((id, at) => ({ device_id: id, node_id: `node-${at + 1}`, name: `Computer ${at + 1}`, first_seen_at: '2026-11-13T15:30:50.000Z', last_seen_at: '2026-11-13T15:33:13.000Z', current: id === access.deviceId }))
        return send(200, { account: WALLET, wallet_chain: 'solana', devices: all })
      }
      if (request.url !== '/oauth2/token') return send(404, { error: 'not_found' })

      const header = request.headers['dpop']
      const read = readProof(Array.isArray(header) ? header.join(',') : header)
      const proved = typeof read === 'string' || tiesNothing ? undefined : read
      if (!tiesNothing && header !== undefined) {
        if (typeof read === 'string' || refuseProofs) {
          refusals.push(typeof read === 'string' ? read : 'refused by the test')
          return send(400, { error: 'invalid_dpop_proof', error_description: 'The DPoP proof is too old or from the future. Check this computer\'s clock.' })
        }
        proofs.push({ ...read, grant: body['grant_type'] ?? '', body })
      }

      if (body['grant_type'] === 'refresh_token') {
        const session = sessions.get(body['refresh_token'] ?? '')
        if (session === undefined) return send(400, { error: 'invalid_grant', error_description: 'The refresh token is not valid, was already used, or its session has ended. Sign in again.' })
        // A session tied to a key renews only with a proof from it. The check comes before the token is spent.
        if (session.jkt !== undefined && proved?.jkt !== session.jkt) {
          refusals.push(proved === undefined ? 'a tied session with no proof' : 'another key')
          return send(400, { error: 'invalid_dpop_proof', error_description: 'This session is tied to its computer\'s key. Renew it with a DPoP proof signed by that key.' })
        }
        sessions.delete(body['refresh_token'] ?? '')
        // A session tied to nothing stays so, whatever proof comes with it.
        return send(200, tokens(session.jkt, body))
      }
      if (body['grant_type'] === CODE_GRANT) {
        if (pendingAsks > 0) { pendingAsks -= 1; return send(400, { error: 'authorization_pending' }) }
        return send(200, tokens(proved?.jkt, { node_id: 'node-from-the-code', node_name: 'Named when the code was asked' }))
      }
      send(200, tokens(proved?.jkt, body))
    })
  })
  await new Promise<void>(resolve => service.listen(0, '127.0.0.1', () => resolve()))
  issuer = `http://127.0.0.1:${(service.address() as AddressInfo).port}`
})

afterEach(async () => {
  vi.useRealTimers()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  service.closeAllConnections()
  await new Promise(resolve => service.close(resolve))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A computer: its own data folder and keychain, and the account service on it. */
async function computer(dataDir = mkdtempSync(join(tmpdir(), 'perkos-node-key-'))): Promise<{ ctx: Context; account: Account; dataDir: string }> {
  if (!dirs.includes(dataDir)) dirs.push(dataDir)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  // The person signs in on the page at once, and the page sends the browser back with a code.
  const browser = (url: string): void => {
    const asked = new URL(url)
    void fetch(`${asked.searchParams.get('redirect_uri')}?code=a-code&state=${asked.searchParams.get('state')}`).catch(() => undefined)
  }
  await ctx.plugin(Account, { dataDir, issuer, authorizeUrl: `${issuer}/authorize`, openUrl: browser, codePollMs: 10, renewEveryMs: 0 })
  return { ctx, account: ctx.account, dataDir }
}
const deviceFile = (dataDir: string): string => join(dataDir, 'account-device.json')

it('signs in with a key of its own, and keeps the statement that it belongs to the account', async () => {
  const { ctx, account, dataDir } = await computer()
  expect(account.device()).toBeUndefined()
  await account.signIn()

  // The request for the session carried a proof the service accepted, and said which computer this is.
  expect(refusals).toEqual([])
  expect(proofs).toHaveLength(1)
  expect(proofs[0]).toMatchObject({ grant: 'authorization_code', body: { client_id: ACCOUNT_CLIENT } })
  expect(proofs[0]!.body['node_name']).toMatch(/\S/)

  // The service tied the session to that key, and this computer kept its place in the account.
  const place = account.device()
  expect(place?.deviceId).toBe('device-1')
  expect(parts(place!.certificate!).claims).toMatchObject({ sub: WALLET, device_id: 'device-1', cnf: { jkt: proofs[0]!.jkt } })
  expect(JSON.parse(readFileSync(deviceFile(dataDir), 'utf8'))).toEqual(place)
  // Who signed in is still all that the account file says.
  expect(Object.keys(JSON.parse(readFileSync(join(dataDir, 'account.json'), 'utf8'))).sort()).toEqual(['chain', 'signedInAt', 'wallet'])

  // The private half of the key is in the keychain and nowhere else in the data folder.
  const kept = JSON.parse((await ctx.secrets.get('account/node-key'))!) as { d: string; x: string }
  expect(kept.d.length).toBeGreaterThan(20)
  for (const file of readdirSync(dataDir)) expect(readFileSync(join(dataDir, file), 'utf8'), file).not.toContain(kept.d)
  // And it is the key the proof was signed with.
  expect((await nodeKey(ctx.secrets, false))!.thumbprint).toBe(proofs[0]!.jkt)
})

it('renews with a new proof from the same key each time, and keeps the newer statement', async () => {
  const { account } = await computer()
  await account.signIn()
  const first = account.device()!

  expect(await account.renew()).toBe('renewed')
  expect(await account.renew()).toBe('renewed')
  expect(refusals).toEqual([])
  expect(proofs.map(each => each.grant)).toEqual(['authorization_code', 'refresh_token', 'refresh_token'])
  // One key, three proofs, none used twice.
  expect(new Set(proofs.map(each => each.jkt)).size).toBe(1)
  expect(new Set(proofs.map(each => each.jti)).size).toBe(3)
  // The same computer of the account, with the statement the last renewal brought.
  const now = account.device()!
  expect(now.deviceId).toBe(first.deviceId)
  expect(parts(now.certificate!).claims['n']).toBe(3)
  expect(parts(first.certificate!).claims['n']).toBe(1)
})

it('is the same computer after the app restarts, and after signing out and in again', async () => {
  const first = await computer()
  await first.account.signIn()
  const jkt = proofs[0]!.jkt
  await first.ctx.fiber.dispose()

  const again = await computer(first.dataDir)
  expect(again.account.device()?.deviceId).toBe('device-1')
  expect(await again.account.renew()).toBe('renewed')
  expect(proofs.at(-1)).toMatchObject({ grant: 'refresh_token', jkt })

  // Signing out forgets the session and this computer's place, not the key.
  expect(await again.account.signOut()).toBe(true)
  expect(again.account.device()).toBeUndefined()
  expect(existsSync(deviceFile(first.dataDir))).toBe(false)
  await again.account.signIn()
  expect(proofs.at(-1)).toMatchObject({ grant: 'authorization_code', jkt })
  expect(again.account.device()?.deviceId).toBe('device-1')
})

it('leaves a copy of the session on another computer with nothing, and the real one untouched', async () => {
  const real = await computer()
  await real.account.signIn()
  const token = (await real.ctx.secrets.get('account/refresh'))!

  // Someone copies the account file and the refresh token to another computer. Its keychain has no such key.
  const copy = await computer()
  await copy.ctx.fiber.dispose()
  writeJson(join(copy.dataDir, 'account.json'), real.account.get())
  const thief = await computer(copy.dataDir)
  await thief.ctx.secrets.set('account/refresh', token)
  await thief.ctx.fiber.dispose()
  const stolen = await computer(copy.dataDir)
  expect(stolen.account.get()).toMatchObject({ wallet: WALLET })

  // It cannot renew, and nothing here ever could: it signs out.
  expect(await stolen.account.renew()).toBe('ended')
  expect(refusals).toEqual(['a tied session with no proof'])
  expect(stolen.account.get()).toBeUndefined()
  // The token was not spent by the attempt: the computer it was copied from renews as usual.
  expect(await real.account.renew()).toBe('renewed')
  expect(real.account.get()).toMatchObject({ wallet: WALLET })
})

it('keeps the session when the service refuses a proof though the key is here', async () => {
  const { account } = await computer()
  await account.signIn()
  // A clock that is off, or the service in trouble: nothing to sign out over.
  refuseProofs = true
  expect(await account.renew()).toBe('unreachable')
  expect(account.get()).toMatchObject({ wallet: WALLET })
  expect(account.device()?.deviceId).toBe('device-1')
  refuseProofs = false
  expect(await account.renew()).toBe('renewed')
})

it('does not keep a statement that is not about this computer, and signs in all the same', async () => {
  const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
  const bad: Array<[string, typeof statement]> = [
    ['about another key', claims => ({ claims: { ...claims, cnf: { jkt: 'another-computers-key' } } })],
    ['about another account', claims => ({ claims: { ...claims, sub: 'SomeoneElse11111111111111111111111111111111' } })],
    ['about another computer of the account', claims => ({ claims: { ...claims, device_id: 'device-99' } })],
    ['for another app', claims => ({ claims: { ...claims, aud: 'another-app' } })],
    ['from another issuer', claims => ({ claims: { ...claims, iss: 'https://elsewhere.example' } })],
    ['already run out', claims => ({ claims: { ...claims, exp: Math.floor(Date.now() / 1000) - 5 } })],
    ['a session token passed off as one', claims => ({ claims, typ: 'JWT' })],
    ['not a statement about a computer', claims => ({ claims: { ...claims, typ: 'account' } })],
    ['signed by someone else', claims => ({ claims, signer: other })],
  ]
  for (const [what, make] of bad) {
    statement = make
    const { account } = await computer()
    expect(await account.signIn(), what).toMatchObject({ wallet: WALLET })
    expect(account.device(), what).toEqual({ deviceId: 'device-1' })
    devices.clear()
  }
})

it('keeps no place in the account, and no session, when the person says the wallet that approved is not theirs', async () => {
  // Against a service that ties the session and hands back this computer's place, as the real one does.
  for (const answer of ['no', 'silence'] as const) {
    const dataDir = mkdtempSync(join(tmpdir(), 'perkos-node-key-'))
    const ctx = new Context()
    await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
    await ctx.plugin(Account, { dataDir, issuer, authorizeUrl: `${issuer}/authorize`, openUrl: () => undefined, codePollMs: 15, renewEveryMs: 0, confirmWalletMs: 80 })
    const account = ctx.account
    const before = sessions.size
    await expect(account.signInWithCode(() => undefined, () => { if (answer === 'no') account.answerSignIn(false) })).rejects.toThrow('this computer was not signed in'.slice(5))
    // The service had written this computer down and tied a session to its key: the session is ended there.
    expect(sessions.size, answer).toBe(before)
    // And nothing of it is on this computer: no session, no place in the account, no statement.
    expect(account.get(), answer).toBeUndefined()
    expect(account.device(), answer).toBeUndefined()
    expect(existsSync(join(dataDir, 'account.json')), answer).toBe(false)
    expect(existsSync(join(dataDir, 'account-device.json')), answer).toBe(false)
    expect(await ctx.secrets.get('account/refresh'), answer).toBeUndefined()
    await ctx.fiber.dispose()
  }
})

it('signs in with a code tied to its key too, with a new proof on every ask', async () => {
  pendingAsks = 2
  const { account } = await computer()
  // The person at the computer says the wallet that approved is theirs.
  await account.signInWithCode(() => undefined, () => { account.answerSignIn(true) })
  expect(refusals).toEqual([])
  expect(proofs.map(each => each.grant)).toEqual([CODE_GRANT, CODE_GRANT, CODE_GRANT])
  expect(new Set(proofs.map(each => each.jti)).size).toBe(3)
  expect(new Set(proofs.map(each => each.jkt)).size).toBe(1)
  expect(account.device()?.deviceId).toBe('device-1')
  expect(parts(account.device()!.certificate!).claims).toMatchObject({ node_id: 'node-from-the-code', cnf: { jkt: proofs[0]!.jkt } })
  expect(await account.renew()).toBe('renewed')
})

it('signs in as before with a service that ties nothing, and keeps no place', async () => {
  tiesNothing = true
  const { account, dataDir } = await computer()
  await account.signIn()
  expect(account.get()).toMatchObject({ wallet: WALLET })
  expect(account.device()).toBeUndefined()
  expect(existsSync(deviceFile(dataDir))).toBe(false)
  expect(await account.renew()).toBe('renewed')
  expect(account.device()).toBeUndefined()
})

it('makes one key and reads it back, and makes none when it is only asked to read', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-node-key-'))
  dirs.push(dataDir)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })

  const log = { write: vi.fn() }
  expect(await nodeKey(ctx.secrets, false, log)).toBeUndefined()
  const [made, concurrent] = await Promise.all([nodeKey(ctx.secrets, true, log), nodeKey(ctx.secrets, true, log)])
  expect(concurrent).toBe(made)
  expect(await nodeKey(ctx.secrets, true, log)).toMatchObject({ jwk: made!.jwk })
  expect(log.write.mock.calls).toEqual([['info', 'node.key_created', { data: { fingerprint: nodeFingerprint(made!.jwk) } }]])
  expect((await nodeKey(ctx.secrets, false))!.thumbprint).toBe(made!.thumbprint)

  // Something that is not a key where the key should be: not used, and replaced when a key is asked for.
  await ctx.secrets.set('account/node-key', 'not a key')
  expect(await nodeKey(ctx.secrets, false)).toBeUndefined()
  expect((await nodeKey(ctx.secrets, true))!.thumbprint).not.toBe(made!.thumbprint)

  // A keychain that cannot keep a key gives none: a key gone at the next start would tie nothing.
  const none = { get: async () => undefined, set: async () => { throw new Error('This computer has no system keychain.') } }
  log.write.mockClear()
  expect(await nodeKey(none, true, log)).toBeUndefined()
  expect(log.write).not.toHaveBeenCalled()
})

it('signs a proof for one request: which one, when, once, and for which access token', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const key = new NodeKey(privateKey)
  const proof = key.proof({ method: 'GET', url: 'https://oauth.perkos.xyz/oauth2/devices?x=1#top', accessToken: 'an.access.token' })
  const [head = '', body = '', signature = ''] = proof.split('.')
  const { header, claims } = parts(proof)

  expect(header).toEqual({ alg: 'ES256', typ: 'dpop+jwt', jwk: { kty: 'EC', crv: 'P-256', x: publicKey.export({ format: 'jwk' }).x, y: publicKey.export({ format: 'jwk' }).y } })
  expect(verify('sha256', Buffer.from(`${head}.${body}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))).toBe(true)
  // The address without its query, and the hash of the token the request carries.
  expect(claims).toMatchObject({ htm: 'GET', htu: 'https://oauth.perkos.xyz/oauth2/devices', ath: createHash('sha256').update('an.access.token').digest('base64url') })
  expect(Math.abs(claims['iat'] - Date.now() / 1000)).toBeLessThan(5)
  expect(claims['jti']).toMatch(/^[0-9a-f-]{36}$/)
  expect(parts(key.proof({ method: 'GET', url: 'https://oauth.perkos.xyz/oauth2/devices' })).claims['jti']).not.toBe(claims['jti'])
  // A request with no token names none.
  expect(parts(key.proof({ method: 'POST', url: 'https://oauth.perkos.xyz/oauth2/token' })).claims).not.toHaveProperty('ath')
})

it('reads the computers of its account with its own session, and is told which one it is', async () => {
  const laptop = await computer()
  const mini = await computer()
  await laptop.account.signIn()
  await mini.account.signIn()

  const seen = await laptop.account.computers()
  expect(refusals).toEqual([])
  expect(seen).toEqual([
    { id: 'device-1', name: 'Computer 1', firstSeenAt: Date.parse('2026-11-13T15:30:50.000Z'), lastSeenAt: Date.parse('2026-11-13T15:33:13.000Z'), current: true },
    { id: 'device-2', name: 'Computer 2', firstSeenAt: Date.parse('2026-11-13T15:30:50.000Z'), lastSeenAt: Date.parse('2026-11-13T15:33:13.000Z'), current: false },
  ])
  // It presented the access token of its sign-in, as a tied one, with a proof for that request and that token.
  expect(listAsks).toEqual([{ scheme: 'DPoP', token: 'access-1', proved: true }])
  expect(proofs.at(-1)).toMatchObject({ grant: 'list', jkt: proofs[0]!.jkt })
  // The other computer is told that it is the other one.
  expect((await mini.account.computers()).map(each => each.current)).toEqual([false, true])
})

it('renews first when its access token ran out, and after the app restarts', async () => {
  const first = await computer()
  await first.account.signIn()
  await first.account.computers()
  expect(proofs.map(each => each.grant)).toEqual(['authorization_code', 'list'])

  // Sixteen minutes later the token it holds is no longer good: it gets a new one by renewing, then asks.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 16 * 60_000 })
  expect(await first.account.computers()).toHaveLength(1)
  expect(proofs.map(each => each.grant)).toEqual(['authorization_code', 'list', 'refresh_token', 'list'])
  expect(listAsks.at(-1)).toEqual({ scheme: 'DPoP', token: 'access-2', proved: true })
  await first.ctx.fiber.dispose()

  // The access token is never written down: after a restart there is none, so it renews before asking.
  const again = await computer(first.dataDir)
  for (const file of readdirSync(first.dataDir)) expect(readFileSync(join(first.dataDir, file), 'utf8'), file).not.toContain('access-')
  expect(await again.account.computers()).toHaveLength(1)
  expect(proofs.map(each => each.grant).slice(-2)).toEqual(['refresh_token', 'list'])
  expect(listAsks.at(-1)?.token).toBe('access-3')
})

it('reads the list as a plain bearer when its session is tied to nothing, and is none of the computers', async () => {
  tiesNothing = true
  listing = () => [{ device_id: 'device-7', node_id: 'node-7', name: 'A computer that signed in later', first_seen_at: '2026-11-13T15:30:50.000Z', last_seen_at: null, current: false }]
  const { account } = await computer()
  await account.signIn()
  expect(await account.computers()).toEqual([{ id: 'device-7', name: 'A computer that signed in later', firstSeenAt: Date.parse('2026-11-13T15:30:50.000Z'), current: false }])
  expect(listAsks).toEqual([{ scheme: 'Bearer', token: 'access-1', proved: false }])
})

it('asks nobody when the service names no place for the list, or names another site', async () => {
  listAt = undefined
  const none = await computer()
  await none.account.signIn()
  await expect(none.account.computers()).rejects.toThrow('The list of computers is not available right now. Try again later.')

  // A document that sends the session's token to another site is not followed.
  let hits = 0
  const elsewhere = createServer((_request, response) => { hits += 1; response.end('{}') })
  await new Promise<void>(resolve => elsewhere.listen(0, '127.0.0.1', () => resolve()))
  listAt = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/oauth2/devices`
  try {
    const other = await computer()
    await other.account.signIn()
    await expect(other.account.computers()).rejects.toThrow('The list of computers is not available right now. Try again later.')
    expect(hits).toBe(0)
  } finally {
    await new Promise(resolve => elsewhere.close(resolve))
  }
  expect(listAsks).toEqual([])
})

it('drops a token the service no longer takes, and renews before asking again', async () => {
  const { account } = await computer()
  await account.signIn()
  refuseList = true
  await expect(account.computers()).rejects.toThrow('PerkOS did not take this computer\'s session for the list. Try again in a moment.')
  expect(account.get()).toMatchObject({ wallet: WALLET })

  refuseList = false
  expect(await account.computers()).toHaveLength(1)
  // Not the token that was refused: a renewal brought a new one first.
  expect(listAsks.map(each => each.token)).toEqual(['access-1', 'access-2'])
})

it('says so when nobody is signed in, and when the session has ended at the service', async () => {
  const { account } = await computer()
  await expect(account.computers()).rejects.toThrow('Nobody is signed in to PerkOS on this computer.')
  await account.signIn()
  // The session ends at the service (the computer was taken out, or signed out somewhere else) and its token runs out.
  sessions.clear()
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 16 * 60_000 })
  await expect(account.computers()).rejects.toThrow('This computer is no longer signed in to PerkOS.')
  expect(account.get()).toBeUndefined()
})

it('leaves out entries it cannot read, and takes names as text of a sensible length', async () => {
  listing = current => [
    { device_id: 'device-1', node_id: 'n', name: 'x'.repeat(500), first_seen_at: '2026-11-13T15:30:50.000Z', last_seen_at: 'not a date', current: current === 'device-1' },
    { device_id: '', name: 'No id', first_seen_at: '2026-11-13T15:30:50.000Z' },
    { device_id: 'device-3', name: 42, first_seen_at: '2026-11-13T15:30:50.000Z' },
    { device_id: 'device-4', name: 'No day', first_seen_at: 'whenever' },
    'not an entry',
    null,
    { device_id: 'device-5', name: 'Said to be this one too', first_seen_at: '2026-11-01T00:00:00.000Z', current: 'yes' },
  ]
  const { account } = await computer()
  await account.signIn()
  expect(await account.computers()).toEqual([
    { id: 'device-1', name: 'x'.repeat(64), firstSeenAt: Date.parse('2026-11-13T15:30:50.000Z'), current: true },
    { id: 'device-5', name: 'Said to be this one too', firstSeenAt: Date.parse('2026-11-01T00:00:00.000Z'), current: false },
  ])
})

