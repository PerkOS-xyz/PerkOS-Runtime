/**
 * The `knowledgeSync` service: the knowledge a project's agents read stays the
 * same on every node that works on the project, whatever node and model each
 * agent uses. This node syncs, over each link it holds, the global scope and
 * every project both nodes have (one project id, adopted on each). It runs when
 * a link opens, when a note changes here or there, and every few minutes.
 *
 * The node that holds the link keeps each base and its contents. Private scope
 * history is stored separately by link and scope so a revocation can remove
 * every revision without touching other bases. See `knowledge/sync.ts`
 * for how each note is decided. When two nodes link each other, only the one
 * with the smaller id syncs, so a conflict is never copied twice.
 */
import { BY_ITSELF } from '../../shared/initiator'
import { createHash, randomUUID, type KeyObject } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, rmSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { EncryptionPublicJwk, KnowledgePrivacyLabel, NodeUnlinkCleanup, NodeView, Project } from '../../shared/contract'
import { strictestLabel } from '../../shared/knowledge-privacy'
import { LEGACY_PROOF_MAX_CHARS } from './crypto-policy'
import { GLOBAL_SCOPE, hashOf, secretInNote, type KnowledgeSyncEntries, type KnowledgeSyncEntry } from './knowledge'
import { KnowledgeKeychainUnavailable, protectKnowledgeScope } from './knowledge-keys'
import { openNodeFrame, sealNodeFrame, signedBy, thumbprintOf, type NodeKey, type PublicJwk, type SealedNodeFrame } from './node-key'
import { canSyncScope, holdsBackSync, pendingPrivateRemovals, PRIVATE_SCOPE_KEY_SYNC, PRIVATE_SCOPE_SYNC_VERSION, PRIVATE_SYNC_REQUIRES_KEYS, PRIVATE_SYNC_REQUIRES_TLS, privateRemoval, privateSyncAccess, privateSyncFailureMessage, privateSyncUsesKey, readPrivateSyncFailure, samePrivateAccess, type PrivateRemoval, type PrivateSyncAccess, type PrivateSyncFailure } from './knowledge-privacy'
import { conflictPath, KNOWLEDGE_LABELS_VERSION, mergeNote, planSync, readSyncLabel, type SyncChange, type SyncContent, type SyncEntry, withId } from './knowledge/sync'
import type {} from './nodes'
import { readJson, writeJson } from './store'
import { linkGrants, readsScope, sharesScope } from '../link-permission'
import { journalSync } from './sync-journal'

declare module '@deepseek-ai/cordis' {
  interface Context {
    knowledgeSync: KnowledgeSync
  }
}

/** How often every online link syncs, besides the changes that start one at once. */
const EVERY_MS = 5 * 60_000
/** How long a burst of changes settles before a sync starts. */
const SETTLE_MS = 1500

const relayFrameInfo = Buffer.from('PerkOS knowledge relay frame v1')
const RELAY_FRAME_PROOF = 'perkos-knowledge-relay+jwt'
const RELAY_FRAME_TTL = 5 * 60_000
const RELAY_CLOCK_SKEW = 30_000
const FRAME_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const digestOf = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('base64url')

export interface KnowledgeRelayPeer {
  id: string
  identity: PublicJwk
  encryption: EncryptionPublicJwk
}

/** Both peer keys come from the bootstrap of the existing computer link. */
export function knowledgeRelayCodec(local: { id: string; identity: NodeKey; encryption: KeyObject }, peer: KnowledgeRelayPeer) {
  const header = (id: string, expiresAt: number, sender: string, recipient: string) => Buffer.from(JSON.stringify([id, expiresAt, sender, recipient]))
  return {
    async seal(frame: Uint8Array): Promise<{ id: string; wire: SealedNodeFrame }> {
      const id = randomUUID()
      const expiresAt = Date.now() + RELAY_FRAME_TTL
      const sealed = await sealNodeFrame(frame, local.encryption, peer.encryption, relayFrameInfo, header(id, expiresAt, local.id, peer.id))
      const proof = Buffer.from(local.identity.sign(RELAY_FRAME_PROOF, { id, expiresAt, aud: thumbprintOf(peer.identity), digest: digestOf(sealed) }))
      const wire = Buffer.alloc(2 + proof.length + sealed.byteLength)
      wire.writeUInt16BE(proof.length)
      wire.set(proof, 2)
      wire.set(sealed, 2 + proof.length)
      return { id, wire: wire as unknown as SealedNodeFrame }
    },
    async open(wire: Uint8Array): Promise<{ id: string; expiresAt: number; digest: string; body: Uint8Array }> {
      const bytes = Buffer.from(wire.buffer, wire.byteOffset, wire.byteLength)
      const proofEnd = bytes.length >= 2 ? 2 + bytes.readUInt16BE() : 0
      if (proofEnd <= 2 || proofEnd > 2 + LEGACY_PROOF_MAX_CHARS || proofEnd >= bytes.length) throw new Error('Invalid sealed node frame.')
      const proof = signedBy(bytes.toString('utf8', 2, proofEnd), peer.identity, RELAY_FRAME_PROOF)
      const sealed = bytes.subarray(proofEnd)
      const { id, expiresAt, aud, digest } = proof ?? {}
      if (typeof id !== 'string' || !FRAME_ID.test(id) || aud !== local.identity.thumbprint || digest !== digestOf(sealed)) {
        throw new Error('The sealed node frame could not be authenticated.')
      }
      const now = Date.now()
      if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt > now + RELAY_FRAME_TTL + RELAY_CLOCK_SKEW) {
        throw new Error('Invalid sealed node frame expiry.')
      }
      if (expiresAt <= now) throw new Error('The sealed node frame expired.')
      const body = await openNodeFrame(sealed, local.encryption, peer.encryption, relayFrameInfo, header(id, expiresAt, peer.id, local.id))
      return { id, expiresAt, digest, body }
    },
  }
}

