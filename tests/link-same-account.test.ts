/**
 * Two computers signed in to the same PerkOS account link with no code: each
 * shows the sign-in service's statement that it belongs to the account and
 * signs a number the other just made up.
 */
import { approvePending, linkComputers } from './link-fixture'
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { Account } from '../src/main/core/account'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { fileBox } from '../src/main/core/file-box'
import { NodeKey, nodeKey } from '../src/main/core/node-key'
import { discoverTls, pinnedPost, PinnedLinkAgent, tlsAddress } from '../src/main/core/link-tls'
import { type LinkClosed, Nodes, UNCHECKED_MS, closedNotice } from '../src/main/core/nodes'
import { Orgs } from '../src/main/core/orgs'
import { Runtimes } from '../src/main/core/runtimes'
import { Secrets } from '../src/main/core/secrets'
import { LINK_PROOF, NEEDS_KEY, RemoteAccess } from '../src/main/remote'
import { AT_THE_WINDOW } from '../src/shared/initiator'
import { freePort } from './free-port'

const JULIA = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU'
const OTHER = 'EsXvSdkQ9mTn3pRw7uYb2cHj5LfA8Zg4VxKq1oN6SLA1'

interface Computer { ctx: Context; dataDir: string; remote?: RemoteAccess; port: number; address: string }
const running: Computer[] = []

// The sign-in service, as much of it as two computers need to know each other.
let service: Server
let issuer = ''
let serviceKey: KeyObject
let jwks: Record<string, unknown>
let up = true
let minted = 0
/** Whether the service says which computer a session is, as it does today. */
let certifies = true
/** How many times the service was asked for its public keys. */
let keysAsked = 0
/** Computers the service knows, by the key each signed in with. */
const devices = new Map<string, { id: string; wallet: string; name: string; nodeId: string }>()
/** Sessions by refresh token, and whose computer each access token is. */
const sessions = new Map<string, { jkt: string; wallet: string; said: Record<string, string> }>()
const accessTokens = new Map<string, string>()
/** Computers the person took out of the account. */
const takenOut = new Set<string>()
/** Computers whose session the service ended, as it does with one taken out: their token is no longer taken. */
const ended = new Set<string>()
/** How many times the service was asked for an account's computers. */
let listAsked = 0
/** What the service answers in place of the list, when a test bends it: given the true entries and the id of the computer that asks. */
let listAnswer: ((entries: Array<Record<string, unknown>>, mine: string) => unknown) | undefined

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (header: Record<string, unknown>, claims: Record<string, unknown>, key: KeyObject): string => {
  const body = `${b64(header)}.${b64(claims)}`
  return `${body}.${sign('sha256', Buffer.from(body), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}
/** A statement as the service signs one, or one a test bends. */
function statement(over: Record<string, unknown>, options: { typ?: string; signer?: KeyObject; kid?: string } = {}): string {
  const now = Math.floor(Date.now() / 1000)
  return jwt({ alg: 'ES256', kid: options.kid ?? 'service-key', typ: options.typ ?? 'device+jwt' }, { iss: issuer, aud: 'perkos-runtime', typ: 'device', wallet_chain: 'solana', iat: now, exp: now + 7 * 24 * 3600, ...over }, options.signer ?? serviceKey)
}

function tokens(jkt: string, wallet: string, said: Record<string, string>): Record<string, unknown> {
  minted += 1
  const known = devices.get(jkt) ?? { id: `device-${devices.size + 1}`, wallet, name: said['node_name'] ?? 'A computer', nodeId: said['node_id'] ?? '' }
  devices.set(jkt, known)
  sessions.set(`refresh-${minted}`, { jkt, wallet, said })
  accessTokens.set(`access-${minted}`, known.id)
  const now = Math.floor(Date.now() / 1000)
  return {
    id_token: jwt({ alg: 'ES256', kid: 'service-key', typ: 'JWT' }, { iss: issuer, aud: 'perkos-runtime', sub: wallet, wallet_chain: 'solana', exp: now + 600 }, serviceKey),
    access_token: `access-${minted}`, token_type: 'DPoP', refresh_token: `refresh-${minted}`, expires_in: 900, device_id: known.id,
    ...(certifies ? { device_certificate: statement({ sub: wallet, device_id: known.id, node_id: known.nodeId, node_name: known.name, cnf: { jkt } }) } : {}),
  }
}

beforeEach(async () => {
  up = true
  minted = 0
  certifies = true
  keysAsked = 0
  devices.clear()
  sessions.clear()
  accessTokens.clear()
  takenOut.clear()
  ended.clear()
  listAsked = 0
  listAnswer = undefined
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  serviceKey = pair.privateKey
  jwks = { keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'service-key', alg: 'ES256', use: 'sig' }] }
  service = createServer((request, response) => {
    const send = (status: number, body: unknown): void => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
    // With no connection nothing answers.
    if (!up) return request.socket.destroy()
    if (request.url === '/jwks.json') { keysAsked += 1; return send(200, jwks) }
    if (request.url === '/.well-known/oauth-authorization-server') return send(200, { issuer, authorization_endpoint: `${issuer}/authorize`, grant_types_supported: ['refresh_token', 'authorization_code'], devices_endpoint: `${issuer}/oauth2/devices` })
    let raw = ''
    request.on('data', chunk => { raw += String(chunk) })
    request.on('end', () => {
      if (request.url === '/oauth2/devices') {
        listAsked += 1
        const mine = accessTokens.get(String(request.headers['authorization'] ?? '').split(' ')[1] ?? '')
        const wallet = [...devices.values()].find(each => each.id === mine)?.wallet
        if (wallet === undefined || ended.has(mine ?? '')) return send(401, { error: 'invalid_token' })
        const entries: Array<Record<string, unknown>> = [...devices.values()].filter(each => each.wallet === wallet && !takenOut.has(each.id)).map(each => ({ device_id: each.id, node_id: each.nodeId, name: each.name, first_seen_at: '2026-11-13T15:00:00.000Z', last_seen_at: '2026-11-13T15:00:00.000Z', current: each.id === mine }))
        return send(200, listAnswer === undefined ? { devices: entries } : listAnswer(entries, mine ?? ''))
      }
      if (request.url !== '/oauth2/token') return send(404, { error: 'not_found' })
      const body = JSON.parse(raw) as Record<string, string>
      const proof = String(request.headers['dpop'] ?? '').split('.')[0] ?? ''
      const { x, y } = (JSON.parse(Buffer.from(proof, 'base64url').toString() || '{}') as { jwk?: { x: string; y: string } }).jwk ?? { x: '', y: '' }
      const jkt = createHash('sha256').update(`{"crv":"P-256","kty":"EC","x":"${x}","y":"${y}"}`).digest('base64url')
      if (body['grant_type'] === 'refresh_token') {
        const session = sessions.get(body['refresh_token'] ?? '')
        if (session === undefined || session.jkt !== jkt || takenOut.has(devices.get(jkt)?.id ?? '') || ended.has(devices.get(jkt)?.id ?? '')) return send(400, { error: 'invalid_grant' })
        sessions.delete(body['refresh_token'] ?? '')
        return send(200, tokens(jkt, session.wallet, session.said))
      }
      // The page hands the browser a code; here the code is simply the wallet that signed in.
      send(200, tokens(jkt, body['code'] ?? '', body))
    })
  })
  await new Promise<void>(resolve => service.listen(0, '127.0.0.1', () => resolve()))
  issuer = `http://127.0.0.1:${(service.address() as AddressInfo).port}`
})

afterEach(async () => {
  vi.useRealTimers()
  for (const machine of running.splice(0)) {
    await machine.remote?.dispose()
    await machine.ctx.fiber.dispose()
    rmSync(machine.dataDir, { recursive: true, force: true })
  }
  service.closeAllConnections()
  await new Promise(resolve => service.close(resolve))
})

