import { approvePending, linkComputers } from './link-fixture'
import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { WebSocket, WebSocketServer } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LINK_ACTIONS, type BuilderLimit, type ChatMessage, type CoreEvent, type EncryptionPublicJwk, type NodeLoadSample } from '../src/shared/contract'
import { type Asking, AT_THE_WINDOW, BY_ITSELF } from '../src/shared/initiator'
import { type ApiHost, createApi, NOT_FROM_A_DEVICE, VIEW_ONLY } from '../src/main/api'
import * as nodeLoad from '../src/main/plugins/node-load'
import { Log } from '../src/main/core/log'
import { Housekeeping } from '../src/main/core/housekeeping'
import { WorkFolder } from '../src/main/core/work-folder'
import { ENCRYPTION_KEY_PROOF, KEY_CHANGED, NodeKey, TICKET_NONCE, TICKET_PROOF, encryptionKeyFingerprint, encryptionPublicJwk, nodeEncryptionKey, type PublicJwk } from '../src/main/core/node-key'
import { discoverTls, tlsAddress, WRONG_COMPUTER } from '../src/main/core/link-tls'
import { answerExchange, startExchange } from '../src/main/core/link-exchange'
import { grantId, LINK_ENDED, LINK_END_MS, LINK_END_PATH, LINK_GRANT, tokenHash } from '../src/main/core/link-ended'
import { NodeLink } from '../src/main/core/node-link'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { fileBox } from '../src/main/core/file-box'
import { nodeAddress, Nodes } from '../src/main/core/nodes'
import { INTRODUCTION_DECLINED, INTRODUCTION_WAITS } from '../src/main/core/link-requests'
import { lookup } from 'node:dns/promises'
import { cleanComputerName, namesInReach, sameComputer } from '../src/shared/computer-name'

// What the system calls this computer: a test can make it a name the app would not keep as it is.
const system = vi.hoisted(() => ({ name: 'Test Mac' }))
vi.mock('../src/main/core/computer', () => ({ computerName: () => system.name }))
vi.mock('node:dns/promises', { spy: true })
import { Orgs } from '../src/main/core/orgs'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Secrets } from '../src/main/core/secrets'
import { RemoteAccess } from '../src/main/remote'
import { freePort } from './free-port'
import type {} from '../src/main/core/terminals'

interface Computer {
  ctx: Context
  dataDir: string
  remote?: RemoteAccess
  port: number
}

const running: Computer[] = []

function echoRuntime(delayMs: number): BotRuntime {
  return {
    id: 'echo',
    status: async () => ({ id: 'echo', label: 'Echo', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['echo-1'], defaultModel: 'echo-1', actions: [] }),
    async *chat(request) {
      const last = request.messages.at(-1)?.content ?? ''
      for (const word of `you said ${last}`.split(' ')) {
        if (request.signal.aborted) return
        await new Promise(resolve => setTimeout(resolve, delayMs))
        yield { type: 'text', delta: `${word} ` }
      }
    },
  }
}

