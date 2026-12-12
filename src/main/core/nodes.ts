/**
 * The `nodes` service: this computer as one node of the person's PerkOS
 * network, and the other computers linked from it. Each computer runs its
 * own agents with its own subscriptions and folders; a linked computer's
 * agents are used from here over the link, and their work keeps running
 * there when this computer drops off (a trip, a bad network).
 *
 * What is written here for a linked computer waits in a durable queue
 * (`<dataDir>/nodes/<id>/outbox.json`) and goes once, in order, as soon as
 * that computer can take it: every message carries an id the other computer
 * keeps, so one sent again after a dropped link is not answered twice. What
 * was last read from a linked computer is saved (`cache.json`), so its
 * agents and chats still show while it is unreachable.
 */
import type { BoardSnapshot } from '../../shared/board-events'
import { runUpdateCommand, type AutoUpdate, type PendingUpdateWait } from './auto-update'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdirSync, renameSync, rmSync } from 'node:fs'
import { platform } from 'node:os'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import { LINK_ACTIONS, LOCAL_INFERENCE_RESERVATION, type ComputerUpdateAnswer, type ComputerVersion, type Bot, type ChatMessage, type CoreEvent, type EncryptionKeyChange, type EncryptionPublicJwk, type IdleUpdateAnswer, type LinkPermission, type LinkShare, type LinkWaiting, type RosterNode, type NodeView, type ProjectOverview, type QueuedLinkedCall, type QueuedMessage, type RuntimeStatus, type UpdateAnswer, type UpdateRelease } from '../../shared/contract'
import type { LendingDeskCalls, LendingGrant } from '../../shared/contract'
import { type Asking, AT_THE_WINDOW, BY_ITSELF } from '../../shared/initiator'
import { cleanComputerName, namesInReach, sameComputer } from '../../shared/computer-name'
import { activityLimit, incomingActivity, isBuilderWait, type Activity } from '../../shared/activity'
import type {} from './roster'
import { linkEvent, linkGrants, versionForLink } from '../link-permission'
import { matchesUpdateRelease } from '../../shared/update-release'
import type { NotPeer } from './account'
import type { READ_RECOVERY_COPY, RecoveryPeer, SAVE_RECOVERY_COPY } from './knowledge-recovery'
import { computerName } from './computer'
import { ENCRYPTION_KEY_PROOF, KEY_CHANGED, encryptionKeyFingerprint, nodeEncryptionKey, nodeKey, publicJwk, readLinkSecret, recoverNodeKeys, signedBy, takeEncryptionKey, thumbprintOf, type EncryptionKeyRefusal, type LinkCredentials, type NodeKey, type PublicJwk } from './node-key'
import { discoverTls, encryptedAddress, pinnedPost, PinnedLinkAgent, tlsAddress, validTlsPort, WRONG_COMPUTER, WrongComputer } from './link-tls'
import { plainNodeLinksAllowed } from './link-retirement'
import { objectOf, startExchange, type LinkChannel } from './link-exchange'
import { IntroductionDeclined, IntroductionWaits, introductionError, nearby } from './link-requests'
import { nodeFingerprint } from '../../shared/key'
import { grantId, heardLinkEnd, LINK_ENDED, LINK_END_ACK, LINK_END_DELIVERY, LINK_END_PATH, LINK_GRANT, LinkEndNotes, tokenHash, verifiesEnd, verifiesEndAck, type EndDelivery } from './link-ended'
import type {} from './lending-grant'
import { LinkUnavailable, NodeLink, type BorrowedTaskCall, type LinkOptions } from './node-link'
import { linkedQueued } from '../../shared/linked-timeout'
import { LINKED_INFERENCE_ACTIVE, LINKED_INFERENCE_CANCEL, LINKED_INFERENCE_CHUNK_BYTES, LINKED_INFERENCE_MODELS, LINKED_INFERENCE_PULL,
  LINKED_INFERENCE_RELEASE, LINKED_INFERENCE_REQUEST, LINKED_INFERENCE_RESPONSE_BYTES, LINKED_INFERENCE_START,
  readLinkedInferenceGrant, readLinkedInferenceModels, type LinkedInferenceBinding, type LinkedInferenceGrant, type LinkedInferenceModels } from '../../shared/linked-inference'
import { SEND_BACK_REVIEW, type ReviewSendBackReceipt } from '../../shared/review'
import { readReviewFeedbackAnchor, SEND_BACK_REVIEW_ANCHOR, type ReviewFeedbackAnchor } from '../../shared/review-feedback'
import { projectScope } from './board'
import { CHECKPOINT_SYNC, cleanVector } from './oplog'
import { isSharedScope } from './oplog-sync'
import { PeerLinkJournal } from './peer-link-journal'
import { timed } from './perf'
import { readJson, writeJson } from './store'
import { updateNotice } from '../notices'

declare module '@deepseek-ai/cordis' {
  interface Context {
    nodes: Nodes
  }
  interface Events {
    /** A computer was linked or unlinked, came online or dropped, or its queue changed. */
    'nodes/version'(computer: ComputerVersion): void
    'nodes/changed'(nodes: NodeView[]): void
    /** An event from a linked computer. */
    'nodes/event'(nodeId: string, event: CoreEvent, snapshot?: BoardSnapshot): void
    /** A linked computer came back after more happened than it keeps. */
    'nodes/reset'(nodeId: string, sharingChanged?: true): void
    /** A link made by the PerkOS Cloud account was closed: that computer was taken out of the account, or this one signed out. */
    'nodes/closed'(name: string, why: LinkClosed): void
    /** The person gave this computer another name. */
    'nodes/renamed'(name: string): void
    /** A linked computer says what it is called now. */
    'nodes/named'(nodeId: string, name: string): void
    /** Asked of whoever keeps computers that linked themselves to this one: what they are called. */
    'nodes/names-wanted'(add: (name: string) => void): void
    /** An authenticated incoming link can answer rollback reads on this socket. */
    'nodes/rollback-ready'(nodeId: string): void
  }
}

/** The system's own name for this computer, held to the same rule as one the person gives: other computers and agents read it too. */
const systemName = (): string => cleanComputerName(computerName()) || 'This computer'

export interface NodesConfig {
  dataDir: string
  /** A desktop waits until it can show an end notice and ask about unsent messages. */
  linksReady?: Promise<void> | undefined
  /** Reconnect pauses, for tests. */
  link?: LinkOptions
  /** How often the links between the person's own computers are checked; 15 seconds unless a test says. */
  ownedCheckMs?: number
  /** False: those links are checked only when asked, never by themselves. For tests that need one order of events. */
  ownedChecks?: false
}

/** The port PerkOS Runtime serves other devices on. */
const DEFAULT_PORT = 3170
/** The most messages of one chat kept to show while its computer is unreachable. */
const CACHED_MESSAGES = 200
/** How soon a message waits again for an agent that was still answering, when no event says it finished. */
const BUSY_RETRY_MS = 15_000
/** How long after an answer ends there the next waiting message goes. */
const AFTER_TURN_MS = 250
/** Give a live send-back a short chance to report its actual outcome. */
const TASK_CALL_REPLY_MS = 1_000
const TASK_CALL_RETRY_MS = 2_000

interface ExactReviewSendBack {
  revision: string
  anchor?: ReviewFeedbackAnchor
}

interface PendingSendBack {
  id: string
  taskId: string
  note: string
  asking: Asking
  projectId?: string
  grant?: string
  review?: ExactReviewSendBack
  queuedAt?: number
  error?: string
}

const sendBackPayload = (taskId: string, note: string, asking: Asking): string => tokenHash(JSON.stringify([taskId, note, asking]))
/**
 * Events that belong to the other computer's own window, never forwarded from it. A computer on an older version
 * still sends what its terminals print: it stops here, and so do the privacy labels it sent before it stopped.
 */
const NOT_FORWARDED = new Set(['nodes', 'node/event', 'node/reset', 'remote', 'terminal/data', 'terminal/exit', 'knowledge/privacy'])

/** Why a link made by the account was closed. */
export type LinkClosed = 'taken-out' | 'signed-out' | 'peer-ended'

/**
 * How long a link made by the account stands without the account's list being read: as long as the statement a
 * computer shows for it is good. After that nobody can say the other computer is still in the account, and the
 * link is paused until the list can be read again.
 */
export const UNCHECKED_MS = 7 * 24 * 60 * 60_000

/** What a link made by the account keeps about the other computer: its id in the account, and when the account's list last had it. */
export interface ByAccount {
  deviceId: string
  checkedAt: number
}

/**
 * The line that says a link was closed, for the person at this computer.
 * @param name - the other computer.
 * @param why - why it was closed.
 */
export function closedNotice(name: string, why: LinkClosed): string {
  if (why === 'peer-ended') return `${name} ended the link`
  return why === 'taken-out'
    ? `${name} was taken out of your PerkOS Cloud account, so its link was closed.`
    : `This computer is no longer signed in to PerkOS Cloud, so its link with ${name} was closed.`
}

interface Linked {
  grant?: string
  key?: PublicJwk
  encryptionKey?: EncryptionPublicJwk
  /** The encryption key came from an older computer, with no signature: only the pinned link vouches for it. */
  encryptionKeyUnsigned?: true
  /** The encryption key came signed with the computer's identity key: an unsigned key never replaces it. */
  encryptionKeySigned?: true
  /** The last time a saved encryption key was replaced, with the short fingerprints of both keys. */
  encryptionKeyChanged?: EncryptionKeyChange
  tlsRequired?: true
  tlsPort?: number
  encrypted?: boolean
  computer?: ComputerVersion
  id: string
  name: string
  url: string
  linkedAt: number
  lastSeenAt?: number
  permissionEnded?: number | null
  permission?: LinkPermission
  share?: LinkShare
  /** A new connection opened but never confirmed permission to read Desk decisions. */
  deskDecisionSharePending?: true
  joinNotices?: Array<{ id: string; name: string }>
  /** Set for a link made with no code, by the account. A link made with a code does not depend on the account. */
  account?: ByAccount
}

interface Cache {
  projects: ProjectOverview[]
  bots: Bot[]
  runtimes: RuntimeStatus[]
  histories: Record<string, ChatMessage[]>
  folders: Record<string, string | null>
}

/**
 * @param address - what the person typed: a name or address, with or without `http://` and a port.
 * @returns the computer's base address, such as `http://zknexuss-mac-studio:3170`.
 */