/**
 * A computer with PerkOS Runtime's core and the account service.
 * @param wallet - the wallet it signs in with; none leaves it signed out.
 * @param serve - whether Devices is turned on there, so another computer can reach it.
 */
async function computer(options: { wallet?: string; serve?: boolean; dataDir?: string; listEveryMs?: number; port?: number } = {}): Promise<Computer> {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'perkos-link-account-'))
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  // These fixtures use real servers, which send heartbeats every 10 seconds.
  await ctx.plugin(Nodes, { dataDir, link: { retryMinMs: 40, retryMaxMs: 150 }, ownedCheckMs: 200 })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  const wallet = options.wallet
  const browser = (url: string): void => {
    const asked = new URL(url)
    void fetch(`${asked.searchParams.get('redirect_uri')}?code=${wallet}&state=${asked.searchParams.get('state')}`).catch(() => undefined)
  }
  await ctx.plugin(Account, { dataDir, issuer, authorizeUrl: `${issuer}/authorize`, openUrl: browser, renewEveryMs: 0, listEveryMs: options.listEveryMs ?? 0 })
  if (wallet !== undefined && ctx.account.get() === undefined) await ctx.account.signIn()
  const port = options.port ?? await freePort()
  const machine: Computer = { ctx, dataDir, port, address: `127.0.0.1:${port}` }
  if (options.serve === true) {
    machine.remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
    await machine.remote.enable()
  }
  running.push(machine)
  return machine
}

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}
/** The devices a computer has let in, as it wrote them down. */
const letIn = (machine: Computer): Array<{ name: string; nodeId?: string }> => {
  const file = join(machine.dataDir, 'devices.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Array<{ name: string; nodeId?: string }> : []
}
const post = async (machine: Computer, path: string, body: unknown): Promise<{ status: number; body: Record<string, any> }> => {
  const answer = await fetch(`http://${machine.address}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: answer.status, body: await answer.json().catch(() => ({})) as Record<string, any> }
}

it('links two computers of the same account with no code, and they connect', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })

  await expect(laptop.ctx.nodes.link(home.address, '', 'another-account-computer')).rejects.toThrow('That address belongs to a different computer')
  const waiting = await laptop.ctx.nodes.link(home.address, '', home.ctx.account.device()!.deviceId)
  expect(letIn(home)).toEqual([])
  expect(await laptop.ctx.nodes.finishLink(waiting.id)).toBeUndefined()
  expect(home.remote?.linkRequests()).toMatchObject([{ id: waiting.id, nodeId: laptop.ctx.nodes.self().id }])
  const node = await approvePending(laptop.ctx.nodes, home.remote!, waiting)
  expect(node.id).toBe(home.ctx.nodes.self().id)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  // The other computer let this one in as the computer its account knows, with no code ever opened there.
  expect(letIn(home)).toMatchObject([{ nodeId: laptop.ctx.nodes.self().id }])
  expect(home.remote?.status().pairing).toBeUndefined()
  // The link's token is in the keychain like any other link's.
  expect(await laptop.ctx.secrets.get(`node/${node.id}`)).toMatch(/^[\w-]{43}$/)
})

it('introduces two own computers that dialed the same computer once each approved, and asks again to repair their link after an unlink', async () => {
  const laptop = await computer({ wallet: JULIA, serve: true })
  const studio = await computer({ wallet: JULIA, serve: true })
  // Not open to others: its window still answers the request, and it only dials.
  const mini = await computer({ wallet: JULIA })
  mini.remote = new RemoteAccess(mini.ctx, { dataDir: mini.dataDir, webRoot: join(mini.dataDir, 'web'), port: mini.port })
  const studioId = studio.ctx.nodes.self().id
  const laptopId = laptop.ctx.nodes.self().id
  const miniId = mini.ctx.nodes.self().id
  await linkComputers(studio.ctx.nodes, laptop.remote!, true)
  await linkComputers(mini.ctx.nodes, laptop.remote!, true)
  const linked = (id: string) => mini.ctx.nodes.list().some(node => node.id === id && node.state === 'online')
  const deadline = { timeout: 8000 }
  const approveIntroductions = async (introducer: Computer) => {
    // Mini approves the dial first. Studio approves before it lets Mini in.
    for (const [remote, newcomer] of [[mini.remote!, studioId], [studio.remote!, miniId]] as const) {
      const request = await vi.waitFor(() => {
        const requests = remote.linkRequests()
        expect(requests).toMatchObject([{ nodeId: newcomer, introducedBy: { id: laptopId }, permissionSource: 'introduction' }])
        return requests[0]!
      }, deadline)
      expect(linked(studioId)).toBe(false)
      expect(remote.approveLink(request.id, '')).toBe(true)
    }
    await vi.waitFor(() => {
      expect(linked(studioId)).toBe(true)
      expect(linked(laptopId)).toBe(true)
      expect(introducer.ctx.nodes.self().missingOwnedLinks).toBeUndefined()
    }, deadline)
  }
  await approveIntroductions(laptop)
  expect(letIn(studio)).toMatchObject([{ nodeId: miniId, account: { deviceId: mini.ctx.account.device()?.deviceId } }])
  expect(JSON.parse(readFileSync(join(mini.dataDir, 'nodes.json'), 'utf8'))).toContainEqual(
    expect.objectContaining({ id: studioId, account: { deviceId: studio.ctx.account.device()?.deviceId, checkedAt: expect.any(Number) } }),
  )
  await laptop.remote!.dispose()
  await laptop.ctx.fiber.dispose()
  await vi.waitFor(() => expect(linked(laptopId)).toBe(false), deadline)
  expect(linked(studioId)).toBe(true)
  expect(await mini.ctx.nodes.unlink(studioId)).toBe(true)
  expect(linked(studioId)).toBe(false)
  // Wait for Studio to receive the signed unlink and remove its grant before restarting the introducer.
  await vi.waitFor(() => expect(letIn(studio)).toEqual([]), deadline)
  const restarted = await computer({ dataDir: laptop.dataDir, port: laptop.port, serve: true })
  // The approval ended with the link: the repair asks both windows again.
  await approveIntroductions(restarted)
  takeOut(mini)
  await studio.ctx.account.checkLinks()
  expect(letIn(studio)).toEqual([])
  await mini.ctx.account.checkLinks()
  await until(() => !mini.ctx.nodes.list().some(node => node.id === studioId))
}, 30_000)

it('links with nothing but what the two computers already hold, when neither can reach PerkOS', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  // Both apps close, and open again with no connection: nothing is in memory, only what was written down.
  await home.remote?.dispose()
  await home.ctx.fiber.dispose()
  await laptop.ctx.fiber.dispose()
  running.length = 0
  up = false
  const homeAgain = await computer({ dataDir: home.dataDir, serve: true })
  const laptopAgain = await computer({ dataDir: laptop.dataDir })
  expect(laptopAgain.ctx.account.get()).toMatchObject({ wallet: JULIA })

  await linkComputers(laptopAgain.ctx.nodes, homeAgain.remote!, true)
  await until(() => laptopAgain.ctx.nodes.list()[0]?.state === 'online')
  expect(letIn(homeAgain)).toHaveLength(1)
})

it('refuses a computer of another account, and one that was taken out of this one', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const stranger = await computer({ wallet: OTHER })
  await expect(stranger.ctx.nodes.link(home.address, '')).rejects.toThrow('That computer is signed in to another PerkOS account. Link it with a code.')

  const laptop = await computer({ wallet: JULIA })
  takenOut.add(laptop.ctx.account.device()!.deviceId)
  // Its statement is still good for days; the account's list is what says it is out.
  await expect(laptop.ctx.nodes.link(home.address, '')).rejects.toThrow('This computer was taken out of the PerkOS account. Sign in again here, or link it with a code.')
  expect(letIn(home)).toEqual([])
  expect(laptop.ctx.nodes.list()).toEqual([])
  expect(stranger.ctx.nodes.list()).toEqual([])
})

it('refuses to be linked by the account when the other computer was taken out of it', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  takenOut.add(home.ctx.account.device()!.deviceId)
  // Its statement is the service's own and still good, so it is this computer that asks the account and stops.
  await expect(laptop.ctx.nodes.link(home.address, '')).rejects.toThrow('That computer was taken out of your PerkOS account. Sign in on it again, or link it with a code.')
  expect(letIn(home)).toEqual([])
  expect(laptop.ctx.nodes.list()).toEqual([])
})

it('says what to do when one of the two is not signed in, or does not know this way of linking', async () => {
  const signedOut = await computer({ serve: true })
  const laptop = await computer({ wallet: JULIA })
  await expect(laptop.ctx.nodes.link(signedOut.address, '')).rejects.toThrow('That computer is not signed in to PerkOS with a key of its own. Sign in there, or link it with a code.')

  const home = await computer({ wallet: JULIA, serve: true })
  const nobody = await computer()
  await expect(nobody.ctx.nodes.link(home.address, '')).rejects.toThrow('Use an invitation, or sign in to PerkOS on both computers.')
  // A computer in no account vouches for nobody, whatever it is shown.
  const shown = (await laptop.ctx.account.linking())!
  expect(await nobody.ctx.account.peer(shown.certificate, shown.key.jwk)).toEqual({ refused: 'signed-out' })
  expect(await home.ctx.account.peer(shown.certificate, shown.key.jwk)).toMatchObject({ deviceId: shown.deviceId, nodeId: laptop.ctx.nodes.self().id })

  // A computer that has not been updated answers this address as any unknown one.
  const old = createServer((_request, response) => { response.writeHead(404).end() })
  await new Promise<void>(resolve => old.listen(0, '127.0.0.1', () => resolve()))
  try {
    await expect(laptop.ctx.nodes.link(`127.0.0.1:${(old.address() as AddressInfo).port}`, '')).rejects.toThrow('That computer runs an older PerkOS Runtime. Update it before joining.')
  } finally {
    await new Promise(resolve => old.close(resolve))
  }
  // And a code still links two computers, whatever their accounts.
  expect((await linkComputers(nobody.ctx.nodes, home.remote!)).id).toBe(home.ctx.nodes.self().id)
})

it('lets nobody in with a statement alone: the key it names has to sign', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  const own = (await laptop.ctx.account.linking())!
  const thief = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  const nonce = randomBytes(32).toString('base64url')

  // The laptop's statement with someone else's key: it does not name that key.
  expect(await post(home, '/pair/account', { certificate: own.certificate, jwk: thief.jwk, nonce })).toMatchObject({ status: 403 })
  // With the laptop's own public key, which anyone may have seen, the first step goes through. It lets nobody in.
  const started = await post(home, '/pair/account', { certificate: own.certificate, jwk: own.key.jwk, nonce })
  expect(started.status).toBe(200)
  expect(letIn(home)).toEqual([])
  const homeId = home.ctx.account.device()!.deviceId
  const claims = { use: 'perkos-link', nonce: started.body['nonce'], from: own.deviceId, to: homeId }

  // Signed with another key: refused, and the try is spent.
  expect(await post(home, '/pair/account/finish', { challenge: started.body['challenge'], proof: thief.sign(LINK_PROOF, claims) })).toMatchObject({ status: 401, body: { error: 'This computer could not prove it holds its key. Nothing was linked.' } })
  expect(await post(home, '/pair/account/finish', { challenge: started.body['challenge'], proof: own.key.sign(LINK_PROOF, claims) })).toMatchObject({ status: 410 })

  // The right key, signing the wrong thing: another number, another computer, another kind of statement.
  for (const [what, proof] of [
    ['another number', (n: string) => own.key.sign(LINK_PROOF, { ...claims, nonce: `${n}x` })],
    ['for another computer', (n: string) => own.key.sign(LINK_PROOF, { ...claims, nonce: n, to: 'device-99' })],
    ['as another computer', (n: string) => own.key.sign(LINK_PROOF, { ...claims, nonce: n, from: 'device-99' })],
    ['a proof for the token endpoint', (n: string) => own.key.sign('dpop+jwt', { ...claims, nonce: n })],
    ['not about linking', (n: string) => own.key.sign(LINK_PROOF, { ...claims, nonce: n, use: 'something-else' })],
  ] as const) {
    const again = await post(home, '/pair/account', { certificate: own.certificate, jwk: own.key.jwk, nonce })
    expect((await post(home, '/pair/account/finish', { challenge: again.body['challenge'], proof: proof(again.body['nonce']) })).status, what).toBe(401)
  }
  expect(letIn(home)).toEqual([])

  // A link that was started has a minute to finish.
  const slow = await post(home, '/pair/account', { certificate: own.certificate, jwk: own.key.jwk, nonce })
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 })
  expect(await post(home, '/pair/account/finish', { challenge: slow.body['challenge'], proof: own.key.sign(LINK_PROOF, { ...claims, nonce: slow.body['nonce'] }) })).toMatchObject({ status: 410, body: { error: 'That link ran out. Start it again.' } })
  expect(letIn(home)).toEqual([])
})

it('takes no statement that is not the service\'s own, still good, and about this account', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const key = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  const good = { sub: JULIA, device_id: 'device-7', node_id: 'node-7', node_name: 'Made up', cnf: { jkt: key.thumbprint } }
  const nonce = randomBytes(32).toString('base64url')
  const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
  const bad: Array<[string, string]> = [
    ['signed by someone else', statement(good, { signer: other })],
    ['already run out', statement({ ...good, exp: Math.floor(Date.now() / 1000) - 5 })],
    ['for another app', statement({ ...good, aud: 'another-app' })],
    ['from another issuer', statement({ ...good, iss: 'https://elsewhere.example' })],
    ['a session token passed off as one', statement(good, { typ: 'JWT' })],
    ['not about a computer', statement({ ...good, typ: 'account' })],
    ['about no computer', statement({ ...good, device_id: '' })],
    ['not a token', 'not.a.token'],
  ]
  const unreadable = { status: 403, body: { error: 'That computer could not check this one\'s PerkOS account. Sign in again here, or link it with a code.' } }
  for (const [what, certificate] of bad) {
    expect(await post(home, '/pair/account', { certificate, jwk: key.jwk, nonce }), what).toMatchObject(unreadable)
  }
  // The same wallet written for another kind of chain is another account.
  const elsewhere = { status: 403, body: { error: 'That computer is signed in to another PerkOS account. Link it with a code.' } }
  expect(await post(home, '/pair/account', { certificate: statement({ ...good, wallet_chain: 'evm' }), jwk: key.jwk, nonce })).toMatchObject(elsewhere)
  expect(await post(home, '/pair/account', { certificate: statement({ ...good, sub: OTHER }), jwk: key.jwk, nonce })).toMatchObject(elsewhere)
  // The service's own statement about a computer the account does not list: refused once the list is asked.
  expect(await post(home, '/pair/account', { certificate: statement(good), jwk: key.jwk, nonce })).toMatchObject({ status: 403, body: { error: 'This computer was taken out of the PerkOS account. Sign in again here, or link it with a code.' } })
  // A private key sent where the public one goes is not a key to check with, though the statement names it.
  const whole = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
  expect(await post(home, '/pair/account', { certificate: statement({ ...good, cnf: { jkt: new NodeKey(whole).thumbprint } }), jwk: whole.export({ format: 'jwk' }), nonce })).toMatchObject(unreadable)
  expect((await post(home, '/pair/account', { certificate: statement(good), jwk: key.jwk, nonce: 'short' })).status).toBe(400)
  expect(letIn(home)).toEqual([])
})

it('does not link to a computer that cannot show it is one of the account and holds its key', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  const real = (await home.ctx.account.linking())!
  const me = laptop.ctx.account.device()!.deviceId
  /** Something at an address that answers the first step as it likes, and notes what it is asked. */
  const tryWith = async (answer: (nonce: string) => Record<string, unknown>): Promise<{ asked: string[]; error: string }> => {
    const asked: string[] = []
    const fake = createServer((request, response) => {
      asked.push(request.url ?? '')
      let raw = ''
      request.on('data', chunk => { raw += String(chunk) })
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(request.url === '/pair/account' ? { challenge: 'c', nonce: 'n'.repeat(43), ...answer((JSON.parse(raw) as { nonce: string }).nonce) } : {}))
      })
    })
    await new Promise<void>(resolve => fake.listen(0, '127.0.0.1', () => resolve()))
    try {
      const error = await laptop.ctx.nodes.link(`127.0.0.1:${(fake.address() as AddressInfo).port}`, '').then(() => '', (failed: Error) => failed.message)
      return { asked, error }
    } finally {
      await new Promise(resolve => fake.close(resolve))
    }
  }
  const unproven = { asked: ['/pair/account'], error: 'That computer could not prove it holds its key. Nothing was linked.' }

  // It copied the home computer's statement and public key, and signs with a key of its own.
  const impostor = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  expect(await tryWith(nonce => ({ certificate: real.certificate, jwk: real.key.jwk, proof: impostor.sign(LINK_PROOF, { use: 'perkos-link', nonce, from: real.deviceId, to: me }) }))).toEqual(unproven)

  // A computer of the account with its own key, signing the wrong thing.
  const key = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  devices.set(key.thumbprint, { id: 'device-60', wallet: JULIA, name: 'Sixty', nodeId: 'node-60' })
  const certificate = statement({ sub: JULIA, device_id: 'device-60', node_id: 'node-60', node_name: 'Sixty', cnf: { jkt: key.thumbprint } })
  const shows = { certificate, jwk: key.jwk }
  const right = (nonce: string): Record<string, unknown> => ({ use: 'perkos-link', nonce, from: 'device-60', to: me })
  expect(await tryWith(nonce => ({ ...shows, proof: key.sign(LINK_PROOF, { ...right(nonce), nonce: 'an-older-number-it-signed-before' }) })), 'another number').toEqual(unproven)
  expect(await tryWith(nonce => ({ ...shows, proof: key.sign(LINK_PROOF, { ...right(nonce), to: 'device-99' }) })), 'meant for another computer').toEqual(unproven)
  expect(await tryWith(nonce => ({ ...shows, proof: key.sign(LINK_PROOF, { ...right(nonce), from: 'device-99' }) })), 'as another computer').toEqual(unproven)
  expect(await tryWith(nonce => ({ ...shows, proof: key.sign(LINK_PROOF, { ...right(nonce), use: 'something-else' }) })), 'not about linking').toEqual(unproven)
  expect(await tryWith(nonce => ({ ...shows, proof: key.sign('dpop+jwt', right(nonce)) })), 'another kind of statement').toEqual(unproven)
  expect(await tryWith(() => shows), 'no signature').toEqual(unproven)

  // Its own key and the service's statement, for another account: it never gets this computer's signature.
  expect(await tryWith(nonce => ({ certificate: statement({ sub: OTHER, device_id: 'device-60', cnf: { jkt: key.thumbprint } }), jwk: key.jwk, proof: key.sign(LINK_PROOF, right(nonce)) })))
    .toEqual({ asked: ['/pair/account'], error: 'That computer is signed in to another PerkOS account. Link it with a code.' })
  expect(await tryWith(nonce => ({ certificate: 'not.a.token', jwk: key.jwk, proof: key.sign(LINK_PROOF, right(nonce)) })))
    .toEqual({ asked: ['/pair/account'], error: 'That computer did not show a PerkOS account this one can check. Link it with a code.' })

  // Only one that shows the account and signs this computer's number is asked to finish.
  expect(await tryWith(nonce => ({ ...shows, proof: key.sign(LINK_PROOF, right(nonce)) }))).toEqual({ asked: ['/pair/account'], error: 'That computer did not finish the link. Try again.' })
  expect(laptop.ctx.nodes.list()).toEqual([])
})

it('renews a statement that ran out before showing it, and says so when it cannot', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  const first = (await laptop.ctx.account.linking())!.certificate
  // Eight days with the apps closed: both statements ran out.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 8 * 24 * 3600_000 })
  up = false
  await expect(laptop.ctx.nodes.link(home.address, '')).rejects.toThrow('This computer could not show its PerkOS account right now. Check the connection, or use an invitation.')
  expect(letIn(home)).toEqual([])

  up = true
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  expect((await laptop.ctx.account.linking())!.certificate).not.toBe(first)
  expect(letIn(home)).toHaveLength(1)
})

it('answers a few links at a time, and only so many asks a minute', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  const own = (await laptop.ctx.account.linking())!
  const nonce = randomBytes(32).toString('base64url')
  const start = { certificate: own.certificate, jwk: own.key.jwk, nonce }

  // Its own statement shown back to it is no other computer.
  const mine = (await home.ctx.account.linking())!
  expect(await post(home, '/pair/account', { certificate: mine.certificate, jwk: mine.key.jwk, nonce })).toMatchObject({ status: 400, body: { error: 'That is this computer.' } })

  // Sixteen links may wait to be finished; the next one is told to wait.
  const waiting: string[] = []
  for (let n = 0; n < 16; n += 1) waiting.push((await post(home, '/pair/account', start)).body['challenge'])
  expect(new Set(waiting).size).toBe(16)
  expect(await post(home, '/pair/account', start)).toMatchObject({ status: 429, body: { error: 'That computer has too many links waiting. Try again in a minute.' } })

  // Anyone on the network can ask, so the asks themselves are counted, whatever they carry.
  for (let n = 0; n < 60 - 18; n += 1) await post(home, '/pair/account', { nonsense: true })
  expect(await post(home, '/pair/account', start)).toMatchObject({ status: 429, body: { error: 'That computer was asked to link too many times. Try again in a minute, or ask for an invitation.' } })
  expect(await post(home, '/pair/account/finish', { challenge: waiting[0] })).toMatchObject({ status: 429 })

  // A minute later it answers again, and the links that waited are gone.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 })
  const again = await post(home, '/pair/account', start)
  expect(again.status).toBe(200)
  expect(await post(home, '/pair/account/finish', { challenge: waiting[0], proof: 'x' })).toMatchObject({ status: 410 })
  expect(letIn(home)).toEqual([])
})

it('does not spend its session or ask the service each time a stranger knocks', async () => {
  // A session from before the service said which computer it is: there is no statement to show yet.
  certifies = false
  const home = await computer({ wallet: JULIA, serve: true })
  const key = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  const nonce = randomBytes(32).toString('base64url')
  const knock = { certificate: 'a.b.c', jwk: key.jwk, nonce }
  const before = minted

  // It renews once to get a statement, not once per knock.
  for (let n = 0; n < 4; n += 1) expect((await post(home, '/pair/account', knock)).status).toBe(409)
  expect(minted).toBe(before + 1)
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 })
  for (let n = 0; n < 4; n += 1) expect((await post(home, '/pair/account', knock)).status).toBe(409)
  expect(minted).toBe(before + 2)
  // The person at that computer is not held back by it: linking from there asks again.
  certifies = true
  expect(await home.ctx.account.linking()).toMatchObject({ certificate: expect.any(String) })

  // A statement that names a key this computer does not know may be signed with a new one of the service:
  // it asks the service once. Keys asked a moment ago are the newest there are, so the next knocks ask nothing.
  const asked = keysAsked
  const good = { sub: JULIA, device_id: 'device-7', cnf: { jkt: key.thumbprint } }
  const unknown = (): Promise<{ status: number }> => post(home, '/pair/account', { certificate: statement(good, { kid: 'never-seen' }), jwk: key.jwk, nonce })
  for (let n = 0; n < 4; n += 1) expect((await unknown()).status).toBe(403)
  expect(keysAsked).toBe(asked + 1)
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 })
  for (let n = 0; n < 4; n += 1) expect((await unknown()).status).toBe(403)
  expect(keysAsked).toBe(asked + 2)
})

// Cutting the links with a computer that was taken out of the account.

type Kept = { id: string; name: string; nodeId?: string; account?: { deviceId: string; checkedAt: number } }
/** The computers this one linked, as it wrote them down. */
const linkedBy = (machine: Computer): Kept[] => {
  const file = join(machine.dataDir, 'nodes.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Kept[] : []
}
/** The devices a computer let in, with how each came in. */
const letInBy = (machine: Computer): Kept[] => letIn(machine) as Kept[]
/** The person takes a computer out of the account on the account page: it leaves the list and its session ends. */
const takeOut = (machine: Computer): void => {
  const id = machine.ctx.account.device()!.deviceId
  takenOut.add(id)
  ended.add(id)
}
/** Every link this computer said it closed, and why. */
const closedOn = (machine: Computer): Array<[string, LinkClosed]> => {
  const said: Array<[string, LinkClosed]> = []
  machine.ctx.on('nodes/closed', (name, why) => { said.push([name, why]) })
  return said
}
/** Link `from` to `to` with the code `to` shows. */
const linkWithCode = async (from: Computer, to: Computer): Promise<void> => {
  await linkComputers(from.ctx.nodes, to.remote!)
}
/** Whether `home` still grants a connection to `machine`. */
const served = async (machine: Computer, home: Computer): Promise<boolean> => {
  const id = home.ctx.nodes.self().id
  const token = await machine.ctx.secrets.get(`node/${id}`)
  const { page, agent } = await ticketEndpoint(home)
  const dpop = machine.ctx.nodes.key!.proof({ method: 'POST', url: page.href, for: id })
  return (await pinnedPost(page, agent, { authorization: `Bearer ${token}`, dpop })).status === 200
}
/** Make a link look last confirmed by the account this long ago, on the side that wrote it down. */
const aged = (file: string, ms: number): void => {
  const kept = JSON.parse(readFileSync(file, 'utf8')) as Kept[]
  writeFileSync(file, JSON.stringify(kept.map(each => (each.account === undefined ? each : { ...each, account: { ...each.account, checkedAt: Date.now() - ms } }))))
}

it('notes with a link made by the account which computer of the account the other is, on both sides, and nothing with one made by a code', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  const desk = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await linkWithCode(desk, home)
  expect(linkedBy(laptop)[0]?.account?.deviceId).toBe(home.ctx.account.device()!.deviceId)
  expect(letInBy(home).find(each => each.nodeId === laptop.ctx.nodes.self().id)?.account?.deviceId).toBe(laptop.ctx.account.device()!.deviceId)
  expect(linkedBy(desk)[0]?.account).toBeUndefined()
  expect(letInBy(home).find(each => each.nodeId === desk.ctx.nodes.self().id)?.account).toBeUndefined()
  // Linked again with a code, a link no longer depends on the account.
  await linkWithCode(laptop, home)
  expect(linkedBy(laptop)[0]?.account).toBeUndefined()
  // The old link is replaced, not kept beside the new one: its token is no longer taken.
  expect(letInBy(home).filter(each => each.nodeId === laptop.ctx.nodes.self().id)).toHaveLength(1)
  expect(letInBy(home).find(each => each.nodeId === laptop.ctx.nodes.self().id)?.account).toBeUndefined()
})

it('puts out a computer that was taken out of the account, on the computer that had let it in, and says why; one let in with a code stays', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  const desk = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await linkWithCode(desk, home)
  const said = closedOn(home)
  expect(await served(laptop, home)).toBe(true)
  takeOut(laptop)
  takeOut(desk)
  await home.ctx.account.checkLinks()
  expect(letInBy(home).map(each => each.nodeId)).toEqual([desk.ctx.nodes.self().id])
  expect(await served(laptop, home)).toBe(false)
  expect(await served(desk, home)).toBe(true)
  expect(said.map(([, why]) => why)).toEqual(['taken-out'])
  expect(closedNotice('Mac mini', 'taken-out')).toBe('Mac mini was taken out of your PerkOS Cloud account, so its link was closed.')
})

it('closes its link to a computer that was taken out of the account, on the computer that linked it, and keeps one made with a code', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const den = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await linkWithCode(laptop, den)
  const said = closedOn(laptop)
  takeOut(home)
  takeOut(den)
  await laptop.ctx.account.checkLinks()
  expect(laptop.ctx.nodes.list().map(node => node.id)).toEqual([den.ctx.nodes.self().id])
  expect(await laptop.ctx.secrets.get(`node/${home.ctx.nodes.self().id}`)).toBeUndefined()
  expect(said.map(([, why]) => why)).toEqual(['taken-out'])
})

it('closes the links it made by the account when the computer itself is taken out or signs out, on both of its sides, and keeps those made with a code', async () => {
  for (const leave of ['taken out', 'signs out'] as const) {
    const home = await computer({ wallet: JULIA, serve: true })
    const den = await computer({ wallet: JULIA, serve: true })
    const laptop = await computer({ wallet: JULIA, serve: true })
    const desk = await computer({ wallet: JULIA })
    await linkComputers(laptop.ctx.nodes, home.remote!, true)
    await linkWithCode(laptop, den)
    await linkComputers(desk.ctx.nodes, laptop.remote!, true)
    const said = closedOn(laptop)
    if (leave === 'taken out') {
      takeOut(laptop)
      // It learns it when it next reads the list: its token is no longer taken, and renewing ends the session.
      await laptop.ctx.account.checkLinks()
    } else await laptop.ctx.account.signOut()
    expect(laptop.ctx.account.get()).toBeUndefined()
    expect(laptop.ctx.nodes.list().map(node => node.id)).toEqual([den.ctx.nodes.self().id])
    expect(letInBy(laptop)).toEqual([])
    expect(said.map(([, why]) => why)).toEqual(['signed-out', 'signed-out'])
    expect(closedNotice('Mac mini', 'signed-out')).toBe('This computer is no longer signed in to PerkOS Cloud, so its link with Mac mini was closed.')
  }
})

it('reads the account\'s computers for the links only where a link depends on the account and someone is signed in', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  await linkWithCode(laptop, home)
  listAsked = 0
  await laptop.ctx.account.checkLinks()
  await home.ctx.account.checkLinks()
  expect(listAsked).toBe(0)
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  listAsked = 0
  await laptop.ctx.account.checkLinks()
  await home.ctx.account.checkLinks()
  expect(listAsked).toBe(2)
  // A link that just connected asks again no sooner than a minute after the last reading.
  await laptop.ctx.account.checkLinks(true)
  expect(listAsked).toBe(2)
})

it('pauses a link made by the account that the account could not confirm for 7 days, keeps it, and resumes it when the list has that computer again', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  const node = await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  // Seven days pass with no connection on either computer.
  up = false
  aged(join(laptop.dataDir, 'nodes.json'), UNCHECKED_MS + 60_000)
  aged(join(home.dataDir, 'devices.json'), UNCHECKED_MS + 60_000)
  await laptop.ctx.account.checkLinks()
  const paused = laptop.ctx.nodes.list()[0]
  expect(paused).toMatchObject({ id: node.id, state: 'offline' })
  expect(paused?.problem).toBe(`The link with ${node.name} is paused: it was made with your PerkOS Cloud account, which could not be checked for 7 days. It resumes by itself when PerkOS Cloud can be reached.`)
  // The computer that had let it in serves it no more, and still has it written down.
  expect(await served(laptop, home)).toBe(false)
  expect(letInBy(home)).toHaveLength(1)
  // The connection is back: both read the list, and the link is as it was.
  up = true
  await home.ctx.account.checkLinks()
  await laptop.ctx.account.checkLinks()
  expect(await served(laptop, home)).toBe(true)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  expect(laptop.ctx.nodes.list()[0]?.problem).toBeUndefined()
  expect(Date.now() - (linkedBy(laptop)[0]?.account?.checkedAt ?? 0)).toBeLessThan(60_000)
})

it('does not pause a link the account confirmed a minute less than 7 days ago, on either side', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  up = false
  aged(join(laptop.dataDir, 'nodes.json'), UNCHECKED_MS - 60_000)
  aged(join(home.dataDir, 'devices.json'), UNCHECKED_MS - 60_000)
  await laptop.ctx.account.checkLinks()
  expect(laptop.ctx.nodes.list()[0]).toMatchObject({ state: 'online' })
  expect(laptop.ctx.nodes.list()[0]?.problem).toBeUndefined()
  expect(await served(laptop, home)).toBe(true)
})

it('does not connect a link made by the account that went unconfirmed for 7 days while the app was closed', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await laptop.ctx.fiber.dispose()
  running.splice(running.indexOf(laptop), 1)
  aged(join(laptop.dataDir, 'nodes.json'), UNCHECKED_MS + 60_000)
  const again = await computer({ dataDir: laptop.dataDir })
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(again.ctx.nodes.list()[0]).toMatchObject({ state: 'offline' })
  expect(again.ctx.nodes.list()[0]?.problem).toContain('is paused')
})

it.each([
  ['an empty list', (): unknown => ({ devices: [] })],
  ['entries that name no computer', (entries: Array<Record<string, unknown>>): unknown => ({ devices: entries.map(({ device_id: id, ...rest }) => ({ id, ...rest })) })],
  ['entries that are not entries', (entries: Array<Record<string, unknown>>): unknown => ({ devices: entries.map(each => String(each['device_id'])) })],
  ['a list without the computer that asks', (entries: Array<Record<string, unknown>>, mine: string): unknown => ({ devices: entries.filter(each => each['device_id'] !== mine) })],
  ['one true entry beside one that names no computer', (entries: Array<Record<string, unknown>>, mine: string): unknown => ({ devices: [...entries.filter(each => each['device_id'] === mine), { name: 'Unnamed' }] })],
])('closes nothing when the service answers %s: that is no list to judge a link by', async (_name, answer) => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  const node = await linkComputers(laptop.ctx.nodes, home.remote!, true)
  laptop.ctx.nodes.send(node.id, 'some-agent', 'Keep this for when you are back.', AT_THE_WINDOW)
  const said = [...closedOn(laptop), ...closedOn(home)]
  listAnswer = answer
  await laptop.ctx.account.checkLinks()
  await home.ctx.account.checkLinks()
  expect(laptop.ctx.nodes.list().map(each => each.id)).toEqual([node.id])
  expect(laptop.ctx.nodes.list()[0]?.queued).toHaveLength(1)
  expect(letInBy(home)).toHaveLength(1)
  expect(await served(laptop, home)).toBe(true)
  expect(said).toEqual([])
})

it('judges a link by a computer\'s id alone: an entry the app cannot show still counts, and a computer that left the list is still put out', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  const desk = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await linkComputers(desk.ctx.nodes, home.remote!, true)
  // The other computers' entries come with no name: the list the person sees leaves them out.
  listAnswer = (entries, mine) => ({ devices: entries.map(each => (each['device_id'] === mine ? each : { device_id: each['device_id'] })) })
  takeOut(desk)
  await home.ctx.account.checkLinks()
  expect(letInBy(home).map(each => each.nodeId)).toEqual([laptop.ctx.nodes.self().id])
})

it('resumes a paused link by itself whichever computer reads the list first: the one that let it in answers that it waits, not that it forgot', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  up = false
  aged(join(home.dataDir, 'devices.json'), UNCHECKED_MS + 60_000)
  await home.ctx.account.checkLinks()
  // Known and not served: 403, where a computer it never let in gets 401.
  const token = await laptop.ctx.secrets.get(`node/${home.ctx.nodes.self().id}`)
  expect((await fetch(`http://${home.address}/auth`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(403)
  expect((await fetch(`http://${home.address}/ticket`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).status).toBe(403)
  expect((await fetch(`http://${home.address}/auth`, { headers: { authorization: 'Bearer someone-else' } })).status).toBe(401)
  // And no connection is opened for it, with its token or with a ticket it had.
  const refused = await new Promise<number>(resolve => {
    const socket = new WebSocket(`ws://${home.address}/ws`, { headers: { authorization: `Bearer ${token}` } })
    socket.once('unexpected-response', (_request, response) => { resolve(response.statusCode ?? 0); socket.terminate() })
    socket.once('open', () => { resolve(101); socket.terminate() })
    socket.once('error', () => undefined)
  })
  expect(refused).toBe(401)
  // Its open connection is ended, and the computer that linked keeps trying: it is not told it was unpaired.
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'offline')
  await new Promise(resolve => setTimeout(resolve, 400))
  expect(laptop.ctx.nodes.list()[0]?.problem).toBeUndefined()
  // The connection is back and only the computer that let it in has read the list: the link comes back by itself.
  up = true
  await home.ctx.account.checkLinks()
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
})

async function ticketEndpoint(home: Computer) {
  const key = home.ctx.nodes.key!.jwk
  const base = `http://${home.address}`
  const port = await discoverTls(base, key)
  if (port === undefined) throw new Error('Missing encrypted port')
  return { page: new URL('/ticket', tlsAddress(base, port)), agent: new PinnedLinkAgent(key) }
}

it('ends a connection a computer taken out already has open, without waiting for it to agree', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  const token = await laptop.ctx.secrets.get(`node/${home.ctx.nodes.self().id}`)
  // As the laptop asks: with its token, and its key's proof that it is the one asking.
  const { page, agent } = await ticketEndpoint(home)
  const dpop = await laptop.ctx.account.proof({ method: 'POST', url: page.href, for: home.ctx.nodes.self().id }) ?? ''
  const { ticket } = await (await pinnedPost(page, agent, { authorization: `Bearer ${token}`, dpop })).json() as { ticket: string }
  const socket = new WebSocket(`wss://${page.host}/ws?ticket=${ticket}`, { agent })
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  const closed = new Promise<number>(resolve => socket.once('close', code => resolve(code)))
  takeOut(laptop)
  await home.ctx.account.checkLinks()
  // 1006: the connection was dropped. A polite close would say 4401 and wait for this side to answer it.
  expect(await closed).toBe(1006)
})