/** A computer with PerkOS Runtime's core, its agents answering through a slow echo, and remote access on its own port. */
async function computer(options: { delayMs?: number; serve?: boolean; dataDir?: string; port?: number; ownedChecks?: false } = {}): Promise<Computer> {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'perkos-node-'))
  const ctx = new Context()
  await ctx.plugin(Log, { dataDir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  await ctx.plugin(Nodes, { dataDir, link: { retryMinMs: 40, retryMaxMs: 150, silenceMs: 2000 }, ownedCheckMs: 200,
    ...(options.ownedChecks === false ? { ownedChecks: false as const } : {}) })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  ctx.effect(() => ctx.runtimes.add(echoRuntime(options.delayMs ?? 5)))
  const port = options.port ?? await freePort()
  const machine: Computer = { ctx, dataDir, port }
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

async function linkTo(laptop: Computer, home: Computer): Promise<string> {
  const node = await linkComputers(laptop.ctx.nodes, home.remote!)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  return node.id
}

afterEach(async () => {
  vi.restoreAllMocks()
  system.name = 'Test Mac'
  for (const machine of running.splice(0)) {
    await machine.remote?.dispose()
    await machine.ctx.fiber.dispose()
    rmSync(machine.dataDir, { recursive: true, force: true })
  }
})

function records(machine: Computer, file: 'nodes.json' | 'devices.json'): { key?: PublicJwk; encryptionKey?: EncryptionPublicJwk; encryptionKeyUnsigned?: true; encryptionKeySigned?: true; proofRequired?: true; permission?: unknown; tlsRequired?: true; tlsPort?: number; encrypted?: boolean }[] {
  return JSON.parse(readFileSync(join(machine.dataDir, file), 'utf8'))
}

function leaveKeysUnknown(machine: Computer, file: 'nodes.json' | 'devices.json') {
  const legacy = records(machine, file).map(({ key: _key, encryptionKey: _encryptionKey, proofRequired: _proofRequired, tlsRequired: _tls, tlsPort: _port, encrypted: _encrypted, ...rest }) => rest)
  writeFileSync(join(machine.dataDir, file), JSON.stringify(legacy))
}

/** Approve at each computer's own window every link another of its computers asked for. */
function approveIntroductions(...machines: Computer[]): void {
  for (const { remote } of machines) {
    for (const request of remote?.linkRequests() ?? []) if (request.introducedBy !== undefined) remote!.approveLink(request.id, '')
  }
}

/** Close a computer and open it again on the same folder and port, changing its files while it is closed. */
async function restart(machine: Computer, change?: () => void): Promise<Computer> {
  await machine.remote?.dispose()
  await machine.ctx.fiber.dispose()
  running.splice(running.indexOf(machine), 1)
  change?.()
  return computer({ dataDir: machine.dataDir, serve: machine.remote !== undefined, port: machine.port })
}

/**
 * Three computers: the laptop dials the other two, which do not know each other.
 * @param checks - false: no computer checks its own computers' links by itself, so only what the test does
 *   introduces the pair, in the order the test does it.
 */
async function threeComputers(checks = true): Promise<{ laptop: Computer; studio: Computer; mini: Computer; studioId: string; miniId: string }> {
  const ownedChecks = checks ? {} : { ownedChecks: false as const }
  const laptop = await computer(ownedChecks)
  const studio = await computer({ serve: true, ...ownedChecks })
  const mini = await computer({ serve: true, ...ownedChecks })
  laptop.ctx.nodes.rename('Laptop')
  studio.ctx.nodes.rename('Studio')
  mini.ctx.nodes.rename('Mini')
  const studioId = await linkTo(laptop, studio)
  const miniId = await linkTo(laptop, mini)
  await until(() => laptop.ctx.nodes.onlineIds().length === 2)
  return { laptop, studio, mini, studioId, miniId }
}

it('links both own computers from the existing two links once each approved, and asks again only after an unlink', async () => {
  const { laptop, studio, mini, studioId, miniId } = await threeComputers()
  const direct = () => [
    { from: studio, to: miniId },
    { from: mini, to: studioId },
  ].find(({ from, to }) => from.ctx.nodes.list().some(node => node.id === to && node.state === 'online'))
  laptop.ctx.nodes.checkOwnedLinks(true)
  // Nothing links before the person at each computer approved it there; each answer reaches the laptop at once.
  await until(() => studio.remote!.linkRequests().length + mini.remote!.linkRequests().length > 0)
  expect(direct()).toBeUndefined()
  await until(() => {
    approveIntroductions(studio, mini)
    return direct() !== undefined
  }, 8000)
  await until(() => laptop.ctx.nodes.self().missingOwnedLinks === undefined)
  const { from, to } = direct()!

  // The approval ends with the link: repairing it asks again.
  await laptop.ctx.fiber.dispose()
  expect(from.ctx.nodes.reachable().has(to)).toBe(true)
  await from.ctx.nodes.unlink(to)
  expect(direct()).toBeUndefined()
  const restarted = await computer({ dataDir: laptop.dataDir })
  await until(() => restarted.ctx.nodes.onlineIds().length === 2)
  restarted.ctx.nodes.checkOwnedLinks(true)
  await until(() => studio.remote!.linkRequests().length + mini.remote!.linkRequests().length > 0)
  await until(() => {
    approveIntroductions(studio, mini)
    return direct() !== undefined
  }, 8000)
  await until(() => restarted.ctx.nodes.self().missingOwnedLinks === undefined)
}, 30_000)

it('takes the own computers linked before this update as approved, so repairing their link asks nothing', async () => {
  const { laptop, studio: studioBefore, mini: miniBefore, studioId } = await threeComputers()
  // Mini linked Studio itself, before introductions were asked about: neither has an answer kept.
  await linkComputers(miniBefore.ctx.nodes, studioBefore.remote!)
  await until(() => miniBefore.ctx.nodes.list().some(node => node.id === studioId && node.state === 'online'))
  const update = (machine: Computer) => restart(machine, () => rmSync(join(machine.dataDir, 'introductions.json'), { force: true }))
  const studioUpdated = await update(studioBefore)
  const miniUpdated = await update(miniBefore)
  // Their direct links are lost while both are closed, as dropped files would lose them, not by an unlink.
  const who = (machine: Computer) => ({ id: machine.ctx.nodes.self().id, x: machine.ctx.nodes.key!.jwk.x })
  const forget = (machine: Computer, other: { id: string; x: string }) => () => {
    const otherId = other.id
    writeFileSync(join(machine.dataDir, 'devices.json'), JSON.stringify(records(machine, 'devices.json').filter(row => row.key?.x !== other.x)))
    if (existsSync(join(machine.dataDir, 'nodes.json'))) {
      writeFileSync(join(machine.dataDir, 'nodes.json'), JSON.stringify(records(machine, 'nodes.json').filter(row => (row as { id?: string }).id !== otherId)))
    }
  }
  const [studioWho, miniWho] = [who(studioUpdated), who(miniUpdated)]
  const studio = await restart(studioUpdated, forget(studioUpdated, miniWho))
  const mini = await restart(miniUpdated, forget(miniUpdated, studioWho))
  const miniId = mini.ctx.nodes.self().id
  const direct = () => mini.ctx.nodes.list().some(node => node.id === studioId && node.state === 'online')
    || studio.ctx.nodes.list().some(node => node.id === miniId && node.state === 'online')
  expect(direct()).toBe(false)
  // The laptop opens again too, and repairs the pair with the answers kept from the links that were there.
  const restarted = await restart(laptop)
  await until(() => {
    restarted.ctx.nodes.checkOwnedLinks(true)
    return direct()
  }, 15_000)
  expect(studio.remote!.linkRequests()).toEqual([])
  expect(mini.remote!.linkRequests()).toEqual([])
}, 40_000)

it('puts a linked computer\'s request to link a third one in the approval queue, names the asking computer, and links the pair once approved', async () => {
  const { laptop, studio, mini, studioId, miniId } = await threeComputers(false)
  const laptopId = laptop.ctx.nodes.self().id
  const askedBy = { id: laptopId, name: 'Laptop' }
  const studioJournal = vi.spyOn(studio.ctx.log, 'write')
  const miniJournal = vi.spyOn(mini.ctx.log, 'write')

  // Mini would dial Studio: its window answers first, and Studio lets nothing in meanwhile.
  await expect(laptop.ctx.nodes.linkOwned(miniId, studioId)).rejects.toThrow(INTRODUCTION_WAITS)
  const [atMini] = mini.remote!.linkRequests()
  expect(mini.remote!.linkRequests()).toHaveLength(1)
  expect(atMini).toMatchObject({ nodeId: studioId, name: 'Studio', fingerprint: studio.ctx.nodes.self().fingerprint, introducedBy: askedBy,
    permissionSource: 'introduction', address: expect.stringContaining('127.0.0.1') })
  expect(miniJournal).toHaveBeenCalledWith('info', 'link.requested', { data: { id: atMini!.id, fingerprint: studio.ctx.nodes.self().fingerprint, askedBy } })
  expect(studio.remote!.linkRequests()).toEqual([])
  expect(studio.remote!.status().devices.some(device => device.fingerprint === mini.ctx.nodes.self().fingerprint)).toBe(false)
  expect(mini.remote!.approveLink(atMini!.id, '')).toBe(true)
  expect(miniJournal).toHaveBeenCalledWith('info', 'link.approved', { data: { id: atMini!.id, fingerprint: studio.ctx.nodes.self().fingerprint, approvedBy: 'This computer’s person', askedBy } })

  // Studio would let Mini in: the same at Studio's window.
  await expect(laptop.ctx.nodes.linkOwned(miniId, studioId)).rejects.toThrow(INTRODUCTION_WAITS)
  const [atStudio] = studio.remote!.linkRequests()
  expect(studio.remote!.linkRequests()).toHaveLength(1)
  expect(atStudio).toMatchObject({ nodeId: miniId, name: 'Mini', fingerprint: mini.ctx.nodes.self().fingerprint, introducedBy: askedBy, permissionSource: 'introduction' })
  expect(studioJournal).toHaveBeenCalledWith('info', 'link.requested', { data: { id: atStudio!.id, fingerprint: mini.ctx.nodes.self().fingerprint, askedBy } })
  expect(studio.remote!.status().devices.some(device => device.fingerprint === mini.ctx.nodes.self().fingerprint)).toBe(false)
  expect(studio.remote!.approveLink(atStudio!.id, '')).toBe(true)

  // Approved at both: the pair links, encrypted from the first connection.
  await laptop.ctx.nodes.linkOwned(miniId, studioId)
  await until(() => mini.ctx.nodes.list().some(node => node.id === studioId && node.state === 'online'), 8000)
  expect(records(mini, 'nodes.json').find(row => (row as { id?: string }).id === studioId)).toMatchObject({ tlsRequired: true, tlsPort: expect.any(Number) })
  expect(records(studio, 'devices.json').find(row => row.key?.x === mini.ctx.nodes.key!.jwk.x)).toMatchObject({ tlsRequired: true })
  expect(miniJournal).toHaveBeenCalledWith('info', 'link.approved', { data: { id: studioId, fingerprint: studio.ctx.nodes.self().fingerprint, approvedBy: 'This computer’s person', askedBy } })
  expect(studio.remote!.linkRequests()).toEqual([])
  expect(mini.remote!.linkRequests()).toEqual([])
}, 20_000)

it('lets nobody in and takes nobody back for a pair the person declined, however often the computers check', async () => {
  const { laptop, studio, mini, studioId, miniId } = await threeComputers(false)
  const letIn = [studio, mini].map(machine => vi.spyOn(machine.remote as unknown as { letIn: (...args: unknown[]) => unknown }, 'letIn'))
  const revoked = [studio, mini].map(machine => vi.spyOn(machine.remote!, 'revoke'))
  await expect(laptop.ctx.nodes.linkOwned(miniId, studioId)).rejects.toThrow(INTRODUCTION_WAITS)
  expect(mini.remote!.denyLink(mini.remote!.linkRequests()[0]!.id)).toBe(true)
  await expect(laptop.ctx.nodes.linkOwned(miniId, studioId)).rejects.toThrow(INTRODUCTION_DECLINED)
  const asked = vi.spyOn(mini.ctx.log, 'write')
  for (let check = 0; check < 6; check += 1) {
    laptop.ctx.nodes.checkOwnedLinks(true, true)
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  for (const spy of [...letIn, ...revoked]) expect(spy).not.toHaveBeenCalled()
  expect(asked.mock.calls.filter(([, event]) => event === 'link.requested')).toEqual([])
  expect(mini.ctx.nodes.list().some(node => node.id === studioId)).toBe(false)
  expect(studio.remote!.status().devices.some(device => device.fingerprint === mini.ctx.nodes.self().fingerprint)).toBe(false)
}, 20_000)

it('links an older joiner, which asks no one before it dials, only once the host\'s person approved', async () => {
  const { laptop, studio, mini, studioId, miniId } = await threeComputers(false)
  // Mini answers as an older version does: no word on introductions in its report, and it dials as it is told.
  const own = mini.ctx.nodes.ownedRequest.bind(mini.ctx.nodes)
  const older = vi.spyOn(mini.ctx.nodes, 'ownedRequest').mockImplementation(async (method, args, accountRequired, from) => {
    if (method === 'nodes.ownedPeers' && args[0] !== true) {
      const { introductions: _introductions, ...report } = await own(method, args, accountRequired, from) as Record<string, unknown>
      return report
    }
    if (method === 'nodes.acceptOwned') {
      const options = args[5] as { probe?: true } | undefined
      if (options?.probe === true) throw new Error('That computer did not finish the link. Try again.')
      return mini.ctx.nodes.acceptOwnedLink(args[0], args[1], args[2], args[3], args[4], options as never, accountRequired)
    }
    return own(method, args, accountRequired, from)
  })
  await expect(laptop.ctx.nodes.linkOwned(miniId, studioId)).rejects.toThrow(INTRODUCTION_WAITS)
  expect(older.mock.calls.some(([method, args]) => method === 'nodes.acceptOwned' && (args[5] as { probe?: true } | undefined)?.probe === true)).toBe(false)
  expect(studio.remote!.linkRequests()).toMatchObject([{ nodeId: miniId, introducedBy: { id: laptop.ctx.nodes.self().id } }])
  expect(studio.remote!.status().devices.some(device => device.fingerprint === mini.ctx.nodes.self().fingerprint)).toBe(false)
  expect(studio.remote!.approveLink(studio.remote!.linkRequests()[0]!.id, '')).toBe(true)
  await laptop.ctx.nodes.linkOwned(miniId, studioId)
  await until(() => mini.ctx.nodes.list().some(node => node.id === studioId && node.state === 'online'), 8000)
  expect(mini.remote!.linkRequests()).toEqual([])
}, 20_000)

it('refuses to have an older host let a computer in: it would not ask its person', async () => {
  const { laptop, studio, studioId, miniId } = await threeComputers(false)
  const own = studio.ctx.nodes.ownedRequest.bind(studio.ctx.nodes)
  vi.spyOn(studio.ctx.nodes, 'ownedRequest').mockImplementation(async (method, args, accountRequired, from) => {
    const answer = await own(method, args, accountRequired, from)
    if (method !== 'nodes.ownedPeers' || args[0] === true) return answer
    const { introductions: _introductions, ...report } = answer as Record<string, unknown>
    return report
  })
  const letIn = vi.spyOn(studio.remote as unknown as { letIn: (...args: unknown[]) => unknown }, 'letIn')
  await expect(laptop.ctx.nodes.linkOwned(miniId, studioId)).rejects.toThrow('Update Studio, then link again.')
  expect(letIn).not.toHaveBeenCalled()
}, 20_000)

it('notices an unanswered introduction once, and keeps invitations open while introductions wait', async () => {
  const home = await computer({ serve: true })
  const laptop = await computer()
  const remote = home.remote!
  const fresh: boolean[] = []
  home.ctx.on('link/requests', (_count, isFresh) => fresh.push(isFresh))
  const permission = { agents: 'all' as const, projects: 'all' as const, may: [...LINK_ACTIONS], completed: 0, givenAt: Date.now(), givenBy: 'Test' }
  const keys = Array.from({ length: 4 }, () => new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey).jwk)
  const ask = (index: number) => expect(() => remote.introduction({ id: 'studio-node', name: 'Studio' },
    { id: `node-${index}`, name: `Mini ${index}`, key: keys[index]! }, permission)).toThrow(INTRODUCTION_WAITS)
  // More than the invitations' three requests.
  for (const index of [0, 1, 2, 3]) ask(index)
  ask(0)
  const clock = Date.now
  const later = vi.spyOn(Date, 'now').mockImplementation(() => clock() + 11 * 60_000)
  ask(0)
  expect(remote.linkRequests()).toHaveLength(4)
  later.mockRestore()
  expect(fresh.filter(Boolean)).toHaveLength(4)
  // A code still links a computer while they wait.
  await approvePending(laptop.ctx.nodes, remote, await laptop.ctx.nodes.link(remote.invite('http://127.0.0.1:' + home.port).text, ''))
  expect(remote.linkRequests()).toHaveLength(4)
})

it('never dials an address outside this network or the private network the links use', async () => {
  const mini = await computer({ serve: true })
  const studio = await computer()
  const asking = { id: 'laptop-node', name: 'Laptop' }
  const permission = { agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0, givenAt: Date.now(), givenBy: 'Test' }
  const host = { id: studio.ctx.nodes.self().id, name: 'Studio' }
  // A name counts only when every address it has is on this network: one public address is enough to refuse it.
  vi.mocked(lookup).mockResolvedValueOnce([{ address: '192.168.1.5', family: 4 }, { address: '8.8.8.8', family: 4 }] as never)
  for (const addresses of [['https://8.8.8.8:4443'], ['https://[2001:db8::1]:4443', 'https://100.128.0.1:4443'], 'https://203.0.113.7:4443', ['https://studio.example:4443']]) {
    await expect(mini.ctx.nodes.ownedRequest('nodes.acceptOwned', [addresses, host, studio.ctx.nodes.key!.jwk, 'a-token-long-enough-to-keep', permission,
      { automatic: true, tlsPort: 4443 }], false, asking)).rejects.toThrow('Nothing was dialed.')
  }
  expect(lookup).toHaveBeenCalledWith('studio.example', { all: true })
  expect(mini.remote!.linkRequests()).toEqual([])
  expect(mini.ctx.nodes.list()).toEqual([])
})

it('reports a missing direct link between two own computers that cannot accept each other', async () => {
  const home = await computer({ serve: true })
  const studio = await computer()
  const mini = await computer()
  const guest = await computer({ serve: true })
  studio.ctx.nodes.rename('Studio')
  mini.ctx.nodes.rename('Mini')
  await linkTo(studio, home)
  await linkTo(mini, home)
  const address = 'http://127.0.0.1:' + home.port
  const invite = home.remote!.invite(address, { agents: [], projects: [], may: ['see state'] })
  await approvePending(guest.ctx.nodes, home.remote!, await guest.ctx.nodes.link(address, invite.code))
  await until(() => home.ctx.nodes.self().missingOwnedLinks?.[0]?.unconfirmed === undefined
    && home.ctx.nodes.self().missingOwnedLinks?.length === 1)
  expect(home.ctx.nodes.self().missingOwnedLinks?.map(pair => pair.computers.map(node => node.name).sort())).toEqual([['Mini', 'Studio']])
  expect(guest.remote!.status().devices).toEqual([])
})

it('keeps separate signing and encryption keys across restarts and journals only the signing fingerprint', async () => {
  const first = await computer()
  const key = first.ctx.nodes.key!
  const encryption = (await nodeEncryptionKey(first.ctx.secrets, false))!
  expect(encryption.privateKey.asymmetricKeyType).toBe('x25519')
  expect(encryption.jwk).toEqual({ kty: 'OKP', crv: 'X25519', x: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) })
  expect(encryption.jwk.x).not.toBe(key.jwk.x)
  expect(first.ctx.nodes.encryptionKey).toEqual(encryption.jwk)
  expect(first.ctx.nodes.self().id).toBe(key.thumbprint)
  const fingerprint = first.ctx.nodes.self().fingerprint
  expect(fingerprint).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/)
  const secretsFile = join(first.dataDir, 'secrets.json')
  const stored = readFileSync(secretsFile, 'utf8')
  expect(Object.keys(JSON.parse(stored))).toEqual(['account/node-key', 'account/node-encryption-key'])
  await first.ctx.fiber.dispose()

  const second = await computer({ dataDir: first.dataDir })
  expect(second.ctx.nodes.key?.jwk).toEqual(key.jwk)
  expect(second.ctx.nodes.encryptionKey).toEqual(encryption.jwk)
  expect(second.ctx.nodes.self().id).toBe(key.thumbprint)
  expect(second.ctx.nodes.self().fingerprint).toBe(fingerprint)
  expect(readFileSync(secretsFile, 'utf8')).toBe(stored)
  const { entries } = await second.ctx.log.query({ eventPrefix: 'node.key_created' })
  expect(entries.map(entry => entry.data)).toEqual([{ fingerprint }])

  second.ctx.secrets.delete('account/node-encryption-key')
  await second.ctx.fiber.dispose()
  const upgraded = await computer({ dataDir: first.dataDir })
  expect(upgraded.ctx.nodes.key?.jwk).toEqual(key.jwk)
  expect(upgraded.ctx.nodes.encryptionKey?.crv).toBe('X25519')
  expect(upgraded.ctx.nodes.encryptionKey?.x).not.toBe(encryption.jwk.x)
})