const relayMethods = ['projects.list', 'knowledge.sync.hello', 'knowledge.sync.entries', 'knowledge.sync.read', 'knowledge.sync.apply'] as const
type KnowledgeRelayMethod = typeof relayMethods[number]
export function knowledgeRelayMethod(method: unknown): method is KnowledgeRelayMethod {
  return relayMethods.some(allowed => allowed === method)
}

type RelayCall = (method: KnowledgeRelayMethod, args: unknown[]) => Promise<unknown>

/** What a sync with one node did, scope by scope. */
export interface SyncReport {
  scopeId: string
  pulled: number
  pushed: number
  merged: number
  conflicts: number
}

const OBJECT_HASH = /^[a-f0-9]{64}$/
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isEntry = (value: unknown): value is KnowledgeSyncEntry => isRecord(value)
  && typeof value.id === 'string' && typeof value.path === 'string' && typeof value.hash === 'string'

type PrivateRefusal = { failure: PrivateSyncFailure; local: boolean }

function strictestExplicitLabel(labels: readonly (KnowledgePrivacyLabel | undefined)[]): KnowledgePrivacyLabel | undefined {
  return labels.some(label => label !== undefined) ? strictestLabel(labels) : undefined
}

function syncDirectory(dir: string): Dirent[] {
  const info = lstatSync(dir, { throwIfNoEntry: false })
  if (info === undefined) return []
  if (!info.isDirectory()) throw new Error('Invalid knowledge sync directory.')
  return readdirSync(dir, { withFileTypes: true })
}

function syncRecords(dir: string): unknown[] {
  return syncDirectory(dir).filter(file => file.name.endsWith('.json')).flatMap(file => {
    const records = file.isFile() ? readJson(join(dir, file.name), undefined) : undefined
    if (!isRecord(records)) throw new Error('Invalid knowledge sync records.')
    return Object.values(records)
  })
}

/** Keep the reference scan and removals synchronous with sync's object and base writes. */
export function pruneKnowledgeSyncObjects(dir: string, dryRun: boolean): number {
  const root = lstatSync(dir, { throwIfNoEntry: false })
  if (root === undefined) return 0
  if (!root.isDirectory()) throw new Error('Invalid knowledge sync directory.')
  const shards = syncDirectory(join(dir, 'objects'))
  if (shards.length === 0) return 0
  const referenced = new Set<string>()
  const mark = (hash: unknown): void => {
    if (hash === '') return // A delete has no object.
    if (typeof hash !== 'string' || !OBJECT_HASH.test(hash)) throw new Error('Invalid knowledge sync object reference.')
    referenced.add(hash)
  }
  const peers = join(dir, 'peers')
  for (const peer of syncDirectory(peers)) {
    if (!peer.isDirectory() && !peer.isSymbolicLink()) continue
    for (const entry of syncRecords(join(peers, peer.name))) {
      if (!isEntry(entry)) throw new Error('Invalid knowledge sync base.')
      mark(entry.hash)
    }
  }
  for (const review of syncRecords(join(dir, 'reviews'))) {
    if (!isRecord(review)) throw new Error('Invalid knowledge sync review.')
    for (const reference of [review.received, review.discarded]) {
      if (reference === undefined) continue
      if (!isRecord(reference)) throw new Error('Invalid knowledge sync review reference.')
      mark(reference.hash)
    }
  }
  let count = 0
  for (const shard of shards) {
    if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) continue
    const folder = join(dir, 'objects', shard.name)
    for (const file of syncDirectory(folder)) {
      const hash = /^\.([a-f0-9]{64})\.perkos-tmp$/.exec(file.name)?.[1] ?? file.name
      if (!file.isFile() || !OBJECT_HASH.test(hash) || !hash.startsWith(shard.name) || referenced.has(hash)) continue
      if (!dryRun) rmSync(join(folder, file.name))
      count += 1
    }
  }
  return count
}

export function discardOpenKnowledgeHistory(dir: string, scopeId: string): void {
  const name = scopeId.replace(/[^\w-]/g, '-') + '.json'
  const peers = join(dir, 'peers')
  for (const peer of syncDirectory(peers)) {
    if (!peer.isDirectory() && !peer.isSymbolicLink()) continue
    // Validate the directory the same way the reference scan does before removing a base.
    syncDirectory(join(peers, peer.name))
    rmSync(join(peers, peer.name, name), { force: true })
    rmSync(join(peers, peer.name, name + '.tmp'), { force: true })
  }
  pruneKnowledgeSyncObjects(dir, false)
}

/** Compare object versions. A path collision can leave the same text at different paths. */
function holdsVersion(current: KnowledgeSyncEntry | undefined, expected: SyncEntry | undefined): boolean {
  if (current?.discarded === true) return false
  if (expected === undefined || expected.deleted === true) return current === undefined || current.deleted === true
  return current !== undefined && current.deleted !== true && current.hash === expected.hash
}

export class KnowledgeSync extends Service {
  static readonly inject = ['knowledge', 'nodes', 'projects']

  private readonly running = new Map<string, Promise<SyncReport[]>>()
  private readonly preparingPrivate = new Map<string, Promise<PrivateSyncFailure | undefined>>()
  private readonly privateFailures = new Map<string, Map<string, PrivateRefusal>>()
  private readonly recoveringLegacy = new Set<string>()
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly relayCalls = new Map<string, RelayCall>()
  private online = new Set<string>()