it('keeps a computer let in with a code when the computer that let it in signs out', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  const desk = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await linkWithCode(desk, home)
  await home.ctx.account.signOut()
  expect(letInBy(home).map(each => each.nodeId)).toEqual([desk.ctx.nodes.self().id])
  expect(await served(desk, home)).toBe(true)
})

it('does not judge a link by a reading that was asked for before the link was made', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  const mine = laptop.ctx.account.device()!.deviceId
  // An answer that left before the other computer signed in arrives now: it does not have it.
  laptop.ctx.emit('account/listed', [mine], Date.now() - 60_000)
  home.ctx.emit('account/listed', [home.ctx.account.device()!.deviceId], Date.now() - 60_000)
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(laptop.ctx.nodes.list()).toHaveLength(1)
  expect(letInBy(home)).toHaveLength(1)
  // The same answer to a reading asked for after the link was made does close it.
  laptop.ctx.emit('account/listed', [mine], Date.now())
  await until(() => laptop.ctx.nodes.list().length === 0)
})

it('reads the list once when a link made by the account connects after a restart, and not again for the same link within a minute', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  // Linking read the list on each side, to see that the other is in the account: connecting right after does not read it again.
  expect(listAsked).toBe(2)
  await laptop.ctx.fiber.dispose()
  running.splice(running.indexOf(laptop), 1)
  const again = await computer({ dataDir: laptop.dataDir })
  await until(() => again.ctx.nodes.list()[0]?.state === 'online')
  await until(() => listAsked === 3)
  await new Promise(resolve => setTimeout(resolve, 200))
  expect(listAsked).toBe(3)
})