it('exchanges an invitation without sending its code, waits without access, then saves the approved grant', async () => {
  const home = await computer({ serve: true })
  const laptop = await computer()
  const remote = home.remote!
  const url = 'http://127.0.0.1:' + home.port
  await remote.setReach('local')
  expect((await fetch(`http://[::1]:${home.port}/auth`)).status).toBe(401)
  const draft = { agents: [], projects: [], may: ['see state'], until: Date.now() + 60_000, taskLimit: 2 }
  const invite = remote.invite(url, draft)
  const journal = vi.spyOn(home.ctx.log, 'write')
  const send = vi.spyOn(globalThis, 'fetch')
  laptop.ctx.nodes.version = { version: 'test-version' }

  const pending = await laptop.ctx.nodes.link(invite.text, '')
  expect(pending.check).toMatch(/^\d{6}$/)
  expect(send.mock.calls.map(([address]) => address)).toEqual([url + '/pair/computer'])
  for (const [, options] of send.mock.calls) expect(JSON.parse(String(options?.body))).not.toHaveProperty('code')
  expect(remote.linkRequests()).toMatchObject([{ id: pending.id, expiresAt: expect.any(Number), network: 'Same network',
    address: expect.stringContaining('127.0.0.1'), requestedAt: expect.any(Number), version: 'test-version', system: process.platform,
    name: laptop.ctx.nodes.self().name, fingerprint: laptop.ctx.nodes.self().fingerprint, permissionSource: 'invitation', invitationId: invite.id }])
  expect(journal.mock.calls.find(([, event]) => event === 'link.requested')?.[2]).toEqual({
    data: { id: pending.id, fingerprint: laptop.ctx.nodes.self().fingerprint },
  })
  expect(pending).toMatchObject({ name: home.ctx.nodes.self().name, fingerprint: home.ctx.nodes.self().fingerprint })
  expect(remote.linkRequests()[0]).not.toHaveProperty('check')
  expect(remote.status().devices).toEqual([])
  expect(laptop.ctx.nodes.list()).toEqual([])
  expect(await laptop.ctx.secrets.get('node/' + home.ctx.nodes.self().id)).toBeUndefined()
  expect(await laptop.ctx.nodes.finishLink(pending.id)).toBeUndefined()
  await expect(laptop.ctx.nodes.call(home.ctx.nodes.self().id, 'bots.list', [], AT_THE_WINDOW)).rejects.toThrow()
  expect((await fetch(url + '/ticket', { method: 'POST', headers: { authorization: 'Bearer ' + pending.id } })).status).toBe(401)
  await expect(laptop.ctx.nodes.link(url, invite.code)).rejects.toThrow('There is no open computer invitation.')

  const linked = await approvePending(laptop.ctx.nodes, remote, pending)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  expect(linked.id).toBe(home.ctx.nodes.self().id)
  expect(send.mock.calls.map(([address]) => address)).toEqual([
    url + '/pair/computer', url + '/ticket', url + '/pair/computer',
  ])
  expect(laptop.ctx.nodes.list()[0]?.encrypted).toBe(true)
  expect(remote.status().devices[0]?.encrypted).toBe(true)
  expect(records(laptop, 'nodes.json')[0]).toMatchObject({ key: home.ctx.nodes.key!.jwk, permission: invite.permission })
  expect(records(home, 'devices.json')[0]).toMatchObject({ key: laptop.ctx.nodes.key!.jwk, permission: invite.permission })
  expect(remote.status().devices).toMatchObject([{ invitationId: invite.id, fingerprint: laptop.ctx.nodes.self().fingerprint }])
  await expect(laptop.ctx.nodes.call(linked.id, 'bots.create', [], AT_THE_WINDOW)).rejects.toThrow(/not allowed/)
})

it('keeps computer, phone and MCP codes separate through opening and redemption', async () => {
  const home = await computer({ serve: true })
  const laptop = await computer()
  const remote = home.remote!
  const url = 'http://127.0.0.1:' + home.port
  const phone = remote.pair().pairing!
  const invitation = remote.invite(url)
  const agent = remote.pairAgent('coordinate')
  expect(new Set([phone.code, agent.code, invitation.code]).size).toBe(3)
  expect(remote.status().pairing).toEqual(phone)
  expect(remote.currentInvitation()).toEqual(invitation)
  expect(remote.cancelInvitation('another-invitation')).toBe(false)
  const pair = (code: string, mcp = false) => fetch(url + '/pair', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name: mcp ? 'MCP client' : 'Phone', ...(mcp ? { mcp: true, scope: 'coordinate' } : {}) }),
  })
  expect((await pair(agent.code)).status).toBe(403)
  expect((await pair(phone.code)).status).toBe(200)
  expect((await pair(agent.code, true)).status).toBe(200)
  expect(remote.connectedAgents()).toMatchObject([{ name: 'MCP client', permission: 'coordinate' }])
  expect(remote.currentInvitation()).toEqual(invitation)
  const pending = await laptop.ctx.nodes.link(url, invitation.code)
  expect(remote.currentInvitation()).toBeUndefined()
  expect(remote.linkRequests()).toMatchObject([{ id: pending.id, invitationId: invitation.id }])

  const next = remote.invite(url)
  expect(remote.cancelInvitation(next.id)).toBe(true)
  expect(remote.currentInvitation()).toBeUndefined()
  await expect(laptop.ctx.nodes.link(url, next.code)).rejects.toThrow('There is no open computer invitation.')
  expect(remote.linkRequests()).toHaveLength(1)
})

it('accepts decisions only at the inviting window and tells computers linked in either direction', async () => {
  const home = await computer({ serve: true })
  const incoming = await computer()
  const outgoing = await computer({ serve: true })
  const joiner = await computer()
  const remote = home.remote!
  const homeId = await linkTo(incoming, home)
  await linkTo(home, outgoing)
  const url = 'http://127.0.0.1:' + home.port
  const notices = [incoming, outgoing, joiner].map(machine => {
    const heard = vi.fn()
    machine.ctx.on('link/joined', heard)
    return heard
  })
  const journal = vi.spyOn(home.ctx.log, 'write')
  const ownWindow = createApi(home.ctx, {
    local: true, remote, pickFolder: async () => undefined, openExternal: async () => {},
  }).handlers
  const securePort = await discoverTls(url, home.ctx.nodes.key!.jwk)
  const pending = await joiner.ctx.nodes.link(remote.invite(tlsAddress(url, securePort!)).text, '')
  await outgoing.remote!.disable()
  await until(() => home.ctx.nodes.list()[0]?.state !== 'online')
  for (const scope of ['act', 'coordinate'] as const) {
    const { token, deviceId } = await (await fetch(url + '/pair', { method: 'POST',
      body: JSON.stringify({ code: remote.pair().pairing?.code, name: 'Paired device' }) })).json() as { token: string; deviceId: string }
    remote.setScope(deviceId, scope)
    const socket = new WebSocket(url.replace('http:', 'ws:') + '/ws', { headers: { authorization: 'Bearer ' + token } })
    try {
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
      for (const [method, args] of [['remote.approveLink', [pending.id, pending.check]], ['remote.denyLink', [pending.id]]] as const) {
        const answer = new Promise<{ error?: string }>(resolve => {
          const receive = (raw: unknown): void => {
            const message = JSON.parse(String(raw))
            if (message.id === 1) { socket.off('message', receive); resolve(message) }
          }
          socket.on('message', receive)
        })
        socket.send(JSON.stringify({ id: 1, method, args }))
        expect((await answer).error).toBeTruthy()
      }
    } finally {
      socket.close()
    }
  }
  await expect(incoming.ctx.nodes.call(homeId, 'remote.approveLink', [pending.id, pending.check], AT_THE_WINDOW)).rejects.toThrow()
  await expect(incoming.ctx.nodes.call(homeId, 'remote.denyLink', [pending.id], AT_THE_WINDOW)).rejects.toThrow()
  expect(remote.linkRequests()).toHaveLength(1)
  expect(await joiner.ctx.nodes.finishLink(pending.id)).toBeUndefined()
  expect(ownWindow['remote.approveLink']!(pending.id, pending.check)).toBe(true)
  expect(await joiner.ctx.nodes.finishLink(pending.id)).toMatchObject({ id: homeId })
  await until(() => notices[0]!.mock.calls.length > 0)
  expect(notices[1]).not.toHaveBeenCalled()
  await outgoing.remote!.enable()
  await until(() => notices[1]!.mock.calls.length > 0)
  await until(() => joiner.ctx.nodes.list()[0]?.state === 'online')
  for (const heard of notices.slice(0, 2)) expect(heard).toHaveBeenCalledExactlyOnceWith({
    type: 'link/joined', id: pending.id, name: joiner.ctx.nodes.self().name,
  })
  expect(notices[2]).not.toHaveBeenCalled()
  expect(journal).toHaveBeenCalledWith('info', 'link.approved', { data: {
    id: pending.id, fingerprint: joiner.ctx.nodes.self().fingerprint, approvedBy: 'This computer’s person',
  } })
})

it('cancels a request on the inviter and cannot approve it afterward', async () => {
  const home = await computer({ serve: true })
  const joiner = await computer()
  const remote = home.remote!
  const waiting = await joiner.ctx.nodes.link(remote.invite('http://127.0.0.1:' + home.port).text, '')
  expect(await joiner.ctx.nodes.cancelLink(waiting.id)).toBe(true)
  expect(remote.linkRequests()).toEqual([])
  expect(remote.approveLink(waiting.id, waiting.check)).toBe(false)
  expect(remote.status().devices).toEqual([])
})

it('reports a wrong check as denied and never links an expired request', async () => {
  const home = await computer({ serve: true })
  const joiner = await computer()
  const remote = home.remote!
  const url = 'http://127.0.0.1:' + home.port
  const wrong = await joiner.ctx.nodes.link(remote.invite(url).text, '')
  const api = createApi(home.ctx, { local: true, remote, pickFolder: async () => undefined, openExternal: async () => {} })
  expect(() => api.handlers['remote.approveLink']!(wrong.id, wrong.check === '000000' ? '000001' : '000000'))
    .toThrow('The check number did not match. The request was denied.')
  await expect(joiner.ctx.nodes.finishLink(wrong.id)).rejects.toThrow('That link request was denied.')

  const expired = await joiner.ctx.nodes.link(remote.invite(url).text, '')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(expired.expiresAt + 1000)
  try {
    expect(remote.approveLink(expired.id, expired.check)).toBe(false)
    await expect(joiner.ctx.nodes.finishLink(expired.id)).rejects.toThrow('That link request expired.')
    expect(remote.status().devices).toEqual([])
  } finally {
    clock.mockRestore()
  }
})

it('refuses a fingerprint mismatch before revealing the code', async () => {
  const home = await computer({ serve: true })
  const laptop = await computer()
  const invite = home.remote!.invite('http://127.0.0.1:' + home.port)
  const text = new URL(invite.text)
  text.searchParams.set('fingerprint', laptop.ctx.nodes.self().fingerprint!)
  const send = vi.spyOn(globalThis, 'fetch')
  await expect(laptop.ctx.nodes.link(text.toString(), '')).rejects.toThrow(KEY_CHANGED)
  expect(send).toHaveBeenCalledTimes(1)
  expect(home.remote!.linkRequests()).toEqual([])
  await approvePending(laptop.ctx.nodes, home.remote!, await laptop.ctx.nodes.link(invite.text, ''))
})

it('keeps the five-try limit across replacement invitations and expires waiting requests', async () => {
  const home = await computer({ serve: true })
  const laptop = await computer()
  const remote = home.remote!
  const url = 'http://127.0.0.1:' + home.port
  const clock = Date.now
  let ahead = 0
  vi.spyOn(Date, 'now').mockImplementation(() => clock() + ahead)
  for (let i = 0; i < 5; i++) {
    const invite = remote.invite(url)
    await expect(laptop.ctx.nodes.link(url, invite.code === '000000' ? '999999' : '000000')).rejects.toThrow('That code does not match.')
    if (i === 4) await expect(laptop.ctx.nodes.link(url, invite.code)).rejects.toThrow('There is no open computer invitation.')
  }
  expect(() => remote.invite(url)).toThrow('Too many wrong codes.')
  ahead = 600_001
  const pending = []
  for (let i = 0; i < 3; i++) pending.push(await laptop.ctx.nodes.link(remote.invite(url).text, ''))
  await expect(laptop.ctx.nodes.link(remote.invite(url).text, '')).rejects.toThrow('That computer has too many link requests.')
  expect(remote.linkRequests()).toHaveLength(3)
  ahead += 600_001
  expect(remote.linkRequests()).toEqual([])
  expect(remote.approveLink(pending[0]!.id, pending[0]!.check)).toBe(false)
  expect(remote.status().devices).toEqual([])
})

