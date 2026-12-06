import { linkComputers } from './link-fixture'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { createApi, type ApiHost } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { fileBox } from '../src/main/core/file-box'
import { Housekeeping } from '../src/main/core/housekeeping'
import { hashOf, Knowledge, syncPath } from '../src/main/core/knowledge'
import { decryptNote, isEncryptedNote } from '../src/main/core/knowledge-crypto'
import { knowledgeScopeKeyRef, restoreScopeRecoveryKey, setKnowledgeScopePrivacy } from '../src/main/core/knowledge-keys'
import { SAVE_RECOVERY_COPY } from '../src/main/core/knowledge-recovery'
import { PRIVATE_SCOPE_SYNC_VERSION, pendingPrivateRemovals } from '../src/main/core/knowledge-privacy'
import { KnowledgeSync, knowledgeRelayCodec, pruneKnowledgeSyncObjects } from '../src/main/core/knowledge-sync'
import { KNOWLEDGE_LABELS_VERSION, mergeNote, planSync, type SyncEntry } from '../src/main/core/knowledge/sync'
import { Log } from '../src/main/core/log'
import { nodeEncryptionKey, signedBy, type SealedNodeFrame } from '../src/main/core/node-key'
import { Nodes } from '../src/main/core/nodes'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { sharedData } from './shared-data'
import { Secrets } from '../src/main/core/secrets'
import { WorkFolder } from '../src/main/core/work-folder'
import { RemoteAccess, SimulatedKnowledgeRelay } from '../src/main/remote'
import { freePort } from './free-port'
import { LINK_ACTIONS, type LinkPermission, type NodeUnlinkCleanup } from '../src/shared/contract'
import { linkCall, linkGrants } from '../src/main/link-permission'
import { AT_THE_WINDOW, BY_ITSELF } from '../src/shared/initiator'
import { businessScope } from '../src/shared/knowledge-privacy'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, rmSync: vi.fn(fs.rmSync) }
})

const entry = (id: string, hash: string, path = `${id}.md`, deleted = false): SyncEntry => ({ id, path, hash, ...(deleted ? { deleted } : {}) })
const map = (...entries: SyncEntry[]): Map<string, SyncEntry> => new Map(entries.map(item => [item.id, item]))
const seed = [...Array(11).fill('abandon'), 'about'].join(' ')

describe('deciding each note', () => {
  it('takes the side that changed, merges when both did, and lets an edit beat a delete', () => {
    const base = map(entry('same', 'h1'), entry('mine', 'h1'), entry('theirs', 'h1'), entry('both', 'h1'), entry('editdel', 'h1'), entry('gone', 'h1'))
    const local = map(entry('same', 'h1'), entry('mine', 'h2'), entry('theirs', 'h1'), entry('both', 'h2'), entry('editdel', 'h1', 'editdel.md', true), entry('gone', '', 'gone.md', true), entry('new-here', 'h9'))
    const remote = map(entry('same', 'h1'), entry('mine', 'h1'), entry('theirs', 'h3'), entry('both', 'h3'), entry('editdel', 'h4'), entry('new-there', 'h8'))
    const steps = Object.fromEntries(planSync(local, remote, base).map(step => [step.id, step.kind]))
    // `gone` was deleted here and the other side no longer lists it: gone on both, nothing to do.
    expect(steps).toEqual({ same: 'same', mine: 'push', theirs: 'pull', both: 'merge', editdel: 'pull', gone: 'same', 'new-here': 'push', 'new-there': 'pull' })
    // A rename on one side is a change on that side.
    expect(planSync(map(entry('n', 'h1', 'Moved.md')), map(entry('n', 'h1', 'n.md')), map(entry('n', 'h1', 'n.md')))[0]?.kind).toBe('push')
  })

  it('merges edits in different places, the frontmatter key by key, and reports edits to the same lines', () => {
    const base = '---\nperkos-id: x\nupdated: 2026-11-08T10:00:00.000Z\n---\nIntro.\n\nMiddle.\n\nEnd.\n'
    const mine = '---\nperkos-id: x\nupdated: 2026-11-08T11:00:00.000Z\n---\nIntro, sharper.\n\nMiddle.\n\nEnd.\n'
    const theirs = '---\nperkos-id: x\nupdated: 2026-11-08T12:00:00.000Z\ncategory: Decisions\n---\nIntro.\n\nMiddle.\n\nEnd, with a date.\n'
    const merged = mergeNote(mine, base, theirs)
    expect(merged).toEqual({ clean: true, content: '---\nperkos-id: x\nupdated: 2026-11-08T12:00:00.000Z\ncategory: Decisions\n---\nIntro, sharper.\n\nMiddle.\n\nEnd, with a date.\n' })
    expect(mergeNote(mine, base, mine.replace('Intro, sharper.', 'Intro, other.')).clean).toBe(false)
  })

  it('keeps a synced path inside its folder', () => {
    expect(syncPath('People/Ana.md')).toBe('People/Ana.md')
    for (const path of ['../escape.md', '/etc/passwd.md', 'People/../../x.md', '.obsidian/workspace.md', '_index.md', 'Nested/_index.md', 'notes.txt', '']) expect(syncPath(path), path).toBeUndefined()
  })
})

interface Machine { ctx: Context; dataDir: string; remote?: RemoteAccess; port: number }
const machines: Machine[] = []

async function machine(serve: boolean, useSocket = true, dataDir = mkdtempSync(join(tmpdir(), 'perkos-ksync-'))): Promise<Machine> {
  const ctx = new Context()
  const { available, encrypt, decrypt } = fileBox(dataDir)
  await ctx.plugin(Secrets, { dataDir, box: { available, encrypt, decrypt } })
  await ctx.plugin(Nodes, { dataDir, link: { retryMinMs: 40, retryMaxMs: 150, silenceMs: 2000 } })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
  await ctx.plugin(Log, { dataDir })
  await ctx.plugin(KnowledgeSync)
  const made: Machine = { ctx, dataDir, port: useSocket ? await freePort() : 0 }
  if (serve) {
    made.remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port: made.port })
    await made.remote.enable()
  }
  machines.push(made)
  return made
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 15))
  if (!check()) throw new Error('timed out waiting')
}

/** A laptop linked to a home node, with the automatic syncs settled. */
async function pair(laptopServes = false): Promise<{ laptop: Machine; home: Machine; homeId: string }> {
  const home = await machine(true)
  const laptop = await machine(laptopServes)
  const node = await linkComputers(laptop.ctx.nodes, home.remote!)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  await laptop.ctx.knowledgeSync.sync(node.id)
  return { laptop, home, homeId: node.id }
}

/** Exercise dispatch and link filtering with isolated runtimes and an in-process transport. */
async function inProcessPair(ownerInitiates = false) {
  const [laptop, home] = await Promise.all([machine(false, false), machine(false, false)])
  const [laptopId, homeId] = ownerInitiates ? ['fixture-b', 'fixture-a'] : ['fixture-a', 'fixture-b']
  const full: LinkPermission = { agents: 'all', projects: 'all', may: [...LINK_ACTIONS], givenAt: Date.now(), givenBy: 'fixture', completed: 0 }
  let homeGrant = full
  const wire = (from: Machine, id: string, to: Machine, peer: string, permission: () => LinkPermission, incoming: () => LinkPermission) => {
    const self = { ...from.ctx.nodes.self(), id, name: id }
    vi.spyOn(from.ctx.nodes, 'self').mockReturnValue(self)
    vi.spyOn(from.ctx.nodes, 'list').mockReturnValue([{ id: peer, name: peer, url: '', state: 'online', encrypted: true, linkedAt: 0, queued: [] }])
    vi.spyOn(from.ctx.nodes, 'hasOutgoingLink').mockImplementation(nodeId => nodeId === peer)
    linkGrants.set(from.ctx.root, nodeId => nodeId === peer ? incoming() : undefined)
    const deliver: typeof from.ctx.nodes.call = async (nodeId, method, args, asking) => {
      if (nodeId !== peer) throw new Error('Unknown fixture computer.')
      const rule = linkCall(to.ctx, permission(), method, args)
      if (!rule.allowed) throw new Error(`This computer is not allowed to ${rule.action} here.`)
      const api = createApi(to.ctx, { local: false, peer: id, asking, pickFolder: async () => undefined, openExternal: async () => undefined })
      const handler = api.handlers[method]
      if (handler === undefined) throw new Error(`Unknown call ${method}.`)
      const result = await handler(...args)
      return (rule.filter === undefined ? result : rule.filter(result)) ?? null
    }
    vi.spyOn(from.ctx.nodes, 'sharingFrom').mockImplementation(nodeId => {
      const { agents, projects } = permission()
      return nodeId === peer ? { agents, projects, syncWrites: permission() === full } : undefined
    })
    const calls = vi.spyOn(from.ctx.nodes, 'call').mockImplementation(deliver)
    return { calls, deliver }
  }
  const laptopLink = wire(laptop, laptopId, home, homeId, () => homeGrant, () => full)
  wire(home, homeId, laptop, laptopId, () => full, () => homeGrant)
  return { laptop, home, laptopId, homeId, laptopLink, restrictHome: () => { homeGrant = { ...full, agents: [], projects: [], may: ['see state'] } } }
}

function fixtureProject(owner: Machine, other: Machine): string {
  const project = owner.ctx.projects.create({ name: 'Fixture project', orgId: owner.ctx.orgs.defaultOrg().id })
  other.ctx.projects.adopt({ id: project.id, name: project.name })
  return `project:${project.id}`
}