it('reads the list once on the computer that let the other in, when that one restarts and the link connects again', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  expect(listAsked).toBe(2)
  await home.remote?.dispose()
  await home.ctx.fiber.dispose()
  running.splice(running.indexOf(home), 1)
  const port = home.port
  const ctxAgain = await computer({ dataDir: home.dataDir })
  ctxAgain.remote = new RemoteAccess(ctxAgain.ctx, { dataDir: home.dataDir, webRoot: join(home.dataDir, 'web'), port })
  await ctxAgain.remote.enable()
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online', 8000)
  await until(() => listAsked === 3)
  await new Promise(resolve => setTimeout(resolve, 200))
  expect(listAsked).toBe(3)
})

it('reads the list by itself, again and again, while a link depends on the account, and never while none does', async () => {
  const home = await computer({ wallet: JULIA, serve: true, listEveryMs: 60 })
  const laptop = await computer({ wallet: JULIA, listEveryMs: 60 })
  await linkWithCode(laptop, home)
  listAsked = 0
  await new Promise(resolve => setTimeout(resolve, 400))
  expect(listAsked).toBe(0)
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  listAsked = 0
  await until(() => listAsked >= 4)
  // A computer taken out is found by those readings, with nobody asking.
  takeOut(laptop)
  await until(() => letInBy(home).length === 0)
})