it('denies approval when the joiner reads the check from a substituted key exchange', async () => {
  const home = await computer({ serve: true })
  const laptop = await computer()
  const remote = home.remote!
  const invite = remote.invite('http://127.0.0.1:' + home.port)
  const substitute = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  const send = async (path: string, body: unknown) => {
    const response = await fetch('http://127.0.0.1:' + home.port + path, { method: 'POST', body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() as Record<string, unknown> }
  }
  const exchanged = startExchange(substitute)
  const answer = await send('/pair/computer', exchanged.hello)
  const sharing = exchanged.finish(answer.body, { code: invite.code, nodeId: laptop.ctx.nodes.self().id })
  const request = await send('/pair/computer/finish', sharing.reveal)
  expect(request.status).toBe(202)
  expect(remote.linkRequests()[0]?.id).toBe(sharing.reveal.id)

  // The joiner saw a different responder key and ephemeral share. Its number comes from that separate channel.
  const joiner = startExchange(laptop.ctx.nodes.key!)
  let check: string
  do {
    const substituted = answerExchange(substitute, sharing.reveal.id, joiner.hello)
    check = joiner.finish(substituted.answer, { code: invite.code }).channel.check
  } while (check === sharing.channel.check)
  expect(remote.approveLink(sharing.reveal.id, check)).toBe(false)
  expect(remote.linkRequests()).toEqual([])
  expect(remote.status().devices).toEqual([])
  expect(await send('/pair/computer/status', { id: sharing.reveal.id, poll: sharing.channel.poll })).toMatchObject({ status: 403 })
})

it('pins each public key at pairing and learns each missing key on a legacy link after reconnecting', async () => {
  const home = await computer({ serve: true })
  const laptop = await computer()
  const journal = vi.spyOn(home.ctx.log, 'write')
  const learned = () => journal.mock.calls.filter(([, event]) => event === 'node.key_learned')
  await linkTo(laptop, home)
  const exchangedEncryptionKeys = () => {
    const outgoing = records(laptop, 'nodes.json')[0]?.encryptionKey
    const incoming = records(home, 'devices.json')[0]?.encryptionKey
    return outgoing !== undefined && incoming !== undefined
  }
  await until(exchangedEncryptionKeys)
  expect(learned()).toEqual([])

  expect(records(laptop, 'nodes.json')).toEqual([expect.objectContaining({
    key: home.ctx.nodes.key!.jwk, encryptionKey: home.ctx.nodes.encryptionKey,
  })])
  expect(records(home, 'devices.json')).toEqual([expect.objectContaining({
    key: laptop.ctx.nodes.key!.jwk, encryptionKey: laptop.ctx.nodes.encryptionKey,
  })])
  expect(home.ctx.nodes.encryptionKey).not.toEqual(laptop.ctx.nodes.encryptionKey)
  expect(laptop.ctx.nodes.list()[0]?.fingerprint).toBe(home.ctx.nodes.self().fingerprint)
  expect(home.remote?.status().devices[0]?.fingerprint).toBe(laptop.ctx.nodes.self().fingerprint)

  await home.remote?.disable()
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'offline')
  leaveKeysUnknown(laptop, 'nodes.json')
  leaveKeysUnknown(home, 'devices.json')
  expect(laptop.ctx.nodes.list()[0]?.fingerprint).toBeUndefined()
  await home.remote?.enable()
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  await until(exchangedEncryptionKeys)

  expect(records(laptop, 'nodes.json')[0]?.key).toEqual(home.ctx.nodes.key!.jwk)
  expect(records(home, 'devices.json')[0]?.key).toEqual(laptop.ctx.nodes.key!.jwk)
  expect(laptop.ctx.nodes.list()[0]?.encrypted).toBe(true)
  expect(home.remote?.status().devices[0]?.encrypted).toBe(true)
  const expected = ['info', 'node.key_learned', { data: { fingerprint: laptop.ctx.nodes.self().fingerprint } }]
  expect(learned()).toEqual([expected])

  await home.remote?.disable()
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'offline')
  await home.remote?.enable()
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')

  expect(learned()).toEqual([expected])
  for (const [local, peer] of [[laptop, home], [home, laptop]] as const) {
    const { entries } = await local.ctx.log.query({ eventPrefix: 'node.key_learned' })
    expect(entries.map(entry => entry.data)).toEqual([{ fingerprint: peer.ctx.nodes.self().fingerprint }])
  }
})

it.each(['home', 'laptop'] as const)('links over TLS when the %s omits its encryption key', async older => {
  const home = await computer({ serve: true })
  const laptop = await computer()
  const machine = older === 'home' ? home : laptop
  machine.ctx.nodes.encryptionKey = undefined
  const id = await linkTo(laptop, home)
  await expect(laptop.ctx.nodes.call(id, 'bots.list', [], AT_THE_WINDOW)).resolves.toEqual(home.ctx.bots.list())
  expect(laptop.ctx.nodes.list()[0]?.encrypted).toBe(true)
  const peer = older === 'home' ? laptop : home
  expect(records(peer, older === 'home' ? 'nodes.json' : 'devices.json')[0]?.encryptionKey).toBeUndefined()
})

describe('a linked computer\'s encryption key', () => {
  const newEncryptionKey = (): EncryptionPublicJwk => encryptionPublicJwk(generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }))!
  const journaled = (machine: Computer, name: string) => (machine.ctx.log.write as unknown as { mock: { calls: unknown[][] } }).mock.calls
    .filter(([, event]) => event === name)
  const changes = (machine: Computer) => journaled(machine, 'node.encryption_key_changed')
  const refusals = (machine: Computer) => journaled(machine, 'node.encryption_key_refused')
  /** The id each computer saved the other under. */
  const idOf = (machine: Computer, laptop: Computer, id: string) => machine === laptop ? id : laptop.ctx.nodes.self().id
  const savedBy = (machine: Computer, older: 'home' | 'laptop') => records(machine, older === 'home' ? 'nodes.json' : 'devices.json')[0]
  /** Link the laptop to home and wait until each computer saved the other's encryption key. */
  async function linked() {
    const home = await computer({ serve: true })
    const laptop = await computer()
    vi.spyOn(home.ctx.log, 'write')
    vi.spyOn(laptop.ctx.log, 'write')
    const id = await linkTo(laptop, home)
    await until(() => records(laptop, 'nodes.json')[0]?.encryptionKey !== undefined && records(home, 'devices.json')[0]?.encryptionKey !== undefined)
    return { home, laptop, id }
  }
  async function reconnect(home: Computer, laptop: Computer, id: string): Promise<void> {
    await home.remote?.disable()
    await until(() => laptop.ctx.nodes.list()[0]?.state === 'offline')
    await home.remote?.enable()
    await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
    // The handshake comes before any reply on the link.
    await laptop.ctx.nodes.call(id, 'bots.list', [], AT_THE_WINDOW)
  }

  it('journals a replaced key once with both fingerprints, and nothing for the first key', async () => {
    const { home, laptop, id } = await linked()
    expect(changes(home)).toEqual([])
    expect(changes(laptop)).toEqual([])
    expect(records(laptop, 'nodes.json')[0]).toMatchObject({ encryptionKeySigned: true })
    expect(records(home, 'devices.json')[0]).toMatchObject({ encryptionKeySigned: true })
    expect(records(laptop, 'nodes.json')[0]?.encryptionKeyUnsigned).toBeUndefined()
    expect(records(home, 'devices.json')[0]?.encryptionKeyUnsigned).toBeUndefined()
    expect(laptop.ctx.nodes.list()[0]?.encryptionKeyChanged).toBeUndefined()

    const oldHome = home.ctx.nodes.encryptionKey!
    const oldLaptop = laptop.ctx.nodes.encryptionKey!
    home.ctx.nodes.encryptionKey = newEncryptionKey()
    laptop.ctx.nodes.encryptionKey = newEncryptionKey()
    await reconnect(home, laptop, id)
    await until(() => records(laptop, 'nodes.json')[0]?.encryptionKey?.x === home.ctx.nodes.encryptionKey!.x
      && records(home, 'devices.json')[0]?.encryptionKey?.x === laptop.ctx.nodes.encryptionKey!.x)
    await reconnect(home, laptop, id)

    const homeChange = { oldFingerprint: encryptionKeyFingerprint(oldHome), newFingerprint: encryptionKeyFingerprint(home.ctx.nodes.encryptionKey!) }
    expect(changes(laptop)).toEqual([['warn', 'node.encryption_key_changed', { data: { nodeId: id, ...homeChange } }]])
    expect(changes(home)).toEqual([['warn', 'node.encryption_key_changed', { data: { nodeId: laptop.ctx.nodes.self().id,
      oldFingerprint: encryptionKeyFingerprint(oldLaptop), newFingerprint: encryptionKeyFingerprint(laptop.ctx.nodes.encryptionKey!) } }]])
    expect(laptop.ctx.nodes.list()[0]?.encryptionKeyChanged).toEqual({ at: expect.any(Number), from: homeChange.oldFingerprint, to: homeChange.newFingerprint })
  })

  it.each(['home', 'laptop'] as const)('refuses a key from the %s whose signature does not check', async changed => {
    const { home, laptop, id } = await linked()
    const from = changed === 'home' ? home : laptop
    const other = changed === 'home' ? laptop : home
    const kept = from.ctx.nodes.encryptionKey!
    const offered = newEncryptionKey()
    from.ctx.nodes.encryptionKey = offered
    // Signed, but by the wrong computer's key.
    from.ctx.nodes.encryptionKeySignature = () => other.ctx.nodes.key!.sign(ENCRYPTION_KEY_PROOF, { x: offered.x })
    await reconnect(home, laptop, id)
    await until(() => refusals(other).length > 0)
    // The same refused key on every reconnect is journaled once.
    await reconnect(home, laptop, id)

    expect(savedBy(other, changed)?.encryptionKey).toEqual(kept)
    expect(changes(other)).toEqual([])
    expect(refusals(other)).toEqual([['warn', 'node.encryption_key_refused', { data: { nodeId: idOf(other, laptop, id),
      fingerprint: encryptionKeyFingerprint(offered), reason: 'bad-signature' } }]])
  })

  it.each(['home', 'laptop'] as const)('keeps a signed key when the %s later sends an unsigned one', async changed => {
    const { home, laptop, id } = await linked()
    const from = changed === 'home' ? home : laptop
    const other = changed === 'home' ? laptop : home
    const kept = from.ctx.nodes.encryptionKey!
    expect(savedBy(other, changed)).toMatchObject({ encryptionKey: kept, encryptionKeySigned: true })
    const offered = newEncryptionKey()
    from.ctx.nodes.encryptionKey = offered
    from.ctx.nodes.encryptionKeySignature = () => undefined
    await reconnect(home, laptop, id)
    await until(() => refusals(other).length > 0)

    expect(savedBy(other, changed)).toMatchObject({ encryptionKey: kept, encryptionKeySigned: true })
    expect(savedBy(other, changed)?.encryptionKeyUnsigned).toBeUndefined()
    expect(changes(other)).toEqual([])
    expect(refusals(other)).toEqual([['warn', 'node.encryption_key_refused', { data: { nodeId: idOf(other, laptop, id),
      fingerprint: encryptionKeyFingerprint(offered), reason: 'unsigned-after-signed' } }]])

    // The saved key itself sent unsigned changes nothing: it stays marked signed.
    from.ctx.nodes.encryptionKey = kept
    await reconnect(home, laptop, id)
    expect(savedBy(other, changed)).toMatchObject({ encryptionKey: kept, encryptionKeySigned: true })
    expect(savedBy(other, changed)?.encryptionKeyUnsigned).toBeUndefined()
    expect(changes(other)).toEqual([])
    expect(refusals(other)).toHaveLength(1)
  })

  it.each(['home', 'laptop'] as const)('saves an unsigned key from an older %s, marked unsigned, and keeps the link', async older => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    const machine = older === 'home' ? home : laptop
    const peer = older === 'home' ? laptop : home
    machine.ctx.nodes.encryptionKeySignature = () => undefined
    const id = await linkTo(laptop, home)
    await until(() => savedBy(peer, older)?.encryptionKey !== undefined)

    expect(savedBy(peer, older)).toMatchObject({ encryptionKey: machine.ctx.nodes.encryptionKey, encryptionKeyUnsigned: true })
    const back = () => records(machine, older === 'home' ? 'devices.json' : 'nodes.json')[0]
    await until(() => back()?.encryptionKey !== undefined)
    expect(back()?.encryptionKeyUnsigned).toBeUndefined()
    await expect(laptop.ctx.nodes.call(id, 'bots.list', [], AT_THE_WINDOW)).resolves.toEqual(home.ctx.bots.list())
    expect(laptop.ctx.nodes.list()[0]?.encrypted).toBe(true)
  })
})

