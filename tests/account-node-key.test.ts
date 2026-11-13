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
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Account, ACCOUNT_CLIENT } from '../src/main/core/account'
import { fileBox } from '../src/main/core/file-box'
import { NodeKey, nodeKey } from '../src/main/core/node-key'
import { Secrets } from '../src/main/core/secrets'
import { writeJson } from '../src/main/core/store'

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
function readProof(header: string | undefined): { jkt: string; jti: string } | string {
  if (header === undefined) return 'missing'
  const [head = '', body = '', signature = ''] = header.split('.')
  let proof: ReturnType<typeof parts>
  try { proof = parts(header) } catch { return 'not a JWT' }
  const { jwk } = proof.header
  if (proof.header['typ'] !== 'dpop+jwt' || proof.header['alg'] !== 'ES256' || jwk?.kty !== 'EC' || jwk?.crv !== 'P-256' || 'd' in jwk) return 'not a proof with a public P-256 key'
  if (Object.keys(jwk).sort().join() !== 'crv,kty,x,y') return 'the key carries more than it is made of'
  if (!verify('sha256', Buffer.from(`${head}.${body}`), { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))) return 'not signed by the key it carries'
  if (proof.claims['htm'] !== 'POST' || proof.claims['htu'] !== `${issuer}/oauth2/token`) return 'for another request'
  if (Math.abs(Date.now() / 1000 - proof.claims['iat']) > 60) return 'not fresh'
  if (typeof proof.claims['jti'] !== 'string' || proofs.some(each => each.jti === proof.claims['jti'])) return 'used before'
  return { jti: proof.claims['jti'], jkt: createHash('sha256').update(`{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`).digest('base64url') }
}

/** The tokens of a session, tied to a key when the request proved one. */
function tokens(jkt: string | undefined, said: Record<string, string>): Record<string, unknown> {
  minted += 1
  const refresh = `refresh-${minted}`
  const now = Math.floor(Date.now() / 1000)
  const idToken = jwt({ alg: 'ES256', kid: 'service-key', typ: 'JWT' }, { iss: issuer, aud: ACCOUNT_CLIENT, sub: WALLET, wallet_chain: 'solana', exp: now + 600 }, serviceKey)
  if (jkt === undefined || tiesNothing) {
    sessions.set(refresh, {})
    return { id_token: idToken, access_token: 'access', token_type: 'Bearer', refresh_token: refresh, expires_in: 900 }
  }
  const deviceId = devices.get(jkt) ?? `device-${devices.size + 1}`
  devices.set(jkt, deviceId)
  sessions.set(refresh, { jkt, deviceId })
  const made = statement({ iss: issuer, aud: ACCOUNT_CLIENT, sub: WALLET, wallet_chain: 'solana', typ: 'device', device_id: deviceId, node_id: said['node_id'], node_name: said['node_name'], cnf: { jkt }, iat: now, exp: now + 7 * 24 * 3600, n: minted })
  return {
    id_token: idToken, access_token: 'access', token_type: 'DPoP', refresh_token: refresh, expires_in: 900, device_id: deviceId,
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
  statement = claims => ({ claims })
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  serviceKey = pair.privateKey
  jwks = { keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'service-key', alg: 'ES256', use: 'sig' }] }
  service = createServer((request, response) => {
    const send = (status: number, body: unknown): void => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
    if (request.url === '/jwks.json') return send(200, jwks)
    if (request.url === '/.well-known/oauth-authorization-server') {
      return send(200, { issuer, authorization_endpoint: `${issuer}/authorize`, grant_types_supported: ['refresh_token', 'authorization_code', CODE_GRANT], device_authorization_endpoint: `${issuer}/oauth2/device_authorization`, revocation_endpoint: `${issuer}/oauth2/revoke` })
    }
    let raw = ''
    request.on('data', chunk => { raw += String(chunk) })
    request.on('end', () => {
      const body = JSON.parse(raw === '' ? '{}' : raw) as Record<string, string>
      if (request.url === '/oauth2/device_authorization') return send(200, { device_code: 'the-long-code', user_code: 'KDWP-RTXN', verification_uri: `${issuer}/device`, expires_in: 600, interval: 5 })
      if (request.url === '/oauth2/revoke') { sessions.delete(body['token'] ?? ''); return send(200, {}) }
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

it('signs in with a code tied to its key too, with a new proof on every ask', async () => {
  pendingAsks = 2
  const { account } = await computer()
  await account.signInWithCode(() => undefined)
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

  expect(await nodeKey(ctx.secrets, false)).toBeUndefined()
  const made = (await nodeKey(ctx.secrets, true))!
  expect((await nodeKey(ctx.secrets, false))!.thumbprint).toBe(made.thumbprint)
  expect((await nodeKey(ctx.secrets, true))!.thumbprint).toBe(made.thumbprint)

  // Something that is not a key where the key should be: not used, and replaced when a key is asked for.
  await ctx.secrets.set('account/node-key', 'not a key')
  expect(await nodeKey(ctx.secrets, false)).toBeUndefined()
  expect((await nodeKey(ctx.secrets, true))!.thumbprint).not.toBe(made.thumbprint)

  // A keychain that cannot keep a key gives none: a key gone at the next start would tie nothing.
  const none = { get: async () => undefined, set: async () => { throw new Error('This computer has no system keychain.') } }
  expect(await nodeKey(none, true)).toBeUndefined()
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