it('does nothing more with the account\'s list once the computer stopped serving others', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await home.remote?.dispose()
  home.ctx.emit('account/listed', [home.ctx.account.device()!.deviceId], Date.now())
  home.ctx.emit('account/changed', undefined)
  expect(letInBy(home)).toHaveLength(1)
})

/** Whether a connection opens when asked for this way. */
const opens = async (url: string, headers?: Record<string, string>, agent?: PinnedLinkAgent): Promise<boolean> => new Promise(resolve => {
  const socket = new WebSocket(url, { headers, agent })
  socket.once('open', () => { socket.terminate(); resolve(true) })
  socket.once('error', () => resolve(false))
  socket.once('unexpected-response', () => { socket.terminate(); resolve(false) })
})

it('opens a link made by the account only for the computer that made it: its token alone opens nothing', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  // The computer that let it in kept the key it showed, the public half.
  const kept = (letIn(home)[0] as { key?: Record<string, string> }).key
  expect(kept).toEqual(laptop.ctx.account.device() === undefined ? undefined : (await nodeKey(laptop.ctx.secrets, false))?.jwk)
  expect(Object.keys(kept ?? {}).sort()).toEqual(['crv', 'kty', 'x', 'y'])

  const token = await laptop.ctx.secrets.get(`node/${home.ctx.nodes.self().id}`)
  const { page, agent } = await ticketEndpoint(home)
  const ask = async (headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, unknown> }> => {
    const answer = await pinnedPost(page, agent, { authorization: `Bearer ${token}`, ...headers })
    return { status: answer.status, body: await answer.json().catch(() => ({})) as Record<string, unknown> }
  }
  const own = await nodeKey(laptop.ctx.secrets, false)
  const homeId = home.ctx.nodes.self().id
  const made = (claims: Record<string, unknown>): string => own?.sign('dpop+jwt', { htm: 'POST', htu: page.href, jti: randomBytes(12).toString('hex'), iat: Math.floor(Date.now() / 1000), aud: homeId, ...claims }) ?? ''

  // The token alone, as someone who copied it from this computer would send it. Not 401: the link is not forgotten.
  expect(await ask()).toEqual({ status: 403, body: { error: NEEDS_KEY, proof: true } })
  // A proof signed with another key, also when it carries that key in its header as if it were the one.
  const stranger = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  expect((await ask({ dpop: stranger.proof({ method: 'POST', url: page.href, for: homeId }) })).status).toBe(403)
  expect((await ask({ dpop: stranger.sign('dpop+jwt', { htm: 'POST', htu: page.href, jti: 'a-stranger', iat: Math.floor(Date.now() / 1000), aud: homeId }) })).status).toBe(403)
  // The computer's own proof is taken, and only once.
  const proof = await laptop.ctx.account.proof({ method: 'POST', url: page.href, for: homeId }) ?? ''
  const first = await ask({ dpop: proof })
  expect(first.status).toBe(200)
  expect(typeof first.body['ticket']).toBe('string')
  expect((await ask({ dpop: proof })).status).toBe(403)
  // One made by hand with the right key is taken too, so what follows fails for what it says and not for how it is made.
  expect((await ask({ dpop: made({}) })).status).toBe(200)
  // For another page, another way of asking, another moment, another kind of statement, or with no id to tell it by.
  expect((await ask({ dpop: made({ htu: `http://${home.address}/pair` }) })).status).toBe(403)
  expect((await ask({ dpop: made({ htm: 'GET' }) })).status).toBe(403)
  expect((await ask({ dpop: made({ iat: Math.floor(Date.now() / 1000) - 600 }) })).status).toBe(403)
  expect((await ask({ dpop: made({ iat: Math.floor(Date.now() / 1000) + 600 }) })).status).toBe(403)
  expect((await ask({ dpop: made({ jti: '' }) })).status).toBe(403)
  // With nothing to tell the moment or the proof by, or with either in another form.
  for (const claims of [{ iat: undefined }, { iat: String(Math.floor(Date.now() / 1000)) }, { iat: null }, { jti: 7 }, { jti: undefined }, { jti: 'x'.repeat(101) }, { htm: 'post' }]) {
    expect((await ask({ dpop: made(claims) })).status, JSON.stringify(claims)).toBe(403)
  }
  expect((await ask({ dpop: made({ jti: 'x'.repeat(100) }) })).status).toBe(200)
  // Made for another computer, or for none: this computer sends a proof to every computer it is linked to, and
  // one of them, or someone listening, must not be able to use it here.
  expect((await ask({ dpop: made({ aud: 'another-computer' }) })).status).toBe(403)
  expect((await ask({ dpop: made({ aud: undefined }) })).status).toBe(403)
  expect((await ask({ dpop: await laptop.ctx.account.proof({ method: 'POST', url: page.href, for: 'another-computer' }) ?? '' })).status).toBe(403)
  expect((await ask({ dpop: await laptop.ctx.account.proof({ method: 'POST', url: page.href }) ?? '' })).status).toBe(403)
  // The address in it may be any way this computer is reached; what counts is the page.
  expect((await ask({ dpop: made({ htu: 'https://some-other-name:3171/ticket?x=1' }) })).status).toBe(200)
  expect((await ask({ dpop: made({ htu: `http://${home.address}/ticket` }) })).status).toBe(403)
  expect((await ask({ dpop: made({ htu: `${page.href}/` }) })).status).toBe(403)
  expect((await ask({ dpop: made({ htu: 'not an address' }) })).status).toBe(403)
  expect((await ask({ dpop: own?.sign('link+jwt', { htm: 'POST', htu: page.href, jti: 'another-kind', iat: Math.floor(Date.now() / 1000) }) ?? '' })).status).toBe(403)
  // A minute off is a clock that is a little wrong, not a copy.
  expect((await ask({ dpop: made({ iat: Math.floor(Date.now() / 1000) - 60 }) })).status).toBe(200)

  // The connection itself: the token in the address or in a header opens nothing for this computer.
  expect(await opens(`ws://${home.address}/ws?token=${token}`)).toBe(false)
  expect(await opens(`ws://${home.address}/ws`, { authorization: `Bearer ${token}` })).toBe(false)
  expect(await opens(`ws://${home.address}/ws?ticket=${String(first.body['ticket'])}`)).toBe(false)
  expect(await opens(`wss://${page.host}/ws?ticket=${String(first.body['ticket'])}`, undefined, agent)).toBe(true)
  // And the link is up all the while, and comes back by itself: the computer proves its key each time it connects.
  expect(laptop.ctx.nodes.list()[0]?.state).toBe('online')
  await home.remote?.disable()
  await until(() => laptop.ctx.nodes.list()[0]?.state !== 'online')
  await home.remote?.enable()
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
})