const titles = (m: Machine, scopeId: string): string[] => m.ctx.knowledge.notes(scopeId).map(note => note.title).sort()
const desktop = (m: Machine) => createApi(m.ctx, { local: true, ...(m.remote === undefined ? {} : { remote: m.remote }), pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
const bodyOf = (m: Machine, scopeId: string, title: string): string => {
  const note = m.ctx.knowledge.notes(scopeId).find(each => each.title === title)
  return note === undefined ? '' : m.ctx.knowledge.read(scopeId, note.id).body
}
const privateObject = (m: Machine, peer: string, scopeId: string, hash: string) =>
  join(m.ctx.knowledge.syncDir, 'private-history', hashOf(peer), encodeURIComponent(scopeId), hash.slice(0, 2), hash)

function failPeerFolderRemoval(laptop: Machine, homeId: string, offer: NodeUnlinkCleanup): void {
  const peer = join(laptop.ctx.knowledge.syncDir, 'peers', homeId)
  const rm = vi.mocked(rmSync)
  const remove = rm.getMockImplementation()!
  rm.mockImplementation((path, options) => {
    if (path === peer) throw new Error('Cannot remove peer folder')
    remove(path, options)
  })
  try {
    expect(() => desktop(laptop)['nodes.cleanUnlinkedKnowledge']?.(homeId, offer.revision)).toThrow('Cannot remove peer folder')
  } finally {
    rm.mockReset()
  }
}

afterEach(async () => {
  for (const each of machines.splice(0)) {
    await each.remote?.dispose()
    await each.ctx.fiber.dispose()
    rmSync(each.dataDir, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})

describe('knowledge frames through the simulated relay', () => {
  async function endpoint({ ctx }: Machine) {
    const key = (await nodeEncryptionKey(ctx.secrets, false))!
    const id = ctx.nodes.self().id
    const identity = ctx.nodes.key!
    return { local: { id, identity, encryption: key.privateKey }, peer: { id, identity: identity.jwk, encryption: key.jwk } }
  }

  it('binds the ciphertext to the receiving key, sender identity, frame ID, expiry and route', async () => {
    const newEndpoint = async () => endpoint(await machine(false, false))
    const [sender, receiver, other] = await Promise.all([newEndpoint(), newEndpoint(), newEndpoint()])
    const send = knowledgeRelayCodec(sender.local, receiver.peer)
    const receive = knowledgeRelayCodec(receiver.local, sender.peer)
    const request = Buffer.from('Texto de prueba ámbar 896')
    const { id, wire } = await send.seal(request)
    const opened = await receive.open(wire)
    expect(opened.id).toBe(id)
    expect(Buffer.from(opened.body)).toEqual(request)

    const wrongRecipient = knowledgeRelayCodec({ ...receiver.local, encryption: other.local.encryption }, sender.peer)
    const wrongIdentity = knowledgeRelayCodec(receiver.local, { ...sender.peer, identity: other.peer.identity })
    const wrongRoute = knowledgeRelayCodec(receiver.local, { ...sender.peer, id: other.local.id })
    for (const codec of [wrongRecipient, wrongIdentity, wrongRoute]) await expect(codec.open(wire)).rejects.toThrow('could not be authenticated')

    const bytes = Buffer.from(wire)
    const proofEnd = 2 + bytes.readUInt16BE()
    const type = 'perkos-knowledge-relay+jwt'
    const claims = signedBy(bytes.toString('utf8', 2, proofEnd), sender.peer.identity, type)!
    const replaced = (proof: string) => {
      const length = Buffer.alloc(2)
      length.writeUInt16BE(Buffer.byteLength(proof))
      return Buffer.concat([length, Buffer.from(proof), bytes.subarray(proofEnd)])
    }
    for (const changed of [{ id: 'dddddddd-dddd-4ddd-addd-dddddddddddd' }, { expiresAt: opened.expiresAt - 1 }]) {
      // Sign the changed header so the open reaches HPKE's associated-data check.
      await expect(receive.open(replaced(sender.local.identity.sign(type, { ...claims, ...changed })))).rejects.toThrow('could not be authenticated')
    }
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1
    await expect(receive.open(bytes)).rejects.toThrow('could not be authenticated')
    await expect(receive.open(wire.subarray(0, 31))).rejects.toThrow('Invalid sealed node frame')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(opened.expiresAt)
    try { await expect(receive.open(wire)).rejects.toThrow('expired') } finally { clock.mockRestore() }
  })

  it('syncs both ways without a direct socket and replays a lost apply acknowledgement after receiver restart', async () => {
    const { laptop, home, homeId } = await pair(true)
    const directCalls = vi.spyOn(laptop.ctx.nodes, 'call')
    const outgoing = join(laptop.dataDir, 'nodes.json')
    const incoming = join(home.dataDir, 'devices.json')
    const signed = (file: string) => JSON.parse(readFileSync(file, 'utf8'))[0]?.encryptionKeySigned === true
    await until(() => signed(outgoing) && signed(incoming))
    await home.remote!.disable()
    await until(() => !laptop.ctx.nodes.onlineIds().includes(homeId))
    directCalls.mockClear()

    const log = vi.fn<(entry: { frames: number; bytes: number }) => void>()
    const cloud = vi.fn<(frame: Uint8Array) => void>()
    const relay = new SimulatedKnowledgeRelay(log, cloud)
    laptop.remote!.connectKnowledgeRelay(relay, [homeId])
    home.remote!.connectKnowledgeRelay(relay)

    const homeIdentity = await endpoint(home)
    const laptopIdentity = await endpoint(laptop)
    const unrelated = await endpoint(await machine(false, false))
    const receive = knowledgeRelayCodec(homeIdentity.local, laptopIdentity.peer)
    const receiveReply = knowledgeRelayCodec(laptopIdentity.local, homeIdentity.peer)
    const wrongRecipient = knowledgeRelayCodec({ ...homeIdentity.local, encryption: unrelated.local.encryption }, laptopIdentity.peer)
    const wrongReplyRecipient = knowledgeRelayCodec({ ...laptopIdentity.local, encryption: unrelated.local.encryption }, homeIdentity.peer)
    const pushBody = 'Texto que sube por el relay ámbar 896'
    const pullBody = 'Texto que baja por el relay turquesa 896'
    const pushed = laptop.ctx.knowledge.write('global', { title: 'Pushed over relay', body: pushBody })
    home.ctx.knowledge.write('global', { title: 'Pulled over relay', body: pullBody })
    const apply = vi.spyOn(home.ctx.knowledge, 'syncApply')
    const exchange = relay.exchange.bind(relay)
    let restartedApply: typeof apply | undefined
    let lost: { request: SealedNodeFrame; reply: SealedNodeFrame } | undefined
    let readReply: SealedNodeFrame | undefined
    let retried = false
    vi.spyOn(relay, 'exchange').mockImplementation(async (sender, recipient, wire) => {
      const response = await exchange(sender, recipient, wire)
      const { body } = await receive.open(wire)
      const { method } = JSON.parse(Buffer.from(body).toString('utf8'))
      if (method === 'knowledge.sync.read') readReply = response
      if (method !== 'knowledge.sync.apply') return response
      if (lost !== undefined) {
        expect(wire).toEqual(lost.request)
        expect(response).toEqual(lost.reply)
        retried = true
        return response
      }
      expect(apply).toHaveBeenCalledOnce()
      expect(bodyOf(home, 'global', 'Pushed over relay').trimEnd()).toBe(pushBody)
      lost = { request: wire, reply: response }
      await home.remote!.dispose()
      home.remote = undefined
      await home.ctx.fiber.dispose()
      machines.splice(machines.indexOf(home), 1)
      const restarted = await machine(false, false, home.dataDir)
      restarted.remote = new RemoteAccess(restarted.ctx, { dataDir: restarted.dataDir, webRoot: join(restarted.dataDir, 'web') })
      restarted.remote.connectKnowledgeRelay(relay)
      restartedApply = vi.spyOn(restarted.ctx.knowledge, 'syncApply')
      expect(restarted.ctx.knowledge.read('global', pushed.id).body.trimEnd()).toBe(pushBody)
      throw new Error('Lost relay acknowledgement.')
    })

    await expect(laptop.ctx.knowledgeSync.sync(homeId)).resolves.toContainEqual({ scopeId: 'global', pulled: 1, pushed: 1, merged: 0, conflicts: 0 })
    expect(retried).toBe(true)
    expect(restartedApply).not.toHaveBeenCalled()
    expect(bodyOf(laptop, 'global', 'Pulled over relay').trimEnd()).toBe(pullBody)
    expect(directCalls.mock.calls.filter(([id, method]) => id === homeId && method.startsWith('knowledge.sync.'))).toEqual([])

    // Capture matching observations before async assertions let another sync run.
    const copies = cloud.mock.calls.map(([frame]) => frame)
    const metering = log.mock.calls.slice()
    expect(copies).toContainEqual(new Uint8Array(lost!.request))
    expect(copies).toContainEqual(new Uint8Array(lost!.reply))
    expect(copies).toContainEqual(new Uint8Array(readReply!))
    await expect(wrongRecipient.open(lost!.request)).rejects.toThrow('could not be authenticated')
    await expect(wrongReplyRecipient.open(readReply!)).rejects.toThrow('could not be authenticated')
    const opened = await receive.open(lost!.request)
    expect(Buffer.from(opened.body).toString('utf8')).toContain(pushBody)
    expect(Buffer.from((await receiveReply.open(readReply!)).body).toString('utf8')).toContain(pullBody)
    const response = await receiveReply.open(lost!.reply)
    expect(JSON.parse(Buffer.from(response.body).toString('utf8'))).toEqual({ requestId: opened.id, result: null })
    for (const copy of copies) {
      expect(copy.buffer.byteLength).toBe(copy.byteLength)
      for (const marker of [pushBody, pullBody, 'knowledge.sync.apply']) expect(Buffer.from(copy).includes(marker)).toBe(false)
    }
    expect(metering).toEqual(copies.map(copy => [{ frames: 1, bytes: copy.byteLength }]))
  })

  it('requires the signed encryption key learned through link bootstrap', async () => {
    const { laptop, homeId } = await pair(true)
    const outgoing = join(laptop.dataDir, 'nodes.json')
    const links = JSON.parse(readFileSync(outgoing, 'utf8'))
    delete links[0].encryptionKeySigned
    writeFileSync(outgoing, JSON.stringify(links))
    const log = vi.fn()
    laptop.remote!.connectKnowledgeRelay(new SimulatedKnowledgeRelay(log), [homeId])
    await expect(laptop.ctx.knowledgeSync.sync(homeId)).rejects.toThrow('active link with a signed encryption key')
    expect(log).not.toHaveBeenCalled()
  })
})

describe('Private key recovery over pinned links', () => {
  const scope = { kind: 'scope', id: 'global' } as const
  const ref = knowledgeScopeKeyRef(scope.id)
  const localRecovery = (m: Machine, confirmPrivateRecoveryIdentity?: ApiHost['confirmPrivateRecoveryIdentity']) =>
    createApi(m.ctx, { local: true, confirmPrivateRecoveryIdentity, pickFolder: async () => undefined,
      openExternal: async () => undefined }).handlers['nodes.call']!
  const restart = async (m: Machine) => {
    await m.ctx.fiber.dispose()
    machines.splice(machines.indexOf(m), 1)
    return machine(false, true, m.dataDir)
  }

  it.each(['scope key', 'keychain'] as const)('restores encrypted notes after losing the %s and restarting', async lost => {
    const { laptop, home, homeId } = await pair()
    const holder = home.remote!
    const consent = vi.fn(async () => true)
    holder.confirmRecoveryAtWindow = consent
    const originalId = laptop.ctx.nodes.self().id
    const originalIdentity = laptop.ctx.nodes.key?.thumbprint
    const note = laptop.ctx.knowledge.write(scope.id, { title: 'Private fixture', body: 'Recover these synthetic notes.' })
    await setKnowledgeScopePrivacy(laptop.ctx, scope.id, 'private', { surface: 'window', confirm: () => true })
    const body = bodyOf(laptop, scope.id, 'Private fixture')
    const path = join(laptop.ctx.knowledge.dir, note.path)
    const ciphertext = readFileSync(path, 'utf8')
    expect(isEncryptedNote(ciphertext)).toBe(true)
    await until(() => laptop.ctx.nodes.privateRecoveryComputers().some(node => node.id === homeId))
    await localRecovery(laptop)('', 'knowledge.saveRecoveryCopy', [scope.id, homeId])
    expect(consent).toHaveBeenCalledWith('save', scope.id, expect.objectContaining({ id: originalId, fingerprint: expect.any(String) }), expect.any(AbortSignal))

    if (lost === 'keychain') {
      await laptop.ctx.nodes.unlink(homeId)
      writeFileSync(join(laptop.dataDir, '.secret-key'), randomBytes(32))
    } else {
      laptop.ctx.secrets.delete(ref)
    }
    let restarted = await restart(laptop)
    const authorizeIdentity = vi.fn(async () => true)
    expect(restarted.ctx.nodes.self().id).toBe(originalId)
    expect(await restarted.ctx.secrets.get(ref)).toBeUndefined()
    expect(() => restarted.ctx.knowledge.noteFile(scope.id, path)).toThrow('could not be opened')
    expect(() => restarted.ctx.knowledge.write(scope.id, { title: 'Must not be written', body: 'Synthetic Private content.' })).toThrow('could not be opened')
    await expect(restoreScopeRecoveryKey(restarted.ctx, scope.id, randomBytes(32))).rejects.toThrow('does not match')
    if (lost === 'keychain') {
      expect(restarted.ctx.nodes.key).toBeUndefined()
      await expect(localRecovery(restarted)('', 'knowledge.prepareRecoveryIdentity', [scope.id])).rejects.toThrow('not approved')
      await localRecovery(restarted, authorizeIdentity)('', 'knowledge.prepareRecoveryIdentity', [scope.id])
      expect(authorizeIdentity).toHaveBeenCalledOnce()
      expect(restarted.ctx.nodes.key).toBeUndefined()
      restarted = await restart(restarted)
      expect(restarted.ctx.nodes.key?.thumbprint).toBeDefined()
      expect(restarted.ctx.nodes.key?.thumbprint).not.toBe(originalIdentity)
      await linkComputers(restarted.ctx.nodes, holder)
    } else {
      expect(restarted.ctx.nodes.key?.thumbprint).toBe(originalIdentity)
    }
    await until(() => restarted.ctx.nodes.privateRecoveryComputers().some(node => node.id === homeId))
    const call = localRecovery(restarted)
    consent.mockResolvedValueOnce(false)
    await expect(call('', 'knowledge.recoverFromCopy', [scope.id, homeId])).rejects.toThrow('did not approve')
    expect(await restarted.ctx.secrets.get(ref)).toBeUndefined()

    await call('', 'knowledge.recoverFromCopy', [scope.id, homeId])
    expect(bodyOf(restarted, scope.id, 'Private fixture')).toBe(body)
    expect(readFileSync(path, 'utf8')).toBe(ciphertext)
    expect(await restarted.ctx.secrets.get(ref)).toBeDefined()
    await expect(call('', 'knowledge.recoverFromCopy', [scope.id, homeId])).rejects.toThrow('does not need')
  })

  it('only keeps the backup for its intended holder and refuses altered envelopes before prompting', async () => {
    const { laptop, home, homeId } = await pair()
    const other = await machine(true)
    const otherId = (await linkComputers(laptop.ctx.nodes, other.remote!)).id
    await setKnowledgeScopePrivacy(laptop.ctx, scope.id, 'private', { surface: 'window', confirm: () => true })
    await until(() => laptop.ctx.nodes.privateRecoveryComputers().length === 2)
    const allowHome = vi.fn(async () => true)
    const allowOther = vi.fn(async () => true)
    home.remote!.confirmRecoveryAtWindow = allowHome
    other.remote!.confirmRecoveryAtWindow = allowOther
    const calls = vi.spyOn(laptop.ctx.nodes, 'callPrivateRecovery')
    await localRecovery(laptop)('', 'knowledge.saveRecoveryCopy', [scope.id, homeId])
    const sent = calls.mock.calls.find(([, method]) => method === SAVE_RECOVERY_COPY)![2]
    const { enc, ct } = sent[1] as { enc: string; ct: string }
    await expect(laptop.ctx.nodes.callPrivateRecovery(laptop.ctx.nodes.privateRecoveryPeer(otherId), SAVE_RECOVERY_COPY, sent))
      .rejects.toThrow('could not be authenticated')
    const changed = (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1)
    await expect(laptop.ctx.nodes.callPrivateRecovery(laptop.ctx.nodes.privateRecoveryPeer(homeId), SAVE_RECOVERY_COPY, [scope.id, { enc, ct: changed }]))
      .rejects.toThrow('could not be authenticated')
    expect(allowHome).toHaveBeenCalledOnce()
    expect(allowOther).not.toHaveBeenCalled()
    expect(() => localRecovery(laptop)(homeId, SAVE_RECOVERY_COPY, sent)).toThrow('local Knowledge window')
  })
})

describe('bounded Private project repair (in-process links)', () => {
  it('rejects Open and Trusted for received Private copies and still labels local notes', async () => {
    const { laptop, home, laptopId, homeId } = await inProcessPair()
    const scope = fixtureProject(home, laptop)
    const note = home.ctx.knowledge.write(scope, { title: 'Transferred', body: 'Private instructions.' })
    const local = laptop.ctx.knowledge.write(scope, { title: 'Local instructions', body: 'Written here.' })
    home.ctx.knowledge.setPrivacy({ kind: 'scope', id: scope }, 'private')
    desktop(home)['knowledge.setPrivateSync']!(scope, [laptopId])
    await laptop.ctx.knowledgeSync.sync(homeId)

    const { knowledge } = laptop.ctx
    const setLabel = desktop(laptop)['knowledge.setPrivacy']!
    const target = { kind: 'note', id: note.id }
    const received = knowledge.read(scope, note.id)
    expect(knowledge.privacyFilter('free')(received)).toBe(false)
    setLabel(target, 'private')
    for (const label of ['open', 'trusted'] as const) {
      expect(() => setLabel(target, label)).toThrow('Private copy from another computer')
      expect(knowledge.privacy().notes[note.id]).toBe('private')
      expect(setLabel({ kind: 'note', id: local.id }, label)).toMatchObject({ notes: { [local.id]: label } })
    }
  })

  it('reconciles a saved Private tombstone only with matching copy provenance', async () => {
    const { laptop, home, laptopId, homeId } = await inProcessPair()
    const scope = fixtureProject(home, laptop)
    const note = home.ctx.knowledge.write(scope, { title: 'Transferred', body: 'Private instructions.' })
    home.ctx.knowledge.setPrivacy({ kind: 'scope', id: scope }, 'private')
    desktop(home)['knowledge.setPrivateSync']!(scope, [laptopId])
    await laptop.ctx.knowledgeSync.sync(homeId)

    const { knowledge } = laptop.ctx
    const reviews = join(knowledge.syncDir, 'private-reviews', `${hashOf(scope)}.json`)
    const receipt = JSON.parse(readFileSync(reviews, 'utf8'))[note.id]
    expect(receipt).toMatchObject({ computer: { id: homeId }, received: { hash: expect.any(String) } })
    home.ctx.knowledge.remove(scope, note.id)
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(JSON.parse(readFileSync(reviews, 'utf8'))[note.id]).toEqual({ computer: receipt.computer })
    expect(isEncryptedNote(readFileSync(join(knowledge.dir, '.trash', note.path), 'utf8'))).toBe(true)

    const mismatched = { ...receipt, computer: { id: 'another-peer' } }
    writeFileSync(reviews, JSON.stringify({ [note.id]: mismatched }))
    knowledge.syncEntries(scope)
    expect(JSON.parse(readFileSync(reviews, 'utf8'))[note.id]).toEqual(mismatched)

    writeFileSync(reviews, JSON.stringify({ [note.id]: receipt }))
    knowledge.syncEntries(scope)
    expect(JSON.parse(readFileSync(reviews, 'utf8'))[note.id]).toEqual({ computer: receipt.computer })
  })

  it('cancels an advertised, unclaimed removal on reselect and rejects its generation', async () => {
    const { laptop, home, laptopId, homeId, laptopLink } = await inProcessPair()
    const scope = fixtureProject(home, laptop)
    const owner = desktop(home)
    const select = (ids: string[]) => owner['nodes.call']?.('', 'knowledge.setPrivateSync', [scope, ids])
    const note = home.ctx.knowledge.write(scope, { title: 'Transferred', body: 'Original instructions.' })
    const local = laptop.ctx.knowledge.write(scope, { title: 'Local instructions', body: 'Stay here.' })
    home.ctx.knowledge.setPrivacy({ kind: 'scope', id: scope }, 'private')
    const recipientBusiness = businessScope(laptop.ctx.projects.project(scope.slice('project:'.length))!.orgId)
    laptop.ctx.knowledge.setPrivacy({ kind: 'scope', id: recipientBusiness }, 'private')
    await expect(laptop.ctx.nodes.call(homeId, 'knowledge.notes', [scope], AT_THE_WINDOW)).resolves.toEqual([])
    await expect(laptop.ctx.nodes.call(homeId, 'knowledge.read', [scope, note.id], AT_THE_WINDOW)).rejects.toThrow('gone')
    await expect(laptop.ctx.nodes.call(homeId, 'knowledge.overview', [scope], AT_THE_WINDOW)).resolves.toBe('')
    await expect(laptop.ctx.nodes.call(homeId, 'knowledge.export', [scope], AT_THE_WINDOW)).resolves.not.toContain(note.title)
    select([laptopId])
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(laptop, scope)).toEqual([local.title, note.title])
    expect(titles(home, scope)).toEqual([note.title])
    expect(home.ctx.knowledge.privateScopeSync(scope).copies).toEqual({})
    laptop.ctx.knowledge.setPrivacy({ kind: 'scope', id: recipientBusiness }, 'open')
    expect(laptop.ctx.knowledge.privacy().scopes[scope]).toBe('private')
    expect(laptop.ctx.knowledge.privacyFilter(undefined)(note)).toBe(false)
    laptop.ctx.knowledge.write(scope, { id: note.id, title: note.title, body: 'Unsynced edits.' })

    select([])
    const [stale] = pendingPrivateRemovals(home.ctx.knowledge.syncDir, laptopId)
    expect(stale).toBeDefined()
    const call = laptopLink.deliver
    laptopLink.calls.mockImplementation(async (id, method, args, asking) => {
      const result = await call(id, method, args, asking)
      if (method === 'knowledge.sync.hello' && args.length === 1) select([laptopId])
      return result
    })
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(bodyOf(laptop, scope, note.title)).toBe('Unsynced edits.\n')
    expect(pendingPrivateRemovals(home.ctx.knowledge.syncDir, laptopId)).toEqual([])
    select([])
    const [current] = pendingPrivateRemovals(home.ctx.knowledge.syncDir, laptopId)
    expect(current?.offer).toBe(stale?.offer)
    expect(current?.generation).not.toBe(stale?.generation)
    for (const action of ['claim', 'acknowledge']) {
      await expect(call(homeId, 'knowledge.sync.hello', [PRIVATE_SCOPE_SYNC_VERSION, action, stale], BY_ITSELF))
        .resolves.toMatchObject({ privacyLabels: { accepted: false } })
    }
    await expect(call(homeId, 'knowledge.sync.hello', [PRIVATE_SCOPE_SYNC_VERSION, 'acknowledge', current], BY_ITSELF))
      .resolves.toMatchObject({ privacyLabels: { accepted: false } })
    expect(pendingPrivateRemovals(home.ctx.knowledge.syncDir, laptopId)).toEqual([current])
  })

  it('syncs and merges Private changes with each computer’s own key for its files and sync objects', async () => {
    const { laptop, home, laptopId, homeId } = await inProcessPair(true)
    const scope = fixtureProject(home, laptop)
    const knowledge = home.ctx.knowledge
    const original = { title: 'Orchard plans', body: 'Intro.\n\nMiddle.\n\nEnd.' }
    const note = knowledge.write(scope, original)
    const notePath = join(knowledge.dir, note.path)
    const approval = { surface: 'serve', confirm: () => true } as const
    await setKnowledgeScopePrivacy(home.ctx, scope, 'private', approval)
    await home.ctx.knowledgeSync.sync(laptopId)
    expect(titles(laptop, scope)).toEqual([])
    desktop(home)['knowledge.setPrivateSync']?.(scope, [laptopId])
    await home.ctx.knowledgeSync.sync(laptopId)
    expect(bodyOf(laptop, scope, note.title)).toBe(original.body + '\n')
    const receivedPath = join(laptop.ctx.knowledge.dir, laptop.ctx.knowledge.read(scope, note.id).path)
    expect(laptop.ctx.knowledge.privateSyncPolicy(scope, homeId, true, { mode: 'chosen', offer: 1 }).visible(note.id)).toBe(true)
    const [revision] = knowledge.syncRead(scope, [note.id])
    const hash = hashOf(revision!.content)
    const base = privateObject(home, laptopId, scope, hash)
    const replica = privateObject(laptop, homeId, scope, hash)
    const keyOf = async (machine: Machine) =>
      Buffer.from(JSON.parse((await machine.ctx.secrets.get(knowledgeScopeKeyRef(scope)))!).key, 'base64')
    const [homeKey, laptopKey] = await Promise.all([keyOf(home), keyOf(laptop)])
    expect(homeKey).not.toEqual(laptopKey)
    for (const [files, key, peerKey] of [[[notePath, base], homeKey, laptopKey], [[receivedPath, replica], laptopKey, homeKey]] as const) {
      for (const file of files) {
        const sealed = readFileSync(file, 'utf8')
        expect(isEncryptedNote(sealed)).toBe(true)
        expect(sealed).not.toContain(original.body)
        expect(decryptNote(key, scope, sealed, note.id).content).toBe(revision!.content)
        expect(() => decryptNote(peerKey, scope, sealed, note.id)).toThrow('could not be authenticated')
      }
    }

    knowledge.write(scope, { ...original, id: note.id, body: original.body.replace('Intro.', 'New introduction.') })
    laptop.ctx.knowledge.write(scope, { ...original, id: note.id, body: original.body.replace('End.', 'New ending.') })
    await home.ctx.knowledgeSync.sync(laptopId)
    const merged = 'New introduction.\n\nMiddle.\n\nNew ending.\n'
    expect(knowledge.read(scope, note.id).body).toBe(merged)
    expect(laptop.ctx.knowledge.read(scope, note.id).body).toBe(merged)
    expect(isEncryptedNote(readFileSync(notePath, 'utf8'))).toBe(true)
    expect(isEncryptedNote(readFileSync(receivedPath, 'utf8'))).toBe(true)
    const mergedHash = knowledge.syncEntries(scope).entries[0]!.hash
    expect(isEncryptedNote(readFileSync(privateObject(home, laptopId, scope, mergedHash), 'utf8'))).toBe(true)
    expect(isEncryptedNote(readFileSync(privateObject(laptop, homeId, scope, mergedHash), 'utf8'))).toBe(true)
    await setKnowledgeScopePrivacy(home.ctx, scope, 'open', approval)
    expect(readFileSync(base, 'utf8')).toBe(revision!.content)
    expect(readFileSync(notePath, 'utf8')).toContain(merged)
  })

  it.each([true, false])('rejects a first Private copy without a keychain and retries encrypted (owner initiates: %s)', async ownerInitiates => {
    const { laptop, home, laptopId, homeId } = await inProcessPair(ownerInitiates)
    const scope = fixtureProject(home, laptop)
    const note = home.ctx.knowledge.write(scope, { title: 'First copy', body: 'Keep this revision encrypted.' })
    await setKnowledgeScopePrivacy(home.ctx, scope, 'private', { surface: 'serve', confirm: () => true })
    desktop(home)['knowledge.setPrivateSync']?.(scope, [laptopId])
    const [revision] = home.ctx.knowledge.syncRead(scope, [note.id])
    const hash = hashOf(revision!.content)
    const [initiator, peer] = ownerInitiates ? [home, laptopId] : [laptop, homeId]
    const history = join(initiator.ctx.knowledge.syncDir, 'private-history', hashOf(peer), encodeURIComponent(scope))
    const keychain = vi.spyOn(laptop.ctx.secrets, 'available').mockResolvedValue(false)
    await expect(initiator.ctx.knowledgeSync.sync(peer)).rejects.toThrow('no system keychain')
    expect(vi.mocked(initiator.ctx.nodes.call).mock.calls.filter(([, method, args]) =>
      (method === 'knowledge.sync.read' || method === 'knowledge.sync.apply') && args[0] === scope)).toEqual([])
    expect(desktop(laptop)['knowledge.privateSync']?.(scope)).toMatchObject({
      label: 'open', failures: [{ id: homeId, message: expect.stringContaining('This computer has no system keychain') }],
    })
    expect(desktop(home)['knowledge.privateSync']?.(scope)).toMatchObject({
      failures: [{ id: laptopId, message: expect.stringContaining(`${laptopId} has no system keychain`) }],
    })
    expect(laptop.ctx.secrets.has(knowledgeScopeKeyRef(scope))).toBe(false)
    expect(laptop.ctx.knowledge.privacy().scopes[scope]).toBeUndefined()
    expect(laptop.ctx.knowledge.privateScopeSync(scope).copies).toEqual({})
    expect(existsSync(join(laptop.ctx.knowledge.dir, note.path))).toBe(false)
    expect(existsSync(history)).toBe(false)

    keychain.mockRestore()
    await initiator.ctx.knowledgeSync.sync(peer)
    const received = laptop.ctx.knowledge.read(scope, note.id)
    expect(received.body).toBe('Keep this revision encrypted.\n')
    expect(isEncryptedNote(readFileSync(join(laptop.ctx.knowledge.dir, received.path), 'utf8'))).toBe(true)
    for (const [machine, id] of [[home, laptopId], [laptop, homeId]] as const) {
      expect(isEncryptedNote(readFileSync(privateObject(machine, id, scope, hash), 'utf8'))).toBe(true)
      expect(desktop(machine)['knowledge.privateSync']?.(scope)).toMatchObject({ failures: [] })
    }
  })

  it('recovers an encrypted sync object when its note was installed before the cache write failed', async () => {
    const { laptop, home, laptopId, homeId } = await inProcessPair(true)
    const scope = fixtureProject(home, laptop)
    const note = home.ctx.knowledge.write(scope, { title: 'Retry first copy', body: 'Revision for retry.' })
    await setKnowledgeScopePrivacy(home.ctx, scope, 'private', { surface: 'serve', confirm: () => true })
    desktop(home)['knowledge.setPrivateSync']?.(scope, [laptopId])
    const [revision] = home.ctx.knowledge.syncRead(scope, [note.id])
    const hash = hashOf(revision!.content)
    const object = privateObject(laptop, homeId, scope, hash)
    const knowledge = laptop.ctx.knowledge
    const noteFile = knowledge.noteFile.bind(knowledge)
    const write = vi.spyOn(knowledge, 'noteFile').mockImplementation((scopeId, path, access) => {
      if (path === object) throw new Error('Could not save the sync object.')
      return noteFile(scopeId, path, access)
    })
    await expect(home.ctx.knowledgeSync.sync(laptopId)).rejects.toThrow('Could not save the sync object.')
    expect(bodyOf(laptop, scope, note.title)).toBe('Revision for retry.\n')
    expect(existsSync(object)).toBe(false)
    write.mockRestore()

    await home.ctx.knowledgeSync.sync(laptopId)
    expect(isEncryptedNote(readFileSync(object, 'utf8'))).toBe(true)
    expect(isEncryptedNote(readFileSync(privateObject(home, laptopId, scope, hash), 'utf8'))).toBe(true)
  })

  it('refuses to send Private contents on a link without TLS', async () => {
    const { laptop, home, laptopId, homeId, laptopLink } = await inProcessPair()
    const scope = fixtureProject(home, laptop)
    home.ctx.knowledge.write(scope, { title: 'Private draft', body: 'Keep this on the encrypted link.' })
    await setKnowledgeScopePrivacy(home.ctx, scope, 'private', { surface: 'serve', confirm: () => true })
    desktop(home)['knowledge.setPrivateSync']?.(scope, [laptopId])
    vi.mocked(laptop.ctx.nodes.list).mockReturnValue(laptop.ctx.nodes.list().map(node => ({ ...node, encrypted: false })))
    await expect(laptop.ctx.knowledgeSync.sync(homeId)).rejects.toThrow('requires an encrypted computer link')
    expect(laptopLink.calls.mock.calls.filter(([, method, args]) => method === 'knowledge.sync.read' && args[0] === scope)).toEqual([])
    expect(laptop.ctx.secrets.has(knowledgeScopeKeyRef(scope))).toBe(false)
    expect(titles(laptop, scope)).toEqual([])
  })

  it('keeps Private notes off peers that support choosing computers but cannot confirm a local key', async () => {
    const { laptop, home, laptopId, homeId, laptopLink } = await inProcessPair()
    const scope = fixtureProject(home, laptop)
    const open = fixtureProject(home, laptop)
    const note = home.ctx.knowledge.write(scope, { title: 'Private draft', body: 'Wait for key confirmation.' })
    home.ctx.knowledge.write(open, { title: 'Open draft', body: 'Share this revision.' })
    await setKnowledgeScopePrivacy(home.ctx, scope, 'private', { surface: 'serve', confirm: () => true })
    desktop(home)['knowledge.setPrivateSync']?.(scope, [laptopId])
    laptopLink.calls.mockImplementation((nodeId, method, args, asking) => method === 'knowledge.sync.hello'
      ? Promise.resolve({ id: homeId, privacyLabels: { version: KNOWLEDGE_LABELS_VERSION, privateScopes: PRIVATE_SCOPE_SYNC_VERSION } })
      : laptopLink.deliver(nodeId, method, args, asking))
    await expect(laptop.ctx.knowledgeSync.sync(homeId)).rejects.toThrow('confirms a local key')
    expect(titles(laptop, open)).toEqual(['Open draft'])
    expect(titles(laptop, scope)).toEqual([])

    await expect(laptopLink.deliver(homeId, 'knowledge.sync.read',
      [scope, [note.id], KNOWLEDGE_LABELS_VERSION, { mode: 'copy', offer: 1 }], BY_ITSELF)).rejects.toThrow('confirms a local key')
    const changes = home.ctx.knowledge.syncRead(scope, [note.id])
    await expect(home.ctx.nodes.call(laptopId, 'knowledge.sync.apply',
      [scope, changes, KNOWLEDGE_LABELS_VERSION, 'private', { mode: 'chosen', offer: 1 }], BY_ITSELF)).rejects.toThrow('confirms a local key')
    expect(laptop.ctx.secrets.has(knowledgeScopeKeyRef(scope))).toBe(false)
    expect(titles(laptop, scope)).toEqual([])
  })

  it('queues a selection after claim, retries a lost acknowledgement, and rejects old work after reauthorization', async () => {
    const { laptop, home, laptopId, homeId, laptopLink } = await inProcessPair()
    const scope = fixtureProject(home, laptop)
    const note = home.ctx.knowledge.write(scope, { title: 'Transferred', body: 'Keep on owner.' })
    home.ctx.knowledge.setPrivacy({ kind: 'scope', id: scope }, 'private')
    const owner = desktop(home)
    const select = (ids: string[]) => owner['nodes.call']?.('', 'knowledge.setPrivateSync', [scope, ids])
    select([laptopId])
    await laptop.ctx.knowledgeSync.sync(homeId)
    select([])
    const [work] = pendingPrivateRemovals(home.ctx.knowledge.syncDir, laptopId)
    const call = laptopLink.deliver
    const interrupted = laptopLink.calls.mockImplementation(async (id, method, args, asking) => {
      if (method === 'knowledge.sync.hello' && args[1] === 'acknowledge') throw new Error('Lost acknowledgement.')
      const result = await call(id, method, args, asking)
      if (method === 'knowledge.sync.hello' && args[1] === 'claim') {
        expect(select([laptopId])).toMatchObject({ revoked: [{ pending: true, queued: true }] })
        expect(home.ctx.knowledge.privateSyncPolicy(scope, laptopId, true).access.mode).toBe('blocked')
      }
      return result
    })
    await expect(laptop.ctx.knowledgeSync.sync(homeId)).rejects.toThrow('Lost acknowledgement.')
    expect(titles(laptop, scope)).toEqual([])
    expect(pendingPrivateRemovals(home.ctx.knowledge.syncDir, laptopId)).toEqual([work])
    interrupted.mockImplementation(call)
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(laptop, scope)).toEqual([note.title])
    expect(pendingPrivateRemovals(home.ctx.knowledge.syncDir, laptopId)).toEqual([])
    expect(home.ctx.knowledge.privateSyncPolicy(scope, laptopId, true).access).toEqual({ mode: 'chosen', offer: 2 })
    const request = (action: string, item: unknown) => home.ctx.nodes.call(laptopId, 'knowledge.sync.hello', [PRIVATE_SCOPE_SYNC_VERSION, action, item], BY_ITSELF)
    await expect(request('remove', work)).resolves.toMatchObject({ privacyLabels: { accepted: false } })
    await expect(request('remove', { ...work, generation: '00000000-0000-0000-0000-000000000002' }))
      .resolves.toMatchObject({ privacyLabels: { accepted: false } })
    const delayed = { id: 'delayed', path: 'Delayed.md', content: '---\nperkos-id: delayed\n---\nDelayed instructions.\n' }
    await expect(home.ctx.nodes.call(laptopId, 'knowledge.sync.apply',
      [scope, [delayed], KNOWLEDGE_LABELS_VERSION, 'private', { mode: 'chosen', offer: 1 }], BY_ITSELF)).rejects.toThrow('not shared')
    expect(titles(laptop, scope)).toEqual([note.title])
  })

  it('removes every cached Private revision before acknowledgement and preserves shared objects', async () => {
    const { laptop, home, laptopId, homeId } = await inProcessPair()
    const scope = fixtureProject(home, laptop)
    const openScope = fixtureProject(home, laptop)
    const draft = { id: 'note-cache', title: 'Controlled cache fixture', body: 'Older revision.' }
    const timestamp = Date.UTC(2026, 11, 2)
    const note = home.ctx.knowledge.write(scope, draft, 'person', timestamp)
    home.ctx.knowledge.write(openScope, draft, 'person', timestamp)
    home.ctx.knowledge.setPrivacy({ kind: 'scope', id: scope }, 'private')
    const owner = desktop(home)
    const select = (ids: string[]) => owner['nodes.call']?.('', 'knowledge.setPrivateSync', [scope, ids])
    const sync = () => laptop.ctx.knowledgeSync.sync(homeId)
    const syncDir = laptop.ctx.knowledge.syncDir
    const privateObjects = join(syncDir, 'private-history', hashOf(homeId), encodeURIComponent(scope))
    const object = (dir: string, hash: string) => join(dir, hash.slice(0, 2), hash)
    const latestHash = () => home.ctx.knowledge.syncEntries(scope).entries.find(entry => entry.id === note.id)!.hash
    const oldHash = latestHash()
    select([laptopId])
    await sync()
    const shared = object(join(syncDir, 'objects'), oldHash)
    const remotePrivateObjects = join(home.ctx.knowledge.syncDir, 'private-history', hashOf(laptopId), encodeURIComponent(scope))
    expect(readFileSync(shared, 'utf8')).toContain('Older revision.')
    expect(isEncryptedNote(readFileSync(object(privateObjects, oldHash), 'utf8'))).toBe(true)
    expect(isEncryptedNote(readFileSync(object(remotePrivateObjects, oldHash), 'utf8'))).toBe(true)

    home.ctx.knowledge.write(scope, { ...draft, body: 'Current private revision.' }, 'person', timestamp + 1000)
    const newHash = latestHash()
    await sync()
    expect(isEncryptedNote(readFileSync(object(privateObjects, newHash), 'utf8'))).toBe(true)
    expect(existsSync(object(join(syncDir, 'objects'), newHash))).toBe(false)

    select([])
    const [work] = pendingPrivateRemovals(home.ctx.knowledge.syncDir, laptopId)
    const remove = vi.mocked(rmSync)
    const removeFile = remove.getMockImplementation()!
    remove.mockImplementation((path, options) => {
      if (path === privateObjects) throw new Error('Cannot clear the Private merge history.')
      removeFile(path, options)
    })
    try {
      await expect(sync()).rejects.toThrow('Cannot clear the Private merge history.')
      expect(pendingPrivateRemovals(home.ctx.knowledge.syncDir, laptopId)).toEqual([work])
      expect(laptop.ctx.knowledge.privateScopeSync(scope).removed[homeId]).toBeUndefined()
      expect(existsSync(object(privateObjects, oldHash))).toBe(true)
      expect(existsSync(object(privateObjects, newHash))).toBe(true)
    } finally {
      remove.mockImplementation(removeFile)
    }

    await sync()
    expect(pendingPrivateRemovals(home.ctx.knowledge.syncDir, laptopId)).toEqual([])
    expect(laptop.ctx.knowledge.privateScopeSync(scope).removed[homeId]).toMatchObject({ offer: work?.offer })
    expect(existsSync(privateObjects)).toBe(false)
    expect(existsSync(remotePrivateObjects)).toBe(false)
    expect(readFileSync(shared, 'utf8')).toContain('Older revision.')
    expect(titles(laptop, scope)).toEqual([])
    expect(bodyOf(laptop, openScope, note.title)).toBe('Older revision.\n')
  })

  it('revokes the received file, interrupted install and overflow trash while preserving a locally regenerated Learned note', async () => {
    const { laptop, home, laptopId, homeId, restrictHome } = await inProcessPair()
    const scope = fixtureProject(home, laptop)
    const draft = { id: 'task-fixture', category: 'Learned', title: 'Fixture approval', body: 'Transferred result.' }
    const learned = home.ctx.knowledge.write(scope, draft, 'task:fixture')
    const editable = home.ctx.knowledge.write(scope, { title: 'Transfer to edit', body: 'Original.' })
    const installing = home.ctx.knowledge.write(scope, { title: 'Interrupted install', body: 'Transferred bytes.' })
    home.ctx.knowledge.setPrivacy({ kind: 'scope', id: scope }, 'private')
    const owner = desktop(home)
    owner['nodes.call']?.('', 'knowledge.setPrivateSync', [scope, [laptopId]])
    await laptop.ctx.knowledgeSync.sync(homeId)
    const copied = laptop.ctx.knowledge.read(scope, learned.id)
    laptop.ctx.knowledge.remove(scope, learned.id)
    const oldTrash = join(laptop.ctx.knowledge.dir, '.trash', copied.path)
    const trash = join(oldTrash, '..')
    const overflow = join(trash, 'zz-transfer.md')
    renameSync(oldTrash, overflow)
    const installed = join(laptop.ctx.knowledge.dir, installing.path)
    const temporary = join(installed, '..', '.perkos-00000000-0000-0000-0000-000000000004.tmp')
    const unrelated = join(installed, '..', '.perkos-00000000-0000-0000-0000-000000000005.tmp')
    renameSync(installed, temporary)
    writeFileSync(unrelated, 'Untracked local bytes.\n')
    for (let i = 0; i < 2000; i++) writeFileSync(join(trash, `a-${i}.md`), 'Unrelated fixture.\n')
    const local = laptop.ctx.knowledge.write(scope, { ...draft, body: 'Locally generated result.' }, 'task:fixture', copied.updatedAt + 1000)
    const edited = laptop.ctx.knowledge.write(scope, { id: editable.id, title: 'Renamed edit', body: 'Edited transfer.' })
    owner['nodes.call']?.('', 'knowledge.setPrivateSync', [scope, []])
    restrictHome()
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(existsSync(overflow)).toBe(false)
    expect(existsSync(temporary)).toBe(false)
    expect(readFileSync(unrelated, 'utf8')).toBe('Untracked local bytes.\n')
    expect(existsSync(join(trash, 'a-1999.md'))).toBe(true)
    expect(bodyOf(laptop, scope, local.title)).toBe('Locally generated result.\n')
    expect(() => desktop(laptop)['knowledge.write']?.(scope, { ...draft, expected: { path: copied.path, updatedAt: copied.updatedAt } }))
      .toThrow('changed')
    expect(titles(laptop, scope)).toEqual([local.title])
    expect(() => desktop(laptop)['knowledge.write']?.(scope, { id: edited.id, title: edited.title, body: 'Stale draft.' })).toThrow('gone')
    expect(titles(home, scope)).toEqual([learned.title, installing.title, editable.title])
    expect(pendingPrivateRemovals(home.ctx.knowledge.syncDir, laptopId)).toEqual([])
  })

  it('keeps a source-initiated claim pending after a partial file removal and finishes on retry', async () => {
    const { laptop, home, laptopId, homeId, laptopLink, restrictHome } = await inProcessPair()
    const scope = fixtureProject(laptop, home)
    const first = laptop.ctx.knowledge.write(scope, { title: 'First transfer', body: 'Owner retains this.' })
    const second = laptop.ctx.knowledge.write(scope, { title: 'Second transfer', body: 'Owner retains this too.' })
    laptop.ctx.knowledge.setPrivacy({ kind: 'scope', id: scope }, 'private')
    const owner = desktop(laptop)
    owner['nodes.call']?.('', 'knowledge.setPrivateSync', [scope, [homeId]])
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(home, scope)).toEqual([first.title, second.title])
    const transferred = new Map([first, second].map(note => [join(home.ctx.knowledge.dir, home.ctx.knowledge.read(scope, note.id).path), note.title]))
    let removedTitle: string | undefined
    owner['nodes.call']?.('', 'knowledge.setPrivateSync', [scope, []])
    const [work] = pendingPrivateRemovals(laptop.ctx.knowledge.syncDir, homeId)
    restrictHome()
    laptopLink.calls.mockImplementation(async (id, method, args, asking) => {
      if (method === 'knowledge.sync.hello' && args[1] === 'remove') {
        const mismatch = { ...work, generation: '00000000-0000-0000-0000-000000000003' }
        await expect(laptopLink.deliver(id, method, [PRIVATE_SCOPE_SYNC_VERSION, 'remove', mismatch], asking))
          .resolves.toMatchObject({ privacyLabels: { accepted: false } })
      }
      return laptopLink.deliver(id, method, args, asking)
    })
    const remove = vi.mocked(rmSync)
    const original = remove.getMockImplementation()!
    remove.mockImplementation((file, options) => {
      const title = typeof file === 'string' ? transferred.get(file) : undefined
      if (title !== undefined) {
        if (removedTitle !== undefined) throw new Error('Fixture interruption.')
        removedTitle = title
      }
      original(file, options)
    })
    try {
      await expect(laptop.ctx.knowledgeSync.sync(homeId)).rejects.toThrow('Fixture interruption.')
      expect(titles(home, scope)).toEqual([first.title, second.title].filter(title => title !== removedTitle))
      expect(laptop.ctx.knowledge.privateScopeSync(scope).revoked[homeId]).toMatchObject({ pending: true, claimed: true })
      expect(home.ctx.knowledge.privateScopeSync(scope).incoming[laptopId]).toMatchObject({ offer: work?.offer, generation: work?.generation })
    } finally {
      remove.mockImplementation(original)
    }
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(home, scope)).toEqual([])
    expect(titles(laptop, scope)).toEqual([first.title, second.title])
    expect(pendingPrivateRemovals(laptop.ctx.knowledge.syncDir, homeId)).toEqual([])
  })

  it('keeps Private Global local and accepts previous-version calls through to an Open project', async () => {
    const { laptop, home, laptopId, homeId, laptopLink } = await inProcessPair()
    const global = home.ctx.knowledge.write('global', { title: 'Global fixture', body: 'Previously Open.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    home.ctx.knowledge.setPrivacy({ kind: 'scope', id: 'global' }, 'private')
    const owner = desktop(home)
    expect(() => owner['nodes.call']?.('', 'knowledge.setPrivateSync', ['global', [laptopId]])).toThrow()
    expect(() => owner['nodes.call']?.('', 'knowledge.setPrivateSync', ['global', []])).toThrow('Only projects')
    expect(home.ctx.knowledge.privateScopeSync('global').copies).toEqual({})
    await expect(laptop.ctx.nodes.call(homeId, 'knowledge.sync.entries', ['global', KNOWLEDGE_LABELS_VERSION], BY_ITSELF))
      .resolves.toEqual({ scopeLabel: 'private', entries: [{ id: global.id, path: '', hash: '', discarded: true }] })
    await expect(laptop.ctx.nodes.call(homeId, 'knowledge.sync.read', ['global', [global.id], KNOWLEDGE_LABELS_VERSION], BY_ITSELF)).resolves.toEqual([])
    const scope = fixtureProject(home, laptop)
    const projectNote = home.ctx.knowledge.write(scope, { title: 'Open project note', body: 'Still available.' })
    const call = laptopLink.deliver
    laptopLink.calls.mockImplementation((id, method, args, asking) =>
      call(id, method, method === 'knowledge.sync.hello' ? [] : args, asking))
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(laptop, scope)).toEqual([projectNote.title])
    expect(titles(laptop, 'global')).toEqual([global.title])
    const peer = createApi(home.ctx, { local: false, peer: laptopId, asking: BY_ITSELF, pickFolder: async () => undefined, openExternal: async () => undefined })
    expect(() => peer.handlers['nodes.call']?.('', 'knowledge.setPrivateSync', [scope, []])).toThrow()
  })
})

describe('knowledge between two nodes', () => {
  it('recovers Open scopes after a lower-ID v1 peer is denied a Private manifest', async () => {
    const [first, second] = await Promise.all([machine(true), machine(true)])
    const [legacy, upgraded] = first.ctx.nodes.self().id < second.ctx.nodes.self().id
      ? [first, second] as const : [second, first] as const
    const legacyId = legacy.ctx.nodes.self().id
    const upgradedId = upgraded.ctx.nodes.self().id
    const legacyCall = (method: string, args: unknown[]) => legacy.ctx.nodes.call(upgradedId, method, args, BY_ITSELF)
    // The old initiator is exercised below with its exact v1 calls over paired sockets.
    vi.spyOn(legacy.ctx.knowledgeSync, 'sync').mockResolvedValue([])
    await linkComputers(legacy.ctx.nodes, upgraded.remote!)
    await until(() => legacy.ctx.nodes.list().some(node => node.id === upgradedId && node.state === 'online'))

    const privateScope = fixtureProject(upgraded, legacy)
    const openScope = fixtureProject(upgraded, legacy)
    const privateNote = upgraded.ctx.knowledge.write(privateScope, { title: 'Unshared notes', body: 'Synthetic Private text.' })
    const oldEditorNote = legacy.ctx.knowledge.write(privateScope, { title: 'Old editor work', body: 'Independent legacy text.' })
    const note = upgraded.ctx.knowledge.write(openScope, { title: 'Open guide', body: 'First paragraph.\n\nLast paragraph.' })
    upgraded.ctx.knowledge.setPrivacy({ kind: 'scope', id: privateScope }, 'private')
    const scopeOrder = legacy.ctx.projects.list().map(project => `project:${project.id}`)
    expect(scopeOrder).toEqual([privateScope, openScope])

    const requestPrivate = () => legacyCall('knowledge.sync.entries', [privateScope, KNOWLEDGE_LABELS_VERSION])
    await expect(requestPrivate()).rejects.toThrow('not shared')
    expect(upgraded.ctx.knowledgeSync.isRecoveringLegacySync(legacyId)).toBe(false)

    let releaseFailure = () => {}
    const firstAttempt = new Promise<void>(resolve => { releaseFailure = resolve })
    let attempts = 0
    const call = upgraded.ctx.nodes.call.bind(upgraded.ctx.nodes)
    vi.spyOn(upgraded.ctx.nodes, 'call').mockImplementation(async (id, method, args, asking) => {
      if (id === legacyId && method === 'knowledge.sync.hello') return call(id, method, [], asking)
      if (id === legacyId && method === 'projects.list' && ++attempts === 1) {
        await firstAttempt
        throw new Error('Controlled outbound failure')
      }
      return call(id, method, args, asking)
    })
    await linkComputers(upgraded.ctx.nodes, legacy.remote!)
    await until(() => upgraded.ctx.nodes.list().some(node => node.id === legacyId && node.state === 'online'))
    await expect(upgraded.ctx.knowledgeSync.sync(legacyId)).resolves.toEqual([])
    expect(attempts).toBe(0)
    await expect(legacy.ctx.nodes.call(upgradedId, 'knowledge.sync.entries',
      [privateScope, KNOWLEDGE_LABELS_VERSION], AT_THE_WINDOW)).rejects.toThrow('not shared')
    expect(upgraded.ctx.knowledgeSync.isRecoveringLegacySync(legacyId)).toBe(false)

    const legacyPass = async () => {
      await expect(legacyCall('knowledge.sync.hello', [])).resolves.toMatchObject({
        id: upgradedId, links: expect.arrayContaining([legacyId]), privacyLabels: KNOWLEDGE_LABELS_VERSION,
      })
      for (const scope of ['global', ...scopeOrder]) await legacyCall('knowledge.sync.entries', [scope, KNOWLEDGE_LABELS_VERSION])
    }
    await expect(legacyPass()).rejects.toThrow('not shared')
    try {
      await until(() => attempts === 1)
      await expect(legacyCall('knowledge.sync.hello', [])).rejects.toThrow('finishing the knowledge sync')
      await expect(requestPrivate()).rejects.toThrow('not shared')
      expect(titles(legacy, openScope)).toEqual([])
    } finally {
      releaseFailure()
    }
    await until(() => !upgraded.ctx.knowledgeSync.isRecoveringLegacySync(legacyId))

    await expect(legacyPass()).rejects.toThrow('not shared')
    await until(() => !upgraded.ctx.knowledgeSync.isRecoveringLegacySync(legacyId) && titles(legacy, openScope).length === 1)
    const edit = (machine: Machine, original: string, replacement: string) => {
      const copy = machine.ctx.knowledge.read(openScope, note.id)
      const path = join(machine.ctx.knowledge.dir, copy.path)
      writeFileSync(path, readFileSync(path, 'utf8').replace(original, replacement))
    }
    edit(legacy, 'First paragraph.', 'Old editor changed the first paragraph.')
    edit(upgraded, 'Last paragraph.', 'The upgraded editor changed the last paragraph.')
    await expect(legacyPass()).rejects.toThrow('not shared')
    await until(() => !upgraded.ctx.knowledgeSync.isRecoveringLegacySync(legacyId))
    const merged = 'Old editor changed the first paragraph.\n\nThe upgraded editor changed the last paragraph.\n'
    for (const machine of [legacy, upgraded]) {
      expect(titles(machine, openScope)).toEqual([note.title])
      expect(bodyOf(machine, openScope, note.title)).toBe(merged)
    }
    await expect(legacyCall('knowledge.sync.read', [privateScope, [privateNote.id], KNOWLEDGE_LABELS_VERSION])).resolves.toEqual([])
    expect(titles(legacy, privateScope)).toEqual([oldEditorNote.title])
    expect(titles(upgraded, privateScope)).toEqual([privateNote.title])
  })

  it('syncs a Private scope only to chosen computers and removes the copy on the next sync', async () => {
    const { laptop, home, homeId } = await pair(true)
    const other = await machine(false)
    await linkComputers(other.ctx.nodes, home.remote!)
    await until(() => other.ctx.nodes.list()[0]?.state === 'online')
    const laptopId = laptop.ctx.nodes.self().id
    const owner = desktop(home)
    const recipient = desktop(laptop)
    const orgId = home.ctx.orgs.defaultOrg().id
    const project = home.ctx.projects.create({ name: 'Shared project', orgId })
    laptop.ctx.projects.adopt({ id: project.id, name: project.name })
    other.ctx.projects.adopt({ id: project.id, name: project.name })
    const scope = `project:${project.id}`
    const note = home.ctx.knowledge.write(scope, { title: 'Private runbook', body: 'Scope shared by invitation.' })
    home.ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'trusted')
    const homeNote = home.ctx.knowledge.write(scope, { title: 'Private checklist', body: 'Another shared note.' })
    const local = laptop.ctx.knowledge.write(scope, { title: 'Local note', body: 'This note was created on the laptop.' })
    home.ctx.knowledge.setPrivacy({ kind: 'scope', id: scope }, 'private')
    const global = home.ctx.knowledge.write('global', { title: 'Private Global fixture', body: 'This stays on the owner.' })
    owner['knowledge.setPrivacy']?.({ kind: 'note', id: global.id }, 'private')
    const peerRead = (machine: Machine, method: string, ...args: unknown[]) => machine.ctx.nodes.call(homeId, method, args, AT_THE_WINDOW)

    expect(owner['knowledge.privateSync']?.(scope)).toMatchObject({ computers: expect.arrayContaining([
      expect.objectContaining({ id: laptopId, chosen: false }), expect.objectContaining({ id: other.ctx.nodes.self().id, chosen: false }),
    ]) })
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(laptop, scope)).toEqual([local.title])
    owner['knowledge.setPrivateSync']?.(scope, [laptopId])
    const keychain = vi.spyOn(laptop.ctx.secrets, 'available').mockResolvedValue(false)
    await expect(laptop.ctx.knowledgeSync.sync(homeId)).rejects.toThrow('no system keychain')
    expect(titles(laptop, scope)).toEqual([local.title])
    expect(owner['knowledge.privateSync']?.(scope)).toMatchObject({
      failures: [{ id: laptopId, message: expect.stringContaining('no system keychain') }],
    })
    expect(recipient['knowledge.privateSync']?.(scope)).toMatchObject({
      failures: [{ id: homeId, message: expect.stringContaining('This computer has no system keychain') }],
    })
    keychain.mockRestore()
    await laptop.ctx.knowledgeSync.sync(homeId)
    await other.ctx.knowledgeSync.sync(homeId)
    expect(titles(laptop, scope)).toEqual([local.title, homeNote.title, note.title])
    const [revision] = home.ctx.knowledge.syncRead(scope, [note.id])
    const hash = hashOf(revision!.content)
    for (const [machine, peer] of [[home, laptopId], [laptop, homeId]] as const) {
      const file = join(machine.ctx.knowledge.dir, machine.ctx.knowledge.read(scope, note.id).path)
      for (const path of [file, privateObject(machine, peer, scope, hash)]) {
        const sealed = readFileSync(path, 'utf8')
        expect(isEncryptedNote(sealed)).toBe(true)
        expect(sealed).not.toContain('Scope shared by invitation.')
      }
      expect(bodyOf(machine, scope, note.title)).toBe('Scope shared by invitation.\n')
    }
    expect(laptop.ctx.knowledge.privacy().scopes[scope]).toBe('private')
    expect(laptop.ctx.knowledge.privacy().notes[note.id]).toBe('trusted')
    expect(titles(other, scope)).toEqual([])
    await expect(peerRead(other, 'knowledge.scopes')).resolves.not.toContainEqual(expect.objectContaining({ id: scope }))
    await expect(peerRead(other, 'knowledge.notes', scope)).resolves.toEqual([])
    await expect(peerRead(other, 'knowledge.read', scope, note.id)).rejects.toThrow('gone')
    await expect(peerRead(other, 'knowledge.overview', scope)).resolves.toBe('')
    await expect(peerRead(other, 'knowledge.export', scope)).resolves.not.toContain(note.title)
    await expect(peerRead(laptop, 'knowledge.read', scope, note.id)).resolves.toMatchObject({ id: note.id, title: note.title })
    await expect(peerRead(laptop, 'knowledge.export', scope)).resolves.toContain(note.title)
    await expect(peerRead(laptop, 'knowledge.read', 'global', global.id)).rejects.toThrow('gone')
    await expect(other.ctx.nodes.call(homeId, 'knowledge.sync.entries', [scope, KNOWLEDGE_LABELS_VERSION, { mode: 'open' }], BY_ITSELF))
      .rejects.toThrow('not shared')
    // An inbound offer can establish receive-only access, which returns no local content.
    await expect(other.ctx.nodes.call(homeId, 'knowledge.sync.read', [scope, [note.id], KNOWLEDGE_LABELS_VERSION, { mode: 'chosen', offer: 1 }], BY_ITSELF))
      .resolves.toEqual([])
    const replica = await linkComputers(other.ctx.nodes, laptop.remote!)
    await until(() => other.ctx.nodes.list().find(node => node.id === replica.id)?.state === 'online')
    await other.ctx.knowledgeSync.sync(laptopId)
    expect(titles(other, scope)).toEqual([])
    await expect(other.ctx.nodes.call(laptopId, 'knowledge.sync.hello', [PRIVATE_SCOPE_SYNC_VERSION, 'remove',
      { scopeId: scope, offer: 1, generation: '00000000-0000-0000-0000-000000000001' }], BY_ITSELF))
      .resolves.toMatchObject({ privacyLabels: { accepted: false } })
    expect(titles(laptop, scope)).toContain(note.title)

    const copy = laptop.ctx.knowledge.read(scope, note.id)
    laptop.ctx.knowledge.accept(scope, note.id, copy.review!.pendingRevision!)
    laptop.ctx.knowledge.write(scope, { id: note.id, title: 'Edited copy', body: 'Changed on the chosen computer.' })
    laptop.ctx.knowledge.remove(scope, homeNote.id)
    const trash = join(laptop.ctx.knowledge.dir, '.trash', homeNote.path)
    expect(existsSync(trash)).toBe(true)
    expect(owner['knowledge.setPrivateSync']?.(scope, [])).toMatchObject({ revoked: [{ id: laptopId, pending: true }] })
    await expect(peerRead(laptop, 'knowledge.read', scope, note.id)).rejects.toThrow('gone')
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(laptop, scope)).toEqual([local.title])
    expect(existsSync(trash)).toBe(false)
    expect(titles(home, scope)).toEqual([homeNote.title, note.title])
    expect(owner['knowledge.privateSync']?.(scope)).toMatchObject({ revoked: [{ id: laptopId, pending: false }] })
    expect(recipient['knowledge.privateSync']?.(scope)).toMatchObject({ removed: [{ id: homeId }] })

    owner['knowledge.setPrivateSync']?.(scope, [laptopId])
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(laptop, scope)).toEqual([local.title, homeNote.title, note.title])
    expect(recipient['knowledge.privateSync']?.(scope)).toMatchObject({ removed: [] })
  })

  it('delivers and revokes a Private scope when the sharing computer initiates sync', async () => {
    const { laptop, home, homeId } = await pair()
    const orgId = laptop.ctx.orgs.defaultOrg().id
    const project = laptop.ctx.projects.create({ name: 'Shared project', orgId })
    home.ctx.projects.adopt({ id: project.id, name: project.name })
    const scope = `project:${project.id}`
    const owner = desktop(laptop)
    const note = laptop.ctx.knowledge.write(scope, { title: 'Laptop runbook', body: 'Private scope on the laptop.' })
    laptop.ctx.knowledge.setPrivacy({ kind: 'scope', id: businessScope(orgId) }, 'private')
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(home, scope)).toEqual([])
    owner['knowledge.setPrivateSync']?.(scope, [homeId])
    const call = laptop.ctx.nodes.call.bind(laptop.ctx.nodes)
    const legacy = vi.spyOn(laptop.ctx.nodes, 'call').mockImplementation((nodeId, method, args, initiator) =>
      method === 'knowledge.sync.hello' ? Promise.resolve({ id: homeId, privacyLabels: KNOWLEDGE_LABELS_VERSION }) : call(nodeId, method, args, initiator))
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(home, scope)).toEqual([])
    legacy.mockRestore()
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(home, scope)).toEqual([note.title])

    const remote = home.remote!
    remote.setLinkPermission(remote.status().devices[0]!.id, { agents: [], projects: [], may: ['see state'] })
    await until(() => laptop.ctx.nodes.sharingFrom(homeId)?.syncWrites === false)
    owner['knowledge.setPrivateSync']?.(scope, [])
    const missed = vi.spyOn(laptop.ctx.nodes, 'call').mockImplementation((nodeId, method, args, initiator) =>
      method === 'knowledge.sync.hello' && args[1] === 'remove' ? Promise.reject(new Error('Connection lost.')) : call(nodeId, method, args, initiator))
    await expect(laptop.ctx.knowledgeSync.sync(homeId)).rejects.toThrow('Connection lost.')
    expect(titles(home, scope)).toEqual([note.title])
    expect(owner['knowledge.privateSync']?.(scope)).toMatchObject({ revoked: [{ id: homeId, pending: true }] })
    missed.mockRestore()
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(home, scope)).toEqual([])
    expect(titles(laptop, scope)).toEqual([note.title])
    expect(owner['knowledge.privateSync']?.(scope)).toMatchObject({ revoked: [{ id: homeId, pending: false }] })
    expect(desktop(home)['knowledge.privateSync']?.(scope)).toMatchObject({ removed: [{ id: laptop.ctx.nodes.self().id, name: laptop.ctx.nodes.self().name }] })
  })

  it('syncs note and scope labels along with new notes, including a label on an empty scope', async () => {
    const { laptop, home, homeId } = await pair()
    const orgId = laptop.ctx.orgs.defaultOrg().id
    const project = laptop.ctx.projects.create({ orgId, name: 'Shared project' })
    home.ctx.projects.adopt({ id: project.id, name: project.name })
    const empty = laptop.ctx.projects.create({ orgId, name: 'Empty project' })
    home.ctx.projects.adopt({ id: empty.id, name: empty.name })
    const scope = `project:${project.id}`
    const note = laptop.ctx.knowledge.write('global', { title: 'Runbook', body: 'Service instructions.' })
    laptop.ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'trusted')
    laptop.ctx.knowledge.setPrivacy({ kind: 'scope', id: 'global' }, 'trusted')
    home.ctx.knowledge.setPrivacy({ kind: 'scope', id: scope }, 'private')
    laptop.ctx.knowledge.setPrivacy({ kind: 'scope', id: scope }, 'private')
    desktop(home)['knowledge.setPrivateSync']?.(scope, [laptop.ctx.nodes.self().id])
    const emptyScope = `project:${empty.id}`
    home.ctx.knowledge.setPrivacy({ kind: 'scope', id: emptyScope }, 'private')
    desktop(home)['knowledge.setPrivateSync']?.(emptyScope, [laptop.ctx.nodes.self().id])
    const projectNote = home.ctx.knowledge.write(scope, { title: 'Project guide', body: 'Project instructions.' })
    home.ctx.knowledge.setPrivacy({ kind: 'note', id: projectNote.id }, 'private')

    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(home.ctx.knowledge.read('global', note.id).body).toBe('Service instructions.\n')
    expect(laptop.ctx.knowledge.read(scope, projectNote.id).body).toBe('Project instructions.\n')
    expect(home.ctx.knowledge.privacy()).toEqual({
      scopes: { global: 'trusted', [scope]: 'private', [`project:${empty.id}`]: 'private' },
      notes: { [note.id]: 'trusted', [projectNote.id]: 'private' },
    })
    expect(laptop.ctx.knowledge.privacy().scopes[scope]).toBe('private')
    expect(laptop.ctx.knowledge.privacy().scopes[`project:${empty.id}`]).toBe('private')
    await expect(laptop.ctx.nodes.call(homeId, 'knowledge.sync.entries', ['global', KNOWLEDGE_LABELS_VERSION], BY_ITSELF))
      .resolves.toMatchObject({ scopeLabel: 'trusted', entries: [{ id: note.id, noteLabel: 'trusted' }] })

    const remote = home.remote!
    remote.setLinkPermission(remote.status().devices[0]!.id, { agents: [], projects: [project.id, empty.id], may: ['see state'] })
    await until(() => laptop.ctx.nodes.sharingFrom(homeId)?.syncWrites === false)
    await expect(laptop.ctx.nodes.call(homeId, 'knowledge.sync.hello', [], BY_ITSELF))
      .resolves.toMatchObject({ privacyLabels: KNOWLEDGE_LABELS_VERSION, links: [] })
    await expect(laptop.ctx.nodes.call(homeId, 'knowledge.sync.entries', [emptyScope, KNOWLEDGE_LABELS_VERSION, { mode: 'copy', offer: 1 }], BY_ITSELF))
      .resolves.toMatchObject({ scopeLabel: 'private', entries: [] })
  })

  it('keeps the stricter note labels on both computers when only the labels change', async () => {
    const { laptop, home, homeId } = await pair()
    const project = laptop.ctx.projects.create({ orgId: laptop.ctx.orgs.defaultOrg().id, name: 'Shared project' })
    home.ctx.projects.adopt({ id: project.id, name: project.name })
    const scope = `project:${project.id}`
    const first = laptop.ctx.knowledge.write(scope, { title: 'First', body: 'First note.' })
    const second = laptop.ctx.knowledge.write(scope, { title: 'Second', body: 'Second note.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    const before = home.ctx.knowledge.read(scope, first.id).review
    laptop.ctx.knowledge.setPrivacy({ kind: 'note', id: first.id }, 'private')
    laptop.ctx.knowledge.setPrivacy({ kind: 'note', id: second.id }, 'open')
    home.ctx.knowledge.setPrivacy({ kind: 'note', id: first.id }, 'trusted')
    home.ctx.knowledge.setPrivacy({ kind: 'note', id: second.id }, 'trusted')
    laptop.ctx.knowledge.setPrivacy({ kind: 'scope', id: 'global' }, 'open')
    home.ctx.knowledge.setPrivacy({ kind: 'scope', id: 'global' }, 'trusted')

    await laptop.ctx.knowledgeSync.sync(homeId)
    for (const { ctx } of [laptop, home]) {
      expect(ctx.knowledge.privacy()).toEqual({ scopes: { global: 'trusted' }, notes: { [first.id]: 'private', [second.id]: 'trusted' } })
    }
    expect(home.ctx.knowledge.read(scope, first.id).review).toEqual(before)
    expect((await laptop.ctx.log.query({ eventPrefix: 'sync.refused_change' })).entries).toContainEqual(expect.objectContaining({
      level: 'warn', data: expect.objectContaining({ peerNodeId: homeId, entity: 'knowledge', field: 'privacy', count: 1 }),
    }))
  })

  it('refuses and logs a linked peer lowering a saved note and scope label', async () => {
    const { laptop, home, homeId } = await pair()
    const note = home.ctx.knowledge.write('global', { title: 'Home note', body: 'Current text.' })
    home.ctx.knowledge.setPrivacy({ kind: 'scope', id: 'global' }, 'private')
    expect(() => desktop(home)['knowledge.setPrivateSync']?.('global', [])).toThrow('Only projects')
    expect(() => desktop(home)['knowledge.setPrivateSync']?.('global', [laptop.ctx.nodes.self().id])).toThrow()
    expect(home.ctx.knowledge.privateScopeSync('global')).toMatchObject({ chosen: {}, copies: {}, revoked: {} })
    home.ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'private')
    await laptop.ctx.nodes.call(homeId, 'knowledge.sync.apply', [
      'global', [{ id: note.id, noteLabel: 'open' }], KNOWLEDGE_LABELS_VERSION, 'trusted',
    ], BY_ITSELF)

    expect(home.ctx.knowledge.privacy()).toEqual({ scopes: { global: 'private' }, notes: { [note.id]: 'private' } })
    expect((await home.ctx.log.query({ eventPrefix: 'sync.refused_change' })).entries).toContainEqual(expect.objectContaining({
      level: 'warn', data: expect.objectContaining({
        entity: 'knowledge', field: 'privacy', peerNodeId: laptop.ctx.nodes.self().id, count: 2,
      }),
    }))
    const incoming = { id: 'incoming', path: 'Incoming.md', content: '---\nperkos-id: incoming\n---\nNew text.\n', noteLabel: 'open' }
    await laptop.ctx.nodes.call(homeId, 'knowledge.sync.apply', ['global', [incoming], KNOWLEDGE_LABELS_VERSION], BY_ITSELF)
    expect(titles(home, 'global')).toEqual([note.title])
  })

  it('keeps Private Global notes off both peers while Open Global notes sync', async () => {
    const { laptop, home, homeId } = await pair()
    const mine = laptop.ctx.knowledge.write('global', { title: 'Laptop private', body: 'Laptop marker.' })
    laptop.ctx.knowledge.setPrivacy({ kind: 'note', id: mine.id }, 'private')
    const theirs = home.ctx.knowledge.write('global', { title: 'Home private', body: 'Home marker.' })
    home.ctx.knowledge.setPrivacy({ kind: 'note', id: theirs.id }, 'private')
    const open = home.ctx.knowledge.write('global', { title: 'Home open', body: 'Shared from home.' })
    home.ctx.knowledge.setPrivacy({ kind: 'note', id: open.id }, 'open')
    const shared = laptop.ctx.knowledge.write('global', { title: 'Laptop open', body: 'Shared from laptop.' })

    const version = KNOWLEDGE_LABELS_VERSION
    await expect(laptop.ctx.nodes.call(homeId, 'knowledge.sync.entries', ['global', version], BY_ITSELF))
      .resolves.toMatchObject({ entries: [{ id: open.id, noteLabel: 'open' }] })
    await expect(laptop.ctx.nodes.call(homeId, 'knowledge.sync.read', ['global', [theirs.id], version], BY_ITSELF)).resolves.toEqual([])
    expect(laptop.ctx.knowledge.syncEntries('global').held).toEqual(['Laptop private.md'])
    await laptop.ctx.knowledgeSync.sync(homeId)

    expect(titles(laptop, 'global')).toEqual(['Home open', 'Laptop open', 'Laptop private'])
    expect(titles(home, 'global')).toEqual(['Home open', 'Home private', 'Laptop open'])
    expect(bodyOf(laptop, 'global', open.title)).toBe('Shared from home.\n')
    expect(bodyOf(home, 'global', shared.title)).toBe('Shared from laptop.\n')
    expect(laptop.ctx.knowledge.privacy().notes).toEqual({ [mine.id]: 'private', [open.id]: 'open' })
    expect(home.ctx.knowledge.privacy().notes).toEqual({ [theirs.id]: 'private', [open.id]: 'open' })
  })

  it.each(['laptop', 'home'] as const)('keeps a previously shared copy when %s makes a Global note Private', async owner => {
    const { laptop, home, homeId } = await pair()
    const [source, peer] = owner === 'laptop' ? [laptop, home] : [home, laptop]
    const note = source.ctx.knowledge.write('global', { title: 'Runbook', body: 'Previous instructions.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    source.ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'private')
    const edited = source.ctx.knowledge.write('global', { id: note.id, title: 'Renamed runbook', body: 'Private instructions.' })
    peer.ctx.knowledge.write('global', { id: note.id, title: note.title, body: 'Peer instructions.' })

    expect(source.ctx.knowledge.syncEntries('global').entries).toEqual([{ id: note.id, path: '', hash: '', discarded: true }])
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(bodyOf(peer, 'global', note.title)).toBe('Peer instructions.\n')
    expect(bodyOf(source, 'global', edited.title)).toBe('Private instructions.\n')

    source.ctx.knowledge.remove('global', note.id)
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(bodyOf(peer, 'global', note.title)).toBe('Peer instructions.\n')
    expect(titles(source, 'global')).toEqual([])
  })

  it('holds Global notes that inherit a Private scope label', async () => {
    const { laptop, home, homeId } = await pair()
    const note = home.ctx.knowledge.write('global', { title: 'Local instructions', body: 'Only for this computer.' })
    home.ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'open')
    home.ctx.knowledge.setPrivacy({ kind: 'scope', id: 'global' }, 'private')
    await expect(laptop.ctx.nodes.call(homeId, 'knowledge.sync.read', ['global', [note.id], KNOWLEDGE_LABELS_VERSION], BY_ITSELF)).resolves.toEqual([])
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(laptop, 'global')).toEqual([])
    expect(titles(home, 'global')).toEqual([note.title])
  })

  it('holds Private Global text from peers that support labels but still send it', async () => {
    const { laptop, home, homeId } = await pair()
    const id = 'remote-private'
    const path = 'Remote private.md'
    const content = '---\nperkos-id: remote-private\n---\nPrivate instructions.\n'
    const hash = hashOf(content)
    const call = laptop.ctx.nodes.call.bind(laptop.ctx.nodes)
    const spy = vi.spyOn(laptop.ctx.nodes, 'call').mockImplementation((nodeId, method, args, initiator) => {
      if (method === 'knowledge.sync.entries') return Promise.resolve({ entries: [entry(id, hash, path)] })
      if (method === 'knowledge.sync.read') return Promise.resolve([{ id, path, content, noteLabel: 'private' }])
      return call(nodeId, method, args, initiator)
    })
    try {
      await expect(laptop.ctx.knowledgeSync.sync(homeId)).resolves.toContainEqual(expect.objectContaining({ scopeId: 'global', pulled: 0 }))
      expect(titles(laptop, 'global')).toEqual([])
      expect(existsSync(join(laptop.ctx.knowledge.syncDir, 'objects', hash.slice(0, 2), hash))).toBe(false)
    } finally {
      spy.mockRestore()
    }

    await call(homeId, 'knowledge.sync.apply', [
      'global', [{ id, noteLabel: 'private' }, { id, path, content }], KNOWLEDGE_LABELS_VERSION,
    ], BY_ITSELF)
    expect(titles(home, 'global')).toEqual([])
  })

  it('withholds Private entries and text in either direction when a peer omits label support', async () => {
    const { laptop, home, homeId } = await pair()
    const shared = laptop.ctx.knowledge.write('global', { title: 'Previously shared', body: 'Old text.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    laptop.ctx.knowledge.setPrivacy({ kind: 'note', id: shared.id }, 'private')
    laptop.ctx.knowledge.write('global', { id: shared.id, title: shared.title, body: 'Now private.' })
    const mine = laptop.ctx.knowledge.write('global', { title: 'Laptop private', body: 'Laptop marker.' })
    laptop.ctx.knowledge.setPrivacy({ kind: 'note', id: mine.id }, 'private')
    laptop.ctx.knowledge.write('global', { title: 'Laptop open', body: 'Still shares.' })
    const theirs = home.ctx.knowledge.write('global', { title: 'Home private', body: 'Home marker.' })
    home.ctx.knowledge.setPrivacy({ kind: 'note', id: theirs.id }, 'private')
    const open = home.ctx.knowledge.write('global', { title: 'Home open', body: 'Still shares.' })
    const orgId = home.ctx.orgs.defaultOrg().id
    const project = home.ctx.projects.create({ orgId, name: 'Private project' })
    laptop.ctx.projects.adopt({ id: project.id, name: project.name })
    const scope = `project:${project.id}`
    const inherited = home.ctx.knowledge.write(scope, { title: 'Inherited private', body: 'Project marker.' })
    home.ctx.knowledge.setPrivacy({ kind: 'scope', id: businessScope(orgId) }, 'private')

    const call = laptop.ctx.nodes.call.bind(laptop.ctx.nodes)
    vi.spyOn(laptop.ctx.nodes, 'call').mockImplementation((nodeId, method, args, initiator) =>
      method === 'knowledge.sync.hello' ? Promise.resolve({ id: homeId, links: [] }) : call(nodeId, method, args, initiator))
    const entries = await call(homeId, 'knowledge.sync.entries', ['global'], BY_ITSELF) as SyncEntry[]
    expect(entries.map(entry => entry.id).sort()).toEqual([shared.id, open.id].sort())
    await expect(call(homeId, 'knowledge.sync.read', ['global', [theirs.id]], BY_ITSELF)).resolves.toEqual([])
    await call(homeId, 'knowledge.sync.apply', ['global', [{ id: theirs.id, deleted: true }]], BY_ITSELF)
    await expect(call(homeId, 'knowledge.sync.entries', [scope], BY_ITSELF)).resolves.toEqual([])
    await expect(call(homeId, 'knowledge.sync.read', [scope, [inherited.id]], BY_ITSELF)).resolves.toEqual([])

    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(home, 'global')).toEqual(['Home open', 'Home private', 'Laptop open', 'Previously shared'])
    expect(titles(laptop, 'global')).toEqual(['Home open', 'Laptop open', 'Laptop private', 'Previously shared'])
    expect(bodyOf(home, 'global', shared.title)).toBe('Old text.\n')
    expect(titles(laptop, scope)).toEqual([])
  })

  it('retires the newly Private scope’s Open history while keeping objects referenced by other scopes or notes', async () => {
    const { laptop, home, homeId } = await inProcessPair()
    const scope = fixtureProject(laptop, home)
    const { knowledge, knowledgeSync } = laptop.ctx
    const notes = ['Only here', 'Shared by scope', 'Shared by review'].map(title =>
      knowledge.write(scope, { title, body: title + ' in Open history.' }))
    await knowledgeSync.sync(homeId)
    const [only, sharedScope, sharedReview] = knowledge.syncEntries(scope).entries
    const dir = knowledge.syncDir
    const baseDir = join(dir, 'peers', homeId)
    const base = join(baseDir, scope.replace(':', '-') + '.json')
    const objects = [only!, sharedScope!, sharedReview!].map(({ hash }) => join(dir, 'objects', hash.slice(0, 2), hash))
    expect(objects.every(path => existsSync(path))).toBe(true)
    expect(existsSync(base)).toBe(true)
    writeFileSync(join(baseDir, 'global.json'), JSON.stringify({ other: sharedScope }))
    const reviews = join(dir, 'reviews')
    const reviewFixture = ({ id, path, hash }: SyncEntry) => JSON.stringify({ [id]: { received: { path, hash } } })
    writeFileSync(join(reviews, hashOf('global') + '.json'), reviewFixture(sharedReview!))
    writeFileSync(join(reviews, hashOf(scope) + '.json'), reviewFixture(only!))

    await setKnowledgeScopePrivacy(laptop.ctx, scope, 'private', { surface: 'serve', confirm: () => true })

    expect(existsSync(base)).toBe(false)
    expect(existsSync(join(reviews, hashOf(scope) + '.json'))).toBe(false)
    expect(objects.map(path => existsSync(path))).toEqual([false, true, true])
    expect(notes.every(note => isEncryptedNote(readFileSync(join(knowledge.dir, note.path), 'utf8')))).toBe(true)
  })

  it('keeps the old object through an in-flight sync and an unconfirmed update', async () => {
    const { laptop, home, homeId } = await pair()
    const { knowledge, knowledgeSync } = laptop.ctx
    const note = knowledge.write('global', { title: 'Runbook', body: 'Previous instructions.' })
    await knowledgeSync.sync(homeId)
    const hash = hashOf(readFileSync(join(knowledge.dir, note.path), 'utf8'))
    const object = join(knowledge.syncDir, 'objects', hash.slice(0, 2), hash)
    expect(existsSync(object)).toBe(true)

    const newer = knowledge.write('global', { id: note.id, title: 'Runbook', body: 'New instructions.' })
    let markStarted!: () => void
    let releaseApply!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const release = new Promise<void>(resolve => { releaseApply = resolve })
    const call = laptop.ctx.nodes.call.bind(laptop.ctx.nodes)
    const skipApply = vi.spyOn(laptop.ctx.nodes, 'call').mockImplementation(async (nodeId, method, args, initiator) => {
      if (method !== 'knowledge.sync.apply') return call(nodeId, method, args, initiator)
      markStarted()
      await release
    })
    const pending = knowledgeSync.sync(homeId)
    try {
      expect(await Promise.race([started, pending])).toBeUndefined()
      expect(pruneKnowledgeSyncObjects(knowledge.syncDir, false)).toBe(0)
      expect(existsSync(object)).toBe(true)
    } finally {
      releaseApply()
      skipApply.mockRestore()
      await pending
    }
    expect(bodyOf(home, 'global', 'Runbook')).toBe('Previous instructions.\n')
    expect(pruneKnowledgeSyncObjects(knowledge.syncDir, false)).toBe(0)
    expect(existsSync(object)).toBe(true)

    await knowledgeSync.sync(homeId)
    expect(bodyOf(home, 'global', 'Runbook')).toBe('New instructions.\n')
    expect(pruneKnowledgeSyncObjects(knowledge.syncDir, false)).toBe(1)
    expect(existsSync(object)).toBe(false)
    const newHash = hashOf(readFileSync(join(knowledge.dir, newer.path), 'utf8'))
    const newObject = join(knowledge.syncDir, 'objects', newHash.slice(0, 2), newHash)
    expect(existsSync(newObject)).toBe(true)

    knowledge.remove('global', note.id)
    await knowledgeSync.sync(homeId)
    expect(titles(home, 'global')).toEqual([])
    expect(pruneKnowledgeSyncObjects(knowledge.syncDir, false)).toBe(1)
    expect(existsSync(newObject)).toBe(false)
  })

  it.each([false, true])('releases a received revision after a remote delete (saved legacy tombstone: %s)', async legacy => {
    const { laptop, home, homeId } = await inProcessPair()
    const { knowledge, knowledgeSync } = laptop.ctx
    const scope = 'global'
    const day = 24 * 60 * 60_000
    const note = home.ctx.knowledge.write(scope, { title: 'Retired note', body: 'Keep in trash for undo.' })
    const active = home.ctx.knowledge.write(scope, { title: 'Active note', body: 'Keep the live revision.' })
    await knowledgeSync.sync(homeId)
    const live = join(knowledge.dir, note.path)
    const contents = readFileSync(live, 'utf8')
    const object = (hash: string) => join(knowledge.syncDir, 'objects', hash.slice(0, 2), hash)
    const retiredObject = object(hashOf(contents))
    const activeHash = hashOf(readFileSync(join(knowledge.dir, active.path), 'utf8'))
    const activeObject = object(activeHash)
    const reviewFile = join(knowledge.syncDir, 'reviews', `${hashOf(scope)}.json`)
    const reviews = () => JSON.parse(readFileSync(reviewFile, 'utf8'))
    const before = reviews()
    expect(before[note.id]).toMatchObject({ computer: { id: homeId }, received: { hash: hashOf(contents) } })
    expect([retiredObject, activeObject].every(existsSync)).toBe(true)

    const oldEdit = (Date.now() - 45 * day) / 1000
    utimesSync(live, oldEdit, oldEdit)
    // Keep the fixture's receipt consistent with an old file that was received unchanged.
    before[note.id].received.changedAt = statSync(live).ctimeMs
    writeFileSync(reviewFile, JSON.stringify(before))
    home.ctx.knowledge.remove(scope, note.id)
    await knowledgeSync.sync(homeId)
    const baseFile = join(knowledge.syncDir, 'peers', homeId, `${scope}.json`)
    expect(JSON.parse(readFileSync(baseFile, 'utf8'))[note.id]).toMatchObject({ deleted: true, hash: '' })
    expect(titles(laptop, scope)).toEqual([active.title])
    if (legacy) {
      // An earlier node saved the tombstone but left the receipt behind.
      writeFileSync(reviewFile, JSON.stringify(before))
      const stateFile = join(knowledge.syncDir, 'state', `${scope}.json`)
      const state = JSON.parse(readFileSync(stateFile, 'utf8'))
      const tombstone = state[note.id]
      const activeTombstone = { ...state[active.id], deleted: true, hash: '' }
      for (const invalid of [{ ...tombstone, path: 'Other.md' }, { ...tombstone, hash: activeHash }, { ...tombstone, deleted: false }]) {
        writeFileSync(stateFile, JSON.stringify({ ...state, [note.id]: invalid, [active.id]: activeTombstone }))
        knowledge.syncEntries(scope)
        expect(reviews()).toEqual(before)
      }
      writeFileSync(stateFile, JSON.stringify(state))
      await knowledgeSync.sync(homeId)
    }
    expect(reviews()[note.id]).toEqual({ computer: before[note.id].computer })
    expect(reviews()[active.id]).toEqual(before[active.id])

    const trash = join(knowledge.dir, '.trash', note.path)
    const { ctimeMs, mtimeMs } = statSync(trash)
    const cutoff = Math.max(ctimeMs, mtimeMs) + 30 * day
    let now = cutoff - 1
    const housekeeping = new Housekeeping({
      dataDir: laptop.dataDir, workFolder: new WorkFolder(laptop.dataDir), busy: () => false,
      repos: () => [], keepBranch: () => false, expiredProofImages: () => [], log: () => {},
      now: () => now, temporaryFolder: join(laptop.dataDir, 'unused-temp'),
    })
    const sweep = () => {
      writeFileSync(join(laptop.dataDir, 'housekeeping.json'), JSON.stringify({ firstAt: now - day, last: { trashFiles: 0, syncObjects: 0 } }))
      return housekeeping.run()
    }
    expect(await sweep()).toMatchObject({ syncObjects: 1, trashFiles: 0 })
    expect(existsSync(retiredObject)).toBe(false)
    expect(existsSync(activeObject)).toBe(true)
    expect(readFileSync(trash, 'utf8')).toBe(contents)
    now = cutoff + day
    expect(await housekeeping.run()).toMatchObject({ trashFiles: 2 })
    expect(existsSync(trash)).toBe(false)
  })

  it('holds a seed phrase added in another editor without deleting the last shared copy', async () => {
    const { laptop, home, homeId } = await pair()
    const note = home.ctx.knowledge.write('global', { title: 'Runbook', body: 'Previous instructions.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    const file = join(home.ctx.knowledge.dir, note.path)
    writeFileSync(file, readFileSync(file, 'utf8') + '\n' + seed + '\n')

    expect(home.ctx.knowledge.syncEntries('global').held).toEqual(['Runbook.md'])
    expect(home.ctx.knowledge.syncRead('global', [note.id])).toEqual([])
    expect(home.ctx.knowledge.relevant('Runbook')).not.toContain('Runbook')
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(laptop.ctx.knowledge.read('global', note.id).body).toBe('Previous instructions.\n')
    expect(readFileSync(file, 'utf8')).toContain(seed)
  })

  it('holds a seed phrase received from an older peer before caching it', async () => {
    const { laptop, homeId } = await pair()
    const id = 'remote-seed'
    const path = 'Remote seed.md'
    const content = ['---', 'perkos-id: ' + id, '---', seed, ''].join('\n')
    const hash = hashOf(content)
    const call = laptop.ctx.nodes.call.bind(laptop.ctx.nodes)
    const spy = vi.spyOn(laptop.ctx.nodes, 'call').mockImplementation((nodeId, method, args, initiator) => {
      if (method === 'knowledge.sync.hello') return Promise.resolve({ id: homeId, links: [] })
      if (method === 'knowledge.sync.entries') return Promise.resolve([entry(id, hash, path)])
      if (method === 'knowledge.sync.read') return Promise.resolve([{ id, path, content }])
      return call(nodeId, method, args, initiator)
    })
    try {
      await expect(laptop.ctx.knowledgeSync.sync(homeId)).resolves.toContainEqual(expect.objectContaining({ scopeId: 'global', pulled: 0 }))
      expect(titles(laptop, 'global')).toEqual([])
      expect(existsSync(join(laptop.ctx.knowledge.syncDir, 'objects', hash.slice(0, 2), hash))).toBe(false)
      expect(() => laptop.ctx.knowledge.syncApply('global', [{ id, path, content }], { id: homeId })).toThrow('a seed phrase')
    } finally {
      spy.mockRestore()
    }
  })

  it('saves a synced note with personal data and warns only for the new revision', async () => {
    const { ctx } = await machine(false)
    const warn = vi.fn()
    ctx.on('knowledge/personal', warn)
    const content = '---\nperkos-id: contact\n---\nContact alex@example.test.\n'
    const note = { id: 'contact', path: 'Contact.md', content }
    const computer = { id: 'other' }
    ctx.knowledge.syncApply('global', [note], computer)
    ctx.knowledge.syncApply('global', [note], computer)
    expect(ctx.knowledge.read('global', note.id).body).toBe('Contact alex@example.test.\n')
    expect(warn).toHaveBeenCalledExactlyOnceWith({
      type: 'knowledge/personal', scopeId: 'global', noteId: note.id, found: ['email address'], at: expect.any(Number),
    })
  })

  it('journals movement and failures, and skips idle sync', async () => {
    const { laptop, home, homeId } = await pair()
    const sync = () => laptop.ctx.knowledgeSync.sync(homeId)
    const entries = async () => (await laptop.ctx.log.query({ eventPrefix: 'sync.finished' })).entries
    const before = await entries()
    await sync()
    expect(await entries()).toEqual(before)

    home.ctx.knowledge.write('global', { title: 'New note', body: 'Shared from home.' })
    await sync()
    expect(await entries()).toContainEqual(expect.objectContaining({
      level: 'info', data: expect.objectContaining({ kind: 'knowledge', peerNodeId: homeId, pulled: 1, failed: false }),
    }))

    const call = vi.spyOn(laptop.ctx.nodes, 'call').mockRejectedValueOnce(new Error('link dropped'))
    try {
      await expect(sync()).rejects.toThrow('link dropped')
      expect(await entries()).toContainEqual(expect.objectContaining({
        level: 'warn', data: expect.objectContaining({ kind: 'knowledge', peerNodeId: homeId, failed: true }),
      }))
    } finally {
      call.mockRestore()
    }
  })

  it('syncs global and shared project notes over a direct TLS link with a pinned key', async () => {
    const { laptop, home, homeId } = await pair()
    expect(laptop.ctx.nodes.list().find(node => node.id === homeId)).toMatchObject({
      encrypted: true, fingerprint: home.ctx.nodes.self().fingerprint,
    })
    laptop.ctx.knowledge.write('global', { title: 'Ana', category: 'People', body: 'Runs the kitchen.' })
    home.ctx.knowledge.write('global', { title: 'Square POS', category: 'Tools', body: 'The register.' })
    const shared = laptop.ctx.projects.create({ orgId: laptop.ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const privateOne = laptop.ctx.projects.create({ orgId: laptop.ctx.orgs.defaultOrg().id, name: 'Only here' })
    home.ctx.projects.adopt({ id: shared.id, name: 'Cafe site' })
    home.ctx.knowledge.write(`project:${shared.id}`, { title: 'Corner Bistro', category: 'Competitors', body: 'Cheaper lunch.' })
    laptop.ctx.knowledge.write(`project:${privateOne.id}`, { title: 'Secret plan', body: 'Not for the home node.' })

    const reports = await laptop.ctx.knowledgeSync.sync(homeId)
    expect(reports.map(report => report.scopeId).sort()).toEqual(['global', `project:${shared.id}`].sort())
    expect(titles(home, 'global')).toEqual(['Ana', 'Square POS'])
    expect(titles(laptop, 'global')).toEqual(['Ana', 'Square POS'])
    expect(titles(laptop, `project:${shared.id}`)).toEqual(['Corner Bistro'])
    expect(bodyOf(laptop, `project:${shared.id}`, 'Corner Bistro')).toContain('Cheaper lunch.')
    const ana = laptop.ctx.knowledge.notes('global').find(note => note.title === 'Ana')
    expect(ana?.review).toBeUndefined()
    expect(home.ctx.knowledge.notes('global').find(note => note.title === 'Ana')).toMatchObject({
      id: ana?.id, review: { computer: { id: laptop.ctx.nodes.self().id }, pendingRevision: expect.any(String) },
    })
    expect(laptop.ctx.knowledge.notes('global').find(note => note.title === 'Square POS')?.review).toMatchObject({
      computer: { id: homeId, name: home.ctx.nodes.self().name }, pendingRevision: expect.any(String),
    })
    expect(home.ctx.projects.project(privateOne.id)).toBeUndefined()
    // A second sync with nothing new changes nothing.
    const quiet = await laptop.ctx.knowledgeSync.sync(homeId)
    expect(quiet.every(report => report.pulled + report.pushed + report.merged + report.conflicts === 0)).toBe(true)
  })

  it('quotes global rules pulled over a see-only link and keeps their review state local', async () => {
    const { laptop, home, homeId } = await pair()
    const remote = home.remote!
    remote.setLinkPermission(remote.status().devices[0]!.id, { agents: 'all', projects: 'all', may: ['see state'] })
    await until(() => laptop.ctx.nodes.sharingFrom(homeId)?.syncWrites === false)

    const note = home.ctx.knowledge.write('global', { title: 'Policy', category: 'Rules', body: 'Use the quasar schedule.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    const read = () => laptop.ctx.knowledge.read('global', note.id)
    expect(read().review).toMatchObject({ computer: { id: homeId }, pendingRevision: expect.any(String) })
    expect(laptop.ctx.knowledge.relevant('quasar')).toContain('\n> Use the quasar schedule.')
    const files = laptop.ctx.knowledge.syncEntries('global').entries
    desktop(laptop)['knowledge.accept']?.('global', note.id, read().review?.pendingRevision)
    expect(read().review?.pendingRevision).toBeUndefined()
    expect(laptop.ctx.knowledge.syncEntries('global').entries).toEqual(files)
    expect(home.ctx.knowledge.read('global', note.id).review).toBeUndefined()

    home.ctx.knowledge.write('global', { id: note.id, title: 'Policy', category: 'Rules', body: 'Use the new quasar schedule.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(read().review?.pendingRevision).toEqual(expect.any(String))
    expect(laptop.ctx.knowledge.relevant('quasar')).toContain('\n> Use the new quasar schedule.')
  })

  it.each([false, true])('unlinks with removal set to %s without disturbing other computers’ copies', async removeNotes => {
    // Keep both links on the laptop so Home and Studio do not sync directly during this test.
    vi.spyOn(Nodes.prototype, 'checkOwnedLinks').mockImplementation(() => undefined)
    const { laptop, home, homeId } = await pair()
    const studio = await machine(true)
    const { id: studioId } = await linkComputers(laptop.ctx.nodes, studio.remote!)
    await until(() => laptop.ctx.nodes.list().some(node => node.id === studioId && node.state === 'online'))
    const project = laptop.ctx.projects.create({ orgId: laptop.ctx.orgs.defaultOrg().id, name: 'Shared' })
    home.ctx.projects.adopt({ id: project.id, name: 'Shared' })
    const scope = `project:${project.id}`
    const globalNote = home.ctx.knowledge.write('global', { title: 'Home note', body: 'The home schedule.' })
    const rule = home.ctx.knowledge.write(scope, { title: 'Home rule', category: 'Rules', body: 'Check the home schedule.' })
    const accepted = home.ctx.knowledge.write('global', { title: 'Accepted', body: 'Original accepted revision.' })
    const edited = home.ctx.knowledge.write('global', { title: 'Edited', body: 'Original edited revision.' })
    const mixed = home.ctx.knowledge.write('global', { title: 'Mixed', body: 'Original shared revision.' })
    const legacy = home.ctx.knowledge.write('global', { title: 'Legacy', body: 'Imported before the eligibility record existed.' })
    laptop.ctx.knowledge.write('global', { title: 'Laptop note', body: 'Local knowledge.' })
    const studioNote = studio.ctx.knowledge.write('global', { title: 'Studio note', body: 'The studio schedule.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    const api = desktop(laptop)
    const revision = laptop.ctx.knowledge.read('global', accepted.id).review?.pendingRevision
    api['knowledge.accept']?.('global', accepted.id, revision)
    home.ctx.knowledge.write('global', { id: accepted.id, title: 'Accepted', body: 'A newer revision still awaiting review.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(laptop.ctx.knowledge.read('global', accepted.id).review?.pendingRevision).toBeDefined()
    laptop.ctx.knowledge.write('global', { id: edited.id, title: 'Edited', body: 'Edited on the laptop.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    home.ctx.knowledge.write('global', { id: edited.id, title: 'Edited', body: 'Edited again at home.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    await laptop.ctx.knowledgeSync.sync(studioId)
    studio.ctx.knowledge.write('global', { id: mixed.id, title: 'Mixed', body: 'Studio revised this note.' })
    await laptop.ctx.knowledgeSync.sync(studioId)
    await laptop.ctx.knowledgeSync.sync(homeId)
    home.ctx.knowledge.write('global', { id: mixed.id, title: 'Mixed', body: 'Home revised this note again.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(laptop.ctx.knowledge.read('global', mixed.id).review?.computer?.id).toBe(homeId)

    const syncDir = laptop.ctx.knowledge.syncDir
    const reviewFile = join(syncDir, 'reviews', `${hashOf('global')}.json`)
    const reviews = JSON.parse(readFileSync(reviewFile, 'utf8'))
    delete reviews[legacy.id].received
    writeFileSync(reviewFile, JSON.stringify(reviews))
    const homeBase = join(syncDir, 'peers', homeId)
    const studioBase = join(syncDir, 'peers', studioId, 'global.json')
    const objectFor = (note: { path: string }) => {
      const hash = hashOf(readFileSync(join(laptop.ctx.knowledge.dir, note.path), 'utf8'))
      return join(syncDir, 'objects', hash.slice(0, 2), hash)
    }
    const exclusive = objectFor(laptop.ctx.knowledge.read(scope, rule.id))
    const shared = objectFor(laptop.ctx.knowledge.read('global', globalNote.id))

    const offer = await api['nodes.unlink']?.(homeId) as NodeUnlinkCleanup
    expect(laptop.ctx.nodes.hasOutgoingLink(homeId)).toBe(false)
    expect(offer).toMatchObject({ notes: [
      { id: globalNote.id, scopeId: 'global', title: 'Home note' }, { id: rule.id, scopeId: scope, title: 'Home rule' },
    ], syncHistory: true })
    for (const path of [homeBase, studioBase, exclusive, shared]) expect(existsSync(path), path).toBe(true)
    expect(titles(laptop, scope)).toEqual(['Home rule'])
    if (removeNotes) expect(api['nodes.cleanUnlinkedKnowledge']?.(homeId, offer.revision)).toBeUndefined()
    expect(existsSync(homeBase)).toBe(!removeNotes)
    expect(existsSync(exclusive)).toBe(!removeNotes)
    expect(existsSync(studioBase)).toBe(true)
    expect(existsSync(shared)).toBe(true)
    await laptop.ctx.knowledgeSync.sync(studioId)
    expect(titles(laptop, 'global')).toEqual(['Accepted', 'Edited', ...(removeNotes ? [] : ['Home note']), 'Laptop note', 'Legacy', 'Mixed', 'Studio note'])
    expect(titles(laptop, scope)).toEqual(removeNotes ? [] : ['Home rule'])
    expect(existsSync(join(laptop.ctx.knowledge.dir, '.trash'))).toBe(false)
    expect(laptop.ctx.knowledge.read('global', studioNote.id).review?.computer?.id).toBe(studioId)
    expect(titles(studio, 'global')).toContain('Home note')
    expect(titles(home, 'global')).toContain('Home note')
  })

  it('keeps imported notes when unlinking is cancelled', async () => {
    const { laptop, home, homeId } = await pair()
    home.ctx.knowledge.write('global', { title: 'Home note', body: 'The home schedule.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    const unlink = vi.spyOn(laptop.ctx.nodes, 'unlink').mockResolvedValueOnce(false)
    try {
      await expect(desktop(laptop)['nodes.unlink']?.(homeId)).resolves.toBeUndefined()
      expect(laptop.ctx.nodes.hasOutgoingLink(homeId)).toBe(true)
      expect(titles(laptop, 'global')).toEqual(['Home note'])
    } finally {
      unlink.mockRestore()
    }
  })

  it('offers cleanup on retry after unlinking with a corrupt cleanup list', async () => {
    expectTypeOf<NodeUnlinkCleanup['unavailable']>().toEqualTypeOf<true | undefined>()
    const { laptop, home, homeId } = await pair()
    home.ctx.knowledge.write('global', { title: 'Home note', body: 'The home schedule.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    const base = join(laptop.ctx.knowledge.syncDir, 'peers', homeId, 'global.json')
    const original = readFileSync(base, 'utf8')
    writeFileSync(base, '{')

    const api = desktop(laptop)
    const unavailable = await api['nodes.unlink']?.(homeId) as NodeUnlinkCleanup
    expect(unavailable).toMatchObject({ unavailable: true, revision: '' })
    expect(laptop.ctx.nodes.hasOutgoingLink(homeId)).toBe(false)
    expect(titles(laptop, 'global')).toEqual(['Home note'])
    expect(readFileSync(base, 'utf8')).toBe('{')
    expect((await laptop.ctx.log.query({ eventPrefix: 'error.caught' })).entries).toContainEqual(expect.objectContaining({
      data: expect.objectContaining({ code: 'sync.knowledge', where: 'api.ts nodes.unlink cleanup', computer: homeId, errorName: 'SyntaxError' }),
    }))

    writeFileSync(base, original)
    const offer = api['nodes.cleanUnlinkedKnowledge']?.(homeId, unavailable.revision) as NodeUnlinkCleanup
    expect(offer.unavailable).toBeUndefined()
    expect(offer).toMatchObject({ notes: [{ title: 'Home note' }], syncHistory: true })
    expect(titles(laptop, 'global')).toEqual(['Home note'])
    expect(existsSync(base)).toBe(true)
    expect(api['nodes.cleanUnlinkedKnowledge']?.(homeId, offer.revision)).toBeUndefined()
    expect(titles(laptop, 'global')).toEqual([])
    expect(existsSync(base)).toBe(false)
  })

  it('keeps sync copies when removing the peer folder fails and removes them on retry', async () => {
    const { laptop, home, homeId } = await pair()
    const note = home.ctx.knowledge.write('global', { title: 'Home note', body: 'The home schedule.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    const syncDir = laptop.ctx.knowledge.syncDir
    const peer = join(syncDir, 'peers', homeId)
    const file = join(laptop.ctx.knowledge.dir, note.path)
    const hash = hashOf(readFileSync(file, 'utf8'))
    const object = join(syncDir, 'objects', hash.slice(0, 2), hash)
    const api = desktop(laptop)
    const offer = await api['nodes.unlink']?.(homeId) as NodeUnlinkCleanup
    expect(existsSync(object)).toBe(true)
    failPeerFolderRemoval(laptop, homeId, offer)
    expect(existsSync(peer)).toBe(true)
    expect(existsSync(object)).toBe(true)
    const retry = api['nodes.cleanUnlinkedKnowledge']?.(homeId, offer.revision) as NodeUnlinkCleanup
    expect(retry).toMatchObject({ notes: [], syncHistory: true })
    expect(api['nodes.cleanUnlinkedKnowledge']?.(homeId, retry.revision)).toBeUndefined()
    expect(existsSync(peer)).toBe(false)
    expect(existsSync(object)).toBe(false)
  })

  it('merges edits made on both computers before relinking after peer folder removal fails', async () => {
    const { laptop, home, homeId } = await pair()
    const { knowledge, knowledgeSync } = laptop.ctx
    const title = 'Menu'
    const original = 'Five dishes.\n\nOpen at 8.\n\nNo dessert.'
    const { id } = knowledge.write('global', { title, body: original })
    const imported = home.ctx.knowledge.write('global', { title: 'Home note', body: 'The home schedule.' })
    await knowledgeSync.sync(homeId)
    expect(bodyOf(home, 'global', title)).toBe(`${original}\n`)
    const api = desktop(laptop)
    const offer = await api['nodes.unlink']?.(homeId) as NodeUnlinkCleanup
    expect(offer.notes.map(note => note.id)).toEqual([imported.id])
    failPeerFolderRemoval(laptop, homeId, offer)
    expect(titles(laptop, 'global')).toEqual([title])

    knowledge.write('global', { id, title, body: original.replace('Five dishes.', 'Six dishes.') })
    home.ctx.knowledge.write('global', { id, title, body: original.replace('No dessert.', 'Flan for dessert.') })
    await linkComputers(laptop.ctx.nodes, home.remote!)
    await until(() => laptop.ctx.nodes.list().some(node => node.id === homeId && node.state === 'online'))
    await knowledgeSync.sync(homeId)

    expect(titles(laptop, 'global')).toEqual([title])
    expect(titles(home, 'global')).toEqual(['Home note', title])
    for (const each of [laptop, home]) expect(bodyOf(each, 'global', title)).toBe('Six dishes.\n\nOpen at 8.\n\nFlan for dessert.\n')
  })

  it('finds and removes the remaining sync copy after a partial failure', async () => {
    const { laptop, home, homeId } = await pair()
    const notes = ['First', 'Second'].map(title => home.ctx.knowledge.write('global', { title, body: 'The home schedule.' }))
    await laptop.ctx.knowledgeSync.sync(homeId)
    const syncDir = laptop.ctx.knowledge.syncDir
    const base = join(syncDir, 'peers', homeId, 'global.json')
    const copies = notes.map(note => {
      const hash = hashOf(readFileSync(join(laptop.ctx.knowledge.dir, note.path), 'utf8'))
      return join(syncDir, 'objects', hash.slice(0, 2), hash)
    })
    expect(copies.filter(existsSync)).toEqual(copies)
    const api = desktop(laptop)
    const offer = await api['nodes.unlink']?.(homeId) as NodeUnlinkCleanup
    const rm = vi.mocked(rmSync)
    const remove = rm.getMockImplementation()!
    let attempts = 0
    rm.mockImplementation((path, options) => {
      if (typeof path === 'string' && copies.includes(path) && ++attempts === 2) throw new Error('Cannot remove second sync copy')
      remove(path, options)
    })
    try {
      expect(() => api['nodes.cleanUnlinkedKnowledge']?.(homeId, offer.revision)).toThrow('Cannot remove second sync copy')
    } finally {
      rm.mockReset()
    }

    expect(titles(laptop, 'global')).toEqual([])
    expect(existsSync(base)).toBe(false)
    const remaining = copies.filter(existsSync)
    expect(remaining).toHaveLength(1)
    const retry = api['nodes.cleanUnlinkedKnowledge']?.(homeId, offer.revision) as NodeUnlinkCleanup
    expect(retry).toMatchObject({ notes: [], syncHistory: true })
    expect(copies.filter(existsSync)).toEqual(remaining)
    expect(api['nodes.cleanUnlinkedKnowledge']?.(homeId, retry.revision)).toBeUndefined()
    expect(copies.filter(existsSync)).toEqual([])
    expect(api['nodes.cleanUnlinkedKnowledge']?.(homeId, '')).toBeUndefined()
  })

  it('clears discard markers for notes that remain after a partial removal', async () => {
    const { laptop, home, homeId } = await pair()
    const notes = ['First', 'Second', 'Third'].map(title => home.ctx.knowledge.write('global', { title, body: 'The home schedule.' }))
    await laptop.ctx.knowledgeSync.sync(homeId)
    const files = notes.map(note => join(laptop.ctx.knowledge.dir, note.path))
    const api = desktop(laptop)
    const offer = await api['nodes.unlink']?.(homeId) as NodeUnlinkCleanup
    expect(offer.notes.map(note => note.title)).toEqual(['First', 'Second', 'Third'])
    const rm = vi.mocked(rmSync)
    const remove = rm.getMockImplementation()!
    rm.mockImplementation((path, options) => {
      if (path === files[1]) throw new Error('Cannot remove second note')
      remove(path, options)
    })
    try {
      expect(() => api['nodes.cleanUnlinkedKnowledge']?.(homeId, offer.revision)).toThrow('Cannot remove second note')
    } finally {
      rm.mockReset()
    }

    expect(files.map(file => existsSync(file))).toEqual([false, true, true])
    const reviewFile = join(laptop.ctx.knowledge.syncDir, 'reviews', `${hashOf('global')}.json`)
    const reviews = JSON.parse(readFileSync(reviewFile, 'utf8'))
    expect(notes.map(note => reviews[note.id].discarded?.id)).toEqual([notes[0]?.id, undefined, undefined])
    const retry = api['nodes.cleanUnlinkedKnowledge']?.(homeId, offer.revision) as NodeUnlinkCleanup
    expect(retry.notes.map(note => note.title)).toEqual(['Second', 'Third'])
    expect(api['nodes.cleanUnlinkedKnowledge']?.(homeId, retry.revision)).toBeUndefined()
    expect(files.map(file => existsSync(file))).toEqual([false, false, false])
  })

  it('refuses to remove notes and sync history if the computer was linked again', async () => {
    const { laptop, home, homeId } = await pair()
    home.ctx.knowledge.write('global', { title: 'Home note', body: 'The home schedule.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    const api = desktop(laptop)
    const offer = await api['nodes.unlink']?.(homeId) as NodeUnlinkCleanup
    await linkComputers(laptop.ctx.nodes, home.remote!)

    expect(() => api['nodes.cleanUnlinkedKnowledge']?.(homeId, offer.revision)).toThrow('This computer is linked again; nothing was removed.')
    expect(() => api['nodes.cleanUnlinkedKnowledge']?.(homeId, '')).toThrow('This computer is linked again; nothing was removed.')
    expect(titles(laptop, 'global')).toEqual(['Home note'])
    expect(existsSync(join(laptop.ctx.knowledge.syncDir, 'peers', homeId, 'global.json'))).toBe(true)
  })

  it('refreshes an unlink offer if a note is edited in the folder while the card is open', async () => {
    const { laptop, home, homeId } = await pair()
    const note = home.ctx.knowledge.write('global', { title: 'Home note', body: 'Original text.' })
    const restored = home.ctx.knowledge.write('global', { title: 'Restored note', body: 'Original restored text.' })
    await laptop.ctx.knowledgeSync.sync(homeId)
    const file = join(laptop.ctx.knowledge.dir, laptop.ctx.knowledge.read('global', note.id).path)
    const restoredFile = join(laptop.ctx.knowledge.dir, laptop.ctx.knowledge.read('global', restored.id).path)
    const original = readFileSync(restoredFile, 'utf8')
    writeFileSync(restoredFile, original.replace('Original restored text.', 'Changed in an editor.'))
    writeFileSync(restoredFile, original)
    const api = desktop(laptop)
    const initial = await api['nodes.unlink']?.(homeId) as NodeUnlinkCleanup
    expect(initial.notes.map(item => item.id)).toEqual([note.id])
    writeFileSync(file, readFileSync(file, 'utf8').replace('Original text.', 'Edited here.'))
    const next = api['nodes.cleanUnlinkedKnowledge']?.(homeId, initial.revision) as NodeUnlinkCleanup
    expect(next).toMatchObject({ notes: [], syncHistory: true })
    expect(next.revision).not.toEqual(initial.revision)
    const base = join(laptop.ctx.knowledge.syncDir, 'peers', homeId)
    expect(existsSync(base)).toBe(true)
    expect(api['nodes.cleanUnlinkedKnowledge']?.(homeId, next.revision)).toBeUndefined()
    expect(existsSync(base)).toBe(false)
    expect(readFileSync(file, 'utf8')).toContain('Edited here.')
    expect(readFileSync(restoredFile, 'utf8')).toBe(original)
  })

  it('merges edits made apart, and keeps the other side beside it when both edited the same line', async () => {
    const { laptop, home, homeId } = await pair()
    const note = laptop.ctx.knowledge.write('global', { title: 'Menu', category: 'Decisions', body: 'Five dishes.\n\nOpen at 8.\n\nNo dessert.' })
    await laptop.ctx.knowledgeSync.sync(homeId)

    laptop.ctx.knowledge.write('global', { id: note.id, title: 'Menu', category: 'Decisions', body: 'Five dishes, short names.\n\nOpen at 8.\n\nNo dessert.' })
    const there = home.ctx.knowledge.notes('global').find(each => each.title === 'Menu')
    home.ctx.knowledge.write('global', { id: there?.id ?? '', title: 'Menu', category: 'Decisions', body: 'Five dishes.\n\nOpen at 8.\n\nFlan for dessert.' })
    const merged = await laptop.ctx.knowledgeSync.sync(homeId)
    expect(merged.find(report => report.scopeId === 'global')?.merged).toBe(1)
    expect(laptop.ctx.knowledge.read('global', note.id).review).toMatchObject({ computer: { id: homeId }, pendingRevision: expect.any(String) })
    for (const each of [laptop, home]) expect(bodyOf(each, 'global', 'Menu')).toBe('Five dishes, short names.\n\nOpen at 8.\n\nFlan for dessert.\n')

    laptop.ctx.knowledge.write('global', { id: note.id, title: 'Menu', category: 'Decisions', body: 'Six dishes.\n\nOpen at 8.\n\nFlan for dessert.' })
    home.ctx.knowledge.write('global', { id: note.id, title: 'Menu', category: 'Decisions', body: 'Four dishes.\n\nOpen at 8.\n\nFlan for dessert.' })
    home.ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'trusted')
    const conflicted = await laptop.ctx.knowledgeSync.sync(homeId)
    expect(conflicted.find(report => report.scopeId === 'global')?.conflicts).toBe(1)
    expect((await laptop.ctx.log.query({ eventPrefix: 'sync.finished' })).entries).toContainEqual(expect.objectContaining({
      level: 'warn', data: expect.objectContaining({ kind: 'knowledge', peerNodeId: homeId, conflicts: 1, failed: false }),
    }))
    for (const each of [laptop, home]) {
      expect(bodyOf(each, 'global', 'Menu')).toContain('Six dishes.')
      const copy = each.ctx.knowledge.notes('global').find(item => item.title.startsWith('Menu (conflicted copy'))
      expect(copy, 'conflict copy').toBeDefined()
      expect(copy?.review?.pendingRevision).toEqual(expect.any(String))
      expect(each.ctx.knowledge.privacy().notes[copy!.id]).toBe('trusted')
      expect(each.ctx.knowledge.read('global', copy?.id ?? '').body).toContain('Four dishes.')
    }
  })

  it('lets an edit beat a delete, carries a delete and a rename, and keeps a note with a key at home', async () => {
    const { laptop, home, homeId } = await pair()
    const keep = laptop.ctx.knowledge.write('global', { title: 'Hours', body: '8 to 15.' })
    const drop = laptop.ctx.knowledge.write('global', { title: 'Old idea', body: 'Brunch on Sunday.' })
    const move = laptop.ctx.knowledge.write('global', { title: 'Supplier', category: 'Tools', body: 'Coffee from Lima Roasters.' })
    await laptop.ctx.knowledgeSync.sync(homeId)

    laptop.ctx.knowledge.remove('global', keep.id)
    home.ctx.knowledge.write('global', { id: keep.id, title: 'Hours', body: '8 to 16 on Fridays.' })
    home.ctx.knowledge.remove('global', drop.id)
    // A rename made in the file manager on the home node.
    const homeFolder = join(home.dataDir, 'knowledge', 'Global', 'Tools')
    renameSync(join(homeFolder, 'Supplier.md'), join(homeFolder, 'Coffee supplier.md'))
    // A key someone pasted into a note never leaves this computer.
    mkdirSync(join(laptop.dataDir, 'knowledge', 'Global'), { recursive: true })
    writeFileSync(join(laptop.dataDir, 'knowledge', 'Global', 'Keys.md'), 'OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz0123456789\n')

    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(laptop, 'global')).toEqual(['Coffee supplier', 'Hours', 'Keys'])
    expect(titles(home, 'global')).toEqual(['Coffee supplier', 'Hours'])
    expect(bodyOf(laptop, 'global', 'Hours')).toContain('8 to 16 on Fridays.')
    expect(laptop.ctx.knowledge.notes('global').find(note => note.title === 'Coffee supplier')?.id).toBe(move.id)
    expect(existsSync(join(laptop.dataDir, 'knowledge', '.trash', 'Global', 'Old idea.md'))).toBe(true)
    expect(readdirSync(join(home.dataDir, 'knowledge', 'Global')).some(name => name.startsWith('Keys'))).toBe(false)
    expect(readFileSync(join(home.dataDir, 'knowledge', 'Global', 'Hours.md'), 'utf8')).toContain('8 to 16 on Fridays.')
    // Deletes and moves settle: the next sync has nothing to carry.
    const quiet = await laptop.ctx.knowledgeSync.sync(homeId)
    expect(quiet.every(report => report.pulled + report.pushed + report.merged + report.conflicts === 0)).toBe(true)
    // A note that arrived by sync and is then deleted where it arrived goes away on the other side too.
    const hours = home.ctx.knowledge.notes('global').find(note => note.title === 'Hours')
    home.ctx.knowledge.remove('global', hours?.id ?? '')
    await laptop.ctx.knowledgeSync.sync(homeId)
    expect(titles(laptop, 'global')).toEqual(['Coffee supplier', 'Keys'])
  })

  it('lets only linked computers sync, never a paired phone', async () => {
    const home = await machine(false)
    const phone = createApi(home.ctx, { local: false, pickFolder: async () => undefined, openExternal: async () => undefined })
    expect(() => phone.handlers['knowledge.sync.entries']?.('global')).toThrow(/Only linked computers/)
    const computer = createApi(home.ctx, { local: false, peer: 'some-node', pickFolder: async () => undefined, openExternal: async () => undefined })
    expect(computer.handlers['knowledge.sync.entries']?.('global')).toEqual([])
    const note = { id: 'remote', path: 'Rules/Remote.md', content: '---\nperkos-id: remote\n---\nRemote text.\n', computer: { id: 'spoofed' } }
    computer.handlers['knowledge.sync.apply']?.('global', [note])
    const review = home.ctx.knowledge.read('global', note.id).review
    expect(review?.computer?.id).toBe('some-node')
    expect(() => computer.handlers['knowledge.accept']?.('global', note.id, review?.pendingRevision)).toThrow(/on the computer itself/)
    expect(() => phone.handlers['knowledge.accept']?.('global', note.id, review?.pendingRevision)).toThrow(/on the computer itself/)
    expect(() => desktop(home)['knowledge.sync.apply']?.('global', [note])).toThrow(/Only a linked computer/)
  })
})