  constructor(ctx: Context) {
    super(ctx, 'knowledgeSync')
    ctx.on('nodes/changed', nodes => this.watch(nodes))
    ctx.on('nodes/event', (nodeId, event) => {
      if (event.type === 'knowledge') this.schedule(nodeId, SETTLE_MS)
    })
    ctx.on('nodes/reset', (nodeId, sharingChanged) => {
      if (sharingChanged && this.online.has(nodeId)) this.schedule(nodeId, SETTLE_MS)
    })
    const scheduleOnline = () => {
      for (const nodeId of new Set([...this.online, ...this.relayCalls.keys()])) this.schedule(nodeId, SETTLE_MS)
    }
    ctx.on('knowledge/changed', scheduleOnline)
    ctx.on('knowledge/privacy', scheduleOnline)
    ctx.effect(() => {
      const timer = setInterval(() => {
        for (const nodeId of new Set([...this.online, ...this.relayCalls.keys()])) this.schedule(nodeId, 0)
      }, EVERY_MS)
      timer.unref()
      return () => {
        clearInterval(timer)
        for (const pending of this.timers.values()) clearTimeout(pending)
        this.timers.clear()
      }
    })
  }

  /** A link that just opened syncs at once. */
  private watch(nodes: NodeView[]): void {
    const now = new Set(nodes.filter(node => node.state === 'online').map(node => node.id))
    for (const nodeId of now) if (!this.online.has(nodeId)) this.schedule(nodeId, 0)
    this.online = now
  }

  private schedule(nodeId: string, delay: number): void {
    const pending = this.timers.get(nodeId)
    if (pending !== undefined) clearTimeout(pending)
    const timer = setTimeout(() => {
      this.timers.delete(nodeId)
      // Silent: the sync journals its own failure.
      void this.sync(nodeId).catch(() => undefined)
    }, delay)
    timer.unref()
    this.timers.set(nodeId, timer)
  }

  /**
   * Sync the knowledge this node shares with one linked node: the global scope and every project both have.
   * @param nodeId - a linked node, online.
   * @returns what happened in each scope; empty when the other node is the one that syncs.
   */
  sync(nodeId: string): Promise<SyncReport[]> {
    return this.queueSync(nodeId, false)
  }

  connectRelay(nodeId: string, call: RelayCall): () => void {
    this.relayCalls.set(nodeId, call)
    this.schedule(nodeId, SETTLE_MS)
    return () => {
      if (this.relayCalls.get(nodeId) !== call) return
      this.relayCalls.delete(nodeId)
      if (this.online.has(nodeId)) return
      clearTimeout(this.timers.get(nodeId))
      this.timers.delete(nodeId)
    }
  }

  private call(nodeId: string, method: KnowledgeRelayMethod, args: unknown[]): Promise<unknown> {
    const relay = this.relayCalls.get(nodeId)
    return relay === undefined ? this.ctx.nodes.call(nodeId, method, args, BY_ITSELF) : relay(method, args)
  }

  isRecoveringLegacySync(nodeId: string): boolean {
    return this.recoveringLegacy.has(nodeId)
  }

  recoverLegacySync(nodeId: string): void {
    if (nodeId >= this.ctx.nodes.self().id || !this.ctx.nodes.hasOutgoingLink(nodeId) || this.recoveringLegacy.has(nodeId)) return
    // The denied v1 manifest ends that pass. Refuse a new v1 hello from this peer until our pass exits.
    this.recoveringLegacy.add(nodeId)
    // Silent: queueSync journals the failure, and the peer can retry after the reservation clears.
    void this.queueSync(nodeId, true).catch(() => undefined).finally(() => this.recoveringLegacy.delete(nodeId))
  }

  private queueSync(nodeId: string, recoverLegacy: boolean): Promise<SyncReport[]> {
    // One sync per node at a time; a sync asked for during one runs right after it, so it sees every change.
    const before = this.running.get(nodeId) ?? Promise.resolve([])
    // Silent: the earlier sync says its own error; this one only waits for it to end.
    const reports: SyncReport[] = []
    const run = before.catch(() => []).then(async () => journalSync(this.ctx.get('log'), 'knowledge', nodeId, () => reports.reduce((total, report) => ({
      pulled: total.pulled + report.pulled,
      pushed: total.pushed + report.pushed,
      merged: total.merged + report.merged,
      refused: 0,
      conflicts: total.conflicts + report.conflicts,
    }), { pulled: 0, pushed: 0, merged: 0, refused: 0, conflicts: 0 }), async () => this.syncNode(nodeId, reports, recoverLegacy)))
    this.running.set(nodeId, run)
    // Silent: this handler only clears the running entry. The pass journals the failure and the caller receives it.
    void run.catch(() => undefined).finally(() => {
      if (this.running.get(nodeId) === run) this.running.delete(nodeId)
    })
    return run
  }