it('requires the pinned key for computer invitation credentials', async () => {
  const home = await computer({ serve: true })
  const laptop = await computer()
  await linkWithCode(laptop, home)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  expect(letIn(home)[0]).toMatchObject({ key: laptop.ctx.nodes.key?.jwk })
  const token = await laptop.ctx.secrets.get(`node/${home.ctx.nodes.self().id}`)
  const answer = await fetch(`http://${home.address}/ticket`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
  expect(answer.status).toBe(403)
  expect(await opens('ws://' + home.address + '/ws?token=' + token)).toBe(false)
  expect(await opens('ws://' + home.address + '/ws', { authorization: 'Bearer ' + token })).toBe(false)
})

it('keeps the link of a computer whose proof is not taken, says why on that computer, and lets it back in when it can prove its key', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  // As a version from before this would do, or a computer that lost its key: it asks with its token alone.
  const silent = vi.spyOn(laptop.ctx.nodes.key!, 'proof').mockReturnValue('')
  await home.remote?.disable()
  await until(() => laptop.ctx.nodes.list()[0]?.state !== 'online')
  await home.remote?.enable()
  await until(() => laptop.ctx.nodes.list()[0]?.problem !== undefined)
  const name = laptop.ctx.nodes.list()[0]?.name
  expect(laptop.ctx.nodes.list()[0]?.problem).toBe(`${name} did not take this computer's proof that it is the one that linked. Check the date and time on both computers. If they are right, link ${name} again.`)
  // Not forgotten on either side: it keeps trying.
  expect(linkedBy(laptop)).toHaveLength(1)
  expect(letIn(home)).toHaveLength(1)
  expect(laptop.ctx.nodes.list()[0]?.state).not.toBe('online')
  // With its key again, it is back by itself and the notice is gone.
  silent.mockRestore()
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  expect(laptop.ctx.nodes.list()[0]?.problem).toBeUndefined()
})