export function nodeAddress(address: string): string {
  const typed = address.trim()
  if (typed === '') throw new Error('Write the other computer\'s address or name.')
  let url: URL
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`)
  } catch {
    throw new Error('That address does not look right. Write it as it shows on the other computer, such as http://100.64.0.2:3170.')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('The address starts with http:// or https://.')
  if (url.port === '' && url.protocol === 'http:') url.port = String(DEFAULT_PORT)
  return url.origin
}

/** Words for an error from a call. */
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * The addresses this computer may dial for another of the person's computers: each on this network or on the private
 * network the links use. A name counts only when every address it has does, and it is dialed at the first of them.
 * @param candidates - addresses as the asking computer gave them.
 * @returns the ones to try, without repeats.
 */
async function nearbyAddresses(candidates: unknown[]): Promise<string[]> {
  const found = await Promise.all(candidates.map(async candidate => {
    let url: URL
    try {
      url = new URL(nodeAddress(typeof candidate === 'string' ? candidate : ''))
    } catch {
      return undefined
    }
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (isIP(host) !== 0) return nearby(host) ? url.origin : undefined
    // Silent: a name that does not resolve is not dialed, like one that leads outside.
    const resolved = await lookup(host, { all: true }).catch(() => [])
    const first = resolved[0]
    if (first === undefined || !resolved.every(each => nearby(each.address))) return undefined
    url.hostname = first.family === 6 ? `[${first.address}]` : first.address
    return url.origin
  }))
  return [...new Set(found.filter((address): address is string => address !== undefined))]
}

/** What a computer answers when it lets this one in. */
interface Admitted { permission?: LinkPermission; token?: unknown; key?: unknown; node?: { id?: unknown; name?: unknown }; error?: unknown }

/** A coordinator asked to link a computer this one cannot reach. */
export const LINK_NOT_HERE = 'Link both computers to this one first.'
/** A coordinator asked to link a computer that was let in as a guest. */
export const LINK_GUEST = 'A guest computer cannot be linked this way.'
/** A phone, or a computer this one does not own, asked this one to admit another computer. */
export const LINK_FROM_OWNED = 'Only a computer you own can ask this one to link another of your computers.'

/**
 * Whether a link is one of the person's own computers: made by the account, kept from before guest links
 * existed, or given every action of "One of my computers" with no time limit and no task limit.
 * @param permission - what that computer may do here. Absent on a link from before guest links.
 * @param byAccount - the link was made by the PerkOS account, with no code.
 */
export function ownComputerLink(permission: LinkPermission | undefined, byAccount = false): boolean {
  if (byAccount || permission === undefined) return true
  return permission.agents === 'all' && permission.projects === 'all'
    && Array.isArray(permission.may) && LINK_ACTIONS.every(action => permission.may.includes(action))
    && permission.until === undefined && permission.taskLimit === undefined && permission.endedAt === undefined
}

export interface OwnedPeer {
  id: string
  name: string
  key?: PublicJwk
  byAccount: boolean
  url?: string
  address?: string
}

export const OWNED_REQUEST = 'link/owned-request'
export const OWNED_METHODS = ['nodes.ownedPeers', 'nodes.grantOwned', 'nodes.acceptOwned', 'nodes.dropOwned', 'nodes.ownedAnswered'] as const
type OwnedMethod = typeof OWNED_METHODS[number]
// Advertised at ownedReady, and served only in the reverse direction of that same socket.
export const OWNED_ROLLBACK_READ = 'oplog.rollbackSince'
type OwnedSocketMethod = OwnedMethod | typeof OWNED_ROLLBACK_READ
export type OwnedCall = (method: OwnedSocketMethod, args: unknown[]) => Promise<unknown>
/** `probe`: only ask whether the person here approved the computer, before the other one grants anything. */
type OwnedOptions = { automatic?: true; certificate?: unknown; tlsPort?: number; probe?: true }
/** How long the computers wait for a person before introducing a pair again, unless the person's answer comes first. */
const INTRODUCTION_BACKOFF_MS = 600_000
/**
 * What a computer says in its `nodes.ownedPeers` report when it asks its person before linking a computer another one
 * introduces. An older computer says nothing: it is never asked to let one in, and it is not asked before it dials.
 */
export const OWNED_INTRODUCTIONS = 1
const pairOf = (left: string, right: string): string => [left, right].sort((a, b) => a.localeCompare(b)).join('/')
type ComputerName = { id: string; name: string }
type OwnedPair = { computers: [ComputerName, ComputerName]; unconfirmed?: true }
interface OwnedReport {
  peers: ComputerName[]
  urls: string[]
  port?: number
  introductions?: number
}
type OwnedRequest = { type: typeof OWNED_REQUEST; id: string; method: OwnedSocketMethod; args: unknown[] }

/** Fixed pairing operations and rollback reads on computers that dialed the local listener. */
export const ownedListeners = new WeakMap<Context, {
  peers(): OwnedPeer[]
  has(id: string): boolean
  urls(): string[]
  port(): number | undefined
  call(id: string, rollback?: true): OwnedCall | undefined
  grant(args: unknown[], automatic: OwnedOptions | undefined, accountRequired: boolean, from: ComputerName): Promise<unknown>
  drop(id: unknown, grant: unknown): boolean
  /** Ask the person at this window about a computer `from` introduces; throws until they approved it. */
  introduce(from: ComputerName, newcomer: ComputerName & { key: PublicJwk }, permission: LinkPermission, address: string): void
  /** Forget the person's answer about that computer: its link here ended. */
  forget(key: PublicJwk | undefined): void
}>()

/** The fixed "One of my computers" grant, when a payload is exactly that and nothing was added. */
function ownLinkPermission(value: unknown): LinkPermission | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const permission = value as LinkPermission
  if (!ownComputerLink(permission) || permission.may.length !== LINK_ACTIONS.length) return undefined
  if (typeof permission.givenAt !== 'number' || typeof permission.givenBy !== 'string' || permission.givenBy === '' || permission.completed !== 0) return undefined
  return { agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0, givenAt: permission.givenAt, givenBy: permission.givenBy }
}

/** Why the other computer's account statement was not taken, said to the person at this one. */
const NOT_LINKED: Record<NotPeer, string> = {
  'signed-out': 'This computer is no longer signed in to PerkOS. Sign in again, or link with a code.',
  'not-a-statement': 'That computer did not show a PerkOS account this one can check. Link it with a code.',
  'another-account': 'That computer is signed in to another PerkOS account. Link it with a code.',
  'taken-out': 'That computer was taken out of your PerkOS account. Sign in on it again, or link it with a code.',
}

export class Nodes extends Service {
  static readonly inject = ['secrets']

  private readonly incomingOnline = new Set<string>()
  private readonly builderWaits = new Map<string, Map<string, Activity>>()

  builderWait(nodeId: string, taskId: string): string | undefined {
    return this.builderWaits.get(nodeId)?.get(taskId)?.text
  }

  /** Online linked computers in either direction. Incoming links share the same log. */
  reachable(): Set<string> {
    return new Set([...this.incomingOnline, ...this.list().filter(node => node.state === 'online').map(node => node.id)])
  }

  updater?: AutoUpdate
  version: ComputerVersion = {}

  publishVersion(): void {
    const load = this.ctx.get('nodeLoad')
    this.version.pressure = load?.pressure === true
    if (load?.thermalPressure) this.version.thermalPressure = true
    else delete this.version.thermalPressure
    this.ctx.emit('nodes/changed', this.list())
    this.publishComputer()
  }

  private publishComputer(): void {
    const computer = { ...this.version, ...this.keyView(), updateNotice: updateNotice(this.version), missingOwnedLinks: this.missingOwnedLinks }
    this.ctx.emit('nodes/version', computer)
  }

  async checkUpdateFor(folder: string): Promise<void> {
    if (!this.updater || this.ctx.get('brakes')?.stopped === true) return
    try {
      const origin = await runUpdateCommand(folder, 'git', ['remote', 'get-url', 'origin'])
      if (origin === this.updateOrigin) await this.updater.check(true, true)
    } catch { /* The project may have been removed. */ }
  }
  async updateNow(): Promise<void> {
    if (this.ctx.get('brakes')?.stopped === true) return
    await this.updater?.updateNow()
  }

  async requestUpdate(release?: UpdateRelease): Promise<UpdateAnswer> {
    if (this.ctx.get('brakes')?.stopped === true || this.updater === undefined) return 'unavailable'
    return this.updater.requestUpdate(release)
  }

  releaseTargets(release: UpdateRelease, ids: string[]): { id: string; name: string; fingerprint?: string }[] {
    const available = [this.self(), ...this.list().filter(node => node.canApproveUpdateRelease === true)]
    return ids.map(id => {
      const node = available.find(each => each.id === id)
      if (!node || !matchesUpdateRelease(node.updateRelease, release)) {
        throw new Error('The selected computers or their update changed. Check the update card again.')
      }
      return { id, name: node.name, ...(node.fingerprint === undefined ? {} : { fingerprint: node.fingerprint }) }
    })
  }

  async approveUpdateRelease(release: UpdateRelease, targets: ReturnType<Nodes['releaseTargets']>): Promise<ComputerUpdateAnswer[]> {
    const answers: ComputerUpdateAnswer[] = []
    const self = this.identity.id
    // Get linked computers' acknowledgements before this window can restart.
    for (const computer of targets.filter(target => target.id !== self)) {
      const linked = this.linked().find(node => node.id === computer.id)
      const link = this.links.get(computer.id)
      let answer: UpdateAnswer = 'no-answer'
      if (link?.open && linked !== undefined) {
        if (!this.canApproveUpdateOn(linked) || linked.key === undefined || nodeFingerprint(linked.key) !== computer.fingerprint
          || !matchesUpdateRelease(linked.computer?.updateRelease, release)) answer = 'unavailable'
        else {
          try {
            answer = await link.call<UpdateAnswer>('nodes.acceptUpdateRelease', [release], AT_THE_WINDOW)
          } catch (error) {
            if (link.open) answer = reasonOf(error) === 'Unknown call nodes.acceptUpdateRelease.' ? 'unsupported' : 'unavailable'
          }
        }
      }
      answers.push({ id: computer.id, name: computer.name, answer })
    }
    if (targets.some(target => target.id === self)) {
      answers.push({ id: self, name: this.identity.name, answer: await this.requestUpdate(release) })
    }
    return answers
  }

  private canApproveUpdateOn(node: Linked): boolean {
    return node.key !== undefined && node.encrypted === true && node.permissionEnded == null
      && ownComputerLink(node.permission, node.account !== undefined) && this.links.get(node.id)?.open === true
  }

  async requestIdleUpdate(): Promise<IdleUpdateAnswer> {
    if (this.ctx.get('brakes')?.stopped === true || this.updater === undefined) return { answer: 'unavailable' }
    return this.updater.requestIdleUpdate()
  }

  async requestPeerIdleUpdate(id: string, asking: Asking): Promise<IdleUpdateAnswer> {
    this.find(id)
    const link = this.links.get(id)
    if (!link?.open) return { answer: 'no-answer' }
    try {
      return await link.call<IdleUpdateAnswer>('nodes.requestIdleUpdate', [], asking)
    } catch (error) {
      if (reasonOf(error) === 'Unknown call nodes.requestIdleUpdate.') return { answer: 'unsupported' }
      if (!link.open) return { answer: 'no-answer' }
      throw error
    }
  }

  async updateAll(): Promise<ComputerUpdateAnswer[]> {
    const answers = await Promise.all(this.linked().map(async ({ id, name }) => ({
      id, name, answer: await this.requestPeerUpdate(id),
    })))
    // Collect the linked computers' answers before this computer can restart.
    return [{ ...this.identity, answer: await this.requestUpdate() }, ...answers]
  }

  private async requestPeerUpdate(id: string): Promise<UpdateAnswer> {
    const link = this.links.get(id)
    if (!link?.open) return 'no-answer'
    try {
      const computer = await link.call<ComputerVersion>('nodes.self', [], AT_THE_WINDOW)
      if (computer?.updateRequestsSupported !== true) return 'unsupported'
      return await link.call<UpdateAnswer>('nodes.requestUpdate', [], AT_THE_WINDOW)
    } catch (error) {
      if (reasonOf(error) === 'Unknown call nodes.requestUpdate.') return 'unsupported'
      return 'no-answer'
    }
  }

  updateOrigin = ''

  saveUpdateSettings(patch: { enabled?: boolean; updateWhenIdle?: boolean; waitingSince?: Record<string, number>; pendingWait?: PendingUpdateWait }): void {
    const file = join(this.config.dataDir, 'auto-update.json')
    writeJson(file, { ...(readJson(file, {}) as Record<string, unknown>), ...patch })
  }

  updateEvenWhenBusy(enabled: boolean): void {
    if (!this.updater) throw new Error('Updates require a source checkout.')
    this.saveUpdateSettings({ updateWhenIdle: enabled })
    this.updater.setUpdateWhenIdle(enabled)
    if (enabled && this.ctx.get('brakes')?.stopped !== true) void this.updater.check(true)
  }

  keepLatest(enabled: boolean): void {
    if (!this.updater) throw new Error('Updates require a source checkout.')
    this.saveUpdateSettings({ enabled })
    this.updater.setEnabled(enabled)
    this.publishVersion()
    if (enabled && this.ctx.get('brakes')?.stopped !== true) void this.updater.check(true, true)
  }

  private readonly file: string
  private readonly dir: string
  private readonly linkEnds: LinkEndNotes
  private readonly sendingEnds = new Set<string>()
  confirmDiscardOutbox?: (name: string, count: number, ended: boolean) => Promise<boolean>
  private readonly identity: { id: string; name: string }
  private readonly nodeFile: string
  private readonly storedId: string | undefined
  key?: NodeKey
  encryptionKey?: EncryptionPublicJwk
  private readonly links = new Map<string, NodeLink>()
  private readonly seenJoins = new Set<string>()
  private readonly joinedPeers = new Set<string>()
  private readonly waiting = new Map<string, { url: string; channel: LinkChannel; key: PublicJwk; expiresAt: number; accountId?: string; tlsPort?: number }>()
  private readonly adopting = new Set<string>()
  /** Each linked computer's last replacement key that was journaled, so both directions of a link write it once. */
  private readonly replacedEncryptionKeys = new Map<string, string>()
  /** Each linked computer's last refused key that was journaled, so a key refused on every reconnect is written once. */
  private readonly refusedEncryptionKeys = new Map<string, string>()
  private readonly mergedUpdates = new Set<string>()
  private readonly problems = new Map<string, string>()
  private readonly flushing = new Set<string>()
  private readonly again = new Set<string>()
  private readonly shares = new Map<string, LinkShare>()
  private readonly awaitingDeskDecisionShares = new Set<string>()
  private readonly sharingRevisions = new Map<string, number>()
  private readonly busyRetry = new Map<string, NodeJS.Timeout>()
  private readonly sendingTaskCalls = new Set<string>()
  private readonly taskCallRetries = new Map<string, NodeJS.Timeout>()
  private readonly taskCallWaiters = new Map<string, (error?: string, receipt?: ReviewSendBackReceipt) => void>()
  /** Links made by the account that are paused: the account's list could not be read for too long. */
  private readonly paused = new Set<string>()
  private ownedTimer?: NodeJS.Timeout
  private ownedRunning = false
  private ownedAgain = false
  private ownedActive = false
  private repairOwned = false
  private readonly pairingOwned = new Set<string>()
  private readonly waitingOwned = new Set<string>()
  /** Pairs waiting for a person's answer, and until when they are not introduced again. */
  private readonly introductionWaits = new Map<string, number>()
  private readonly ownedReports = new Map<string, OwnedReport>()
  private missingOwnedLinks: OwnedPair[] = []

  constructor(ctx: Context, private readonly config: NodesConfig) {
    super(ctx, 'nodes')
    ctx.on('nodes/event', (nodeId, event) => {
      if (event.type !== 'activity/link') return
      if (event.online) this.incomingOnline.add(nodeId)
      else {
        this.incomingOnline.delete(nodeId)
        this.builderWaits.delete(nodeId)
      }
    })
    ctx.on('remote/changed', () => this.checkOwnedLinks())
    ctx.on('work/activity', (taskId, text, ageMs) => {
      for (const [nodeId, link] of this.links) this.sendActivity(nodeId, link, { type: 'activity', taskId, ...(text === undefined ? {} : { text }), ageMs })
    })
    // A link made by the account lasts while the other computer is in the account and this one is signed in.
    ctx.on('account/list-wanted', want => { if (this.linked().some(each => each.account !== undefined)) want() })
    ctx.on('account/listed', (listed, asked) => {
      this.accountListed(listed, asked).catch((error: unknown) => this.ctx.get('log')?.write('warn', 'node.check-failed', { data: { reason: reasonOf(error) } }))
    })
    ctx.on('account/changed', account => { if (account === undefined) this.accountGone() })
    this.file = join(config.dataDir, 'nodes.json')
    for (const node of this.linked()) {
      if (node.share !== undefined) this.shares.set(node.id, node.share)
      if (node.deskDecisionSharePending === true) this.awaitingDeskDecisionShares.add(node.id)
    }
    this.dir = join(config.dataDir, 'nodes')
    this.linkEnds = new LinkEndNotes(join(config.dataDir, 'outgoing-link-ends.json'))
    const nodeFile = join(config.dataDir, 'node.json')
    const stored = readJson(nodeFile, {}) as Record<string, unknown>
    this.storedId = typeof stored['id'] === 'string' ? stored['id'] : undefined
    this.nodeFile = nodeFile
    // The name the person gave it here, if they did; else the system's own.
    const given = typeof stored['name'] === 'string' ? cleanComputerName(stored['name']) : ''
    this.identity = { id: this.storedId ?? '', name: given === '' ? systemName() : given }
  }

  async [Service.init](): Promise<void> {
    const key = await nodeKey(this.ctx.secrets, true, this.ctx.get('log'))
    if (key !== undefined) this.key = key
    this.encryptionKey = (await nodeEncryptionKey(this.ctx.secrets, true))?.jwk
    // Existing IDs index local and shared records. New computers use the full key hash.
    if (this.storedId === undefined) {
      this.identity.id = key?.thumbprint ?? randomUUID()
      const stored = readJson(this.nodeFile, {}) as Record<string, unknown>
      writeJson(this.nodeFile, { ...stored, id: this.identity.id })
    }
    this.ctx.effect(() => {
      let disposed = false
      let retry: NodeJS.Timeout | undefined
      const start = (): void => {
        if (disposed) return
        this.ownedActive = true
        void this.connectAll()
        this.checkOwnedLinks(true)
        void this.deliverLinkEnds()
        retry = setInterval(() => void this.deliverLinkEnds(), this.config.link?.retryMaxMs ?? 15_000).unref()
      }
      const check = setInterval(() => this.checkOwnedLinks(), this.config.ownedCheckMs ?? 15_000).unref()
      if (this.config.linksReady === undefined) start()
      else void this.config.linksReady.then(start)
      return () => {
        disposed = true
        this.ownedActive = false
        clearTimeout(this.ownedTimer)
        clearInterval(check)
        clearInterval(retry)
        for (const link of this.links.values()) link.stop()
        this.links.clear()
        for (const timer of this.busyRetry.values()) clearTimeout(timer)
        this.busyRetry.clear()
        for (const timer of this.taskCallRetries.values()) clearTimeout(timer)
        this.taskCallRetries.clear()
      }
    })
  }

  private keyView(): { fingerprint?: string } {
    return this.key === undefined ? {} : { fingerprint: nodeFingerprint(this.key.jwk) }
  }

  /** @returns this computer, as linked computers know it. */
  self(): { id: string; name: string; missingOwnedLinks?: OwnedPair[] } & ComputerVersion {
    return { ...this.identity, ...this.version, ...this.keyView(), updateNotice: updateNotice(this.version), largeReviewDiffs: true, updateRequestsSupported: true,
      ...(this.missingOwnedLinks.length === 0 ? {} : { missingOwnedLinks: this.missingOwnedLinks }) }
  }

  /**
   * Give this computer another name, or take the system's own again.
   * The name is kept here, announced to everyone who looks at this computer, and told to the computers linked to it.
   * @param value - the new name; empty to use the system's name.
   * @returns this computer, as it is now known.
   * @throws when a linked computer already has that name: agents are told which computer does what by name.
   */
  rename(value: string): { id: string; name: string } & ComputerVersion {
    const given = cleanComputerName(value)
    const name = given === '' ? systemName() : given
    // Keeping the name it has is never refused, and neither is going back to the system's own: that is the name it
    // had before anyone chose one. Taking another is refused when a computer this one works with answers to it.
    if (given !== '' && name !== this.identity.name) {
      const other = this.others().find(each => sameComputer(each, name))
      if (other !== undefined) throw new Error(`A computer linked with this one is already called ${other}. Choose another name.`)
    }
    writeJson(this.nodeFile, given === '' ? { id: this.identity.id } : { id: this.identity.id, name: given })
    if (name === this.identity.name) return this.self()
    this.identity.name = name
    this.ctx.emit('nodes/renamed', name)
    // The roster every computer reads is written again with the new name.
    this.changed()
    for (const nodeId of this.links.keys()) this.introduce(nodeId)
    return this.self()
  }

  /**
   * The names of the computers this one works with: the ones it dialed, the ones that dialed it, and the ones it
   * reaches through them, which plans name too.
   */
  private others(): string[] {
    const names = this.linked().map(node => node.name)
    this.ctx.emit('nodes/names-wanted', name => { names.push(name) })
    return [...names, ...namesInReach(this.ctx.get('roster')?.list() ?? [], this.identity.id, this.reachable())]
  }

  /** Tell a computer this one is linked to what this one is called. One on an older version does not know the call: it keeps the name it had. */
  private introduce(nodeId: string): void {
    const link = this.links.get(nodeId)
    if (link?.open !== true) return
    // Silent: a computer on an older version does not know the call and keeps the name it had.
    link.call('nodes.named', [this.identity.name], BY_ITSELF).catch(() => undefined)
  }

  private linked(): Linked[] {
    const value = readJson(this.file, [])
    return Array.isArray(value) ? value.filter((each): each is Linked => typeof each === 'object' && each !== null && typeof (each as Linked).id === 'string' && typeof (each as Linked).url === 'string') : []
  }

  private find(nodeId: string): Linked {
    const node = this.linked().find(each => each.id === nodeId)
    if (node === undefined) throw new Error('That computer is not linked to this one.')
    return node
  }

  private save(nodes: Linked[]): void {
    writeJson(this.file, nodes)
  }

  private folder(nodeId: string): string {
    if (!/^[\w-]+$/.test(nodeId)) throw new Error('Invalid computer id.')
    return join(this.dir, nodeId)
  }

  private outbox(nodeId: string): QueuedMessage[] {
    const value = readJson(join(this.folder(nodeId), 'outbox.json'), [])
    return Array.isArray(value) ? value as QueuedMessage[] : []
  }

  private writeOutbox(nodeId: string, items: QueuedMessage[]): void {
    writeJson(join(this.folder(nodeId), 'outbox.json'), items)
    this.changed()
  }

  private taskCallFile(nodeId: string, exact: boolean): string {
    // An older Runtime can replay its original queue without seeing exact review notes.
    return join(this.folder(nodeId), exact ? 'review-send-backs.json' : 'task-calls.json')
  }

  private storedTaskCalls(nodeId: string, exact: boolean): PendingSendBack[] {
    return readJson(this.taskCallFile(nodeId, exact), []) as PendingSendBack[]
  }

  private taskCalls(nodeId: string): PendingSendBack[] {
    return [...this.storedTaskCalls(nodeId, false), ...this.storedTaskCalls(nodeId, true)]
      .sort((first, second) => (first.queuedAt ?? 0) - (second.queuedAt ?? 0))
  }

  private writeTaskCalls(nodeId: string, items: PendingSendBack[], exact: boolean): void {
    writeJson(this.taskCallFile(nodeId, exact), items)
    this.changed()
  }

  private cache(nodeId: string): Cache {
    const value = readJson(join(this.folder(nodeId), 'cache.json'), {}) as Partial<Cache>
    return { projects: value.projects ?? [], bots: value.bots ?? [], runtimes: value.runtimes ?? [], histories: value.histories ?? {}, folders: value.folders ?? {} }
  }

  private remember(nodeId: string, change: (cache: Cache) => void): void {
    const cache = this.cache(nodeId)
    change(cache)
    writeJson(join(this.folder(nodeId), 'cache.json'), cache)
  }

  /** The agent list last returned by a directly linked computer. */
  knownBots(nodeId: string): Bot[] | undefined {
    return (readJson(join(this.folder(nodeId), 'cache.json'), {}) as Partial<Cache>).bots
  }

  onlineIds(): string[] {
    return Array.from(this.links).filter(([, link]) => link.open).map(([id]) => id)
  }

  /** This computer's encryption key, signed with its identity key so the computers it links with can check it. */
  encryptionKeySignature(): string | undefined {
    return this.encryptionKey === undefined ? undefined : this.key?.sign(ENCRYPTION_KEY_PROOF, { x: this.encryptionKey.x })
  }

  /**
   * Journal that a linked computer's saved encryption key was replaced. Data encrypted for the old key cannot be read
   * with the new one, so the journal says when and which keys. Both directions of a link write it once.
   * @returns the change, with the short fingerprints of both keys.
   */
  encryptionKeyReplaced(nodeId: string, from: EncryptionPublicJwk, to: EncryptionPublicJwk): EncryptionKeyChange {
    const change = { at: Date.now(), from: encryptionKeyFingerprint(from), to: encryptionKeyFingerprint(to) }
    if (this.replacedEncryptionKeys.get(nodeId) !== to.x) {
      this.replacedEncryptionKeys.set(nodeId, to.x)
      this.ctx.get('log')?.write('warn', 'node.encryption_key_changed', { data: { nodeId, oldFingerprint: change.from, newFingerprint: change.to } })
    }
    return change
  }

  /**
   * Journal that a linked computer's offered encryption key was refused and the saved one kept. Written once per key.
   * @param reason - why the key was not taken.
   */
  encryptionKeyRefused(nodeId: string, offered: EncryptionPublicJwk, reason: EncryptionKeyRefusal): void {
    if (this.refusedEncryptionKeys.get(nodeId) === offered.x) return
    this.refusedEncryptionKeys.set(nodeId, offered.x)
    this.ctx.get('log')?.write('warn', 'node.encryption_key_refused', { data: { nodeId, fingerprint: encryptionKeyFingerprint(offered), reason } })
  }

  /** @returns every linked computer, with its state and its queue. */
  list(): NodeView[] {
    return this.linked().map(node => {
      const problem = this.problems.get(node.id)
      const builderLimitEditable = this.shares.get(node.id)?.builderLimitEditable
      const { fingerprint: _advertised, ...computer } = node.computer ?? {}
      const taskChanges = this.taskCalls(node.id).map(({ taskId, error }) => ({ taskId, error }))
      return {
        ...computer,
        ...(node.key === undefined ? {} : { fingerprint: nodeFingerprint(node.key) }),
        id: node.id,
        name: node.name,
        url: node.url,
        state: this.links.get(node.id)?.open === true ? 'online' : 'offline',
        canApproveUpdateRelease: this.canApproveUpdateOn(node),
        encrypted: node.tlsRequired === true && node.encrypted !== true ? undefined : node.encrypted,
        linkedAt: node.linkedAt,
        ...(node.lastSeenAt === undefined ? {} : { lastSeenAt: node.lastSeenAt }),
        ...(problem === undefined ? {} : { problem }),
        ...(node.encryptionKeyChanged === undefined ? {} : { encryptionKeyChanged: node.encryptionKeyChanged }),
        ...(node.permissionEnded == null ? {} : { permissionEnded: node.permissionEnded }),
        ...(typeof builderLimitEditable === 'boolean' ? { builderLimitEditable } : {}),
        // Who wrote each one stays here: the list goes to every device and computer that may look.
        queued: this.outbox(node.id).map(({ asking: _asking, ...message }) => message),
        ...(taskChanges.length === 0 ? {} : { taskChanges }),
      }
    })
  }

  announceJoin(id: string, name: string): void {
    const linked = this.linked()
    if (linked.length === 0) return
    this.save(linked.map(node => ({ ...node, joinNotices: [...(node.joinNotices ?? []).slice(-127), { id, name }] })))
    for (const node of linked) this.sendJoin(node.id, id, name)
  }

  private sendJoin(nodeId: string, id: string, name: string): void {
    const link = this.links.get(nodeId)
    if (!link?.open) return
    void link.call<boolean>('link.joined', [id, name], undefined).then(accepted => {
      if (!accepted) return
      const linked = this.linked()
      if (!linked.some(node => node.id === nodeId && node.joinNotices?.some(notice => notice.id === id))) return
      this.save(linked.map(node => node.id === nodeId
        ? { ...node, joinNotices: node.joinNotices?.filter(notice => notice.id !== id) } : node))
    }, () => { /* The next connection retries the notice. */ })
  }

  receiveJoin(id: unknown, name: unknown): boolean {
    if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id) || typeof name !== 'string' || name.length > 80) return false
    this.noticeJoin(id, cleanComputerName(name) || 'A computer', false)
    return true
  }

  /** Direct joins stay seen until the link ends, even when the announcement cache fills. */
  noticeJoin(id: string, name: string, direct = true): void {
    const seen = this.joinedPeers.has(id) || this.seenJoins.has(id)
    if (direct) {
      this.joinedPeers.add(id)
      this.seenJoins.delete(id)
    } else if (!seen) {
      if (this.seenJoins.size >= 256) this.seenJoins.delete(this.seenJoins.values().next().value!)
      this.seenJoins.add(id)
    }
    if (!seen) this.ctx.emit('link/joined', { type: 'link/joined', id, name })
  }

  forgetJoin(id: string): void {
    if (this.hasOutgoingLink(id) || ownedListeners.get(this.ctx.root)?.has(id) === true) return
    this.joinedPeers.delete(id)
    this.seenJoins.delete(id)
  }

  private changed(): void {
    this.ctx.emit('nodes/changed', this.list())
    this.checkOwnedLinks()
  }

  private ownedPeers(): OwnedPeer[] {
    const peers = new Map((ownedListeners.get(this.ctx.root)?.peers() ?? []).map(peer => [peer.id, peer]))
    for (const node of this.linked()) {
      if (node.permissionEnded != null || !ownComputerLink(node.permission)) continue
      const incoming = peers.get(node.id)
      peers.set(node.id, { ...incoming, id: node.id, name: node.name, key: node.key ?? incoming?.key,
        byAccount: node.account !== undefined || incoming?.byAccount === true, url: node.url })
    }
    return [...peers.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  /** Any saved relationship, including a guest link, should be left as the person configured it. */
  hasOutgoingLink(id: string): boolean {
    return this.linked().some(node => node.id === id)
  }

  privateRecoveryPeer(id: string): RecoveryPeer {
    const node = this.linked().find(each => each.id === id)
    if (node?.key === undefined || node.encryptionKey === undefined || node.encryptionKeySigned !== true
      || !ownComputerLink(node.permission) || node.permissionEnded != null || this.links.get(id)?.encrypted !== true) {
      throw new Error('Private recovery needs an online, encrypted link to one of your computers with a signed encryption key.')
    }
    return { id, name: node.name, identity: thumbprintOf(node.key), fingerprint: nodeFingerprint(node.key), key: node.encryptionKey }
  }

  privateRecoveryComputers(): Array<{ id: string; name: string }> {
    return this.linked().filter(node => node.key !== undefined && node.encryptionKey !== undefined
      && node.encryptionKeySigned === true && ownComputerLink(node.permission) && node.permissionEnded == null
      && this.links.get(node.id)?.encrypted === true).map(({ id, name }) => ({ id, name }))
  }

  async privateRecoveryNeedsIdentity(): Promise<boolean> {
    const [signing, encryption] = await Promise.all([nodeKey(this.ctx.secrets, false), nodeEncryptionKey(this.ctx.secrets, false)])
    return signing === undefined || encryption === undefined
  }

  async preparePrivateRecoveryIdentity(): Promise<void> {
    if (this.ctx.secrets.storesKeyOnSameDisk() || !(await this.ctx.secrets.available())) {
      throw new Error('Private recovery requires a system keychain.')
    }
    if (!(await this.privateRecoveryNeedsIdentity())) return
    await recoverNodeKeys(this.ctx.secrets)
    // The next start loads the identity and renews the TLS listener together.
  }

  async callPrivateRecovery(peer: RecoveryPeer, method: typeof SAVE_RECOVERY_COPY | typeof READ_RECOVERY_COPY, args: unknown[]): Promise<unknown> {
    const check = () => {
      const current = this.privateRecoveryPeer(peer.id)
      if (peer.identity !== current.identity || peer.key.x !== current.key.x) {
        throw new Error('The Private recovery link changed. Try again from the window.')
      }
    }
    check()
    const result = await this.call(peer.id, method, args, AT_THE_WINDOW)
    check()
    return result
  }

  /** Checkpoint metadata can stand in for history on this person's own links. */
  takesOplogCheckpointsFrom(id: string): boolean {
    const link = this.linked().find(node => node.id === id)
    return link !== undefined && link.permissionEnded == null && ownComputerLink(link.permission)
      && this.sharingFrom(id)?.syncWrites !== false
  }

  readIncomingRollback(id: string): ((args: unknown[]) => Promise<unknown>) | undefined {
    const call = ownedListeners.get(this.ctx.root)?.call(id, true)
    if (call !== undefined) return args => call(OWNED_ROLLBACK_READ, args)
  }

  /** On startup and reconnect, check the pairs that can be introduced over this computer's own links. */
  /**
   * @param repair - also introduce the missing pairs not tried yet.
   * @param asked - someone asked for this check: it runs even when the checks do not run by themselves.
   */
  checkOwnedLinks(repair = false, asked = false): void {
    if (!this.ownedActive || (this.config.ownedChecks === false && !asked)) return
    this.repairOwned ||= repair
    if (this.ownedRunning) {
      this.ownedAgain = true
      return
    }
    this.ownedTimer ??= setTimeout(() => {
      this.ownedTimer = undefined
      const repair = this.repairOwned
      this.repairOwned = false
      this.ownedRunning = true
      void this.reconcileOwnedLinks(repair).catch((error: unknown) => {
        this.ctx.get('log')?.write('warn', 'node.check-failed', { data: { reason: reasonOf(error) } })
      }).finally(() => {
        this.ownedRunning = false
        if (this.ownedAgain) {
          this.ownedAgain = false
          this.checkOwnedLinks(false, true)
        }
      })
    }, 400).unref()
  }

  private ownedCall(peer: OwnedPeer): OwnedCall | undefined {
    if (peer.key === undefined) return undefined
    const link = this.links.get(peer.id)
    const node = this.linked().find(each => each.id === peer.id)
    if (link?.open === true && node?.key !== undefined && node.encrypted === true
      && node.permissionEnded == null && ownComputerLink(node.permission)) {
      return (method, args) => link.call(method, args, undefined)
    }
    return ownedListeners.get(this.ctx.root)?.call(peer.id)
  }

  private async reconcileOwnedLinks(repair: boolean): Promise<void> {
    const peers = this.ownedPeers()
    const calls = new Map(peers.map(peer => [peer.id, this.ownedCall(peer)]))
    const fresh = new Map<string, OwnedReport>()
    await Promise.all(peers.map(async peer => {
      // Silent: an unavailable report leaves the last known topology in place. The next check can retry.
      const report = await calls.get(peer.id)?.('nodes.ownedPeers', []).catch(() => undefined) as OwnedReport | undefined
      if (!Array.isArray(report?.peers) || !Array.isArray(report.urls)
        || report.peers.some(peer => typeof peer?.id !== 'string' || typeof peer.name !== 'string')) return
      fresh.set(peer.id, report)
      this.ownedReports.set(peer.id, report)
    }))
    if (!this.ownedActive) return
    const missing: OwnedPair[] = []
    const direct = new Map(peers.map(peer => [peer.id, peer]))
    const names = new Map<string, string>([[this.identity.id, this.identity.name]])
    for (const { id, name } of peers) names.set(id, name)
    for (const id of this.ownedReports.keys()) if (!direct.has(id)) this.ownedReports.delete(id)
    for (const report of this.ownedReports.values()) {
      for (const { id, name } of report.peers) if (id !== this.identity.id && !names.has(id)) names.set(id, name)
    }
    const known = [...names].sort(([a], [b]) => a.localeCompare(b))
    for (const [index, [left, leftName]] of known.entries()) {
      for (const [right, rightName] of known.slice(index + 1)) {
        if (left === this.identity.id ? direct.has(right) : right === this.identity.id && direct.has(left)) continue
        const a = left === this.identity.id ? { peers } : this.ownedReports.get(left)
        const b = right === this.identity.id ? { peers } : this.ownedReports.get(right)
        const linkedFromLeft = a?.peers.some(peer => peer.id === right)
        const linkedFromRight = b?.peers.some(peer => peer.id === left)
        if ((linkedFromLeft || linkedFromRight) && linkedFromLeft !== false && linkedFromRight !== false) continue
        const unconfirmed = a === undefined && b === undefined
        missing.push({ computers: [{ id: left, name: leftName }, { id: right, name: rightName }], ...(unconfirmed ? { unconfirmed: true } : {}) })
      }
    }
    if (JSON.stringify(missing) !== JSON.stringify(this.missingOwnedLinks)) {
      this.missingOwnedLinks = missing
      this.publishComputer()
    }
    const missingDirect = new Set(missing.flatMap(({ computers: [left, right] }) =>
      direct.has(left.id) && direct.has(right.id) ? [`${left.id}/${right.id}`] : []))
    for (const id of this.waitingOwned) {
      if (missingDirect.has(id)) continue
      this.waitingOwned.delete(id)
      this.introductionWaits.delete(id)
    }
    for (const { computers: [left, right] } of missing) {
      const pair = `${left.id}/${right.id}`
      if (!missingDirect.has(pair) || (!repair && !this.waitingOwned.has(pair))) continue
      this.waitingOwned.add(pair)
      // Asked already: nothing more until the person answers, or the wait is over.
      if ((this.introductionWaits.get(pair) ?? 0) > Date.now()) continue
      this.introductionWaits.delete(pair)
      const a = direct.get(left.id)
      const b = direct.get(right.id)
      const callA = calls.get(left.id)
      const callB = calls.get(right.id)
      const reportA = fresh.get(left.id)
      const reportB = fresh.get(right.id)
      if (!this.ownedActive || a?.key === undefined || b?.key === undefined
        || callA === undefined || callB === undefined || reportA === undefined || reportB === undefined) continue
      const directions = [
        { joiner: a, host: b, dial: callA, admit: callB, addresses: this.ownedAddresses(b, reportB) },
        { joiner: b, host: a, dial: callB, admit: callA, addresses: this.ownedAddresses(a, reportA) },
      ]
      for (const { joiner, host, dial, admit, addresses } of directions) {
        if (addresses.length === 0 || !this.ownedActive) continue
        try {
          await this.makeOwnedLink(joiner, host, dial, admit, { addresses, account: a.byAccount || b.byAccount,
            reports: { joiner: joiner === a ? reportA : reportB, host: host === a ? reportA : reportB } })
          this.waitingOwned.delete(pair)
          this.introductionWaits.delete(pair)
          break
        } catch (error) {
          // Declined at either computer: the pair is not introduced again until a repair asks once more.
          if (error instanceof IntroductionDeclined) {
            this.waitingOwned.delete(pair)
            this.introductionWaits.delete(pair)
            break
          }
          // The other direction still runs: it asks the other computer's person, so both can answer at once.
          if (error instanceof IntroductionWaits) this.introductionWaits.set(pair, Date.now() + INTRODUCTION_BACKOFF_MS)
          this.ctx.get('log')?.write('info', 'node.check-failed', { data: { left: joiner.id, right: host.id, reason: reasonOf(error) } })
        }
      }
    }
  }

  private ownedAddresses(peer: OwnedPeer, report: OwnedReport): string[] {
    if (!validTlsPort(report.port)) return []
    const observed = peer.address?.replace(/^::ffff:/, '')
    const address = observed === undefined ? undefined : `https://${observed.includes(':') ? '[' + observed + ']' : observed}:${report.port}`
    return [...new Set([peer.url, address, ...report.urls].filter((url): url is string => typeof url === 'string'))]
  }

  async ownedAccountId(id: string, key: unknown, certificate: unknown): Promise<string> {
    const account = this.ctx.get('account')
    const peer = await account?.peer(certificate, key)
    if (peer === undefined || 'refused' in peer || peer.nodeId !== id) {
      throw new Error('Both computers must still belong to the same PerkOS Cloud account.')
    }
    return peer.deviceId
  }

  /**
   * Only the fixed pairing operations can travel in either direction on an own-computer socket.
   * @param from - the linked computer that asks: letting a third computer in, or dialing one, waits for the person
   *   here to approve it once, and the journal names this computer.
   */
  async ownedRequest(method: OwnedMethod, args: unknown[], accountRequired: boolean, from: ComputerName): Promise<unknown> {
    const listener = ownedListeners.get(this.ctx.root)
    if (method === 'nodes.ownedPeers') {
      if (args[0] === true) return (await this.ctx.get('account')?.linking(true))?.certificate
      return { peers: this.ownedPeers().map(({ id, name }) => ({ id, name })),
        urls: listener?.urls() ?? [], port: listener?.port(), introductions: OWNED_INTRODUCTIONS }
    }
    if (method === 'nodes.dropOwned') return listener?.drop(args[0], args[1])
    if (method === 'nodes.ownedAnswered') {
      // The person at that computer answered about this one: introduce the pair again now.
      if (typeof args[0] === 'string' && this.introductionWaits.delete(pairOf(from.id, args[0]))) this.checkOwnedLinks()
      return true
    }
    const options = args[method === 'nodes.grantOwned' ? 3 : 5] as OwnedOptions | undefined
    if (method === 'nodes.acceptOwned' && options?.probe === true) return this.probeOwnedLink(args[0], args[1], args[2], from)
    if (method === 'nodes.grantOwned') {
      if (listener === undefined) throw new Error('Turn on access in Settings, Devices first.')
      return listener.grant(args, options, accountRequired, from)
    }
    return this.acceptOwnedLink(args[0], args[1], args[2], args[3], args[4], options, accountRequired, from)
  }

  /** Start linking and return the number to read at the sharing computer. */
  async link(address: string, code: string, accountComputerId?: string): Promise<LinkWaiting> {
    let fingerprint: string | undefined
    if (address.trim().startsWith('perkos-link:')) {
      const invite = new URL(address.trim())
      address = invite.searchParams.get('address') ?? ''
      code = invite.searchParams.get('code') ?? ''
      fingerprint = invite.searchParams.get('fingerprint') ?? ''
      if (invite.hostname !== 'invite' || !/^[0-9A-F]{4}(?:-[0-9A-F]{4}){3}$/.test(fingerprint) || !/^\d{6}$/.test(code)) throw new Error('That computer invitation is incomplete.')
    }
    const url = nodeAddress(address)
    code = code.trim()
    if (code === '') return this.byAccount(url, accountComputerId)
    if (!/^\d{6}$/.test(code)) throw new Error('Enter the six-digit invitation code.')
    if (this.key === undefined) throw new Error('Unlock this computer’s key before linking.')
    const exchange = startExchange(this.key)
    const first = await this.ask(url, '/pair/computer', exchange.hello, fingerprint)
    const answer = await this.linkAnswer(first, 'That computer did not open a computer invitation.')
    const { channel, peer, reveal, tlsPort } = exchange.finish(answer, { ...this.linkIdentity(), code }, fingerprint)
    const second = await this.ask(url, '/pair/computer/finish', reveal, peer, tlsPort)
    return this.keepWaiting(url, second, channel, peer, reveal.id, tlsPort)
  }

  private linkIdentity() {
    return { nodeId: this.identity.id, name: this.identity.name, system: platform(), version: this.version.version ?? '' }
  }

  private async linkAnswer(response: Response, fallback: string): Promise<Record<string, unknown>> {
    // Silent: a non-JSON reply has no error message or link fields, so the response checks use their fallback messages.
    const body = objectOf(await response.json().catch(() => ({})))
    if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : fallback)
    return body
  }

  private async keepWaiting(url: string, response: Response, channel: LinkChannel, key: PublicJwk, id: string, tlsPort?: number, accountId?: string): Promise<LinkWaiting> {
    const fallback = 'That computer did not finish the link. Try again.'
    const body = await this.linkAnswer(response, fallback)
    if (response.status !== 202 || body.id !== id) throw new Error(fallback)
    const now = Date.now()
    // Use the local clock for polling; the sharing computer independently enforces its own deadline.
    const expiresAt = now + 600_000
    for (const [id, pending] of this.waiting) if (pending.expiresAt <= now) this.waiting.delete(id)
    if (this.waiting.size >= 32) this.waiting.delete(this.waiting.keys().next().value!)
    const name = body.waiting === undefined ? '' : objectOf(channel.open('waiting', body.waiting)).name
    this.waiting.set(id, { url, channel, key, expiresAt, accountId, tlsPort })
    return { id, check: channel.check, expiresAt, fingerprint: nodeFingerprint(key),
      name: (typeof name === 'string' ? cleanComputerName(name) : '') || new URL(url).hostname }
  }

  async cancelLink(id: string): Promise<boolean> {
    const pending = this.waiting.get(id)
    if (pending === undefined) return false
    const response = await this.ask(pending.url, '/pair/computer/status', { id, poll: pending.channel.poll, cancel: true }, pending.key, pending.tlsPort)
    if (response.status === 403 || response.status === 410) {
      this.waiting.delete(id)
      return true
    }
    return false
  }

  async finishLink(id: string): Promise<NodeView | undefined> {
    const pending = this.waiting.get(id)
    if (pending === undefined || pending.expiresAt <= Date.now()) {
      this.waiting.delete(id)
      throw new Error('That link request expired.')
    }
    const { url, channel, key, accountId, tlsPort } = pending
    // Silent: a dropped connection leaves the request pending so the next poll can retry until expiry.
    const response = await this.ask(url, '/pair/computer/status', { id, poll: channel.poll }, key, tlsPort).catch(error => {
      if (error instanceof WrongComputer) throw error
      return undefined
    })
    if (response === undefined || response.status === 202) return undefined
    if (response.status === 403 || response.status === 410) this.waiting.delete(id)
    const body = await this.linkAnswer(response, 'That computer did not finish the link.')
    if (this.waiting.get(id) !== pending) throw new Error('That link request is no longer waiting.')
    const grant = objectOf(channel.open('grant', body.grant)) as Admitted
    const offered = publicJwk(grant.key)
    if (offered === undefined || thumbprintOf(offered) !== thumbprintOf(key)) throw new Error(KEY_CHANGED)
    const node = await this.adopt(url, grant, accountId, tlsPort)
    this.waiting.delete(id)
    return node
  }

  /** Ask the other computer one thing while linking. */
  private async ask(url: string, path: string, body: unknown, key?: PublicJwk | string, tlsPort?: number): Promise<Response> {
    try {
      const headers = { 'content-type': 'application/json' }
      const json = JSON.stringify(body)
      const secure = () => pinnedPost(new URL(path, tlsPort === undefined ? encryptedAddress(url) : tlsAddress(url, tlsPort)),
        new PinnedLinkAgent(key ?? null), headers, json)
      if (tlsPort !== undefined || new URL(url).protocol === 'https:' || !plainNodeLinksAllowed()) return await secure()
      return await fetch(`${url}${path}`, { method: 'POST', headers, body: json, redirect: 'error', signal: AbortSignal.timeout(15_000) })
        .catch((error: unknown) => {
          if (path === '/pair/computer' || path === '/pair/account') return secure()
          throw error
        })
    } catch (error) {
      if (error instanceof WrongComputer) throw error
      throw new Error(`Could not reach ${url}. Check that PerkOS Runtime is open there with Devices turned on, and that both computers are on the same network or Tailscale.`)
    }
  }

  /**
   * Get let in by a computer of the same PerkOS account, with no code. Each computer shows the sign-in service's
   * statement that it belongs to the account and signs a number the other just made up, so each knows the other
   * holds the key its statement names (see `linkByAccount` in remote.ts for the other side).
   * @param url - the other computer.
   * @returns what a code would have brought (this computer's token there, and which node that is), and the
   *   other computer's id in the account, kept with the link.
   */
  private async byAccount(url: string, expectedComputerId?: string): Promise<LinkWaiting> {
    const account = this.ctx.get('account')
    if (account === undefined || account.get() === undefined) throw new Error('Use an invitation, or sign in to PerkOS on both computers.')
    const own = await account.linking()
    // Signed in, with nothing to show for it: no key of its own, or a statement that ran out and no connection to renew it.
    if (own === undefined) throw new Error('This computer could not show its PerkOS account right now. Check the connection, or use an invitation.')
    const nonce = randomBytes(32).toString('base64url')
    const exchange = startExchange(own.key)
    const first = await this.ask(url, '/pair/account', { certificate: own.certificate, jwk: own.key.jwk, nonce, exchange: exchange.hello })
    // Silent: a body that is not JSON fails the checks below, which say why to the person.
    const shown = await first.json().catch(() => ({})) as { challenge?: unknown; exchange?: unknown; certificate?: unknown; jwk?: unknown; nonce?: unknown; proof?: unknown; error?: unknown }
    if (!first.ok) {
      // A computer that does not know this way of linking answers as for any unknown page.
      if (first.status === 404 || first.status === 405) throw new Error('That computer runs an older PerkOS Runtime. Update it before joining.')
      throw new Error(typeof shown.error === 'string' ? shown.error : 'That computer could not link through the account. Ask for an invitation.')
    }
    const peer = await account.peer(shown.certificate, shown.jwk)
    if ('refused' in peer) throw new Error(NOT_LINKED[peer.refused])
    if (expectedComputerId !== undefined && peer.deviceId !== expectedComputerId) throw new Error('That address belongs to a different computer on your account.')
    // Its signature over this computer's number: it holds the key its statement names, and it meant this computer.
    const said = signedBy(shown.proof, peer.jwk, 'link+jwt')
    if (typeof shown.challenge !== 'string' || typeof shown.nonce !== 'string' || said === undefined || said['use'] !== 'perkos-link' || said['nonce'] !== nonce || said['from'] !== peer.deviceId || said['to'] !== own.deviceId) {
      throw new Error('That computer could not prove it holds its key. Nothing was linked.')
    }
    if (shown.exchange === undefined) throw new Error('That computer did not finish the link. Try again.')
    const { channel, reveal, peer: key, tlsPort } = exchange.finish(objectOf(shown.exchange), this.linkIdentity(), nodeFingerprint(peer.jwk))
    if (reveal.id !== shown.challenge || thumbprintOf(key) !== thumbprintOf(peer.jwk)) throw new Error(KEY_CHANGED)
    const second = await this.ask(url, '/pair/account/finish', {
      challenge: shown.challenge,
      exchange: reveal,
      // `proves`: this computer will sign each connection with its key, so the other may keep the key and ask for it.
      proof: own.key.sign('link+jwt', { use: 'perkos-link', nonce: shown.nonce, from: own.deviceId, to: peer.deviceId, iat: Math.floor(Date.now() / 1000), proves: true }),
    }, key, tlsPort)
    return this.keepWaiting(url, second, channel, key, reveal.id, tlsPort, peer.deviceId)
  }

  /**
   * Keep the link the other computer granted: its token in the keychain, the computer in the list, and connect.
   * @param accountDeviceId - the other computer's id in the account, when the link was made by the account.
   */
  private async adopt(url: string, body: Admitted, accountDeviceId?: string, tlsPort?: number): Promise<NodeView> {
    if (typeof body.token !== 'string') throw new Error('That computer did not finish the link. Try again.')
    const id = body.node?.id
    if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id)) throw new Error('That computer runs an older PerkOS Runtime. Update it, then link again.')
    if (id === this.identity.id) throw new Error('That is this computer.')
    const name = typeof body.node?.name === 'string' && body.node.name.trim() !== '' ? body.node.name.trim().slice(0, 60) : 'A computer'
    const offered = publicJwk(body.key)
    const before = this.linked().find(each => each.id === id)
    if (before?.key !== undefined && !this.sameKey(id, before.key, offered)) {
      this.refuseKey(id)
      throw new Error(KEY_CHANGED)
    }
    if (this.adopting.has(id)) throw new Error('This computer is already being linked.')
    this.adopting.add(id)
    try {
      await this.ctx.secrets.set(`node/${id}`, body.token)
      const others = this.linked().filter(each => each.id !== id)
      // A link made again with a code no longer depends on the account.
      const account = accountDeviceId === undefined ? {} : { account: { deviceId: accountDeviceId, checkedAt: Date.now() } }
      this.save([...others, { id, name, url, grant: grantId(tokenHash(body.token)), linkedAt: before?.linkedAt ?? Date.now(), ...(before?.lastSeenAt === undefined ? {} : { lastSeenAt: before.lastSeenAt }), share: before?.share, joinNotices: before?.joinNotices, permission: body.permission, ...account, ...(offered === undefined ? {} : { key: offered }),
        ...(tlsPort !== undefined || before?.tlsRequired === true ? { tlsRequired: true } : {}),
        tlsPort: tlsPort ?? before?.tlsPort, encrypted: before?.encrypted,
        deskDecisionSharePending: this.awaitingDeskDecisionShares.has(id) || undefined }])
    } finally {
      this.adopting.delete(id)
    }
    this.problems.delete(id)
    this.paused.delete(id)
    this.links.get(id)?.stop()
    this.links.delete(id)
    this.connect(id, url, body.token)
    this.changed()
    return this.list().find(each => each.id === id) as NodeView
  }

  /** End this grant locally before trying to tell the other computer. Returns false if the link was left alone. */
  async unlink(nodeId: string): Promise<boolean> {
    const node = this.find(nodeId)
    const ref = `node/${nodeId}`
    const token = node.grant === undefined ? await this.ctx.secrets.get(ref) : undefined
    const grant = node.grant ?? (token === undefined ? undefined : grantId(tokenHash(token)))
    const messages = this.outbox(nodeId).length
    if (messages > 0 && !await this.confirmDiscardOutbox?.(node.name, messages, false)) return false
    const current = this.linked().find(each => each.id === nodeId)
    if (current === undefined || current.grant !== node.grant || this.adopting.has(nodeId)) return false
    const note = grant === undefined || this.key === undefined ? undefined
      : this.linkEnds.keep(this.key, { from: this.identity.id, to: nodeId, grant }, { url: node.url, key: current.key })
    this.removeLink(nodeId)
    if (note !== undefined) await this.deliverLinkEnds(note.proof)
    return true
  }

  /**
   * Link two of this person's computers that are already linked from here. The first dials the second.
   * Both must be online, and neither may be a guest. The new link is the same grant as "One of my computers",
   * with no code. A call through `nodes.call` cannot do this: that path refuses `nodes.*`, so this dials each
   * computer on the link this one already has.
   * @param leftId - the computer that will dial.
   * @param rightId - the computer that will let it in.
   * @returns the two computers and the grant the second one gave.
   */
  async linkOwned(leftId: string, rightId: string): Promise<{ computers: Array<{ id: string; name: string }>; permission: LinkPermission }> {
    if (leftId === rightId) throw new Error('Choose two different computers.')
    if (leftId === this.identity.id || rightId === this.identity.id) throw new Error('That is this computer.')
    const joiner = this.ownedOutgoing(leftId)
    const host = this.ownedOutgoing(rightId)
    const joinerLink = this.links.get(joiner.id)
    const hostLink = this.links.get(host.id)
    if (joinerLink?.open !== true) throw new Error(`${joiner.name} is offline.`)
    if (hostLink?.open !== true) throw new Error(`${host.name} is offline.`)
    if (joiner.key === undefined || host.key === undefined) throw new Error('That computer has no key yet. Link it again from this computer.')
    return this.makeOwnedLink({ ...joiner, byAccount: false }, { ...host, byAccount: false },
      (method, args) => joinerLink.call(method, args, undefined), (method, args) => hostLink.call(method, args, undefined))
  }

  private async makeOwnedLink(joiner: OwnedPeer, host: OwnedPeer, joinerCall: OwnedCall, hostCall: OwnedCall,
    automatic?: { addresses: string[]; account: boolean; reports: { joiner: OwnedReport; host: OwnedReport } }): Promise<{ computers: Array<{ id: string; name: string }>; permission: LinkPermission }> {
    const pair = [joiner.id, host.id].sort().join('/')
    if (this.pairingOwned.has(pair)) throw new Error('These computers are already being linked.')
    this.pairingOwned.add(pair)
    try {
      const [joinerCertificate, hostCertificate] = automatic?.account === true
        ? await Promise.all([joinerCall('nodes.ownedPeers', [true]), hostCall('nodes.ownedPeers', [true])]) : []
      if (automatic?.account === true && (typeof joinerCertificate !== 'string' || typeof hostCertificate !== 'string')) {
        throw new Error('Both computers must still belong to the same PerkOS Cloud account.')
      }
      // What each says it does; the manual path asks now. A computer that cannot answer is not linked this way.
      const reports = automatic?.reports ?? {
        joiner: await joinerCall('nodes.ownedPeers', []) as OwnedReport | undefined,
        host: await hostCall('nodes.ownedPeers', []) as OwnedReport | undefined,
      }
      // An older host would let the joiner in without asking its person.
      if (reports.host?.introductions !== OWNED_INTRODUCTIONS) throw new Error(`Update ${host.name}, then link again.`)
      // The joiner's person answers first: the host lets nothing in that the joiner would then refuse. An older joiner
      // asks no one before it dials; the host's person still decides.
      if (reports.joiner?.introductions === OWNED_INTRODUCTIONS) {
        await joinerCall('nodes.acceptOwned', [automatic?.addresses ?? host.url, { id: host.id, name: host.name }, host.key, null, null, { probe: true }])
          .catch((error: unknown) => { throw introductionError(error) })
      }
      const hostOptions = automatic === undefined ? [] : [{ automatic: true, certificate: joinerCertificate }]
      const granted = await hostCall('nodes.grantOwned', [joiner.id, joiner.name, joiner.key, ...hostOptions])
        .catch((error: unknown) => { throw introductionError(error) }) as
        { token?: unknown; permission?: unknown; node?: unknown; key?: unknown; deviceId?: unknown; tlsPort?: unknown } | undefined
      try {
        const permission = ownLinkPermission(granted?.permission)
        if (permission === undefined || typeof granted?.token !== 'string') throw new Error(LINK_GUEST)
        // The joiner dials the encrypted port from its first connection.
        if (!validTlsPort(granted.tlsPort)) throw new Error(`${host.name} runs an older PerkOS Runtime. Update it, then link again.`)
        const key = publicJwk(granted.key)
        if (host.key === undefined || key === undefined || thumbprintOf(key) !== thumbprintOf(host.key)
          || (granted.node as { id?: unknown } | undefined)?.id !== host.id) throw new Error(KEY_CHANGED)
        const options = { ...(automatic === undefined ? {} : { automatic: true, certificate: hostCertificate }), tlsPort: granted.tlsPort }
        await joinerCall('nodes.acceptOwned', [automatic?.addresses ?? host.url, granted.node, granted.key, granted.token, permission, options])
          .catch((error: unknown) => { throw introductionError(error) })
        this.checkOwnedLinks()
        return { computers: [{ id: joiner.id, name: joiner.name }, { id: host.id, name: host.name }], permission }
      } catch (error) {
        // Do not drop another attempt's grant if one of the computers linked again meanwhile.
        if (typeof granted?.deviceId === 'string') {
          await hostCall('nodes.dropOwned', [joiner.id, granted.deviceId]).catch((failure: unknown) => {
            this.ctx.get('log')?.write('warn', 'node.check-failed', {
              msg: 'Could not clean up an incomplete computer link.', data: { reason: reasonOf(failure) },
            })
          })
        }
        throw error
      }
    } finally {
      this.pairingOwned.delete(pair)
    }
  }

  /** An outgoing link to one of the person's own computers, or a refusal when it is missing or a guest. */
  private ownedOutgoing(id: string): Linked {
    const node = this.linked().find(each => each.id === id)
    if (node === undefined) {
      const incoming = linkGrants.get(this.ctx.root)?.(id)
      if (incoming !== undefined && !ownComputerLink(incoming)) throw new Error(LINK_GUEST)
      throw new Error(LINK_NOT_HERE)
    }
    if (!ownComputerLink(node.permission, node.account !== undefined)) throw new Error(LINK_GUEST)
    return node
  }

  /**
   * Whether the person here approved linking with a computer another of their computers introduces, asked before
   * that computer lets this one in. Nothing is dialed and nothing is kept.
   * @throws while the person has not answered, once they declined, or when no address may be dialed.
   */
  private async probeOwnedLink(url: unknown, host: unknown, key: unknown, from: ComputerName): Promise<{ approved: true }> {
    const offered = publicJwk(key)
    const named = typeof host === 'object' && host !== null ? host as { id?: unknown; name?: unknown } : undefined
    const id = named?.id
    if (offered === undefined || typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id) || id === this.identity.id) {
      throw new Error('That computer is not one this link can name.')
    }
    const name = typeof named?.name === 'string' && cleanComputerName(named.name) !== '' ? cleanComputerName(named.name) : 'A computer'
    const candidates = await nearbyAddresses(Array.isArray(url) ? url.slice(0, 16) : [url])
    if (candidates.length === 0) throw new Error(`${name} is not on this network or the private network your computers use. Nothing was dialed.`)
    const listener = ownedListeners.get(this.ctx.root)
    if (listener === undefined) throw new Error(`Open PerkOS Runtime on this computer to approve linking to ${name}.`)
    const permission: LinkPermission = { agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0, givenAt: Date.now(), givenBy: cleanComputerName(from.name) || 'A linked computer' }
    listener.introduce(from, { id, name, key: offered }, permission, candidates[0]!)
    return { approved: true }
  }

  /**
   * The person here answered about a computer `asker` introduced: tell `asker`, so it links the pair now or stops.
   * Best effort: without the word, it tries again when its wait is over.
   */
  introductionAnswered(asker: string, newcomer: string): void {
    const peer = this.ownedPeers().find(each => each.id === asker)
    const call = peer === undefined ? undefined : this.ownedCall(peer)
    void call?.('nodes.ownedAnswered', [newcomer]).catch((error: unknown) => {
      this.ctx.get('log')?.write('debug', 'node.check-failed', { msg: 'Could not tell a computer about an answer.', data: { reason: reasonOf(error) } })
    })
  }

  /**
   * Keep a link another of this person's computers asked this one to open: its token, its key, and connect.
   * The grant has to be the fixed "One of my computers" permission. This computer shows the join and journals it.
   * @param url - the computer to dial, as this computer's introducer already reaches it.
   * @param host - that computer's id and name.
   * @param key - that computer's public key.
   * @param token - the token it just gave this one.
   * @param permission - what it lets this one do there.
   * @returns the new link, as `list` shows it.
   */
  async acceptOwnedLink(url: unknown, host: unknown, key: unknown, token: unknown, permission: unknown,
    options?: OwnedOptions, accountRequired = false, from?: ComputerName): Promise<NodeView> {
    const offered = publicJwk(key)
    if (offered === undefined) throw new Error('That computer has no key yet. Link it again from this computer.')
    const named = typeof host === 'object' && host !== null ? host as { id?: unknown; name?: unknown } : undefined
    const id = named?.id
    if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id)) throw new Error('That computer runs an older PerkOS Runtime. Update it, then link again.')
    if (id === this.identity.id) throw new Error('That is this computer.')
    if (typeof token !== 'string' || token.length < 16) throw new Error('That computer did not finish the link. Try again.')
    const grant = ownLinkPermission(permission)
    if (grant === undefined) throw new Error(LINK_GUEST)
    const name = typeof named?.name === 'string' && cleanComputerName(named.name) !== '' ? cleanComputerName(named.name) : 'A computer'
    const automatic = options?.automatic === true
    const tlsPort = options?.tlsPort
    // Encrypted from the first connection, and only to this network or the private network the links use.
    if (!validTlsPort(tlsPort)) throw new Error('The encrypted link address is missing.')
    const candidates = await nearbyAddresses(Array.isArray(url) ? url.slice(0, 16) : [url])
    if (candidates.length === 0) throw new Error(`${name} is not on this network or the private network your computers use. Nothing was dialed.`)
    const linked = (): boolean => this.hasOutgoingLink(id) || ownedListeners.get(this.ctx.root)?.has(id) === true
    if (automatic && linked()) throw new Error('These computers already have a link.')
    if (from !== undefined) {
      const listener = ownedListeners.get(this.ctx.root)
      if (listener === undefined) throw new Error(`Open PerkOS Runtime on this computer to approve linking to ${name}.`)
      listener.introduce(from, { id, name, key: offered }, grant, candidates[0]!)
    }
    const accountId = automatic && (accountRequired || options.certificate !== undefined)
      ? await this.ownedAccountId(id, offered, options.certificate) : undefined
    const address = await Promise.any(candidates.map(async address => {
      if (await discoverTls(address, offered) !== tlsPort) throw new Error('The encrypted link address changed.')
      return address
    })).catch((cause: unknown) => { throw new Error(`Could not reach ${name} on its encrypted link address.`, { cause }) })
    if (automatic && linked()) throw new Error('These computers already have a link.')
    const before = this.linked().find(each => each.id === id)
    if (before?.key !== undefined && !this.sameKey(id, before.key, offered)) {
      this.refuseKey(id)
      throw new Error(KEY_CHANGED)
    }
    if (this.adopting.has(id)) throw new Error('This computer is already being linked.')
    this.adopting.add(id)
    try {
      if (accountId !== undefined && this.ctx.get('account')?.get() === undefined) throw new Error(NOT_LINKED['signed-out'])
      await this.ctx.secrets.set(`node/${id}`, token)
      if (accountId !== undefined && this.ctx.get('account')?.get() === undefined) {
        this.ctx.secrets.delete(`node/${id}`)
        throw new Error(NOT_LINKED['signed-out'])
      }
      const others = this.linked().filter(each => each.id !== id)
      this.save([...others, {
        id, name, url: address, grant: grantId(tokenHash(token)), linkedAt: before?.linkedAt ?? Date.now(),
        ...(before?.lastSeenAt === undefined ? {} : { lastSeenAt: before.lastSeenAt }),
        share: before?.share, joinNotices: before?.joinNotices, permission: grant, key: offered,
        tlsRequired: true,
        ...(accountId === undefined ? {} : { account: { deviceId: accountId, checkedAt: Date.now() } }),
        tlsPort, encrypted: before?.encrypted, deskDecisionSharePending: this.awaitingDeskDecisionShares.has(id) || undefined,
      }])
    } finally {
      this.adopting.delete(id)
    }
    this.problems.delete(id)
    this.paused.delete(id)
    this.links.get(id)?.stop()
    this.links.delete(id)
    this.connect(id, address, token)
    this.changed()
    this.ctx.get('log')?.write('info', 'link.approved', {
      data: { id, fingerprint: nodeFingerprint(offered), approvedBy: this.ctx.get('profile')?.get().name ?? 'This computer’s person',
        ...(from === undefined ? {} : { askedBy: { id: from.id, name: cleanComputerName(from.name) || 'A linked computer' } }) },
    })
    this.noticeJoin(id, name)
    const view = this.list().find(each => each.id === id)
    if (view === undefined) throw new Error('That computer did not finish the link. Try again.')
    return view
  }

  private async deliverLinkEnds(first?: string): Promise<void> {
    await Promise.all(this.linkEnds.active().map(async note => {
      if (note.target === undefined || this.sendingEnds.has(note.proof)) return
      this.sendingEnds.add(note.proof)
      try {
        const { url, key } = note.target
        const page = new URL(LINK_END_PATH, url)
        const headers = {
          [LINK_GRANT]: note.grant, [LINK_ENDED]: note.proof,
          [LINK_END_DELIVERY]: note.proof === first ? 'told-now' : 'told-at-next-contact',
        }
        const secure = (key: PublicJwk) => pinnedPost(new URL(LINK_END_PATH, encryptedAddress(url)),
          new PinnedLinkAgent(key), headers, undefined, 3000)
        const allowPlain = plainNodeLinksAllowed()
        if (!allowPlain && page.protocol === 'http:' && key === undefined) return
        const reply = (page.protocol === 'https:' || !allowPlain) && key !== undefined ? await secure(key)
          : await fetch(page, { method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(3000) })
            .catch((error: unknown) => {
              if (key === undefined) throw error
              return secure(key)
            })
        if (reply.status === 204 && verifiesEndAck(reply.headers.get(LINK_END_ACK), note)) this.linkEnds.forget(note.proof)
        await reply.body?.cancel()
      } catch {
        // The signed notice stays on disk for the next attempt.
      } finally {
        this.sendingEnds.delete(note.proof)
      }
    }))
  }

  private receiveLinkEnd(nodeId: string, grant: string, proof: unknown, delivery: EndDelivery): boolean {
    const node = this.linked().find(each => each.id === nodeId)
    if (node === undefined || (node.grant !== undefined && node.grant !== grant) || !verifiesEnd(proof, node.key, { from: nodeId, to: this.identity.id, grant })) return false
    const messages = this.outbox(nodeId)
    // Detach unsent messages from the grant before removing its cache. They can never be sent by a new link.
    let saved: string | undefined
    if (messages.length > 0) {
      const dir = join(this.config.dataDir, 'ended-link-messages')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      saved = join(dir, `${nodeId}-${grant}.json`)
      renameSync(join(this.folder(nodeId), 'outbox.json'), saved)
    }
    this.removeLink(nodeId)
    heardLinkEnd(this.ctx, node.name, nodeId, delivery)
    if (saved !== undefined) void this.askToDiscard(node.name, messages.length, saved)
    return true
  }

  private async askToDiscard(name: string, count: number, file: string): Promise<void> {
    try {
      if (await this.confirmDiscardOutbox?.(name, count, true)) rmSync(file, { force: true })
    } catch (error) {
      this.ctx.get('log')?.error('link.outbox', 'discard ended link outbox', error)
    }
  }

  private removeLink(nodeId: string): void {
    // Linking it again for another computer asks the person here again.
    const key = this.linked().find(each => each.id === nodeId)?.key
    ownedListeners.get(this.ctx.root)?.forget(key)
    if (key !== undefined) this.ctx.emit('lending/link-ended', key, Date.now())
    for (const item of this.taskCalls(nodeId)) {
      if (item.error === undefined) this.finishTaskCall(nodeId, item, 'The link to that computer was closed.')
    }
    this.links.get(nodeId)?.stop()
    this.links.delete(nodeId)
    this.problems.delete(nodeId)
    this.paused.delete(nodeId)
    this.ctx.secrets.delete(`node/${nodeId}`)
    this.shares.delete(nodeId)
    this.awaitingDeskDecisionShares.delete(nodeId)
    this.sharingRevisions.delete(nodeId)
    this.builderWaits.delete(nodeId)
    clearTimeout(this.busyRetry.get(nodeId))
    this.busyRetry.delete(nodeId)
    clearTimeout(this.taskCallRetries.get(nodeId))
    this.taskCallRetries.delete(nodeId)
    this.again.delete(nodeId)
    this.save(this.linked().filter(each => each.id !== nodeId))
    this.forgetJoin(nodeId)
    rmSync(this.folder(nodeId), { recursive: true, force: true })
    this.ctx.emit('roster/reviewCapability')
    this.changed()
  }

  /** Scope a borrowed task call to the current link to its lender. */
  async borrowTask<M extends BorrowedTaskCall>(nodeId: string, grant: LendingGrant, method: M,
    args: LendingDeskCalls[M]['args'], signal?: AbortSignal): Promise<LendingDeskCalls[M]['result']> {
    const link = this.links.get(nodeId)
    const available = () => {
      const node = this.linked().find(each => each.id === nodeId)
      return node?.encrypted === true && node.permissionEnded == null && this.links.get(nodeId) === link
    }
    if (link === undefined || !available()) throw new LinkUnavailable('The lending computer is unavailable.')
    const result = await link.borrowTask(grant, method, args, signal)
    if (!available()) throw new LinkUnavailable('The lending computer is unavailable.')
    return result
  }

  linkedInferenceIdentity(nodeId: string): string | undefined {
    const node = this.linked().find(each => each.id === nodeId)
    const link = this.links.get(nodeId)
    if (node?.encrypted === true && node.key !== undefined && node.permissionEnded == null && link?.open && link.encrypted) {
      return thumbprintOf(node.key)
    }
  }

  private async liveInference(nodeId: string, method: string, args: unknown[], identity?: string): Promise<unknown> {
    const link = this.links.get(nodeId)
    const revision = this.sharingRevisions.get(nodeId)
    const available = () => {
      const node = this.linked().find(each => each.id === nodeId)
      return node?.encrypted === true && node.key !== undefined && node.permissionEnded == null
        && (identity === undefined || thumbprintOf(node.key) === identity)
        && this.links.get(nodeId) === link && this.sharingRevisions.get(nodeId) === revision && link?.open === true
    }
    if (link === undefined || !available()) throw new LinkUnavailable('The inference provider is unavailable.')
    const result = await link.callLinkedInference(method, args)
    if (!available()) throw new LinkUnavailable('The inference provider changed during the request.')
    return result
  }

  async requestLinkedInference(nodeId: string, binding: LinkedInferenceBinding, identity?: string): Promise<LinkedInferenceGrant> {
    const result = readLinkedInferenceGrant(await this.liveInference(nodeId, LINKED_INFERENCE_REQUEST, [binding], identity))
    if (result === undefined) throw new Error('The inference provider returned an invalid reservation.')
    return result
  }

  async linkedInferenceModels(nodeId: string, grant: string, binding: LinkedInferenceBinding, identity?: string): Promise<LinkedInferenceModels> {
    const result = readLinkedInferenceModels(await this.liveInference(nodeId, LINKED_INFERENCE_MODELS, [grant, binding], identity))
    if (result === undefined) throw new Error('The inference provider returned invalid model information.')
    return result
  }

  async releaseLinkedInference(nodeId: string, grant: string, binding: LinkedInferenceBinding, identity?: string): Promise<boolean> {
    return await this.liveInference(nodeId, LINKED_INFERENCE_RELEASE, [grant, binding], identity) === true
  }

  async linkedInferenceActive(nodeId: string, grant: string, binding: LinkedInferenceBinding, identity: string): Promise<boolean> {
    return await this.liveInference(nodeId, LINKED_INFERENCE_ACTIVE, [grant, binding], identity) === true
  }

  /** Stream one reserved generation without retrying Start or queuing requests. */
  async linkedInferenceChat(nodeId: string, grant: string, binding: LinkedInferenceBinding, body: string,
    signal: AbortSignal, scope?: { identity: string; onUnavailable(): void }): Promise<Response> {
    const unavailable = () => new Error('The linked inference response is unavailable.')
    const cancelled = () => new DOMException('The linked inference request was cancelled.', 'AbortError')
    if (signal.aborted) throw cancelled()
    if (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > LOCAL_INFERENCE_RESERVATION.maxBodyBytes) throw unavailable()
    const args = [grant, binding, randomUUID()]
    let rejectOpening!: (error: Error) => void
    const abortStart = new Promise<never>((_resolve, reject) => { rejectOpening = reject })
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined
    let finished = false
    let cancellation: Promise<boolean> | undefined
    const sendCancel = () => this.liveInference(nodeId, LINKED_INFERENCE_CANCEL, args, scope?.identity).then(value => value === true, () => false)
    const cancelUpstream = () => cancellation ??= sendCancel()
    const finish = () => {
      if (finished) return false
      finished = true
      signal.removeEventListener('abort', onAbort)
      return true
    }
    const onAbort = () => {
      if (!finish()) return
      const failure = cancelled()
      rejectOpening(failure)
      stream?.error(failure)
      void cancelUpstream()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const pending = this.liveInference(nodeId, LINKED_INFERENCE_START, [...args, body], scope?.identity)
    try {
      const result = objectOf(await Promise.race([pending, abortStart]))
      if (signal.aborted) throw cancelled()
      const { status, contentType } = result
      const fields = Object.keys(result).length
      if (status !== 200) {
        if (fields !== 1 || typeof status !== 'number' || !Number.isInteger(status)
          || !(status >= 400 && status <= 499 || status === 502)) throw unavailable()
        finish()
        return new Response(null, { status })
      }
      if (fields !== 2 || (contentType !== 'application/json' && contentType !== 'text/event-stream')) throw unavailable()

      let received = 0
      const responseBody = new ReadableStream<Uint8Array>({
        start(controller) { stream = controller },
        pull: async controller => {
          try {
            const message = objectOf(await this.liveInference(nodeId, LINKED_INFERENCE_PULL, args, scope?.identity))
            if (finished) return
            if (Object.keys(message).length !== 1) throw unavailable()
            if (message.done === true) {
              finish()
              controller.close()
              return
            }
            const { chunk } = message
            if (typeof chunk !== 'string' || chunk.length === 0 || chunk.length > Math.ceil(LINKED_INFERENCE_CHUNK_BYTES / 3) * 4) {
              throw unavailable()
            }
            const bytes = Buffer.from(chunk, 'base64')
            received += bytes.length
            if (bytes.length > LINKED_INFERENCE_CHUNK_BYTES || received > LINKED_INFERENCE_RESPONSE_BYTES
              || bytes.toString('base64') !== chunk) throw unavailable()
            controller.enqueue(bytes)
          } catch {
            if (!finish()) return
            controller.error(unavailable())
            void cancelUpstream()
            scope?.onUnavailable()
          }
        },
        cancel() {
          if (finish()) void cancelUpstream()
        },
      }, { highWaterMark: 0 })
      return new Response(responseBody, { status, headers: { 'Content-Type': contentType } })
    } catch {
      if (finish()) void cancelUpstream()
      if (signal.aborted) {
        // A failed Cancel can be retried if Start subsequently confirms the same turn.
        void pending.then(async value => {
          if (objectOf(value).status === 200 && !(await cancelUpstream())) await sendCancel()
        }).catch(() => {}) // Silent: A rejected Start has no confirmed turn for the follow-up cancel.
        throw cancelled()
      }
      scope?.onUnavailable()
      throw unavailable()
    }
  }

  /**
   * Call a linked computer's API. While it is unreachable, reads answer from
   * what was saved: its agents, models, chats and folders.
   * @param nodeId - the computer.
   * @param method - the call, such as `chats.history`.
   * @param args - its arguments.
   * @param asking - who is behind the call on this computer. It goes with the call, and that computer keeps the
   * call under what they could do at it.
   * @returns what it returned.
   */
  async call(nodeId: string, method: string, args: unknown[], asking: Asking, delivery?: { requestId?: string; projectId?: string }): Promise<unknown> {
    if (method === 'tasks.sendBack' && typeof args[0] === 'string' && typeof args[1] === 'string') {
      return this.sendBack(nodeId, args[0], args[1], asking, delivery)
    }
    // Only the task-owner route supplies the local project scope of the reviewed delivery.
    if ((method === SEND_BACK_REVIEW || method === SEND_BACK_REVIEW_ANCHOR) && delivery?.projectId !== undefined
      && typeof args[0] === 'string' && typeof args[1] === 'string' && typeof args[2] === 'string') {
      const anchor = method === SEND_BACK_REVIEW_ANCHOR ? readReviewFeedbackAnchor(args[3]) : undefined
      if (method === SEND_BACK_REVIEW_ANCHOR && anchor === undefined) throw new Error('The review reference is invalid.')
      return this.sendBack(nodeId, args[0], args[1], asking, delivery, { revision: args[2], anchor })
    }
    return timed('nodes.call', async () => this.callPeer(nodeId, method, args, asking))
  }

  private taskCallReceipt(id: string): string {
    return join(this.dir, 'task-call-receipts', `${id}.json`)
  }

  /** Reuse the original destination and outcome even if the task has since moved. */
  replaySendBack(id: string, taskId: string, note: string, asking: Asking): Promise<void | QueuedLinkedCall> | undefined {
    const payload = sendBackPayload(taskId, note, asking)
    const receipt = readJson(this.taskCallReceipt(id), undefined) as { payload: string; error?: string } | undefined
    if (receipt !== undefined) {
      if (receipt.payload !== payload) throw new Error('This request ID already belongs to another send-back.')
      return receipt.error === undefined ? Promise.resolve() : Promise.reject(new Error(receipt.error))
    }
    for (const node of this.linked()) {
      const item = this.storedTaskCalls(node.id, false).find(each => each.id === id)
      if (item === undefined) continue
      if (sendBackPayload(item.taskId, item.note, item.asking) !== payload) throw new Error('This request ID already belongs to another send-back.')
      return Promise.resolve(this.queuedCall(node, id))
    }
  }

  private queuedCall(node: Linked, id: string): QueuedLinkedCall {
    return { status: 'queued', id, computer: node.name, message: linkedQueued(node.name) }
  }

  /** Keep a send-back before syncing or sending it, so a lost connection can only delay its delivery. */
  private async sendBack(nodeId: string, taskId: string, note: string, asking: Asking,
    { requestId, projectId }: { requestId?: string; projectId?: string } = {},
    review?: ExactReviewSendBack): Promise<void | QueuedLinkedCall | ReviewSendBackReceipt> {
    const node = this.find(nodeId)
    const exact = review !== undefined
    if (requestId !== undefined) {
      const replay = this.replaySendBack(requestId, taskId, note, asking)
      if (replay !== undefined) return replay
    }
    if (node.permissionEnded != null) throw new Error(`The link’s permission from ${node.name} ended.`)
    const items = this.storedTaskCalls(nodeId, exact)
    const previous = requestId === undefined ? items.find(item => item.error === undefined && item.grant === node.grant
      && item.taskId === taskId && item.note === note && JSON.stringify(item.asking) === JSON.stringify(asking)
      && (!exact || (item.projectId === projectId && JSON.stringify(item.review) === JSON.stringify(review)))) : undefined
    if (previous !== undefined) return this.queuedCall(node, previous.id)
    const link = this.links.get(nodeId)
    if (link === undefined && !this.paused.has(nodeId) && this.problems.has(nodeId)) throw new Error(this.problems.get(nodeId))
    if (link?.supportsQueuedCalls === false && requestId === undefined && !exact) {
      await this.syncSendBack(node, projectId)
      await link.call('tasks.sendBack', [taskId, note], asking)
      return
    }
    const id = requestId ?? randomUUID()
    const queued = this.queuedCall(node, id)
    const queuedAt = Math.max(Date.now(), (this.taskCalls(nodeId).at(-1)?.queuedAt ?? 0) + 1)
    const item: PendingSendBack = { id, taskId, note, asking, grant: node.grant, projectId, review, queuedAt }
    this.writeTaskCalls(nodeId, [...items.filter(each => each.taskId !== taskId || each.error === undefined), item], exact)
    if (link?.supportsQueuedCalls !== true || this.sendingTaskCalls.has(nodeId)) {
      this.deliverTaskCalls(nodeId)
      return queued
    }
    const key = `${nodeId}/${id}`
    const timer = new AbortController()
    const outcome = new Promise<void | ReviewSendBackReceipt>((resolve, reject) => {
      this.taskCallWaiters.set(key, (error, receipt) => error === undefined ? resolve(receipt) : reject(new Error(error)))
    })
    try {
      this.deliverTaskCalls(nodeId)
      return await Promise.race([outcome, delay(TASK_CALL_REPLY_MS, queued, { signal: timer.signal, ref: false })])
    } finally {
      timer.abort()
      this.taskCallWaiters.delete(key)
    }
  }

  private async syncSendBack(node: Linked, projectId?: string): Promise<void> {
    const sync = this.ctx.get('oplogSync')
    if (projectId !== undefined && sync !== undefined && (await sync.sync(node.id, [projectScope(projectId)])).length === 0) {
      throw new Error(`${node.name} does not work on this project yet. Add the project there first.`)
    }
  }

  private finishTaskCall(nodeId: string, item: PendingSendBack, error?: string, receipt?: ReviewSendBackReceipt): void {
    const exact = item.review !== undefined
    const items = this.storedTaskCalls(nodeId, exact)
    if (!exact) writeJson(this.taskCallReceipt(item.id), { payload: sendBackPayload(item.taskId, item.note, item.asking), error })
    this.writeTaskCalls(nodeId, items.flatMap(each => each.id !== item.id ? [each] : error === undefined ? [] : [{ ...each, error }]), exact)
    this.taskCallWaiters.get(`${nodeId}/${item.id}`)?.(error, receipt)
    if (error !== undefined) this.ctx.get('log')?.write('warn', 'link.refused', {
      taskId: item.taskId, projectId: item.projectId, data: { nodeId, requestId: item.id, error },
    })
  }

  private deliverTaskCalls(nodeId: string): void {
    const link = this.links.get(nodeId)
    if (link?.open !== true || link.supportsQueuedCalls === undefined || this.sendingTaskCalls.has(nodeId) || this.taskCallRetries.has(nodeId)) return
    this.sendingTaskCalls.add(nodeId)
    void this.flushTaskCalls(nodeId, link).finally(() => {
      this.sendingTaskCalls.delete(nodeId)
      if (!this.links.get(nodeId)?.open || !this.taskCalls(nodeId).some(item => item.error === undefined)) return
      this.taskCallRetries.set(nodeId, setTimeout(() => {
        this.taskCallRetries.delete(nodeId)
        this.deliverTaskCalls(nodeId)
      }, TASK_CALL_RETRY_MS).unref())
    }).catch(error => this.ctx.get('log')?.error('link.outbox', 'nodes.ts send-back queue', error))
  }

  private async flushTaskCalls(nodeId: string, link: NodeLink): Promise<void> {
    for (const item of this.taskCalls(nodeId)) {
      if (!link.open || this.links.get(nodeId) !== link) return
      if (item.error !== undefined) continue
      const node = this.find(nodeId)
      let error: string | undefined
      let receipt: ReviewSendBackReceipt | undefined
      let sending = false
      try {
        if (node.grant !== item.grant || node.permissionEnded != null) throw new Error('The original link can no longer send this change.')
        if (link.supportsQueuedCalls !== true) throw new Error(`Update ${node.name} before sending a queued change.`)
        if (item.review !== undefined && !link.supportsExactReviewSendBack) {
          throw new Error(`Update ${node.name} before sending this exact review note.`)
        }
        await this.syncSendBack(node, item.projectId)
        if (!link.open || this.links.get(nodeId) !== link || link.supportsQueuedCalls !== true) return
        sending = true
        if (item.review === undefined) await link.call('tasks.sendBack', [item.taskId, item.note], item.asking, item.id)
        else receipt = await this.deliverExactReview(link, item, item.review)
      } catch (failure) {
        if (failure instanceof LinkUnavailable || (!sending && !link.open)) return
        error = reasonOf(failure)
      }
      if (this.links.get(nodeId) !== link) return
      this.finishTaskCall(nodeId, item, error, receipt)
    }
  }

  private async deliverExactReview(link: NodeLink, item: PendingSendBack, review: ExactReviewSendBack): Promise<ReviewSendBackReceipt> {
    const method = review.anchor === undefined ? SEND_BACK_REVIEW : SEND_BACK_REVIEW_ANCHOR
    const args = review.anchor === undefined ? [item.taskId, item.note, review.revision] : [item.taskId, item.note, review.revision, review.anchor]
    const receipt = await link.call<ReviewSendBackReceipt | undefined>(method, args, item.asking)
    if (receipt?.status !== 'recorded' || !/^review-send-back:[0-9a-f]{64}$/.test(receipt.noteId) || !Number.isFinite(receipt.at)) {
      throw new Error('The owner did not confirm this exact review note. Update it and try again.')
    }
    return receipt
  }

  private async callPeer(nodeId: string, method: string, args: unknown[], asking: Asking): Promise<unknown> {
    const link = this.links.get(nodeId)
    // These calls are live and never stored in the linked-computer cache.
    if (method === 'nodes.load' || method === 'nodes.builderStatus' || method === 'nodes.setBuilderLimit' || method === 'nodes.cleanupStatus') {
      if (!link?.open) throw new Error('That linked computer is offline.')
      return link.call(method, args, asking)
    }
    const node = this.find(nodeId)
    // No chains: a linked computer's own links and devices stay its own.
    if (method.startsWith('nodes.') || method.startsWith('remote.')) throw new Error('That cannot be done through another computer.')
    if (link === undefined || !link.open) return this.saved(node, method, args)
    const revision = this.sharingRevisions.get(nodeId)
    const result = await link.call(method, args, asking)
    if (this.sharingRevisions.get(nodeId) !== revision || this.links.get(nodeId) !== link) {
      throw new Error('The sharing computer changed what this link can see.')
    }
    if (method === 'bots.list' && Array.isArray(result)) this.remember(nodeId, cache => { cache.bots = result as Bot[] })
    if (method === 'bots.copy' && Array.isArray(result)) this.remember(nodeId, cache => {
      const bots = new Map(cache.bots.map(bot => [bot.id, bot]))
      for (const bot of result as Bot[]) bots.set(bot.id, bot)
      cache.bots = [...bots.values()]
    })
    if (method === 'runtimes.list' && Array.isArray(result)) this.remember(nodeId, cache => { cache.runtimes = result as RuntimeStatus[] })
    // Without what is happening now: a computer that is away has nothing running that this one can see.
    if (method === 'projects.overview' && Array.isArray(result)) this.remember(nodeId, cache => { cache.projects = (result as ProjectOverview[]).map(project => ({ ...project, working: 0, threads: project.threads.map(({ state: _state, ...thread }) => thread) })) })
    if (method === 'chats.history' && typeof args[0] === 'string' && Array.isArray(result)) {
      const chatId = args[0]
      this.remember(nodeId, cache => { cache.histories[chatId] = (result as ChatMessage[]).slice(-CACHED_MESSAGES) })
    }
    if (method === 'chats.folder' && typeof args[0] === 'string') {
      const chatId = args[0]
      this.remember(nodeId, cache => { cache.folders[chatId] = typeof result === 'string' ? result : null })
    }
    return result
  }

  private saved(node: Linked, method: string, args: unknown[]): unknown {
    const cache = this.cache(node.id)
    const chatId = typeof args[0] === 'string' ? args[0] : ''
    switch (method) {
      case 'bots.list':
        return cache.bots
      case 'runtimes.list':
        return cache.runtimes
      case 'projects.overview':
        return cache.projects
      case 'chats.history':
        return cache.histories[chatId] ?? []
      case 'chats.folder':
        return cache.folders[chatId] ?? undefined
      case 'chats.live':
        return []
      default:
        throw new Error(`${node.name} is not reachable right now. It reconnects by itself; messages you write wait here and go when it is back.`)
    }
  }

  /**
   * Write to an agent on a linked computer. The message waits here and goes once,
   * as soon as that computer is reachable and the agent is free.
   * @param nodeId - the computer.
   * @param botId - the agent there.
   * @param text - the message.
   * @param asking - who wrote it. It is kept with the message and goes with it.
   * @returns the message as it waits.
   */
  send(nodeId: string, botId: string, text: string, asking: Asking): QueuedMessage {
    this.find(nodeId)
    const content = text.trim()
    if (content === '') throw new Error('Write a message first.')
    const item: QueuedMessage = { id: randomUUID(), botId, text: content, at: Date.now(), state: 'waiting', asking }
    this.writeOutbox(nodeId, [...this.outbox(nodeId), item])
    void this.flush(nodeId)
    return item
  }

  /**
   * Drop a message that has not gone yet, or one the computer refused.
   * @param nodeId - the computer.
   * @param messageId - the message.
   */
  cancel(nodeId: string, messageId: string): void {
    this.find(nodeId)
    this.writeOutbox(nodeId, this.outbox(nodeId).filter(item => item.id !== messageId))
  }

  /** Send what waits for a computer, oldest first; one message per agent at a time, as each answer ends. */
  private async flush(nodeId: string): Promise<void> {
    if (this.flushing.has(nodeId)) {
      this.again.add(nodeId)
      return
    }
    this.flushing.add(nodeId)
    try {
      const busy = new Set<string>()
      for (const item of this.outbox(nodeId)) {
        const link = this.links.get(nodeId)
        if (link === undefined || !link.open) return
        if (item.state !== 'waiting' || busy.has(item.botId)) continue
        try {
          // One that waited since before computers said who asks has nobody named, and goes as before.
          await link.call('chats.send', [item.botId, item.text, item.id], item.asking)
          if (this.links.get(nodeId) !== link) return
          this.writeOutbox(nodeId, this.outbox(nodeId).filter(each => each.id !== item.id))
        } catch (error) {
          const reason = reasonOf(error)
          // The link dropped on the way: the message waits for it, and the other computer keeps it once.
          if (!link.open) return
          if (/still answering/i.test(reason)) {
            busy.add(item.botId)
            this.retryLater(nodeId)
          } else if (error instanceof Error && error.name === 'TimeoutError') {
            this.retryLater(nodeId)
            return
          } else {
            this.writeOutbox(nodeId, this.outbox(nodeId).map(each => (each.id === item.id ? { ...each, state: 'failed', error: reason } : each)))
          }
        }
      }
    } finally {
      this.flushing.delete(nodeId)
      if (this.again.delete(nodeId)) void this.flush(nodeId)
    }
  }

  private retryLater(nodeId: string): void {
    if (this.busyRetry.has(nodeId)) return
    const timer = setTimeout(() => {
      this.busyRetry.delete(nodeId)
      void this.flush(nodeId)
    }, BUSY_RETRY_MS)
    timer.unref()
    this.busyRetry.set(nodeId, timer)
  }

  /** True for a link made by the account whose computer the account's list has not confirmed for too long. */
  private unchecked(node: Linked, now = Date.now()): boolean {
    return node.account !== undefined && now - node.account.checkedAt > UNCHECKED_MS
  }

  /** Pause a link made by the account: close it and say why. It is kept, and resumes when the account's list has that computer again. */
  private pause(node: Linked): void {
    this.links.get(node.id)?.stop()
    this.links.delete(node.id)
    this.paused.add(node.id)
    this.problems.set(node.id, `The link with ${node.name} is paused: it was made with your PerkOS Cloud account, which could not be checked for 7 days. It resumes by itself when PerkOS Cloud can be reached.`)
  }

  /**
   * The account's computers were read, or could not be. A link made by the account whose computer is not in the
   * list is closed; one that is in it is good from now, and resumes if it was paused; and one the list has not
   * confirmed for too long is paused.
   * @param listed - the ids of the account's computers; undefined when they could not be read.
   * @param asked - when the reading was asked for.
   */
  private async accountListed(listed: readonly string[] | undefined, asked: number): Promise<void> {
    const now = Date.now()
    for (const before of this.linked()) {
      // As the link is now: an earlier turn of this loop waited for the keychain, and the link may have been
      // unlinked or made again meanwhile.
      const node = this.linked().find(each => each.id === before.id)
      if (node?.account === undefined) continue
      // Made or confirmed after this reading was asked for: an older answer says nothing about it.
      if (node.account.checkedAt > asked) continue
      if (listed === undefined) {
        if (this.unchecked(node, now) && !this.paused.has(node.id)) this.pause(node)
        continue
      }
      if (!listed.includes(node.account.deviceId)) {
        this.close(node, 'taken-out')
        continue
      }
      const account = node.account
      this.save(this.linked().map(each => (each.id === node.id ? { ...each, account: { ...account, checkedAt: now } } : each)))
      if (!this.paused.has(node.id) || this.adopting.has(node.id)) continue
      this.paused.delete(node.id)
      this.problems.delete(node.id)
      const token = await this.ctx.secrets.get(`node/${node.id}`)
      // Unlinked or paused again while the keychain was read.
      if (!this.links.has(node.id) && !this.paused.has(node.id) && this.linked().some(each => each.id === node.id)) this.connect(node.id, node.url, token)
    }
    this.changed()
  }

  /** This computer is no longer signed in: the links it made by the account are closed. Those made with a code stay. */
  private accountGone(): void {
    for (const [id, pending] of this.waiting) if (pending.accountId !== undefined) this.waiting.delete(id)
    for (const node of this.linked()) if (node.account !== undefined) this.close(node, 'signed-out')
  }

  /** Close a link made by the account, as Unlink does, and say why. */
  private close(node: Linked, why: LinkClosed): void {
    this.removeLink(node.id)
    this.ctx.get('log')?.write('info', 'node.closed', { data: { peerNodeId: node.id, why } })
    this.ctx.emit('nodes/closed', node.name, why)
  }

  private async connectAll(): Promise<void> {
    const ended = new Set(this.linkEnds.active().map(note => note.grant))
    for (const node of this.linked()) {
      if (node.grant !== undefined && ended.has(node.grant)) {
        this.removeLink(node.id)
        continue
      }
      if (this.unchecked(node)) {
        this.pause(node)
        continue
      }
      const token = await this.ctx.secrets.get(`node/${node.id}`)
      const current = this.linked().find(each => each.id === node.id)
      if (current === undefined || current.grant !== node.grant || this.links.has(node.id)) continue
      this.connect(node.id, node.url, token, ended)
    }
    this.changed()
  }

  private sameKey(nodeId: string, expected: PublicJwk, shown: PublicJwk | undefined): boolean {
    if (shown !== undefined && thumbprintOf(expected) === thumbprintOf(shown)) return true
    if (this.problems.get(nodeId) !== KEY_CHANGED) {
      this.ctx.get('log')?.write('info', 'node.key_mismatch', { data: { fingerprint: nodeFingerprint(shown ?? expected) } })
    }
    return false
  }

  private refuseKey(nodeId: string): void {
    if (this.problems.get(nodeId) === KEY_CHANGED) return
    this.problems.set(nodeId, KEY_CHANGED)
    this.changed()
  }

  private acceptKey(nodeId: string, key: PublicJwk | undefined): boolean {
    const node = this.linked().find(each => each.id === nodeId)
    return node !== undefined && (node.key === undefined || this.sameKey(nodeId, node.key, key))
  }

  private learnKey(nodeId: string, key: PublicJwk): void {
    // A pairing in progress will save its own pin with the replacement link.
    if (this.adopting.has(nodeId)) return
    const linked = this.linked()
    if (!linked.some(each => each.id === nodeId && each.key === undefined)) return
    this.save(linked.map(each => each.id === nodeId ? { ...each, key } : each))
    this.ctx.get('log')?.write('info', 'node.key_learned', { data: { fingerprint: nodeFingerprint(key) } })
  }

  private connect(nodeId: string, url: string, secret: string | undefined, ended?: ReadonlySet<string>): void {
    const node = this.linked().find(each => each.id === nodeId)
    if (node === undefined) return
    let credentials: LinkCredentials | undefined
    try { credentials = secret === undefined ? undefined : readLinkSecret(secret) } catch { /* Mark only this link unreadable. */ }
    if (credentials === undefined) {
      this.problems.set(nodeId, `The key for ${node.name} could not be read on this computer. Link it again with a new code.`)
      return
    }
    const grant = node.grant ?? grantId(tokenHash(credentials.token))
    if (ended?.has(grant)) {
      this.removeLink(nodeId)
      return
    }
    let journal: PeerLinkJournal | undefined
    const link: NodeLink = new NodeLink(url, credentials, {
      connected: handshake => {
        journal?.connect(handshake)
        this.deliverTaskCalls(nodeId)
      },
      disconnected: reason => journal?.disconnect(reason),
      awaitingShare: () => {
        if (this.links.get(nodeId) !== link || this.awaitingDeskDecisionShares.has(nodeId)) return
        this.awaitingDeskDecisionShares.add(nodeId)
        const linked = this.linked()
        if (linked.some(node => node.id === nodeId && node.share !== undefined)) {
          this.save(linked.map(node => node.id === nodeId ? { ...node, deskDecisionSharePending: true } : node))
        }
      },
      state: (open, encrypted, tls) => {
        if (open) journal = new PeerLinkJournal(this.ctx.get('log'), nodeId, 'outgoing', tls)
        else {
          const share = this.shares.get(nodeId)
          if (share !== undefined) delete share.builderLimitEditable
        }
        const nodes = this.linked()
        if (encrypted === true && nodes.find(each => each.id === nodeId)?.encrypted !== true) {
          this.ctx.get('log')?.write('info', 'link.encrypted', { data: { nodeId, direction: 'outgoing' } })
        }
        this.save(nodes.map(each => each.id === nodeId ? {
          ...each, lastSeenAt: Date.now(), ...(encrypted === undefined ? {} : { encrypted }),
        } : each))
        this.ctx.emit('nodes/event', nodeId, { type: 'activity/link', online: open })
        if (open) {
          const current = this.linked().find(each => each.id === nodeId)
          if (encrypted === true && current?.key !== undefined && ownComputerLink(current.permission)) {
            void link.call('nodes.ownedReady', [OWNED_ROLLBACK_READ], undefined).catch((error: unknown) => {
              this.ctx.get('log')?.write('debug', 'node.check-failed', {
                msg: 'Could not announce readiness for computer linking.', data: { reason: reasonOf(error) },
              })
            })
            this.checkOwnedLinks(true)
          }
          for (const { id, name } of this.linked().find(node => node.id === nodeId)?.joinNotices ?? []) this.sendJoin(nodeId, id, name)
          for (const run of this.ctx.get('work')?.states() ?? []) {
            if (run.activityAt !== undefined) this.sendActivity(nodeId, link, { type: 'activity', taskId: run.taskId, text: run.activity, ageMs: Date.now() - run.activityAt })
          }
          this.problems.delete(nodeId)
          void this.refresh(nodeId)
          void this.flush(nodeId)
          // A link made by the account just connected: is that computer still in the account?
          if (this.linked().find(each => each.id === nodeId)?.account !== undefined) void this.ctx.get('account')?.checkLinks(true)
        }
        this.changed()
      },
      event: (event, snapshot) => this.receive(nodeId, event, snapshot),
      lendingGrant: update => {
        if (this.links.get(nodeId) !== link || this.key === undefined) return
        const node = this.linked().find(each => each.id === nodeId)
        if (node?.key !== undefined && node.encrypted === true && node.permissionEnded == null) {
          this.ctx.emit('lending/received', node.name, node.key, this.key, update)
        }
      },
      share: share => this.links.get(nodeId) === link && this.receiveShare(nodeId, share),
      permissionEnded: at => {
        if (this.links.get(nodeId) !== link) return
        const linked = this.linked()
        const node = linked.find(each => each.id === nodeId)
        if (at !== null && node?.key !== undefined && node.encrypted === true) this.ctx.emit('lending/link-ended', node.key, at)
        if (!linked.some(node => node.id === nodeId && (node.permissionEnded ?? null) !== at)) return
        this.save(linked.map(node => node.id === nodeId ? { ...node, permissionEnded: at } : node))
        this.changed()
      },
      failed: error => this.ctx.get('log')?.error('link.socket', 'node-link.ts socket', error, { expected: true }),
      wrongComputer: shown => {
        if (this.problems.get(nodeId) === WRONG_COMPUTER) return
        const expected = this.linked().find(each => each.id === nodeId)?.key
        const key = shown ?? expected
        if (key !== undefined) this.ctx.get('log')?.write('info', 'node.key_mismatch', { data: { fingerprint: nodeFingerprint(key) } })
        this.problems.set(nodeId, WRONG_COMPUTER)
        this.changed()
      },
      reset: sharingChanged => this.ctx.emit('nodes/reset', nodeId, sharingChanged),
      ended: (proof, delivery) => this.links.get(nodeId) === link && this.receiveLinkEnd(nodeId, grant, proof, delivery),
      unpaired: () => {
        this.links.delete(nodeId)
        const node = this.linked().find(each => each.id === nodeId)
        const name = node?.name ?? 'That computer'
        for (const item of this.taskCalls(nodeId)) {
          if (item.error === undefined) this.finishTaskCall(nodeId, item, `${name} no longer knows this computer.`)
        }
        if (this.receiveShare(nodeId, { agents: [], projects: [], syncWrites: false,
          roster: { nodeId, name, version: node?.computer?.version, agents: [], busy: 0 } })) this.ctx.emit('nodes/reset', nodeId, true)
        this.problems.set(nodeId, `${name} no longer knows this computer. Link it again with a new code.`)
        this.changed()
      },
      refused: reason => {
        if (reason === KEY_CHANGED) {
          this.refuseKey(nodeId)
          return
        }
        const name = this.linked().find(each => each.id === nodeId)?.name ?? 'That computer'
        const problem = `${name} did not take this computer's proof that it is the one that linked. Check the date and time on both computers. If they are right, link ${name} again.`
        if (this.problems.get(nodeId) === problem) return
        this.problems.set(nodeId, problem)
        this.changed()
      },
    }, {
      ...this.config.link,
      version: () => this.version.version,
      computerName: () => this.linked().find(node => node.id === nodeId)?.name ?? nodeId,
      positionFile: join(this.folder(nodeId), 'position.json'),
      acceptKey: key => this.acceptKey(nodeId, key),
      learnKey: key => this.learnKey(nodeId, key),
      encryptionKey: () => this.encryptionKey,
      encryptionKeySignature: () => this.encryptionKeySignature(),
      refuseEncryptionKey: (encryptionKey, reason) => this.encryptionKeyRefused(nodeId, encryptionKey, reason),
      learnEncryptionKey: (encryptionKey, unsigned) => {
        if (this.links.get(nodeId) !== link || this.adopting.has(nodeId)) return
        const nodes = this.linked()
        const node = nodes.find(each => each.id === nodeId)
        if (node === undefined) return
        const take = takeEncryptionKey(node, encryptionKey, unsigned)
        if (take === 'refuse') this.encryptionKeyRefused(nodeId, encryptionKey, 'unsigned-after-signed')
        if (take !== 'save') return
        const { encryptionKeyUnsigned: _unsigned, encryptionKeySigned: _signed, ...kept } = node
        const replaced = node.encryptionKey !== undefined && node.encryptionKey.x !== encryptionKey.x
          ? this.encryptionKeyReplaced(nodeId, node.encryptionKey, encryptionKey) : undefined
        this.save(nodes.map(each => each.id === nodeId ? { ...kept, encryptionKey, ...(unsigned ? { encryptionKeyUnsigned: true } : { encryptionKeySigned: true }),
          ...(replaced === undefined ? {} : { encryptionKeyChanged: replaced }) } : each))
        if (replaced !== undefined) this.changed()
      },
      pin: () => this.linked().find(each => each.id === nodeId) ?? {},
      requireTls: port => {
        const nodes = this.linked()
        if (nodes.some(each => each.id === nodeId && (each.tlsRequired !== true || each.tlsPort !== port))) {
          this.save(nodes.map(each => each.id === nodeId ? { ...each, tlsRequired: true, tlsPort: port } : each))
          this.changed()
        }
      },
      prove: async request => this.key?.proof({ ...request, for: nodeId }),
      renewal: {
        peerId: nodeId, grant, key: () => this.key,
        save: async secret => {
          const nodes = this.linked()
          const node = nodes.find(each => each.id === nodeId)
          if (node === undefined || this.links.get(nodeId) !== link || this.adopting.has(nodeId)) {
            throw new Error('The link changed before it finished renewing.')
          }
          this.adopting.add(nodeId)
          const ref = `node/${nodeId}`
          try {
            if (node.grant === undefined) this.save(nodes.map(each => each.id === nodeId ? { ...each, grant } : each))
            await this.ctx.secrets.set(ref, secret)
            if (!this.linked().some(each => each.id === nodeId)) this.ctx.secrets.delete(ref)
          } finally {
            this.adopting.delete(nodeId)
          }
        },
      },
    })
    this.links.set(nodeId, link)
    link.start()
  }

  /** Use a direct peer's live answer, then fall back to this run's roster announcements. */
  async supportsLargeReviewDiffs(nodeId: string): Promise<boolean> {
    const link = this.links.get(nodeId)
    if (link?.open === true) {
      // Silent: an unavailable answer can use an announcement received through the shared log.
      const computer = await link.call<ComputerVersion>('nodes.self', [], BY_ITSELF).catch(() => undefined)
      if (computer !== undefined) return computer?.largeReviewDiffs === true
    }
    return this.ctx.get('roster')?.supportsLargeReviewDiffs(nodeId) === true
  }

  sharingFrom(nodeId: string): LinkShare | undefined {
    return this.shares.get(nodeId)
  }

  /** Keep the last confirmed permission offline, and wait for the new socket's share on reconnect. */
  deskDecisionShare(nodeId: string): LinkShare | undefined {
    return this.awaitingDeskDecisionShares.has(nodeId) ? undefined : this.sharingFrom(nodeId)
  }

  rosterShares(): Map<string, RosterNode> {
    return new Map([...this.shares].flatMap(([nodeId, share]) => share.roster === undefined ? [] : [[nodeId, share.roster]]))
  }

  private receiveShare(nodeId: string, share: LinkShare): boolean {
    if (share.roster !== undefined && (share.roster?.nodeId !== nodeId || !Array.isArray(share.roster.agents))) return false
    const linked = this.linked()
    const before = this.shares.get(nodeId)
    const confirmed = this.awaitingDeskDecisionShares.has(nodeId)
    const same = JSON.stringify(before) === JSON.stringify(share)
    if (!same || confirmed) {
      // Editing support belongs to this connection. A reconnect may be to an older version.
      const { builderLimitEditable: _live, ...savedShare } = share
      this.save(linked.map(node => node.id === nodeId ? {
        ...node, deskDecisionSharePending: undefined, share: savedShare,
        computer: same || share.roster === undefined ? node.computer : versionForLink({ ...node.computer, version: share.roster.version }, true),
      } : node))
    }
    if (confirmed) this.awaitingDeskDecisionShares.delete(nodeId)
    if (same) {
      if (confirmed) this.changed()
      return false
    }
    const changed = JSON.stringify([before?.agents ?? 'all', before?.projects ?? 'all'])
      !== JSON.stringify([share.agents, share.projects])
    this.shares.set(nodeId, share)
    if (changed) {
      this.sharingRevisions.set(nodeId, (this.sharingRevisions.get(nodeId) ?? 0) + 1)
      this.builderWaits.delete(nodeId)
      this.remember(nodeId, cache => {
        cache.bots = []
        cache.projects = []
        cache.runtimes = []
        cache.histories = {}
        cache.folders = {}
      })
      void this.refresh(nodeId)
    }
    this.ctx.emit('roster/reviewCapability')
    if (confirmed || changed || before?.builderLimitEditable !== share.builderLimitEditable
      || before?.deskDecisionReadUntil !== share.deskDecisionReadUntil) this.changed()
    return changed
  }

  private sendActivity(nodeId: string, link: NodeLink, event: Extract<CoreEvent, { type: 'activity' }>): void {
    const grant = linkGrants.get(this.ctx.root)?.(nodeId)
    if (grant === undefined || linkEvent(this.ctx, grant, event) !== undefined) link.activity(event)
  }

  /** Save what a computer that just came back has now, for when it drops again. */
  private async refresh(nodeId: string): Promise<void> {
    const link = this.links.get(nodeId)
    if (link === undefined) return
    const revision = this.sharingRevisions.get(nodeId)
    const current = () => this.links.get(nodeId) === link && this.sharingRevisions.get(nodeId) === revision
    try {
      const computer = await link.call<ComputerVersion & { name?: unknown }>('nodes.self', [], BY_ITSELF)
      if (!current()) return
      // It may have been given another name since it was linked.
      const called = typeof computer.name === 'string' ? cleanComputerName(computer.name) : ''
      this.save(this.linked().map(node => node.id === nodeId ? { ...node, computer, ...(called === '' ? {} : { name: called }) } : node))
      this.changed()
      this.introduce(nodeId)
      const [bots, runtimes] = await Promise.all([link.call<Bot[]>('bots.list', [], BY_ITSELF), link.call<RuntimeStatus[]>('runtimes.list', [], BY_ITSELF)])
      if (!current()) return
      this.remember(nodeId, cache => {
        cache.bots = bots
        cache.runtimes = runtimes
      })
    } catch {
      // It dropped again; the next connection saves it.
    }
  }

  receiveActivity(nodeId: string, value: unknown): void {
    if (value === null || typeof value !== 'object') return
    const e = value as Record<string, unknown>
    if (e['type'] !== 'activity' || typeof e['taskId'] !== 'string' || typeof e['ageMs'] !== 'number' || !Number.isFinite(e['ageMs'])) return
    if (e['text'] !== undefined && typeof e['text'] !== 'string') return
    const taskId = e['taskId']
    const at = Date.now() - Math.max(0, e['ageMs'])
    const text = typeof e['text'] === 'string' ? e['text'].slice(0, activityLimit(e['text'])) : undefined
    let waits = this.builderWaits.get(nodeId)
    if (isBuilderWait(text)) {
      if (waits === undefined) this.builderWaits.set(nodeId, waits = new Map())
      const activity = incomingActivity(waits.get(taskId), text, at)
      if (activity !== undefined) waits.set(taskId, activity)
    } else if ((waits?.get(taskId)?.at ?? -Infinity) <= at) {
      waits?.delete(taskId)
    }
    this.ctx.emit('nodes/event', nodeId, { type: 'activity', taskId, at, ...(text === undefined ? {} : { text }) })
  }

  private async rollbackRead(nodeId: string, [scope, vector, limit, protocol]: unknown[]): Promise<unknown> {
    const projects = this.ctx.get('projects')
    const oplog = this.ctx.get('oplog')
    if (oplog === undefined || !this.takesOplogCheckpointsFrom(nodeId) || typeof scope !== 'string' || projects === undefined
      || !isSharedScope(scope, projects) || protocol !== CHECKPOINT_SYNC) throw new Error('This computer does not share that rollback log.')
    return oplog.syncBatch(scope, cleanVector(vector), typeof limit === 'number' ? limit : undefined)
  }

  private receive(nodeId: string, event: CoreEvent | OwnedRequest, snapshot?: BoardSnapshot): void {
    if (event.type === OWNED_REQUEST) {
      const link = this.links.get(nodeId)
      const node = this.linked().find(each => each.id === nodeId)
      if (link?.open !== true || node?.key === undefined || node.encrypted !== true || node.permissionEnded != null
        || !ownComputerLink(node.permission) || typeof event.id !== 'string'
        || !Array.isArray(event.args)) return
      const reply = (result: unknown, error?: string): void => {
        if (this.links.get(nodeId) !== link) return
        void link.call('nodes.ownedReply', [event.id, result, error], undefined).catch((failure: unknown) => {
          this.ctx.get('log')?.write('debug', 'node.check-failed', {
            msg: 'Could not reply to an own-computer request.', data: { reason: reasonOf(failure) },
          })
        })
      }
      const { method, args } = event
      const answer = method === OWNED_ROLLBACK_READ ? this.rollbackRead(nodeId, args)
        : OWNED_METHODS.includes(method) ? this.ownedRequest(method, args, node.account !== undefined, { id: nodeId, name: node.name }) : undefined
      void answer?.then(result => reply(result), (error: unknown) => reply(undefined, reasonOf(error)))
      return
    }
    if (event.type === 'link/joined') { this.receiveJoin(event.id, event.name); return }
    if (event.type === 'link/requests' || event.type === 'link/open') return
    if (event.type === 'activity') { this.receiveActivity(nodeId, event); return }
    if (NOT_FORWARDED.has(event.type)) return
    if (event.type === 'computer-name') {
      // That computer was given another name: it is known by it here from now on. Its window's own news, not ours.
      const called = cleanComputerName(event.name)
      if (called === '') return
      this.save(this.linked().map(node => node.id === nodeId ? { ...node, name: called } : node))
      this.changed()
      return
    }
    if (event.type === 'computer') {
      this.save(this.linked().map(node => node.id === nodeId ? { ...node, computer: event.computer } : node))
      this.changed()
    }
    const board = event.type === 'tasks' ? event : snapshot
    if (board !== undefined) {
      const merged = board.tasks.filter(task => task.status === 'Done' && task.proof?.some(proof => proof.label === 'Merged') && !this.mergedUpdates.has(task.id))
      for (const task of merged) this.mergedUpdates.add(task.id)
      const folder = this.ctx.get('projects')?.project(board.projectId)?.folder
      if (merged.length > 0 && folder) void this.checkUpdateFor(folder)
    }
    if (event.type === 'bots') this.remember(nodeId, cache => { cache.bots = event.bots })
    if (event.type === 'runtimes') this.remember(nodeId, cache => { cache.runtimes = event.runtimes })
    if (event.type === 'turn/done') {
      this.remember(nodeId, cache => {
        const known = cache.histories[event.chatId]
        if (known !== undefined) cache.histories[event.chatId] = [...known, event.message].slice(-CACHED_MESSAGES)
      })
    }
    this.ctx.emit('nodes/event', nodeId, event, snapshot)
    // An agent there finished an answer: a message waiting for it can go now, once that turn has wound down there.
    if (event.type === 'turn/done' || event.type === 'turn/error') {
      if (this.outbox(nodeId).some(item => item.state === 'waiting')) setTimeout(() => void this.flush(nodeId), AFTER_TURN_MS).unref()
    }
  }

  /**
   * @param nodeId - a linked computer.
   * @param botId - one of its agents.
   * @returns the computer's name and the agent's, as last read, for a notice.
   */
  names(nodeId: string, botId: string): { node: string; agent: string } {
    const node = this.linked().find(each => each.id === nodeId)?.name ?? 'Another computer'
    let agent = 'An agent'
    try {
      agent = this.cache(nodeId).bots.find(bot => bot.id === botId)?.name ?? agent
    } catch {
      // An id that is not a folder name: the generic name stands.
    }
    return { node, agent }
  }

  /** Full boards for a new client, even if their events aged out of replay. */
  *boardSnapshots(): Iterable<{ nodeId: string; event: BoardSnapshot }> {
    for (const [nodeId, link] of this.links) {
      for (const event of link.boardSnapshots()) yield { nodeId, event }
    }
  }

  /** Try every link again now, such as after the computer wakes from sleep. */
  wake(): void {
    for (const link of this.links.values()) link.wake()
    void this.deliverLinkEnds()
  }
}