it.each(['home', 'laptop'] as const)('refuses a changed key from the %s and keeps the original pin', async changed => {
  const home = await computer({ serve: true })
  const laptop = await computer()
  await linkTo(laptop, home)
  const from = changed === 'home' ? home : laptop
  const to = changed === 'home' ? laptop : home
  const expectedKey = from.ctx.nodes.key!.jwk
  const journal = vi.spyOn(to.ctx.log, 'write')

  await home.remote?.disable()
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'offline')
  from.ctx.nodes.key = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  await home.remote?.enable()

  await until(() => laptop.ctx.nodes.list()[0]?.problem === (changed === 'home' ? WRONG_COMPUTER : KEY_CHANGED))
  expect(laptop.ctx.nodes.list()[0]?.state).toBe('offline')
  if (changed === 'laptop') expect(home.remote?.status().devices[0]).toMatchObject({ online: false, problem: KEY_CHANGED })
  expect(records(to, changed === 'home' ? 'nodes.json' : 'devices.json')[0]?.key).toEqual(expectedKey)
  const data = { fingerprint: from.ctx.nodes.self().fingerprint }
  expect(journal.mock.calls.filter(([, event]) => event === 'node.key_mismatch')).toEqual([
    ['info', 'node.key_mismatch', { data }],
  ])
  const { entries } = await to.ctx.log.query({ eventPrefix: 'node.key_mismatch' })
  expect(entries.map(entry => entry.data)).toEqual([data])
})

it('reconnects after the certificate changes and refuses a certificate with another key', async () => {
  const issued = vi.spyOn(NodeKey.prototype, 'certificate')
  const home = await computer({ serve: true })
  const laptop = await computer()
  const remote = home.remote!
  const key = home.ctx.nodes.key!
  const nodeId = await linkTo(laptop, home)
  const first = issued.mock.results[0]?.value
  const replacement = key.certificate()
  expect(replacement.cert).not.toEqual(first.cert)
  const stranger = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey).certificate()
  issued.mockReturnValue(replacement)

  await remote.disable()
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'offline')
  await remote.enable()
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  await expect(laptop.ctx.nodes.call(nodeId, 'bots.list', [], AT_THE_WINDOW)).resolves.toEqual(home.ctx.bots.list())
  const { entries } = await laptop.ctx.log.query({ eventPrefix: 'link.encrypted' })
  expect(entries.map(entry => entry.data)).toEqual([{ nodeId, direction: 'outgoing' }])

  await remote.disable()
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'offline')
  issued.mockReturnValue(stranger)
  const signed = vi.spyOn(key, 'sign')
  const devices = readFileSync(join(home.dataDir, 'devices.json'), 'utf8')
  await remote.enable()
  await until(() => laptop.ctx.nodes.list()[0]?.problem === WRONG_COMPUTER)
  expect(laptop.ctx.nodes.list()[0]?.state).toBe('offline')
  expect(signed.mock.calls.some(([type]) => type === TICKET_PROOF)).toBe(false)
  expect(readFileSync(join(home.dataDir, 'devices.json'), 'utf8')).toBe(devices)
  expect(records(laptop, 'nodes.json')[0]?.key).toEqual(key.jwk)
})

it('keeps a saved link to an older computer on HTTP and WebSocket', async () => {
  const oldKey = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  const requests: Array<string | undefined> = []
  const old = createServer((request, response) => {
    requests.push(request.url)
    if (request.url !== '/ticket') return response.writeHead(405).end()
    if (request.headers.authorization !== 'Bearer saved-token') return response.writeHead(401).end()
    response.writeHead(200).end(JSON.stringify({
      ticket: 'old-ticket', key: oldKey.jwk, keyProof: oldKey.sign(TICKET_PROOF, { nonce: request.headers[TICKET_NONCE], ticket: 'old-ticket' }),
    }))
  })
  const sockets = new WebSocketServer({ server: old })
  sockets.on('connection', (socket, request) => {
    requests.push(request.url)
    socket.send(JSON.stringify({ hello: { seq: 0 } }))
    socket.on('message', raw => {
      const { id, method } = JSON.parse(String(raw))
      if (id !== undefined) socket.send(JSON.stringify({ id, result: method === 'nodes.self' ? { id: 'old', name: 'Old Mac' } : [] }))
    })
  })
  const port = await freePort()
  await new Promise<void>((resolve, reject) => { old.once('error', reject); old.listen(port, '127.0.0.1', resolve) })
  try {
    const first = await computer()
    await first.ctx.secrets.set('node/old', 'saved-token')
    writeFileSync(join(first.dataDir, 'nodes.json'), JSON.stringify([{
      id: 'old', name: 'Old Mac', url: `http://127.0.0.1:${port}`, linkedAt: Date.now(), key: oldKey.jwk,
    }]))
    await first.ctx.fiber.dispose()
    const laptop = await computer({ dataDir: first.dataDir })
    await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
    expect(laptop.ctx.nodes.list()[0]).toMatchObject({ encrypted: false, name: 'Old Mac' })
    await expect(laptop.ctx.nodes.call('old', 'bots.list', [], AT_THE_WINDOW)).resolves.toEqual([])
    expect(records(laptop, 'nodes.json')[0]?.encryptionKey).toBeUndefined()
    expect(requests).toEqual([expect.stringMatching(/^\/link\/tls\?nonce=/), '/ticket', expect.stringContaining('ticket=old-ticket')])
    await laptop.ctx.fiber.dispose()
  } finally {
    for (const socket of sockets.clients) socket.terminate()
    sockets.close()
    old.closeAllConnections()
    await new Promise<void>(resolve => old.close(() => resolve()))
  }
})

it('shows the sharing computer’s ended permission and clears it when renewed', async () => {
  const sharer = await computer({ serve: true })
  const caller = await computer()
  const nodeId = await linkTo(caller, sharer)
  const remote = sharer.remote!
  const deviceId = remote.status().devices[0]!.id
  const ended = remote.endLinkPermission(deviceId).devices[0]?.permission?.endedAt
  expect(ended).toBeTypeOf('number')
  await until(() => caller.ctx.nodes.list()[0]?.permissionEnded === ended)
  await until(() => caller.ctx.nodes.list()[0]?.state === 'online')
  await expect(caller.ctx.nodes.call(nodeId, 'bots.list', [], AT_THE_WINDOW)).rejects.toThrow("This link's permission ended on")
  remote.setLinkPermission(deviceId, { agents: 'all', projects: 'all', may: ['see state'] })
  await until(() => caller.ctx.nodes.list()[0]?.permissionEnded === undefined)
  await expect(caller.ctx.nodes.call(nodeId, 'bots.list', [], AT_THE_WINDOW)).resolves.toEqual(sharer.ctx.bots.list())
}, 20_000)

describe('two names for one computer', () => {
  it('are the same by the whole name or the short one, in any case', () => {
    expect(sameComputer('Studio', 'studio ')).toBe(true)
    expect(sameComputer("Julio's Studio", 'Studio')).toBe(true)
    expect(sameComputer('Studio', "Ana\u2019s Studio")).toBe(true)
    expect(sameComputer("Julio's Studio", "Ana's Studio")).toBe(true)
    expect(sameComputer('Studio', 'Studio 2')).toBe(false)
    expect(sameComputer('', 'Studio')).toBe(false)
  })
})

describe('the computers this one works with through others', () => {
  const roster = [
    { nodeId: 'laptop', name: 'Laptop', reachable: ['home'] },
    { nodeId: 'home', name: 'Home', reachable: ['laptop', 'mini'] },
    { nodeId: 'mini', name: 'Mini', reachable: ['home', 'shed'] },
    { nodeId: 'shed', name: 'Shed', reachable: ['mini'] },
    // Switched off or gone for good: its own old record still names Home, and nobody online lists it.
    { nodeId: 'old', name: 'Old tower', reachable: ['home'] },
    { nodeId: 'elsewhere', name: 'Elsewhere' },
  ]
  it('are every computer reachable through the ones that are online, and never one that is gone', () => {
    // Two laptops linked to the same desktop see each other in the plans: they must not share a name.
    expect(namesInReach(roster, 'laptop', ['home'])).toEqual(['Home', 'Mini', 'Shed'])
    expect(namesInReach(roster, 'home', ['laptop', 'mini'])).toEqual(['Laptop', 'Mini', 'Shed'])
    // Nothing reached now: nobody.
    expect(namesInReach(roster, 'laptop', [])).toEqual([])
    // A computer the roster does not know stops the walk there.
    expect(namesInReach(roster, 'laptop', ['unknown'])).toEqual([])
  })
})

describe('nodeAddress', () => {
  it('reads a name or address the way the other computer shows it', () => {
    expect(nodeAddress('zknexuss-mac-studio')).toBe('http://zknexuss-mac-studio:3170')
    expect(nodeAddress(' 100.64.0.2 ')).toBe('http://100.64.0.2:3170')
    expect(nodeAddress('http://100.64.0.2:3999/some/path')).toBe('http://100.64.0.2:3999')
    expect(nodeAddress('https://studio.example.ts.net')).toBe('https://studio.example.ts.net')
    expect(() => nodeAddress('')).toThrow()
    expect(() => nodeAddress('ftp://studio')).toThrow()
  })
})