  private async syncNode(nodeId: string, reports: SyncReport[], recoverLegacy: boolean): Promise<SyncReport[]> {
    if (recoverLegacy && !this.ctx.nodes.hasOutgoingLink(nodeId)) return []
    const self = this.ctx.nodes.self()
    const hello = await this.privateHello(nodeId)
    const links = Array.isArray(hello.links) ? hello.links : []
    const capabilities = isRecord(hello.privacyLabels) ? hello.privacyLabels : undefined
    const withLabels = (capabilities?.version ?? hello.privacyLabels) === KNOWLEDGE_LABELS_VERSION
    const withPrivateScopes = withLabels && capabilities?.privateScopes === PRIVATE_SCOPE_SYNC_VERSION
    // Both link each other: the smaller id normally syncs, so conflicts are not copied twice.
    if (recoverLegacy) {
      if (hello.id !== nodeId || hello.privacyLabels !== KNOWLEDGE_LABELS_VERSION) return []
    } else if (typeof hello.id === 'string' && links.includes(self.id) && hello.id < self.id) return []
    if (withPrivateScopes) await this.syncPrivateRemovals(nodeId, capabilities.removals)
    const theirs = await this.call(nodeId, 'projects.list', []) as Project[]
    const shared = new Set((Array.isArray(theirs) ? theirs : []).map(project => project.id))
    const share = this.ctx.nodes.sharingFrom?.(nodeId)
    const scopes = [GLOBAL_SCOPE, ...this.ctx.projects.list().filter(project => shared.has(project.id)).map(project => `project:${project.id}`)]
    let refused: string | undefined
    for (const scopeId of scopes) {
      if (!readsScope(share, scopeId)) continue
      const grant = linkGrants.get(this.ctx.root)?.(nodeId)
      if (grant !== undefined && !sharesScope(grant, scopeId)) continue
      if (!withPrivateScopes || scopeId === GLOBAL_SCOPE) {
        const { access } = this.ctx.knowledge.privateSyncPolicy(scopeId, nodeId, false)
        if (access.mode !== 'blocked') reports.push(await this.syncScope(nodeId, scopeId, withLabels))
        continue
      }
      const { access } = this.ctx.knowledge.privateSyncPolicy(scopeId, nodeId, true)
      const remote = privateSyncAccess(await this.call(nodeId, 'knowledge.sync.entries',
        [scopeId, KNOWLEDGE_LABELS_VERSION, access, PRIVATE_SCOPE_SYNC_VERSION]))
      if (remote === undefined) throw new Error('The linked computer returned invalid Private scope access.')
      const current = () => this.ctx.knowledge.privateSyncPolicy(scopeId, nodeId, true, remote).access
      const initial = current()
      if (!canSyncScope(initial, remote)) {
        this.setPrivateSyncFailure(scopeId, nodeId)
        continue
      }
      if (initial.mode === 'open') {
        reports.push(await this.syncScope(nodeId, scopeId, withLabels, remote))
        continue
      }
      if (!this.hasEncryptedLink(nodeId)) {
        refused ??= PRIVATE_SYNC_REQUIRES_TLS
        continue
      }
      if (capabilities.scopeKey !== PRIVATE_SCOPE_KEY_SYNC) {
        refused ??= PRIVATE_SYNC_REQUIRES_KEYS
        continue
      }
      const localFailure = await this.preparePrivateSync(scopeId)
      if (!samePrivateAccess(current(), initial) || !this.ctx.nodes.hasOutgoingLink(nodeId)) continue
      if (localFailure !== undefined) this.setPrivateSyncFailure(scopeId, nodeId, localFailure, true)
      if (!this.hasEncryptedLink(nodeId)) throw new Error(PRIVATE_SYNC_REQUIRES_TLS)
      const readiness = await this.call(nodeId, 'knowledge.sync.entries',
        [scopeId, KNOWLEDGE_LABELS_VERSION, initial, PRIVATE_SCOPE_SYNC_VERSION, localFailure ?? PRIVATE_SCOPE_KEY_SYNC])
      const encryption = isRecord(readiness) ? readiness.encryption : undefined
      const peerFailure = readPrivateSyncFailure(encryption)
      if (localFailure === undefined) this.setPrivateSyncFailure(scopeId, nodeId, peerFailure)
      const failure = localFailure ?? peerFailure
      if (failure !== undefined) {
        refused ??= privateSyncFailureMessage(failure, localFailure === undefined ? this.peerName(nodeId) : undefined)
        continue
      }
      const readyAccess = privateSyncAccess(readiness)
      if (readyAccess === undefined || !canSyncScope(current(), readyAccess)) continue
      if (encryption !== PRIVATE_SCOPE_KEY_SYNC) throw new Error(PRIVATE_SYNC_REQUIRES_KEYS)
      try {
        reports.push(await this.syncScope(nodeId, scopeId, withLabels, readyAccess))
      } catch (error) {
        // The peer may lose its keychain between the readiness check and a read or apply.
        const problem = (['keychain', 'key'] as const).find(kind =>
          error instanceof Error && error.message === privateSyncFailureMessage(kind))
        if (problem === undefined) throw error
        this.setPrivateSyncFailure(scopeId, nodeId, problem)
        refused ??= privateSyncFailureMessage(problem, this.peerName(nodeId))
      }
    }
    if (refused !== undefined) throw new Error(refused)
    return reports
  }

  preparePrivateSync(scopeId: string): Promise<PrivateSyncFailure | undefined> {
    this.ctx.knowledge.assertPrivacyScope(scopeId)
    const pending = this.preparingPrivate.get(scopeId)
    if (pending !== undefined) return pending
    const run = protectKnowledgeScope(this.ctx, scopeId).then(() => undefined, (error: unknown): PrivateSyncFailure => {
      if (error instanceof KnowledgeKeychainUnavailable) return 'keychain'
      this.ctx.get('log')?.error('sync.knowledge', 'Preparing a Private scope key', error, { expected: true })
      return 'key'
    }).finally(() => this.preparingPrivate.delete(scopeId))
    this.preparingPrivate.set(scopeId, run)
    return run
  }

  setPrivateSyncFailure(scopeId: string, nodeId: string, failure?: PrivateSyncFailure, local = false): void {
    const saved = this.privateFailures.get(scopeId)
    const previous = saved?.get(nodeId)
    if (failure === undefined) {
      if (!saved?.delete(nodeId)) return
      if (saved?.size === 0) this.privateFailures.delete(scopeId)
    } else {
      if (previous?.failure === failure && previous.local === local) return
      const next = { failure, local }
      if (saved === undefined) this.privateFailures.set(scopeId, new Map([[nodeId, next]]))
      else saved.set(nodeId, next)
    }
    this.ctx.emit('knowledge/changed', scopeId, true)
  }