it('sends each linked computer a proof made for that one alone', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const other = await computer({ serve: true })
  const laptop = await computer({ wallet: JULIA })
  const sent: Array<{ url: string; for?: string }> = []
  const key = laptop.ctx.nodes.key!
  const real = key.proof.bind(key)
  vi.spyOn(key, 'proof').mockImplementation(request => {
    sent.push({ url: request.url, ...(request.for === undefined ? {} : { for: request.for }) })
    return real(request)
  })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await linkWithCode(laptop, other)
  await until(() => laptop.ctx.nodes.list().every(node => node.state === 'online'))
  // One for each, including the computer linked with a code.
  expect(sent).toEqual(expect.arrayContaining([
    { url: (await ticketEndpoint(home)).page.href, for: home.ctx.nodes.self().id },
    { url: (await ticketEndpoint(other)).page.href, for: other.ctx.nodes.self().id },
  ]))
  expect(sent.every(each => each.for !== undefined)).toBe(true)
})

it('remembers each computer\'s proofs apart, forgets them when they are out of time, and never takes one twice meanwhile', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  const third = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  const homeId = home.ctx.nodes.self().id
  const { page, agent } = await ticketEndpoint(home)
  const token = await laptop.ctx.secrets.get(`node/${homeId}`)
  const own = await nodeKey(laptop.ctx.secrets, false)
  const clock = Date.now
  let ahead = 0
  vi.spyOn(Date, 'now').mockImplementation(() => clock() + ahead)
  const ask = async (dpop: string): Promise<number> => (await pinnedPost(page, agent, { authorization: `Bearer ${token}`, dpop })).status
  const made = (iat: number, jti = randomBytes(12).toString('hex')): string => own?.sign('dpop+jwt', { htm: 'POST', htu: page.href, jti, iat, aud: homeId }) ?? ''
  try {
    // A proof dated as far ahead as is allowed stays good the longest: it is not taken again at any moment of that.
    const late = made(Math.floor(Date.now() / 1000) + 120, 'dated-ahead')
    expect(await ask(late)).toBe(200)
    for (const seconds of [0, 5, 120, 239, 240]) {
      ahead = seconds * 1000
      expect(await ask(late), `${seconds} s later`).toBe(403)
    }
    ahead = 0
    // The laptop fills what is remembered of it: it is refused from then on, and another computer is not.
    const now = Math.floor(Date.now() / 1000)
    const taken = await Promise.all(Array.from({ length: 520 }, async () => ask(made(now))))
    // All the room there is, less the ones already remembered: the one above and the link's own.
    const let_in = taken.filter(status => status === 200).length
    expect(let_in).toBeGreaterThanOrEqual(490)
    expect(let_in).toBeLessThan(500)
    expect(await ask(made(now))).toBe(403)
    await linkComputers(third.ctx.nodes, home.remote!, true)
    await until(() => third.ctx.nodes.list()[0]?.state === 'online')
    // Once those are out of time they are forgotten, and the laptop is let in again.
    ahead = 250_000
    expect(await ask(made(Math.floor(Date.now() / 1000)))).toBe(200)
  } finally { vi.restoreAllMocks() }
}, 30_000)