describe('linked computers', () => {
  it('requests updates over the link and reports older and offline computers independently', async () => {
    const laptop = await computer()
    const current = await computer({ serve: true })
    const legacy = await computer({ serve: true })
    const offline = await computer({ serve: true })
    current.ctx.nodes.rename('Studio')
    legacy.ctx.nodes.rename('Older Mac')
    offline.ctx.nodes.rename('Offline Mac')
    const currentUpdate = vi.spyOn(current.ctx.nodes, 'requestUpdate').mockResolvedValue('after-runs')
    const legacyUpdate = vi.spyOn(legacy.ctx.nodes, 'requestUpdate')
    const { updateRequestsSupported: _missing, ...oldIdentity } = legacy.ctx.nodes.self()
    vi.spyOn(legacy.ctx.nodes, 'self').mockReturnValue(oldIdentity)
    const localUpdate = vi.spyOn(laptop.ctx.nodes, 'requestUpdate').mockResolvedValue('updating')
    const currentId = await linkTo(laptop, current)
    const legacyId = await linkTo(laptop, legacy)
    const offlineId = await linkTo(laptop, offline)
    await until(() => laptop.ctx.nodes.onlineIds().length === 3)
    await offline.remote?.dispose()
    await until(() => !laptop.ctx.nodes.onlineIds().includes(offlineId))

    const host: ApiHost = { local: true, pickFolder: async () => { throw new Error('no picker') }, openExternal: async () => undefined }
    const api = createApi(laptop.ctx, host)
    expect(await api.handlers['nodes.updateAll']!()).toEqual([
      { id: laptop.ctx.nodes.self().id, name: 'Test Mac', answer: 'updating' },
      { id: currentId, name: 'Studio', answer: 'after-runs' },
      { id: legacyId, name: 'Older Mac', answer: 'unsupported' },
      { id: offlineId, name: 'Offline Mac', answer: 'no-answer' },
    ])
    expect(currentUpdate).toHaveBeenCalledOnce()
    expect(legacyUpdate).not.toHaveBeenCalled()
    expect(localUpdate).toHaveBeenCalledOnce()
  })

  it('forwards one native approval only to the selected encrypted peer and exact release', async () => {
    const laptop = await computer()
    const studio = await computer({ serve: true })
    const release = { repository: 'perkos-xyz/perkos-runtime', commit: 'a'.repeat(40) }
    studio.ctx.nodes.rename('Studio')
    studio.ctx.nodes.version = { updateRelease: release, updateWaitReason: 'approval' }
    const studioId = await linkTo(laptop, studio)
    await until(() => laptop.ctx.nodes.list().some(node => node.id === studioId && node.canApproveUpdateRelease === true && node.updateRelease?.commit === release.commit))
    const update = vi.spyOn(studio.ctx.nodes, 'requestUpdate').mockResolvedValue('after-runs')
    const confirmation = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const host: ApiHost = { local: true, confirmUpdateRelease: confirmation, pickFolder: async () => undefined, openExternal: async () => {} }
    const api = createApi(laptop.ctx, host).handlers

    await expect(api['nodes.approveUpdateRelease']!(release, [studioId])).resolves.toBeNull()
    expect(update).not.toHaveBeenCalled()
    await expect(api['nodes.approveUpdateRelease']!({ ...release, commit: 'b'.repeat(40) }, [studioId])).rejects.toThrow('changed')
    expect(() => api['nodes.call']!(studioId, 'nodes.acceptUpdateRelease', [release])).toThrow('decision card')
    await expect(api['nodes.approveUpdateRelease']!(release, [studioId]))
      .resolves.toEqual([{ id: studioId, name: 'Studio', answer: 'after-runs' }])
    expect(confirmation.mock.calls).toEqual([[release, ['Studio']], [release, ['Studio']]])
    expect(update).toHaveBeenCalledExactlyOnceWith(release)
  })

  it('keeps fleet updates at the desktop and only accepts a peer request from its window', async () => {
    const home = await computer()
    const host: ApiHost = { local: false, pickFolder: async () => { throw new Error('no picker') }, openExternal: async () => undefined }
    const phone = createApi(home.ctx, host)
    const peer = createApi(home.ctx, { ...host, peer: 'linked' })
    expect(() => phone.handlers['nodes.updateAll']!()).toThrow()
    expect(() => peer.handlers['nodes.updateAll']!()).toThrow()
    expect(() => phone.handlers['nodes.requestUpdate']!()).toThrow()
    expect(() => peer.handlers['nodes.requestUpdate']!()).toThrow()
    expect(() => phone.handlers['nodes.requestIdleUpdate']!()).toThrow()
    expect(() => peer.handlers['nodes.requestIdleUpdate']!()).toThrow()
    expect(() => peer.handlers['nodes.updateComputer']!('other')).toThrow()
  })

  it('shares the running version and clears update status after a failure or restart', async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    home.ctx.nodes.version = { version: 'aaaaaaa' }
    await linkTo(laptop, home)
    await until(() => laptop.ctx.nodes.list()[0]?.version === 'aaaaaaa')
    home.ctx.nodes.version = { version: 'aaaaaaa', updatingTo: 'bbbbbbb' }
    home.ctx.nodes.publishVersion()
    await until(() => laptop.ctx.nodes.list()[0]?.updatingTo === 'bbbbbbb')
    home.ctx.nodes.version = { version: 'aaaaaaa', updateError: 'Update to bbbbbbb failed at npm run build\ncompiler failed' }
    home.ctx.nodes.publishVersion()
    await until(() => laptop.ctx.nodes.list()[0]?.updateError !== undefined)
    expect(laptop.ctx.nodes.list()[0]?.updatingTo).toBeUndefined()
    home.ctx.nodes.version = { version: 'bbbbbbb' }
    home.ctx.nodes.publishVersion()
    await until(() => laptop.ctx.nodes.list()[0]?.version === 'bbbbbbb')
    expect(laptop.ctx.nodes.list()[0]?.updateError).toBeUndefined()
  })

  it('keeps the name the person gives this computer, and takes the system\'s own again when it is cleared', async () => {
    const first = await computer()
    const named = first.ctx.nodes.self().name
    const heard: string[] = []
    first.ctx.on('nodes/renamed', name => { heard.push(name) })
    // One line of what can be seen, at most 60 characters, with no middle dot.
    const unseen = String.fromCodePoint(0x200b)
    expect(first.ctx.nodes.rename(`  Studio${unseen}  in \n the   office \u00b7 2 `).name).toBe('Studio in the office - 2')
    expect(first.ctx.nodes.rename('x'.repeat(80)).name).toHaveLength(60)
    expect(first.ctx.nodes.rename('Workshop').name).toBe('Workshop')
    // The same name again says nothing new.
    first.ctx.nodes.rename('Workshop')
    expect(heard).toEqual(['Studio in the office - 2', 'x'.repeat(60), 'Workshop'])
    expect(JSON.parse(readFileSync(join(first.dataDir, 'node.json'), 'utf8'))).toEqual({ id: first.ctx.nodes.self().id, name: 'Workshop' })
    // The app starts again: the same computer, under the name it was given.
    const id = first.ctx.nodes.self().id
    await first.ctx.fiber.dispose()
    const again = await computer({ dataDir: first.dataDir })
    expect(again.ctx.nodes.self()).toMatchObject({ id, name: 'Workshop' })
    // Cleared: the system's own name, and nothing kept.
    expect(again.ctx.nodes.rename('   ').name).toBe(named)
    expect(JSON.parse(readFileSync(join(again.dataDir, 'node.json'), 'utf8'))).toEqual({ id })
  })

  it('holds the system\'s own name to the same rule as a given one', async () => {
    // Other computers and agents read it too: one line of what can be seen, at most 60 characters, no middle dot.
    system.name = `  Ana\u2019s  Mac${String.fromCodePoint(0x200b)} \u00b7 ${'x'.repeat(80)} `
    const first = await computer()
    expect(first.ctx.nodes.self().name).toBe(`Ana\u2019s Mac - ${'x'.repeat(60 - 12)}`)
    expect(first.ctx.nodes.self().name).toHaveLength(60)
    // A system that gives no usable name still leaves the computer with one.
    system.name = String.fromCodePoint(0x200b)
    const second = await computer()
    expect(second.ctx.nodes.self().name).toBe('This computer')
  })

  it('never refuses a computer the name it has, or the system\'s own, even when another one shares it', async () => {
    // Two of the same model come with the same name from the system, and are linked as they are.
    const home = await computer({ serve: true })
    const laptop = await computer()
    await linkTo(laptop, home)
    expect(laptop.ctx.nodes.list()[0]?.name).toBe('Test Mac')
    // Saving the name it has again is not taking a name.
    expect(laptop.ctx.nodes.rename('Test Mac').name).toBe('Test Mac')
    expect(home.ctx.nodes.rename('Test Mac').name).toBe('Test Mac')
    // Named, then cleared: the system's own name comes back, as the field says it will.
    expect(laptop.ctx.nodes.rename('Office').name).toBe('Office')
    expect(laptop.ctx.nodes.rename('').name).toBe('Test Mac')
    expect(JSON.parse(readFileSync(join(laptop.dataDir, 'node.json'), 'utf8'))).toEqual({ id: laptop.ctx.nodes.self().id })
  })

  it('tells a linked computer a new name in both directions, and refuses a name that computer has', async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    home.ctx.nodes.rename('Home')
    laptop.ctx.nodes.rename('Laptop')
    await linkTo(laptop, home)
    expect(laptop.ctx.nodes.list()[0]?.name).toBe('Home')
    expect(home.remote?.status().devices[0]?.name).toBe('Laptop')

    // The computer that was linked to is renamed while the link is open: this one follows.
    home.ctx.nodes.rename('Studio')
    await until(() => laptop.ctx.nodes.list()[0]?.name === 'Studio')
    // The computer that made the link is renamed: its row on the other one follows.
    laptop.ctx.nodes.rename('Travel laptop')
    await until(() => home.remote?.status().devices[0]?.name === 'Travel laptop')

    // Agents are told which computer does what by name: two of them never share one. Refused on the computer that
    // made the link and on the one that was linked to, in any case.
    expect(() => laptop.ctx.nodes.rename('  studio ')).toThrow('A computer linked with this one is already called Studio. Choose another name.')
    expect(laptop.ctx.nodes.self().name).toBe('Travel laptop')
    expect(() => home.ctx.nodes.rename('TRAVEL LAPTOP')).toThrow('A computer linked with this one is already called Travel laptop. Choose another name.')
    expect(home.ctx.nodes.self().name).toBe('Studio')
    // By its short name too, which is how plans and Sparky call a computer: "Ana's Studio" is also "Studio".
    expect(() => laptop.ctx.nodes.rename("Ana's Studio")).toThrow('already called Studio')
    home.ctx.nodes.rename("Julio's Attic")
    await until(() => laptop.ctx.nodes.list()[0]?.name === "Julio's Attic")
    expect(() => laptop.ctx.nodes.rename('attic')).toThrow("already called Julio's Attic")
    // Keeping the name it has is never refused, and neither is saving it again.
    expect(laptop.ctx.nodes.rename('Travel laptop').name).toBe('Travel laptop')
    home.ctx.nodes.rename('Studio')
    await until(() => laptop.ctx.nodes.list()[0]?.name === 'Studio')

    // Renamed while the link was down: learned when it comes back.
    await home.remote?.dispose()
    await until(() => laptop.ctx.nodes.list()[0]?.state === 'offline')
    home.ctx.nodes.rename('Attic')
    home.remote = new RemoteAccess(home.ctx, { dataDir: home.dataDir, webRoot: join(home.dataDir, 'web'), port: home.port })
    await home.remote.enable()
    await until(() => laptop.ctx.nodes.list()[0]?.name === 'Attic', 8000)
  })

  it('lets only the window name its computer, and only a linked computer say what it is called', async () => {
    const home = await computer({ serve: true })
    const base: ApiHost = { local: false, pickFolder: async () => { throw new Error('no picker') }, openExternal: async () => undefined }
    const call = async (host: ApiHost, name: string, ...args: unknown[]): Promise<unknown> => await createApi(home.ctx, host).handlers[name]!(...args)
    for (const host of [base, { ...base, peer: 'another-node' }]) {
      await expect(call(host, 'nodes.rename', 'Mine now')).rejects.toThrow('Name this computer in PerkOS Runtime on the computer itself.')
    }
    await expect(call({ ...base, local: true }, 'nodes.rename', 7)).rejects.toThrow('Name this computer')
    expect(await call({ ...base, local: true }, 'nodes.rename', 'Home')).toMatchObject({ name: 'Home' })
    // A paired phone and the window itself are not linked computers: they do not rename anyone's row.
    for (const host of [base, { ...base, local: true }]) await expect(call(host, 'nodes.named', 'Fake')).rejects.toThrow('Only a linked computer says what it is called.')
  })

  it('links with the other computer\'s code and uses its agents from here', async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    const builder = home.ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    const nodeId = await linkTo(laptop, home)

    const [linked] = laptop.ctx.nodes.list()
    expect(linked?.id).toBe(home.ctx.nodes.self().id)
    expect(home.remote?.status().devices[0]).toMatchObject({ name: laptop.ctx.nodes.self().name, computer: true })
    const bots = await laptop.ctx.nodes.call(nodeId, 'bots.list', [], AT_THE_WINDOW) as Array<{ name: string }>
    expect(bots.map(bot => bot.name)).toContain('Builder')
    // Managing the other computer's own links stays there.
    await expect(laptop.ctx.nodes.call(nodeId, 'remote.pair', [], AT_THE_WINDOW)).rejects.toThrow(/cannot be done through another computer/)

    const events: CoreEvent[] = []
    laptop.ctx.on('nodes/event', (_id, event) => {
      events.push(event)
    })
    laptop.ctx.nodes.send(nodeId, builder.id, 'hello there', AT_THE_WINDOW)
    await until(() => events.some(event => event.type === 'turn/done'))
    await until(() => laptop.ctx.nodes.list()[0]?.queued.length === 0)
    const history = home.ctx.chats.history(builder.id)
    expect(history.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(history[0]?.id).toMatch(/^[\w-]+$/)
  })

  it('keeps what a terminal prints at the computer where it was opened', async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    const nodeId = await linkTo(laptop, home)
    const events: CoreEvent[] = []
    laptop.ctx.on('nodes/event', (_id, event) => {
      events.push(event)
    })
    // The person's own shell prints at home; then an agent is added there, which a linked computer hears of.
    home.ctx.emit('terminal/data', 't1', 'export EXAMPLE_KEY=only-at-home')
    home.ctx.emit('terminal/exit', 't1', 0)
    home.ctx.bots.create({ name: 'Scout', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    await until(() => events.some(event => event.type === 'bots'))
    expect(events.map(event => event.type).filter(type => type.startsWith('terminal/'))).toEqual([])
    expect(JSON.stringify(events)).not.toContain('only-at-home')

    // A computer on an older version still sends them: they stop at this one and never reach its window.
    const receive = (event: CoreEvent): void => (laptop.ctx.nodes as unknown as { receive(nodeId: string, event: CoreEvent): void }).receive(nodeId, event)
    receive({ type: 'terminal/data', terminalId: 't1', data: 'export EXAMPLE_KEY=only-at-home' })
    receive({ type: 'terminal/exit', terminalId: 't1', code: 0 })
    receive({ type: 'knowledge', scopeId: 'global' })
    expect(events.at(-1)).toEqual({ type: 'knowledge', scopeId: 'global' })
    expect(events.map(event => event.type).filter(type => type.startsWith('terminal/'))).toEqual([])
  })

  it('keeps what is written while the other computer is away, and delivers it once when it is back', { timeout: 60_000 }, async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    const builder = home.ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    const nodeId = await linkTo(laptop, home)
    // Read the bot explicitly so disconnecting cannot cut short the background cache refresh.
    await laptop.ctx.nodes.call(nodeId, 'bots.list', [], AT_THE_WINDOW)
    await laptop.ctx.nodes.call(nodeId, 'chats.history', [builder.id], AT_THE_WINDOW)

    // The trip starts: the other computer drops off.
    await home.remote?.stop()
    await expect.poll(() => laptop.ctx.nodes.list()[0]?.state, { timeout: 15_000 }).toBe('offline')
    // What was read before still shows.
    const bots = await laptop.ctx.nodes.call(nodeId, 'bots.list', [], AT_THE_WINDOW) as Array<{ name: string }>
    expect(bots.map(bot => bot.name)).toContain('Builder')
    expect(await laptop.ctx.nodes.call(nodeId, 'chats.history', [builder.id], AT_THE_WINDOW)).toEqual([])
    await expect(laptop.ctx.nodes.call(nodeId, 'chats.send', [builder.id, 'direct'], AT_THE_WINDOW)).rejects.toThrow(/not reachable/)

    const queued = laptop.ctx.nodes.send(nodeId, builder.id, 'written on the plane', AT_THE_WINDOW)
    // The list shows the message as it waits, without who wrote it.
    const { asking: _asking, ...waiting } = queued
    expect(laptop.ctx.nodes.list()[0]?.queued).toEqual([waiting])

    // Back on the network.
    await home.remote?.enable()
    await expect.poll(() => laptop.ctx.nodes.list()[0]?.queued, { timeout: 15_000 }).toEqual([])
    await expect.poll(() => home.ctx.chats.history(builder.id), { timeout: 15_000 }).toHaveLength(2)
    const history = home.ctx.chats.history(builder.id)
    expect(history.filter(message => message.role === 'user').map(message => message.content)).toEqual(['written on the plane'])
    expect(history[0]?.id).toBe(queued.id)
  })

  it('answers a message sent again after a dropped link only once', async () => {
    const home = await computer({ serve: true })
    const builder = home.ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    const first = home.ctx.chats.send(builder.id, 'only once', 'msg-1')
    expect(first.duplicate).toBeUndefined()
    // It arrives again while the answer is still being written, and again after.
    expect(home.ctx.chats.send(builder.id, 'only once', 'msg-1')).toEqual({ turnId: '', duplicate: true })
    await until(() => home.ctx.chats.history(builder.id).length === 2)
    expect(home.ctx.chats.send(builder.id, 'only once', 'msg-1')).toEqual({ turnId: '', duplicate: true })
    expect(home.ctx.chats.history(builder.id).filter((message: ChatMessage) => message.role === 'user')).toHaveLength(1)
    expect(() => home.ctx.chats.send(builder.id, 'bad', 'not an id!')).toThrow(/Invalid message id/)
  })

  it('sends messages for a busy agent one at a time, in order, as each answer ends', async () => {
    const home = await computer({ serve: true, delayMs: 40 })
    const laptop = await computer()
    const builder = home.ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    const nodeId = await linkTo(laptop, home)
    laptop.ctx.nodes.send(nodeId, builder.id, 'first', AT_THE_WINDOW)
    laptop.ctx.nodes.send(nodeId, builder.id, 'second', AT_THE_WINDOW)
    await until(() => home.ctx.chats.history(builder.id).length === 4, 8000)
    const history = home.ctx.chats.history(builder.id)
    expect(history.map(message => `${message.role}:${message.content.trim()}`)).toEqual(['user:first', 'assistant:you said first', 'user:second', 'assistant:you said second'])
    await until(() => laptop.ctx.nodes.list()[0]?.queued.length === 0)
  })

  const ticket = (home: Computer, token: string) => fetch(`http://127.0.0.1:${home.port}/ticket`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` },
  })

  it.each(['sharing', 'linking'])('closes both connections and deletes the grant when the %s computer ends it', async side => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    const nodeId = await linkTo(laptop, home)
    const clientId = laptop.ctx.nodes.self().id
    const token = (await laptop.ctx.secrets.get(`node/${nodeId}`))!
    const told = vi.fn()
    const offline = vi.fn()
    const journal = vi.spyOn((side === 'sharing' ? laptop : home).ctx.log, 'write')
    const receiver = side === 'sharing' ? laptop : home
    receiver.ctx.on('nodes/closed', told)
    home.ctx.on('nodes/event', (id, event) => {
      if (id === clientId && event.type === 'activity/link' && !event.online) offline()
    })
    const folder = join(laptop.dataDir, 'nodes', nodeId)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'position.json'), '{}')
    const confirm = vi.fn()
    laptop.ctx.nodes.confirmDiscardOutbox = confirm
    if (side === 'sharing') home.remote!.revoke(home.remote!.status().devices[0]!.id)
    else await laptop.ctx.nodes.unlink(nodeId)

    await until(() => told.mock.calls.length === 1 && offline.mock.calls.length === 1)
    expect(told).toHaveBeenCalledWith('Test Mac', 'peer-ended')
    expect(journal).toHaveBeenCalledWith('info', 'link.ended', { data: { endedBy: side === 'sharing' ? nodeId : clientId, delivery: 'told-now' } })
    expect(confirm).not.toHaveBeenCalled()
    expect(laptop.ctx.nodes.list()).toEqual([])
    expect(laptop.ctx.nodes.onlineIds()).toEqual([])
    expect(home.remote!.status().devices).toEqual([])
    expect(await laptop.ctx.secrets.get(`node/${nodeId}`)).toBeUndefined()
    expect(existsSync(folder)).toBe(false)
    expect((await ticket(home, token)).status).toBe(401)
    await linkTo(laptop, home)
    expect(await laptop.ctx.secrets.get(`node/${nodeId}`)).not.toBe(token)
  })

  it('returns a signed end notice when the offline linking computer next asks for a ticket', async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    const nodeId = await linkTo(laptop, home)
    const token = (await laptop.ctx.secrets.get(`node/${nodeId}`))!
    const folder = join(laptop.dataDir, 'nodes', nodeId)
    const retained = join(laptop.dataDir, 'ended-link-messages')
    await home.remote!.disable()
    await until(() => laptop.ctx.nodes.list()[0]?.state === 'offline')
    laptop.ctx.nodes.send(nodeId, 'agent', 'unsent', AT_THE_WINDOW)
    const discard = vi.fn(async () => true)
    laptop.ctx.nodes.confirmDiscardOutbox = discard
    const told = vi.fn()
    laptop.ctx.on('nodes/closed', told)
    const journal = vi.spyOn(laptop.ctx.log, 'write')
    home.remote!.revoke(home.remote!.status().devices[0]!.id)
    await home.remote!.enable()
    const refused = await ticket(home, token)
    expect(refused.status).toBe(401)
    expect(refused.headers.get(LINK_ENDED)).toBeTruthy()
    await until(() => laptop.ctx.nodes.list().length === 0)
    expect(told).toHaveBeenCalledExactlyOnceWith('Test Mac', 'peer-ended')
    expect(discard).toHaveBeenCalledExactlyOnceWith('Test Mac', 1, true)
    expect(journal).toHaveBeenCalledWith('info', 'link.ended', { data: { endedBy: nodeId, delivery: 'told-at-next-contact' } })
    expect(existsSync(folder)).toBe(false)
    expect(readdirSync(retained)).toEqual([])
    expect(laptop.ctx.secrets.has(`node/${nodeId}`)).toBe(false)

    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + LINK_END_MS + 1)
    const expired = await ticket(home, token)
    expect(expired.status).toBe(401)
    expect(expired.headers.get(LINK_ENDED)).toBeNull()
  })

  it('asks before discarding a local outbox and retries the signed notice when the sharing computer is reachable', async () => {
    const home = await computer({ serve: true })
    let laptop = await computer()
    const nodeId = await linkTo(laptop, home)
    const token = (await laptop.ctx.secrets.get(`node/${nodeId}`))!
    const grant = grantId(tokenHash(token))
    await home.remote!.disable()
    await until(() => laptop.ctx.nodes.list()[0]?.state === 'offline')
    laptop.ctx.nodes.send(nodeId, 'agent', 'unsent', AT_THE_WINDOW)
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    laptop.ctx.nodes.confirmDiscardOutbox = confirm
    expect(await laptop.ctx.nodes.unlink(nodeId)).toBe(false)
    expect(laptop.ctx.nodes.list()[0]?.queued).toHaveLength(1)
    expect(laptop.ctx.secrets.has(`node/${nodeId}`)).toBe(true)
    expect(await laptop.ctx.nodes.unlink(nodeId)).toBe(true)
    expect(confirm.mock.calls).toEqual([['Test Mac', 1, false], ['Test Mac', 1, false]])
    expect(laptop.ctx.nodes.list()).toEqual([])
    expect(laptop.ctx.secrets.has(`node/${nodeId}`)).toBe(false)
    const file = join(laptop.dataDir, 'outgoing-link-ends.json')
    const [note] = JSON.parse(readFileSync(file, 'utf8')) as { proof: string }[]
    const told = vi.fn()
    home.ctx.on('nodes/closed', told)
    const journal = vi.spyOn(home.ctx.log, 'write')
    const dataDir = laptop.dataDir
    await laptop.ctx.fiber.dispose()
    running.splice(running.indexOf(laptop), 1)
    await home.remote!.enable()
    laptop = await computer({ dataDir })
    await until(() => told.mock.calls.length === 1 && readFileSync(file, 'utf8').trim() === '[]')
    expect(journal).toHaveBeenCalledWith('info', 'link.ended', { data: { endedBy: laptop.ctx.nodes.self().id, delivery: 'told-at-next-contact' } })
    expect(home.remote!.status().devices).toEqual([])
    expect(laptop.ctx.nodes.list()).toEqual([])
    expect((await ticket(home, token)).status).toBe(401)

    await linkTo(laptop, home)
    const post = (id: string, proof: string) => fetch(`http://127.0.0.1:${home.port}${LINK_END_PATH}`, {
      method: 'POST', headers: { [LINK_GRANT]: id, [LINK_ENDED]: proof },
    })
    const nextToken = (await laptop.ctx.secrets.get(`node/${nodeId}`))!
    expect((await post(grantId(tokenHash(nextToken)), note!.proof)).status).toBe(403)
    expect((await post(grant, note!.proof)).status).toBe(204)
    expect(home.remote!.status().devices).toHaveLength(1)
    expect(told).toHaveBeenCalledTimes(1)
  })

  it('closes a turn the app closed on, so nobody waits for an answer that will not come', async () => {
    const home = await computer()
    const builder = home.ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    mkdirSync(join(home.dataDir, 'chats'), { recursive: true })
    writeFileSync(join(home.dataDir, 'chats', `${builder.id}.json`), JSON.stringify([{ role: 'user', content: 'are you there?', at: 1 }]))
    writeFileSync(join(home.dataDir, 'running.json'), JSON.stringify({ [builder.id]: { botId: builder.id, shared: false, at: 1 } }))
    const restarted = await computer({ dataDir: home.dataDir })
    const history = restarted.ctx.chats.history(builder.id)
    expect(history).toHaveLength(2)
    expect(history[1]).toMatchObject({ role: 'assistant', partial: true })
    expect(history[1]?.content).toMatch(/Stopped before the answer finished/)
    // Only once.
    expect(restarted.ctx.chats.recover()).toBe(0)
  })
})