  privateSyncFailures(scopeId: string): Array<PrivateRefusal & { id: string }> {
    return Array.from(this.privateFailures.get(scopeId) ?? [], ([id, refusal]) => ({ id, ...refusal }))
  }

  private async privateHello(nodeId: string, action?: string, work?: PrivateRemoval): Promise<Record<string, unknown>> {
    const args = action === undefined ? [PRIVATE_SCOPE_SYNC_VERSION] : [PRIVATE_SCOPE_SYNC_VERSION, action, work]
    const reply = await this.call(nodeId, 'knowledge.sync.hello', args)
    if (!isRecord(reply)) throw new Error('The linked computer returned invalid knowledge sync status.')
    return reply
  }

  private async requestPrivateRemoval(nodeId: string, action: string, work: PrivateRemoval): Promise<boolean> {
    const { privacyLabels } = await this.privateHello(nodeId, action, work)
    if (!isRecord(privacyLabels) || privacyLabels.privateScopes !== PRIVATE_SCOPE_SYNC_VERSION
      || typeof privacyLabels.accepted !== 'boolean') throw new Error('The linked computer did not confirm the Private removal request.')
    return privacyLabels.accepted
  }

  private async syncPrivateRemovals(nodeId: string, remote: unknown): Promise<void> {
    // The same authenticated hello route remains available when the project grant narrows.
    for (const work of pendingPrivateRemovals(this.ctx.knowledge.syncDir, nodeId)) {
      if (!this.privateRemovalAction(nodeId, 'claim', work)) continue
      if (!await this.requestPrivateRemoval(nodeId, 'prepare', work)
        || !await this.requestPrivateRemoval(nodeId, 'remove', work)) throw new Error('The linked computer refused the Private copy removal.')
      this.privateRemovalAction(nodeId, 'acknowledge', work)
    }
    if (Array.isArray(remote)) for (const advertised of remote) {
      const work = privateRemoval(advertised)
      if (work === undefined || !await this.requestPrivateRemoval(nodeId, 'claim', work)) continue
      if (!this.ctx.nodes.hasOutgoingLink(nodeId)) return
      if (!this.privateRemovalAction(nodeId, 'prepare', work) || !this.privateRemovalAction(nodeId, 'remove', work)) {
        throw new Error('This computer refused the Private copy removal.')
      }
      if (!await this.requestPrivateRemoval(nodeId, 'acknowledge', work)) throw new Error('The linked computer refused the Private removal acknowledgement.')
    }
  }

  /** Route matching claims and receipts for the authenticated source or recipient. */
  privateRemovalAction(nodeId: string, action: unknown, work: PrivateRemoval): boolean {
    if (action === 'claim') return this.ctx.knowledge.claimPrivateRemoval(nodeId, work)
    // Keep the removal pending until the base and every cached revision are gone.
    const clearBase = () => {
      rmSync(this.privateScopeHistory(nodeId, work.scopeId), { recursive: true, force: true })
      this.setPrivateSyncFailure(work.scopeId, nodeId)
    }
    if (action === 'acknowledge') return this.ctx.knowledge.acknowledgePrivateRemoval(nodeId, work, clearBase)
    const computer = { id: nodeId, name: this.peerName(nodeId) }
    if (action === 'prepare') return this.ctx.knowledge.preparePrivateRemoval(computer, work)
    if (action === 'remove') return this.ctx.knowledge.removePrivateCopy(computer, work, clearBase)
    throw new Error('Choose a Private copy removal action.')
  }

  private peerName(nodeId: string): string {
    return this.ctx.nodes.list().find(node => node.id === nodeId)?.name ?? 'another computer'
  }

  private hasEncryptedLink(nodeId: string): boolean {
    return this.relayCalls.has(nodeId) || this.ctx.nodes.list().some(node => node.id === nodeId && node.state === 'online' && node.encrypted === true)
  }

  private baseFile(nodeId: string, scopeId: string): string {
    return join(this.peerDir(nodeId), `${scopeId.replace(/[^\w-]/g, '-')}.json`)
  }

  private peerDir(nodeId: string): string {
    return join(this.ctx.knowledge.syncDir, 'peers', nodeId.replace(/[^\w-]/g, '-'))
  }

  private privatePeerHistory(nodeId: string): string {
    return join(this.ctx.knowledge.syncDir, 'private-history', hashOf(nodeId))
  }

  private privateScopeHistory(nodeId: string, scopeId: string): string {
    return join(this.privatePeerHistory(nodeId), encodeURIComponent(scopeId))
  }