it('proves code links with the startup key even when the account proof is unavailable', async () => {
  const home = await computer({ serve: true })
  const laptop = await computer()
  expect(laptop.ctx.account.get()).toBeUndefined()
  expect(await nodeKey(laptop.ctx.secrets, false)).toMatchObject({ jwk: laptop.ctx.nodes.key?.jwk })
  const accountProof = vi.spyOn(laptop.ctx.account, 'proof').mockRejectedValue(new Error('Account proof unavailable.'))
  await linkWithCode(laptop, home)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  await home.remote?.disable()
  await until(() => laptop.ctx.nodes.list()[0]?.state !== 'online')
  await home.remote?.enable()
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  expect(accountProof).not.toHaveBeenCalled()
})

it('refuses a new same-account link without signed support for key proofs', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  // As a version from before this links: what it signs says nothing of proving its key.
  const sign = NodeKey.prototype.sign
  const older = vi.spyOn(NodeKey.prototype, 'sign').mockImplementation(function (this: NodeKey, typ: string, claims: Record<string, unknown>) {
    const { proves: _proves, ...rest } = claims
    return sign.call(this, typ, rest)
  })
  await expect(laptop.ctx.nodes.link(home.address, '')).rejects.toThrow('That computer could not accept the link exchange.')
  older.mockRestore()
  expect(home.remote?.linkRequests()).toEqual([])
  expect(letIn(home)).toEqual([])
})

it('does not serve a paused link by its token either, with a key kept or without', async () => {
  const home = await computer({ wallet: JULIA, serve: true })
  const laptop = await computer({ wallet: JULIA })
  await linkComputers(laptop.ctx.nodes, home.remote!, true)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  const token = await laptop.ctx.secrets.get(`node/${home.ctx.nodes.self().id}`)
  const file = join(home.dataDir, 'devices.json')
  // A link from before keys were kept: the account's computer, with no key written down.
  const unkeyed = (JSON.parse(readFileSync(file, 'utf8')) as Array<Record<string, unknown>>)
    .map(({ key: _key, proofRequired: _proofRequired, tlsRequired: _tls, encrypted: _encrypted, ...rest }) => rest)
  writeFileSync(file, JSON.stringify(unkeyed))
  expect(await opens(`ws://${home.address}/ws?token=${token}`)).toBe(true)
  expect(await opens(`ws://${home.address}/ws`, { authorization: `Bearer ${token}` })).toBe(true)
  // Not confirmed by the account for more than 7 days: known, and not served, whichever way it asks.
  aged(file, UNCHECKED_MS + 60_000)
  expect(await opens(`ws://${home.address}/ws?token=${token}`)).toBe(false)
  expect(await opens(`ws://${home.address}/ws`, { authorization: `Bearer ${token}` })).toBe(false)
  expect((await fetch(`http://${home.address}/ticket`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).status).toBe(403)
})