describe('who asks, said with each call to a linked computer', () => {
  const PHONE: Asking = { for: { kind: 'person', device: 'Phone' }, scope: 'act' }
  const LOOKING: Asking = { for: { kind: 'person', device: 'Tablet' }, scope: 'view' }
  const draft = { name: 'Cook', role: '', runtime: 'echo', model: '', instructions: 'Cook well.' }
  /** A phone or browser paired to the laptop, as `remote.ts` builds it. */
  const paired = (name: string, scope: 'view' | 'act'): ApiHost => ({
    local: false,
    scope,
    device: name,
    pickFolder: async () => {
      throw new Error('Choose a folder on the computer itself.')
    },
    openExternal: async () => undefined,
  })
  const windowHost: ApiHost = { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }
  /** What went over the link: each call with what was said of who asks. */
  const sent = (): Array<{ method: string; asking: unknown }> => {
    const calls: Array<{ method: string; asking: unknown }> = []
    const real = NodeLink.prototype.call
    vi.spyOn(NodeLink.prototype, 'call').mockImplementation(async function (this: NodeLink, method: string, args: unknown[], asking: Asking | undefined) {
      calls.push({ method, asking })
      return real.call(this, method, args, asking)
    })
    return calls
  }

  it('is held by the other computer to who is behind the call, even when this one did not hold it', async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    const builder = home.ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    const nodeId = await linkTo(laptop, home)

    // Straight to the link, past this computer's own API: the other computer refuses by itself.
    await expect(laptop.ctx.nodes.call(nodeId, 'bots.create', [draft], PHONE)).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(laptop.ctx.nodes.call(nodeId, 'bots.update', [builder.id, { name: 'Phone edit' }], PHONE)).rejects.toThrow(NOT_FROM_A_DEVICE)
    expect(home.ctx.bots.get(builder.id)?.name).toBe('Builder')
    await expect(laptop.ctx.nodes.call(nodeId, 'chats.send', [builder.id, 'Delete the menu'], LOOKING)).rejects.toThrow(VIEW_ONLY)
    await expect(laptop.ctx.nodes.call(nodeId, 'bots.create', [draft], LOOKING)).rejects.toThrow(VIEW_ONLY)
    expect(home.ctx.bots.list().map(bot => bot.name)).not.toContain('Cook')
    expect(home.ctx.chats.history(builder.id)).toEqual([])
    // Reading is for all of them, and the person at the window does what a computer does.
    expect(await laptop.ctx.nodes.call(nodeId, 'bots.list', [], LOOKING)).toHaveLength(home.ctx.bots.list().length)
    // Its own instructions for a new agent wait for the person at this computer's window.
    home.remote!.confirmReachAtWindow = async () => true
    await laptop.ctx.nodes.call(nodeId, 'bots.create', [draft], AT_THE_WINDOW)
    await expect(laptop.ctx.nodes.call(nodeId, 'bots.update', [builder.id, { name: 'Studio builder' }], AT_THE_WINDOW))
      .resolves.toMatchObject({ name: 'Studio builder', role: builder.role, runtime: builder.runtime })
    expect(home.ctx.bots.list().map(bot => bot.name)).toContain('Cook')
  })

  it('changes the builder limit on the linked computer only while its grant allows it', async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    let setting: BuilderLimit = 'auto'
    const setBuilderLimit = vi.fn((value: BuilderLimit) => { setting = value; return setting })
    home.ctx.provide('work')
    home.ctx.set('work', {
      states: () => [],
      builderStatus: () => ({ setting }),
      setBuilderLimit,
    } as never)
    const nodeId = await linkTo(laptop, home)
    const call = createApi(laptop.ctx, windowHost).handlers['nodes.call']!
    await until(() => laptop.ctx.nodes.list()[0]?.builderLimitEditable === true)
    await expect(call(nodeId, 'nodes.setBuilderLimit', [4])).resolves.toBe(4)
    await expect(call(nodeId, 'nodes.builderStatus', [])).resolves.toEqual({ setting: 4 })
    await expect(call(nodeId, 'nodes.setBuilderLimit', [26])).rejects.toThrow('Choose Auto or 1 to 25 builder runs.')
    const phoneCall = createApi(laptop.ctx, paired('Phone', 'act')).handlers['nodes.call']!
    expect(() => phoneCall(nodeId, 'nodes.setBuilderLimit', [2])).toThrow(NOT_FROM_A_DEVICE)
    await expect(laptop.ctx.nodes.call(nodeId, 'nodes.setBuilderLimit', [2], BY_ITSELF)).rejects.toThrow()

    const remote = home.remote!
    remote.setLinkPermission(remote.status().devices[0]!.id, { agents: 'all', projects: 'all', may: ['see state'] })
    await expect(call(nodeId, 'nodes.setBuilderLimit', [2])).rejects.toThrow('not allowed to change folders and settings')
    await until(() => laptop.ctx.nodes.list()[0]?.builderLimitEditable === false)
    await expect(call(nodeId, 'nodes.builderStatus', [])).resolves.toEqual({ setting: 4 })
    expect(setBuilderLimit).toHaveBeenCalledExactlyOnceWith(4)
  })

  it('reads ten-minute load history here and through a linked computer as a paired viewer', async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    await home.ctx.plugin(nodeLoad, { appLoad: undefined })
    const latest: NodeLoadSample = {
      at: Date.now(), cpuBusy: 42, cores: 8, loadAverage: [3, 2, 1],
      memoryUsedBytes: 1_000_000, memoryFreePercent: 20,
      app: { cpuPercent: 2, memoryBytes: 2048 },
      work: { agents: 1, checks: 0, reviews: 0, merges: 0, queued: 0 },
    }
    const history = { latest, series: [{ ...latest, at: latest.at - 2000, cpuBusy: 50 }, latest] }
    const capacity = { cores: 8, limit: 2, running: 1, setting: 2 }
    home.ctx.provide('work')
    home.ctx.set('work', { builderStatus: () => capacity, load: () => latest.work, states: () => [] } as never)
    const read = vi.spyOn(home.ctx.nodeLoad, 'read').mockImplementation(since => since === undefined ? history : { latest, series: [latest] })
    const nodeId = await linkTo(laptop, home)
    const device = paired('Tablet', 'view')
    expect(await createApi(home.ctx, device).handlers['nodes.load']!()).toEqual(history)
    const call = createApi(laptop.ctx, device).handlers['nodes.call']!
    expect(await call(nodeId, 'nodes.load', [])).toEqual(history)
    expect(await call(nodeId, 'nodes.builderStatus', [])).toEqual(capacity)
    const since = latest.at - 2000
    expect(await call(nodeId, 'nodes.load', [since])).toEqual({ latest, series: [latest] })
    expect(read).toHaveBeenLastCalledWith(since)
    await expect(laptop.ctx.nodes.call(nodeId, 'nodes.watchLoad', [true], AT_THE_WINDOW)).rejects.toThrow('cannot be done through another computer')
  })

  it('refuses cleanup starts from linked computers and devices, and lets them read cleanup status', async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    const tidy = vi.fn(async () => 0)
    const housekeeping = new Housekeeping({
      dataDir: home.dataDir, workFolder: new WorkFolder(home.dataDir), temporaryFolder: home.dataDir, busy: () => false, repos: () => [],
      expiredProofImages: () => [], keepBranch: () => false, tidy, log: () => {},
    })
    home.ctx.provide('housekeeping')
    home.ctx.set('housekeeping', housekeeping)
    const nodeId = await linkTo(laptop, home)
    const call = createApi(laptop.ctx, windowHost).handlers['nodes.call']!
    const linkCall = vi.spyOn(NodeLink.prototype, 'call')
    await expect(call(nodeId, 'nodes.cleanupStatus', [])).resolves.toBeUndefined()
    const wire = linkCall.mock.contexts[linkCall.mock.calls.findIndex(([method]) => method === 'nodes.cleanupStatus')] as NodeLink
    await expect(call(nodeId, 'nodes.cleanUp', ['start'])).rejects.toThrow('cannot be done through another computer')
    for (const asking of [AT_THE_WINDOW, BY_ITSELF, PHONE]) {
      await expect(wire.call('nodes.cleanUp', ['start'], asking)).rejects.toThrow('not allowed to clean up this computer')
      const peer = createApi(home.ctx, { ...windowHost, local: false, peer: 'linked', asking }).handlers
      expect(() => peer['nodes.cleanUp']!('start')).toThrow(NOT_FROM_A_DEVICE)
      expect(() => peer['nodes.call']!(nodeId, 'nodes.cleanUp', ['start'])).toThrow(NOT_FROM_A_DEVICE)
    }
    const phone = createApi(home.ctx, paired('Phone', 'act')).handlers
    expect(() => phone['nodes.cleanUp']!('start')).toThrow(NOT_FROM_A_DEVICE)
    expect(tidy).not.toHaveBeenCalled()

    const local = createApi(home.ctx, windowHost).handlers
    expect(local['nodes.cleanUp']!('start')).toEqual({ status: 'running' })
    await until(() => housekeeping.cleanupStatus()?.status === 'done')
    await expect(call(nodeId, 'nodes.cleanupStatus', [])).resolves.toMatchObject({ status: 'done', freedBytes: expect.any(Number) })
    expect(tidy).toHaveBeenCalledExactlyOnceWith(expect.any(Number), false)
  })

  it('says the window, the paired device with what it may do, or the app itself, as each one asks', async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    const builder = home.ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    const calls = sent()
    const nodeId = await linkTo(laptop, home)
    // What the laptop reads by itself when the link opens.
    await until(() => calls.some(each => each.method === 'runtimes.list'))
    expect(calls.filter(each => ['nodes.self', 'bots.list', 'runtimes.list'].includes(each.method)).every(each => each.asking === BY_ITSELF)).toBe(true)
    calls.length = 0

    const ask = async (host: ApiHost, method: string, ...args: unknown[]): Promise<unknown> => createApi(laptop.ctx, host).handlers['nodes.call']?.(nodeId, method, args)
    await ask(windowHost, 'bots.list')
    await ask(paired('Phone', 'act'), 'bots.list')
    await ask(paired('Tablet', 'view'), 'bots.list')
    // A name longer than a statement carries is cut, and one with a line break is made one line, so the other
    // computer still reads it: it answers, and does not refuse the call for the name.
    expect(await ask(paired('P'.repeat(200), 'act'), 'bots.list')).toHaveLength(home.ctx.bots.list().length)
    expect(await ask(paired('Kitchen\ntablet\u2028 ', 'act'), 'bots.list')).toHaveLength(home.ctx.bots.list().length)
    expect(await ask(paired('\n', 'act'), 'bots.list')).toHaveLength(home.ctx.bots.list().length)
    expect(calls.map(each => each.asking)).toEqual([
      AT_THE_WINDOW, PHONE, LOOKING,
      { for: { kind: 'person', device: 'P'.repeat(80) }, scope: 'act' },
      { for: { kind: 'person', device: 'Kitchen tablet' }, scope: 'act' },
      { for: { kind: 'person', device: 'a paired device' }, scope: 'act' },
    ])

    // A message written from a phone waits with who wrote it, and goes with it.
    calls.length = 0
    createApi(laptop.ctx, paired('Phone', 'act')).handlers['nodes.send']?.(nodeId, builder.id, 'hello from the phone')
    await until(() => home.ctx.chats.history(builder.id).some(message => message.role === 'assistant'))
    expect(calls.find(each => each.method === 'chats.send')?.asking).toEqual(PHONE)
  })

  it('keeps who wrote a message that waits for a computer that is away', async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    const builder = home.ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    const nodeId = await linkTo(laptop, home)
    await home.remote?.dispose()
    await until(() => laptop.ctx.nodes.list()[0]?.state !== 'online')
    const queued = laptop.ctx.nodes.send(nodeId, builder.id, 'written on the plane', PHONE)
    expect(queued.asking).toEqual(PHONE)
    // Kept where the messages wait, so it holds after the app restarts.
    const saved = JSON.parse(readFileSync(join(laptop.dataDir, 'nodes', nodeId, 'outbox.json'), 'utf8')) as Array<{ text: string; asking?: Asking }>
    expect(saved).toMatchObject([{ text: 'written on the plane', asking: PHONE }])
    // The list every device and computer that may look gets shows the message, and not which device wrote it.
    const shown = laptop.ctx.nodes.list()[0]?.queued[0]
    expect(shown).toMatchObject({ text: 'written on the plane', state: 'waiting' })
    expect(shown).not.toHaveProperty('asking')
  })
})