  private baseHashes(dir: string): Set<string> {
    const hashes = new Set<string>()
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue
      const base = readJson(join(dir, file.name), {}) as Record<string, SyncEntry>
      for (const entry of Object.values(base)) {
        if (isEntry(entry) && OBJECT_HASH.test(entry.hash)) hashes.add(entry.hash)
      }
    }
    return hashes
  }

  /** Show what can be removed, or remove it if it still matches the person's choice. */
  unlinkCleanup(nodeId: string, confirmed?: string): NodeUnlinkCleanup | undefined {
    if (!/^[\w-]{1,64}$/.test(nodeId)) throw new Error('Invalid computer ID.')
    if (this.ctx.nodes.hasOutgoingLink(nodeId)) {
      if (confirmed !== undefined) throw new Error('This computer is linked again; nothing was removed.')
      return undefined
    }
    const notes = this.ctx.knowledge.removableFrom(nodeId)
    const dir = this.peerDir(nodeId)
    const cleanupFile = `${dir}.cleanup.json`
    const pending = readJson(cleanupFile, [])
    if (!Array.isArray(pending) || pending.some(hash => typeof hash !== 'string' || !OBJECT_HASH.test(hash))) {
      throw new Error('Invalid knowledge sync cleanup records.')
    }
    const hasBase = existsSync(dir)
    const privateHistory = this.privatePeerHistory(nodeId)
    const hasPrivateHistory = syncDirectory(privateHistory).length > 0
    const syncHistory = hasBase || hasPrivateHistory || pending.length > 0
    if (!syncHistory && notes.length === 0) return undefined
    const hashes = hasBase ? this.baseHashes(dir) : new Set<string>()
    for (const hash of pending) hashes.add(hash)
    const revision = hashOf(JSON.stringify([nodeId, notes.map(({ scopeId, file, entry, changedAt }) => [scopeId, file, entry, changedAt]),
      syncHistory, [...hashes].sort(), hasPrivateHistory]))
    if (confirmed !== revision) {
      return { notes: notes.map(({ scopeId, scope, title, entry }) => ({ scopeId, scope, title, id: entry.id })), syncHistory, revision }
    }

    if (syncHistory) {
      for (const peer of syncDirectory(join(dir, '..'))) {
        if (!peer.isDirectory() || peer.name === nodeId) continue
        for (const hash of this.baseHashes(join(dir, '..', peer.name))) hashes.delete(hash)
      }
    }
    this.ctx.knowledge.removeFrom(notes)
    if (syncHistory) {
      // Retain the hashes for cleanup retries without leaving bases that refer to deleted objects.
      if (hashes.size > 0) writeJson(cleanupFile, [...hashes])
      if (hasPrivateHistory) rmSync(privateHistory, { recursive: true, force: true })
      if (hasBase) rmSync(dir, { recursive: true, force: true })
      for (const hash of hashes) rmSync(this.objectFile(hash), { force: true })
      rmSync(cleanupFile, { force: true })
    }
    return undefined
  }

  private objectFile(hash: string, dir = join(this.ctx.knowledge.syncDir, 'objects')): string {
    return join(dir, hash.slice(0, 2), hash)
  }

  private keep(scopeId: string, id: string, hash: string, content: string, dir?: string): void {
    const file = this.objectFile(hash, dir)
    if (!existsSync(file)) this.ctx.knowledge.noteFile(scopeId, file, { id, content, encrypted: dir === undefined ? undefined : true })
  }

  /** Keep the responding computer's copy of each revision it exchanged. */
  keepPrivateSyncObjects(scopeId: string, nodeId: string, notes: readonly SyncContent[]): void {
    const history = this.privateScopeHistory(nodeId, scopeId)
    for (const { id, content } of notes) this.keep(scopeId, id, hashOf(content), content, history)
  }

  private object(scopeId: string, id: string, hash: string | undefined, dir?: string): string | undefined {
    if (hash === undefined || hash === '') return undefined
    try {
      const content = this.ctx.knowledge.noteFile(scopeId, this.objectFile(hash, dir), { id })
      return hashOf(content) === hash ? content : undefined
    } catch {
      return undefined
    }
  }

  /** Sync one scope with one node, and keep the new base once both sides hold it. */
  private async syncScope(nodeId: string, scopeId: string, withLabels: boolean, remoteAccess?: PrivateSyncAccess): Promise<SyncReport> {
    const call = async (method: KnowledgeRelayMethod, args: unknown[]): Promise<unknown> => {
      if (privateSyncUsesKey(remoteAccess) && !this.hasEncryptedLink(nodeId)) throw new Error(PRIVATE_SYNC_REQUIRES_TLS)
      return this.call(nodeId, method, args)
    }
    const version = withLabels ? [KNOWLEDGE_LABELS_VERSION] : []
    const policy = () => this.ctx.knowledge.privateSyncPolicy(scopeId, nodeId, remoteAccess !== undefined, remoteAccess)
    const modes = (access: PrivateSyncAccess): PrivateSyncAccess[] => remoteAccess === undefined ? [] : [access]
    const peerEntries = async (access: PrivateSyncAccess): Promise<KnowledgeSyncEntries> => {
      const reply = await call('knowledge.sync.entries', [scopeId, ...version, ...modes(access)])
      const entries = withLabels && isRecord(reply) ? reply.entries : reply
      if (!Array.isArray(entries) || !entries.every(isEntry)) throw new Error('The linked computer returned invalid knowledge sync entries.')
      if (!withLabels) return { entries }
      if (!isRecord(reply)) throw new Error('The linked computer returned an invalid knowledge sync scope.')
      for (const entry of entries) readSyncLabel(entry.noteLabel)
      return { entries, scopeLabel: readSyncLabel(reply.scopeLabel) }
    }
    const report: SyncReport = { scopeId, pulled: 0, pushed: 0, merged: 0, conflicts: 0 }
    const initial = policy()
    if (!canSyncScope(initial.access, remoteAccess ?? { mode: 'open' })) return report
    const privateHistory = initial.access.mode === 'open' ? undefined : this.privateScopeHistory(nodeId, scopeId)
    const baseFile = privateHistory === undefined ? this.baseFile(nodeId, scopeId) : join(privateHistory, 'base.json')
    const remoteSnapshot = await peerEntries(initial.access)
    if (remoteAccess === undefined && remoteSnapshot.scopeLabel === 'private') return report
    const localPolicy = policy()
    if (!samePrivateAccess(localPolicy.access, initial.access)) return report
    const localSnapshot = this.ctx.knowledge.syncEntries(scopeId, true, localPolicy.visible)
    const local = new Map(localSnapshot.entries.map(entry => [entry.id, entry]))
    const remote = new Map(remoteSnapshot.entries.map(entry => [entry.id, entry]))
    const stored = readJson(baseFile, {}) as Record<string, SyncEntry>
    const remoteCopiesOnly = remoteAccess?.mode === 'copy'
    const base = new Map(Object.values(stored).filter(isEntry).filter(entry => localPolicy.visible(entry.id)
      && (!remoteCopiesOnly || remote.has(entry.id))).map(entry => [entry.id, entry]))
    const canPush = () => {
      const grant = linkGrants.get(this.ctx.root)?.(nodeId)
      return this.ctx.nodes.sharingFrom?.(nodeId)?.syncWrites !== false && (grant === undefined || sharesScope(grant, scopeId))
    }
    const writable = canPush()
    const discarded = (id: string) => local.get(id)?.discarded === true || remote.get(id)?.discarded === true
    const localPrivacy = this.ctx.knowledge.syncPolicy(scopeId)
    const peerHoldsBack = (id: string, scopeLabel = remoteSnapshot.scopeLabel, noteLabel?: KnowledgePrivacyLabel) =>
      withLabels && holdsBackSync(scopeId, true, scopeLabel, remote.get(id)?.noteLabel, noteLabel)
    // Keep hidden notes out of the plan without treating them as deletions of previously shared copies.
    const steps = planSync(local, remote, base).filter(({ id }) =>
      !discarded(id) && !localPrivacy.holdsBack(id, withLabels) && !peerHoldsBack(id))
    const canKeepSharedBase = (kind: typeof steps[number]['kind']) => kind === 'same' && privateHistory !== undefined
    const contentSteps = steps.filter(({ kind }) => writable || kind === 'pull' || canKeepSharedBase(kind))

    // Read what each side must send, in one call each.
    // Re-read a newly shared revision if an earlier apply installed the note but could not save its object.
    const needRemote = contentSteps.filter(({ kind, id }) => (kind === 'pull' || kind === 'merge'
      || (canKeepSharedBase(kind) && base.get(id)?.hash !== remote.get(id)?.hash)) && remote.get(id)?.deleted !== true).map(step => step.id)
    const needLocal = contentSteps.filter(step => step.kind !== 'drop' && local.get(step.id) !== undefined && local.get(step.id)?.deleted !== true).map(step => step.id)
    const grant = linkGrants.get(this.ctx.root)?.(nodeId)
    if (grant !== undefined && !sharesScope(grant, scopeId)) return report
    const keyVersion = privateHistory === undefined ? [] : [PRIVATE_SCOPE_KEY_SYNC]
    const remoteNotes = await call('knowledge.sync.read', [scopeId, needRemote, ...version, ...modes(initial.access), ...keyVersion]) as SyncContent[]
    if (withLabels) for (const note of remoteNotes) {
      readSyncLabel(note.noteLabel)
      readSyncLabel(note.scopeLabel)
    }
    const beforeApply = policy()
    if (!samePrivateAccess(beforeApply.access, initial.access)) return report
    const localNotes = this.ctx.knowledge.syncRead(scopeId, needLocal.filter(beforeApply.visible), withLabels)
    const fromRemote = new Map(remoteNotes.map(note => [note.id, note]))
    const fromLocal = new Map(localNotes.map(note => [note.id, note]))
    const currentPolicy = this.ctx.knowledge.syncPolicy(scopeId)

    const here: SyncChange[] = []
    const there: SyncChange[] = []
    // A label tightened during a read still protects the version of the text returned by that read.
    const localScopeLabel = strictestExplicitLabel([localSnapshot.scopeLabel, ...localNotes.map(note => note.scopeLabel)])
    const remoteScopeLabel = withLabels ? strictestExplicitLabel([remoteSnapshot.scopeLabel, ...remoteNotes.map(note => note.scopeLabel)]) : undefined
    const labelsHere = withLabels ? { scopeLabel: localScopeLabel === remoteScopeLabel ? undefined : remoteScopeLabel } : undefined
    const scopeLabelThere = withLabels && localScopeLabel !== remoteScopeLabel ? localScopeLabel : undefined
    // Store objects with the base, once the link has survived the last remote call.
    const objects = new Map<string, string>()
    const keep = (content: string): string => {
      const hash = hashOf(content)
      objects.set(hash, content)
      return hash
    }
    const next = new Map(base)
    const deleted = (entry: SyncEntry): SyncEntry => ({ id: entry.id, path: entry.path, hash: '', deleted: true })
    // As in the plan: a note the base knows that a side no longer lists was deleted on that side.
    const seen = (entry: SyncEntry | undefined, s: SyncEntry | undefined): SyncEntry | undefined => entry ?? (s === undefined ? undefined : deleted(s))
    for (const step of steps) {
      if (currentPolicy.holdsBack(step.id, withLabels) || peerHoldsBack(step.id, remoteScopeLabel, fromRemote.get(step.id)?.noteLabel)) continue
      const originalEntry = base.get(step.id)
      const a = seen(local.get(step.id), originalEntry)
      const b = seen(remote.get(step.id), originalEntry)
      const mine = fromLocal.get(step.id)
      const theirs = fromRemote.get(step.id)
      // An older peer may still send a secret. Hold it before writing any sync objects.
      if (theirs !== undefined && secretInNote(theirs.path, theirs.content)) {
        if (originalEntry !== undefined) next.set(step.id, originalEntry)
        continue
      }
      const localLabel = withLabels ? strictestExplicitLabel([a?.noteLabel, mine?.noteLabel]) : undefined
      const remoteLabel = withLabels ? strictestExplicitLabel([b?.noteLabel, theirs?.noteLabel]) : undefined
      // Compare labels independently of text revisions, and let each receiver reject any lower label.
      if (localLabel !== remoteLabel) {
        if (remoteLabel !== undefined) here.push({ id: step.id, noteLabel: remoteLabel })
        if (writable && localLabel !== undefined) there.push({ id: step.id, noteLabel: localLabel })
      }
      if (!writable && step.kind !== 'pull' && !canKeepSharedBase(step.kind)) continue
      if (step.kind === 'drop') {
        next.delete(step.id)
        continue
      }
      if (step.kind === 'same') {
        if (a !== undefined) next.set(step.id, a.deleted === true ? deleted(a) : { id: a.id, path: a.path, hash: a.hash })
        if (mine !== undefined) keep(mine.content)
        continue
      }
      if (step.kind === 'pull' && b !== undefined) {
        if (b.deleted === true) here.push({ id: step.id, deleted: true })
        else if (theirs !== undefined) here.push({ id: step.id, path: theirs.path, content: theirs.content })
        else continue
        next.set(step.id, b.deleted === true ? deleted(b) : { id: step.id, path: b.path, hash: keep(theirs?.content ?? '') })
        report.pulled += 1
        continue
      }
      if (step.kind === 'push' && a !== undefined) {
        if (a.deleted === true) there.push({ id: step.id, deleted: true })
        else if (mine !== undefined) there.push({ id: step.id, path: mine.path, content: mine.content })
        else continue
        next.set(step.id, a.deleted === true ? deleted(a) : { id: step.id, path: a.path, hash: keep(mine?.content ?? '') })
        report.pushed += 1
        continue
      }
      if (step.kind === 'merge' && mine !== undefined && theirs !== undefined) {
        const original = this.object(scopeId, step.id, originalEntry?.hash, privateHistory)
        const merged = original === undefined ? { clean: false as const } : mergeNote(mine.content, original, theirs.content)
        if (merged.clean) {
          // A move on one side keeps its place; a move on both sides keeps this node's.
          const path = mine.path === originalEntry?.path ? theirs.path : mine.path
          if (secretInNote(path, merged.content)) {
            if (originalEntry !== undefined) next.set(step.id, originalEntry)
            continue
          }
          here.push({ id: step.id, path, content: merged.content })
          there.push({ id: step.id, path, content: merged.content })
          next.set(step.id, { id: step.id, path, hash: keep(merged.content) })
          report.merged += 1
        } else {
          // The same lines changed on both sides: this node's version stays, the other one sits beside it.
          const copyId = randomUUID()
          const copyPath = conflictPath(theirs.path, this.peerName(nodeId), new Date())
          const copy = withId(theirs.content, copyId)
          const copyLabel = strictestExplicitLabel([localLabel, remoteLabel])
          there.push({ id: step.id, path: mine.path, content: mine.content })
          here.push({ id: copyId, path: copyPath, content: copy, noteLabel: copyLabel })
          there.push({ id: copyId, path: copyPath, content: copy, noteLabel: copyLabel })
          next.set(step.id, { id: step.id, path: mine.path, hash: keep(mine.content) })
          next.set(copyId, { id: copyId, path: copyPath, hash: keep(copy) })
          report.conflicts += 1
        }
      }
    }
    // The peer first: if the link drops now, nothing changed here and the next sync starts over from the same base.
    if (there.length > 0 || (writable && scopeLabelThere !== undefined)) {
      if (!canPush() || !samePrivateAccess(policy().access, initial.access)) return { scopeId, pulled: 0, pushed: 0, merged: 0, conflicts: 0 }
      const args: unknown[] = [scopeId, there, ...version]
      if (remoteAccess !== undefined) args.push(scopeLabelThere ?? null, initial.access, ...keyVersion)
      else if (scopeLabelThere !== undefined) args.push(scopeLabelThere)
      await call('knowledge.sync.apply', args)
    }
    // Unlinking may have completed while we waited for the other computer.
    if (!this.ctx.nodes.hasOutgoingLink(nodeId)) return { scopeId, pulled: 0, pushed: 0, merged: 0, conflicts: 0 }
    const current = policy()
    if (!samePrivateAccess(current.access, initial.access)) return { scopeId, pulled: 0, pushed: 0, merged: 0, conflicts: 0 }
    this.ctx.knowledge.syncApply(scopeId, here, { id: nodeId, name: this.peerName(nodeId) }, labelsHere,
      remoteAccess === undefined ? undefined : { visible: current.visible, receiveOffer: current.access.mode === 'copy' ? current.access.offer : undefined })
    if (!samePrivateAccess(policy().access, initial.access)) return report
    const changed = [...new Set([...base.keys(), ...next.keys()])].filter(id => !holdsVersion(base.get(id), next.get(id)))
    if (changed.length > 0) {
      // An apply can succeed without installing every change. Check both copies before releasing an old base.
      const confirmed = new Map((await peerEntries(policy().access)).entries.map(entry => [entry.id, entry]))
      if (!this.ctx.nodes.hasOutgoingLink(nodeId) || !samePrivateAccess(policy().access, initial.access)) return report
      const installed = new Map(this.ctx.knowledge.syncEntries(scopeId, true, policy().visible).entries.map(entry => [entry.id, entry]))
      for (const id of changed) {
        const proposed = next.get(id)
        const canKeep = proposed === undefined || proposed.deleted === true || objects.has(proposed.hash)
          || existsSync(this.objectFile(proposed.hash, privateHistory))
        if (canKeep && holdsVersion(confirmed.get(id), proposed) && holdsVersion(installed.get(id), proposed)) continue
        const previous = base.get(id)
        if (previous === undefined) next.delete(id)
        else next.set(id, previous)
      }
    }
    for (const { id, hash } of next.values()) {
      const content = objects.get(hash)
      if (content !== undefined) this.keep(scopeId, id, hash, content, privateHistory)
    }
    writeJson(baseFile, Object.fromEntries(next))
    return report
  }
}
