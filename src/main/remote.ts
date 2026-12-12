/**
 * Other devices reaching this computer's agents: the person's phone, or
 * another computer. When it is on, an HTTPS server serves the same window the
 * app shows, and a WebSocket carries the same API (`api.ts`) and events
 * (`events.ts`). A device pairs once with a one-time code from this computer
 * and keeps a token; only nearby addresses are let in (this network, and
 * the person's Tailscale network). Managing remote access itself stays on
 * this computer.
 */
import { LEGACY_PROOF_MAX_CHARS } from './core/crypto-policy'
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { createReadStream, existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { TLSSocket } from 'node:tls'
import type { Socket } from 'node:net'
import { networkInterfaces, platform } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { setTimeout as yieldTimer } from 'node:timers/promises'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { type WebSocket, WebSocketServer } from 'ws'
import { heartbeatExpired, isLinkedRequestId, LINK_EVENT_CHARS, LINK_EVENT_CHUNKS, LINK_REACH_PART_MS } from '../shared/linked-timeout'
import { BOARD_VERSION, type BoardDelta, type BoardSnapshot } from '../shared/board-events'
import { serveSupport, supportApiPath, supportMcpPath } from './support-http'
import { accountSupportCalls } from '../shared/support'
import { LINKED_INFERENCE_ACTIVE, LINKED_INFERENCE_CANCEL, LINKED_INFERENCE_MODELS, LINKED_INFERENCE_PULL, LINKED_INFERENCE_RELEASE, LINKED_INFERENCE_REQUEST,
  LINKED_INFERENCE_START, linkedInferenceMethod, readLinkedInferenceBinding, type LinkedInferenceBinding, type LinkedInferenceMethod,
  type LinkedInferenceOffer, type LinkedInferencePeer } from '../shared/linked-inference'
import { LinkedInferenceTurn } from './linked-inference-turn'
import type { LocalInference } from './local-inference'
import { LINK_ACTIONS, LOCAL_INFERENCE_RESERVATION, type CoreEvent, type DeviceScope, type DeviceView, type EncryptionPublicJwk, type LendingOffer, type LendingRequestView, type LinkInvitation, type LinkPermission, type LinkRequest, type RemoteReach, type RemoteStatus, type Task } from '../shared/contract'
import { ROUTE_CLASS_LABELS } from '../shared/model-choice'
import { agentPermissions, type AgentPairing, type AgentPermission, type ConnectedAgent } from '../shared/agent-setup'
import { type Asking, askingOf, BY_ITSELF, sayable } from '../shared/initiator'
import { type ApiHost, createApi, type Handler, LINKED_SEND_BACK, WORK_CALLS, WORK_PERMISSION } from './api'
import type { NotPeer, Peer } from './core/account'
import { hashOf } from './core/knowledge'
import { PRIVATE_SCOPE_SYNC_VERSION, PRIVATE_SYNC_REQUIRES_TLS, privateSyncAccess, privateSyncUsesKey } from './core/knowledge-privacy'
import { receiveRecoveryCall, recoveryCall, type RecoveryOperation, type RecoveryPeer } from './core/knowledge-recovery'
import { knowledgeRelayCodec, knowledgeRelayMethod, type KnowledgeRelayPeer } from './core/knowledge-sync'
import { KEY_CHANGED, TICKET_NONCE, TICKET_PROOF, encryptionPublicJwk, nodeEncryptionKey, offeredEncryptionKey, proofKey, renewedLinkKey, takeEncryptionKey, publicJwk, type PublicJwk, signedBy, type SealedNodeFrame, thumbprintOf } from './core/node-key'
import { encryptedPort, linkTlsDetails, TLS_DISCOVERY, TLS_PROOF } from './core/link-tls'
import { answerExchange, objectOf, sameSecret } from './core/link-exchange'
import { acknowledgeEnd, grantId, heardLinkEnd, LINK_ENDED, LINK_END_ACK, LINK_END_DELIVERY, LINK_END_PATH, LINK_GRANT, LinkEndNotes, tokenHash as hash, verifiesEnd } from './core/link-ended'
import { LENDING_GRANTS_HEADER, lendingDraft, LendingGrants, lendingSandboxLimits } from './core/lending-grant'
import { INTRODUCTION_DECLINED, INTRODUCTION_WAITS, IntroductionDeclined, IntroductionWaits, LinkRequests, linkNetwork, nearby } from './core/link-requests'
import { nodeFingerprint } from '../shared/key'
import { LINK_FROM_OWNED, LINK_GUEST, OWNED_METHODS, OWNED_REQUEST, OWNED_ROLLBACK_READ, UNCHECKED_MS, ownComputerLink, ownedListeners, type ByAccount, type LinkClosed, type OwnedCall, type OwnedPeer } from './core/nodes'
import { BOARD_RESUME_HEADER, linkHandshake, PEER_LINK_HEADER, PeerLinkJournal, type LinkEnd } from './core/peer-link-journal'
import { timed } from './core/perf'
import { LINK_QUEUE_CHARS, LinkQueue } from './core/link-queue'
import { listenBoard, type BoardChange } from './core/board-queue'
import { readJson, writeJson } from './core/store'
import { deviceHttps } from './core/device-https'
import { cleanComputerName } from '../shared/computer-name'
import { networkLabel, networkRank, parseHardwarePorts } from '../shared/network-label'
import { forOthers, forwardEvents, NOT_TO_LINKED_COMPUTERS } from './events'
import { deskHandoffLinkAllowed, endMessage, fullShare, includesId, linkCall, linkEvent, linkGrants, permissionDraft, permissionEnd, REACH_NEEDS_WINDOW, taskInPermission, versionForLink, type LinkReachChange } from './link-permission'
import type {} from './plugins/node-load'
import * as lending from './plugins/lending'
import { fitsLimits, LendingDesk } from './plugins/lending/desk'
import { LendingSandbox, SANDBOX_UNSUPPORTED } from './plugins/lending/sandbox'
import { LendingSeats } from './plugins/lending/seat'
import { QuestionQueue, type LinkReachRequest } from './reach-confirm'
import { LINK_RENEW_CALL, LINK_RENEW_HEADER, LINK_RENEW_VERSION, linkedReachProgress } from './core/node-link'
import type { AllowWriter } from './core/projects'
import { projectScope, scopeProject } from './core/board'
import { allowsOplogPull } from './core/oplog-sync'
import { sharedReachDelegation } from './core/oplog'
import { ENCRYPTED_NODE_LINK_REQUIRED, plainNodeLinksAllowed } from './core/link-retirement'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Remote access was turned on or off, a code opened, or a device paired, connected or left. */
    'remote/changed'(status: RemoteStatus): void
    'link/requests'(count: number, fresh: boolean): void
    'link/joined'(event: Extract<CoreEvent, { type: 'link/joined' }>): void
  }
}

export const REMOTE_PORT = 3170

type ReceiveKnowledgeFrame = (sender: string, frame: SealedNodeFrame) => Promise<SealedNodeFrame>

/** In-process relay. Routing uses node IDs, and the log and optional cloud sink see only sizes and sealed bytes. */
export class SimulatedKnowledgeRelay {
  private readonly endpoints = new Map<string, ReceiveKnowledgeFrame>()

  constructor(
    private readonly log: (entry: { frames: number; bytes: number }) => void,
    private readonly storeCloudCopy?: (frame: Uint8Array) => void,
  ) {}

  register(nodeId: string, receive: ReceiveKnowledgeFrame): () => void {
    this.endpoints.set(nodeId, receive)
    return () => {
      if (this.endpoints.get(nodeId) === receive) this.endpoints.delete(nodeId)
    }
  }

  async exchange(sender: string, recipient: string, frame: SealedNodeFrame): Promise<SealedNodeFrame> {
    const receive = this.endpoints.get(recipient)
    if (receive === undefined) throw new Error('The knowledge relay cannot reach the linked computer.')
    return this.forward(await receive(sender, this.forward(frame)))
  }

  forward(frame: SealedNodeFrame): SealedNodeFrame {
    const wire = new Uint8Array(frame) as SealedNodeFrame
    this.log({ frames: 1, bytes: wire.byteLength })
    if (this.storeCloudCopy !== undefined) this.storeCloudCopy(new Uint8Array(wire))
    return wire
  }
}

type KnowledgeRelayReceipt = { digest: string; expiresAt: number; reply?: string }
type KnowledgeRelayOutcome = { result: unknown } | { error: string }

export interface IncomingComputer {
  id: string
  name: string
  online: boolean
  lastSeenAt: number | undefined
}

const PAIR_TTL_MS = 10 * 60_000
const PAIR_TRIES = 5
const DEVICE_IDLE_MS = 30 * 24 * 60 * 60_000
/** How long a computer of the same account has to finish a link it started without a code. */
const LINK_TTL_MS = 60_000
/** How many such links may wait at once. */
const LINKS_WAITING = 16
/** How many times a minute this computer answers a link asked without a code. Linking takes two. */
const LINK_ASKS_PER_MINUTE = 60
/** The kind of statement the two computers sign for each other while they link. */
export const LINK_PROOF = 'link+jwt'
/** What a link started without a code is told when this computer does not take the other one's account statement. Read on the other computer's screen. */
const NOT_LINKED: Record<NotPeer, string> = {
  'signed-out': 'That computer is not signed in to PerkOS with a key of its own. Sign in there, or link it with a code.',
  'not-a-statement': 'That computer could not check this one\'s PerkOS account. Sign in again here, or link it with a code.',
  'another-account': 'That computer is signed in to another PerkOS account. Link it with a code.',
  'taken-out': 'This computer was taken out of the PerkOS account. Sign in again here, or link it with a code.',
}
/** How long a ticket for one connection is good for: long enough to open a socket, too short to be worth stealing. */
export const TICKET_TTL_MS = 30_000
/** Tickets waiting to be used, at most: a device asks for one per connection. */
const MAX_TICKETS = 256
const MAX_BODY = 4096
/** Events kept so a device that drops can catch up when it reconnects. */
const RECENT_EVENTS = 4000
const SEQUENCE_BLOCK = 1000
/** Renew the caller's reply timer while a confirmation waits for its turn or for the person. */
const REACH_PROGRESS_MS = 15_000

type ReplayItem = { seq: number; event: CoreEvent; key?: string }
type SavedReplay = { boot: string; seq: number; dropped: number; recent: ReplayItem[] }

function keepAcrossRestart(event: CoreEvent): boolean {
  return event.type === 'task/milestone' || event.type === 'node/reset' || event.type === 'link/joined'
    || (event.type === 'node/event' && event.event.type === 'task/milestone')
}

/**
 * What a full-snapshot event is a snapshot of, or undefined for events that add to what came before
 * (a turn's text, a terminal's output).
 */
export function snapshotKey(event: CoreEvent): string | undefined {
  switch (event.type) {
    case 'tasks': case 'plan': case 'coordination': return `${event.type}:${event.projectId}`
    case 'bots': case 'runtimes': case 'connections': case 'orgs': case 'projects': case 'work': case 'checks':
    case 'brakes': case 'remote': case 'computer': case 'computer-name': case 'nodes': case 'knowledge/privacy': return event.type
    case 'oplog': return `oplog:${event.scope}`
    case 'knowledge': return `knowledge:${event.scopeId}`
    case 'node/event': {
      const inner = snapshotKey(event.event)
      return inner === undefined ? undefined : `node:${event.nodeId}:${inner}`
    }
    default: return undefined
  }
}
/** A tick to every device this often; a device that hears nothing for longer knows its socket died. */
const TICK_MS = 10_000
const RENEW_WAIT_MS = 25_000
type WatchedSocket = WebSocket & {
  deviceId?: string; pingAt?: number; tls?: boolean; renewable?: boolean
  lendingPeer?: { holder: string; network?: ReturnType<typeof linkNetwork> }
}
type BoardPosition = { epoch: string; revision: number }

function readBoardPositions(value: unknown): Map<string, BoardPosition> {
  const positions = new Map<string, BoardPosition>()
  if (!Array.isArray(value)) return positions
  for (const entry of value.slice(0, 4_096)) {
    if (!Array.isArray(entry) || entry.length !== 3) continue
    const [id, epoch, revision] = entry
    if (typeof id === 'string' && typeof epoch === 'string' && Number.isSafeInteger(revision) && revision >= 0) {
      positions.set(id, { epoch, revision })
    }
  }
  return positions
}
/** How long a device's terminals and session outlive its last connection. */
const SESSION_GRACE_MS = 5 * 60_000

type Pairing = { code: string; expiresAt: number; tries: number }

interface Device {
  id: string
  name: string
  tokenHash: string
  /** The grant survives changes to its credentials. */
  grant?: string
  linkKey?: PublicJwk
  /** A window-approved attempt, kept until the holder proves the issued credentials. */
  pendingRenewal?: { challenge: string; issued?: { tokenHash: string; key: PublicJwk } }
  pairedAt: number
  invitationId?: string
  lendingOffer?: LendingOffer
  mcp?: boolean
  lastSeenAt?: number
  workProjectId?: string
  invitedAgent?: true
  supportAccount?: string
  lastCallAt?: number
  /** Set for another computer with PerkOS Runtime: its node id, so linking it again replaces the old link. */
  nodeId?: string
  permission?: LinkPermission
  /** The affected computer's person delegated decisions about agent reach to this link. */
  decideAgentReach?: true
  introduced?: true
  /** What a phone or browser may do. Absent on one paired before there was a choice: it may act, as it could. */
  scope?: DeviceScope
  /** For a device that coordinates: the person let it create and edit agents. Off unless they turned it on. */
  manageAgents?: boolean
  /** For a device that coordinates: the person let it delete projects on this computer. */
  removeProjects?: boolean
  /** For a device that coordinates: the person let it build tasks. */
  buildTasks?: boolean
  /** For a device that coordinates: the person let it link computers and choose the router. Off unless they turned it on. */
  linkRouter?: boolean
  /** For a coordinating device: the person let it update linked computers. */
  updateComputers?: boolean
  /** Set for a computer let in with no code, by the account: its id there, and when the account's list last had it. */
  account?: ByAccount
  proofRequired?: true
  /** The linked computer's identity key. It also proves admission until the link gets its own key. */
  key?: PublicJwk
  encryptionKey?: EncryptionPublicJwk
  /** The encryption key came from an older computer, with no signature: only the pinned link vouches for it. */
  encryptionKeyUnsigned?: true
  /** The encryption key came signed with the computer's identity key: an unsigned key never replaces it. */
  encryptionKeySigned?: true
  tlsRequired?: true
  encrypted?: true
}

const deviceGrant = (device: Device): string => device.grant ?? grantId(device.tokenHash)
type RenewalWait = { challenge: string; finish: (error?: Error) => void }

/** How far the clock of a computer that proves its key may be from this one's. */
const PROOF_SKEW_MS = 120_000

/** How many proofs of one computer are remembered so that none is taken twice. */
const MAX_PROOFS = 500

/**
 * What a linked computer is told when it asks for a connection without proving it holds its key.
 * It is shown at that computer.
 */
export const NEEDS_KEY = 'This link opens only for the computer that made it, which proves it with its key.'

/**
 * A call's arguments as the IPC would deliver them: JSON has no `undefined`,
 * so an absent argument arrives as `null` and handlers expect `undefined`.
 * @param args - the arguments from the message.
 * @returns them, with `null` read as absent.
 */
export function fromJson(args: unknown): unknown[] {
  return Array.isArray(args) ? args.map(arg => (arg === null ? undefined : arg)) : []
}

// Where a peer's address is: kept with the link requests, which show it, and used here to let devices in.
export { linkNetwork, nearby }

function loopback(address: string | undefined): boolean {
  const ip = address?.replace(/^::ffff:/, '')
  return ip === '::1' || /^127\./.test(ip ?? '')
}

function deviceRequiresTls(device: Device): boolean {
  return device.tlsRequired === true || (device.nodeId !== undefined && !plainNodeLinksAllowed())
}

const NODE_LINK_POSTS = new Set([TLS_DISCOVERY, LINK_END_PATH,
  '/pair/computer', '/pair/computer/finish', '/pair/computer/status', '/pair/account', '/pair/account/finish'])

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon',
}

export interface RemoteOptions {
  dataDir: string
  /** The built window (`index.html` and its assets) served to other devices. */
  webRoot: string
  port?: number
  /** Turn it on at start even when the saved setting is off, as `perkos serve` does. */
  forceOn?: boolean
  /** How many recent events a reconnecting device can catch up on. */
  recentEvents?: number
}

export type { LinkReachRequest } from './reach-confirm'
type WindowReachRequest = LinkReachRequest & { lendingGrant?: true }

/**
 * What a linked computer is told when what it says of who is behind a call cannot be read. It is shown at that
 * computer, so it names neither as "this" or "that" one: the two run versions that do not read each other.
 */
export const NOT_SAID = 'Update PerkOS Runtime on both computers: they run versions that do not understand each other.'

/** How many different someones a linked computer may name before the oldest is let go. */
const MAX_SAID = 32

/** One device's API session, kept across reconnects. */
interface Session {
  api: ReturnType<typeof createApi>
  connections: number
  idle?: NodeJS.Timeout
  /** The handlers for a call of a linked computer that says who is behind it. */
  said(asking: Asking): Record<string, Handler>
}

interface LinkedInferenceProvider {
  source: LocalInference
  confirm(peer: LinkedInferencePeer, binding: LinkedInferenceBinding, offer: LinkedInferenceOffer, signal: AbortSignal): Promise<boolean | number>
}

interface LinkedInferenceHold {
  provider: LinkedInferenceProvider
  id: string
  binding: LinkedInferenceBinding
  connection: AbortSignal
  turn?: LinkedInferenceTurn
  check(): void
}

class LinkedInferenceRefused extends Error {}

export class RemoteAccess {
  readonly lending: LendingGrants
  readonly lendingSeats: LendingSeats
  readonly lendingDesk: LendingDesk
  private readonly lendingPlugin: Fiber
  private lendingListener?: lending.DeskListener
  private lendingInvitation?: { id: string; secret: string; offer: LendingOffer }
  private server: Server | undefined
  private disconnectKnowledgeRelay?: () => void
  private readonly knowledgeRelayPending = new Map<string, Promise<SealedNodeFrame>>()
  private knowledgeRelayPrunedAt = 0
  private hardwarePorts?: Record<string, string>
  private tlsPort: number | undefined
  private webDeviceUrl: string | undefined
  private readonly servers = new Set<Server>()
  private readonly tlsConnections = new Set<Socket>()
  private readonly peerLinks = new WeakMap<WebSocket, PeerLinkJournal>()
  // Let other links and timers run between frames in a burst of synchronous RPCs.
  private readonly sockets = new WebSocketServer({ noServer: true, allowSynchronousEvents: false })
  private readonly online = new Map<string, number>()
  private readonly deviceUse = new Map<string, { at: number; savedAt: number }>()
  private readonly computerLastHeard = new Map<string, number>()
  private readonly keyMismatches = new Set<string>()
  private pairing?: Pairing
  private readonly agentInvitations = new Map<string, { expiresAt: number; permission: AgentPermission; projectId?: string; used?: true }>()
  private readonly agentCalls = new Map<string, number>()
  private readonly invitations = new LinkRequests((step, id, fingerprint, request) => {
    const approvedBy = step === 'approved' ? this.permissionGiver() : undefined
    // An introduction names the linked computer that asked for it.
    const askedBy = request?.introducedBy
    this.ctx.get('log')?.write('info', `link.${step}`, { data: { id, fingerprint, ...(approvedBy === undefined ? {} : { approvedBy }),
      ...(askedBy === undefined ? {} : { askedBy }) } })
    if (request !== undefined || step === 'invited' || step === 'expired' || step === 'cancelled') {
      this.ctx.emit('link/requests', this.invitations.count, step === 'requested')
    }
  })
  /** Links started without a code by a computer of the same account, waiting for it to prove its key. Each is good once. */
  private readonly linking = new Map<string, { peer: Peer; nonce: string; expiresAt: number; exchange?: ReturnType<typeof answerExchange> }>()
  /** When links without a code were asked in the last minute: anyone on the network can ask, so the work it costs is bounded. */
  private linkAsks: number[] = []
  /** Tickets not used yet, by their hash: each opens one connection for its device, once. */
  private readonly tickets = new Map<string, { deviceId: string; expiresAt: number; tls: boolean; key?: PublicJwk }>()
  private readonly renewalWaits = new Map<string, RenewalWait>()
  /** Computers just admitted for another owned computer, not connected yet: only these can be taken back. */
  private readonly freshOwned = new Set<string>()
  /**
   * The join of a computer let in for another one, said and journaled once it connects: until then the computer that
   * asked may still take it back, as when the newcomer's own window has not approved yet.
   */
  private readonly ownedJoins = new Map<string, () => void>()
  private readonly ownedSockets = new Map<WebSocket, { deviceId: string; address?: string; rollback: boolean }>()
  private readonly ownedReplies = new WeakMap<WebSocket, Map<string, (result: unknown, error?: string) => void>>()
  private problem: string | undefined
  private readonly settingsFile: string
  private readonly devicesFile: string
  private readonly introductionsFile: string
  private readonly linkEnds: LinkEndNotes
  private permissionTimer?: NodeJS.Timeout
  private permissionsReady = false
  private readonly doneByProject = new Map<string, Set<string>>()
  readonly port: number
  /** Every core event gets the next number; devices name the last one they saw when they reconnect. */
  private seq = 0
  /** Persisted before sending cursors, so a restart skips any numbers a client might have seen. */
  private reservedThrough: number
  /** Identifies this history across restarts. */
  private readonly boot: string
  private readonly run = randomUUID()
  private readonly replayFile: string
  private readonly sequenceFile: string
  private readonly recent = new Map<number, CoreEvent>()
  private readonly boardDeltas = new WeakMap<BoardSnapshot, BoardDelta>()
  private readonly snapshots = new Map<string, number>()
  private stopWatchingChats: (() => void) | undefined
  /** The last event the limit dropped from `recent`: a device that saw less than this reloads. */
  private dropped = 0
  /** The last evicted event that would otherwise survive a restart. */
  private replayDropped = 0
  private readonly listeners = new Set<(encoded: (deltas: boolean) => string, event: CoreEvent, seq: number) => void>()
  private readonly sendBacks = new Map<string, { payload: string; done: Promise<{ error?: string }> }>()
  private readonly shares = new WeakMap<WebSocket, (permission: LinkPermission) => void>()
  /** One API session per device, kept across reconnects so its terminals survive a dropped network. */
  private readonly sessions = new Map<string, Session>()
  private ticker: NodeJS.Timeout | undefined
  private readonly stopEvents: () => void
  private readonly stopAgentProjects: () => void
  private updatingAgentProjects = false
  /** Stops listening to the account, for the computers let in by it. */
  private readonly stopAccount: Array<() => void>
  /**
   * Ask the person at this computer's window. True approves, false declines, and undefined leaves it undecided:
   * the question was put off or dismissed, or the window went away.
   */
  confirmReachAtWindow?: (request: WindowReachRequest, signal: AbortSignal) => Promise<boolean | undefined>
  confirmRecoveryAtWindow?: (operation: RecoveryOperation, scope: string, peer: RecoveryPeer, signal: AbortSignal) => Promise<boolean>
  private linkedInferenceProvider?: LinkedInferenceProvider
  private linkedInferenceOpening?: { abort: AbortController; check(): void }
  private linkedInferenceHold?: LinkedInferenceHold
  /** Link requests waiting for the window: a linked computer waits on each one. */
  private readonly reachQueue = new QuestionQueue()
  /** Questions about commands another computer allowed. They yield the window to link requests. */
  private readonly allowQueue = new QuestionQueue()
  private allowAtWindow?: { pause: AbortController; closed: Promise<void> }
  private reachLifetime = new AbortController()
  private readonly reachLater = new Set<string>()
  private askingSharedReach = false
  private moreSharedReach = false
  /** Per project, the commands the person left for later; they are not asked about again until something new comes. */
  private readonly allowLater = new Map<string, Set<string>>()
  // API handlers are shared across reconnects, but each request belongs to the socket that sent it.
  private readonly linkCallContext = new AsyncLocalStorage<{ signal: AbortSignal; progress?: () => void }>()
  /** Projects whose commands allowed on another computer are being asked about at the window. */
  private readonly allowAsks = new Set<string>()

  constructor(private readonly ctx: Context, private readonly options: RemoteOptions) {
    linkGrants.set(ctx.root, nodeId => this.grantTo(nodeId))
    sharedReachDelegation.set(ctx.root, nodeId => this.canDecideSharedReach(nodeId))
    ownedListeners.set(ctx.root, {
      peers: () => this.ownedComputers(),
      has: id => this.devices().some(device => device.nodeId === id),
      urls: () => this.server === undefined || this.tlsPort === undefined ? [] : this.urls(this.reach()).urls,
      port: () => this.server === undefined ? undefined : this.tlsPort,
      call: (id, rollback) => this.ownedIncomingCall(id, rollback),
      grant: async (args, options, accountRequired, from) => {
        if (options?.automatic !== true) return this.admitOwned(args[0], args[1], args[2], undefined, from)
        const nodes = this.ctx.get('nodes')
        const id = args[0]
        if (nodes === undefined || typeof id !== 'string') throw new Error('That computer is not one this link can name.')
        const accountId = accountRequired || options.certificate !== undefined
          ? await nodes.ownedAccountId(id, args[2], options.certificate) : undefined
        return this.admitOwned(id, args[1], args[2], { accountId }, from)
      },
      introduce: (from, newcomer, permission, address) => this.introduction(from, newcomer, permission, address),
      forget: key => this.forgetIntroduction(key),
      drop: (id, grant) => this.dropOwned(id, grant),
    })
    this.settingsFile = join(options.dataDir, 'remote.json')
    this.devicesFile = join(options.dataDir, 'devices.json')
    this.introductionsFile = join(options.dataDir, 'introductions.json')
    if (!existsSync(this.introductionsFile)) this.seedIntroductions(options.dataDir)
    this.linkEnds = new LinkEndNotes(join(options.dataDir, 'incoming-link-ends.json'))
    const sandbox = new LendingSandbox(options.dataDir, (grantId, target) => {
      ctx.get('log')?.error('io.step', 'lending egress', `Refused ${target}`, { expected: true, extra: { grantId, target } })
    })
    this.lending = new LendingGrants(join(options.dataDir, 'lending-grants.json'), (record, notices) => {
      if (record.direction === 'lent') {
        if (record.endedAt !== undefined || notices.includes('exhausted')) sandbox.cancel(record.grant.id)
        this.lendingSeats.reap()
        for (const socket of this.sockets.clients) this.sendLendingGrants(socket as WatchedSocket, record.grant.id)
      }
      this.changed()
      for (const notice of notices) this.ctx.emit('lending/notice', record.grant.seat.id, notice)
    })
    this.lendingSeats = new LendingSeats(ctx, options.dataDir, this.lending)
    this.lendingDesk = new LendingDesk(join(options.dataDir, 'lending-desk'), this.lending, () => this.changed(), this.lendingSeats, sandbox)
    this.lendingPlugin = ctx.plugin(lending, {
      desk: this.lendingDesk,
      sandbox,
      register: listen => {
        this.lendingListener = listen
        return () => { this.lendingListener = undefined }
      },
    })
    this.replayFile = join(options.dataDir, 'remote-events.json')
    this.sequenceFile = join(options.dataDir, 'remote-sequence.json')
    const saved = readJson(this.replayFile, undefined) as SavedReplay | undefined
    const checkpoint = readJson(this.sequenceFile, undefined) as { boot: string; seq: number } | undefined
    this.boot = saved?.boot ?? randomUUID()
    this.reservedThrough = checkpoint?.boot === this.boot ? checkpoint.seq : 0
    this.seq = Math.max(saved?.seq ?? 0, this.reservedThrough)
    this.dropped = this.replayDropped = saved?.dropped ?? 0
    for (const item of saved?.recent ?? []) {
      this.recent.set(item.seq, item.event)
      const key = snapshotKey(item.event)
      if (key !== undefined) this.snapshots.set(key, item.seq)
    }
    this.trimReplay()
    this.saveReplay()
    this.port = options.port ?? REMOTE_PORT
    this.stopEvents = forwardEvents(ctx, (event, snapshot) => this.publish(event, snapshot))
    this.stopAgentProjects = ctx.on('projects/changed', () => {
      this.scopeAgentBuilders()
      this.askSharedAllowed()
    })
    // A computer let in by the account stays in while it is in the account and this computer is signed in.
    this.stopAccount = [
      ctx.on('lending/received', (name, issuer, holder, update) => this.lending.receive(name, issuer, holder, update)),
      ctx.on('lending/link-ended', (issuer, at) => this.lending.endLink(issuer, 'borrowed', at)),
      listenBoard(ctx, 'remote', { tasks: ['status'] }, 1_000, batch => {
        for (const { projectId, changes } of batch) this.countDone(projectId, changes)
      }),
      ctx.on('account/list-wanted', want => { if (this.invitations.hasAccountRequests() || this.devices().some(device => device.account !== undefined)) want() }),
      // The computers that linked themselves to this one, for whoever must not take one of their names.
      ctx.on('nodes/names-wanted', add => { for (const device of this.devices()) if (device.nodeId !== undefined) add(device.name) }),
      // A linked computer was given another name: its row here follows.
      ctx.on('nodes/named', (nodeId, name) => {
        const called = cleanComputerName(name)
        if (called === '' || !this.devices().some(device => device.nodeId === nodeId && device.name !== called)) return
        writeJson(this.devicesFile, this.devices().map(device => (device.nodeId === nodeId ? { ...device, name: called } : device)))
        this.changed()
      }),
      ctx.on('account/listed', (listed, asked) => this.accountListed(listed, asked)),
      ctx.on('projects/allowPending', (projectId, writers) => this.askSharedAllowed(projectId, writers)),
      ctx.on('oplog/reachHeld', () => this.askSharedReach()),
      ctx.on('account/changed', account => {
        if (account !== undefined) return
        this.linking.clear()
        this.invitations.denyAccounts(() => true)
        for (const device of this.devices()) if (device.account !== undefined) this.close(device, 'signed-out')
      }),
    ]
  }

  /** @returns true while a paired device that may act, or a linked computer, is connected. One that may only look cannot answer an approval. */
  someoneMayAct(): boolean {
    const connected = new Set([...this.sockets.clients].map(client => (client as WebSocket & { deviceId?: string }).deviceId))
    return this.devices().some(device => connected.has(device.id) && (device.permission !== undefined
      ? permissionEnd(device.permission) === undefined && device.permission.may.includes('approve and merge')
      : (device.scope ?? 'act') === 'act'))
  }

  /**
   * The account's computers were read. A computer let in by the account that is not in the list any more is
   * put out, as Unpair does; one that is in it is good from now.
   * @param listed - the ids of the account's computers; undefined when they could not be read: then nothing is
   *   put out, and a computer the list has not confirmed for too long is cut off until it does.
   * @param asked - when the reading was asked for: a computer let in or confirmed after that is not judged by it.
   */
  private accountListed(listed: readonly string[] | undefined, asked: number): void {
    if (listed !== undefined) this.invitations.denyAccounts((id, requestedAt) => requestedAt <= asked && !listed.includes(id))
    const now = Date.now()
    for (const device of this.devices()) {
      const account = device.account
      if (account === undefined || account.checkedAt > asked) continue
      if (listed === undefined) {
        // Its token is refused from now (see `unconfirmed`); a connection it already has open is ended too.
        if (this.unconfirmed(device)) this.cutOff(device.id)
      } else if (!listed.includes(account.deviceId)) this.close(device, 'taken-out')
      else writeJson(this.devicesFile, this.devices().map(each => (each.id === device.id ? { ...each, account: { ...account, checkedAt: now } } : each)))
    }
  }

  /**
   * True for a computer let in by the account that the account's list has not confirmed for too long: nobody can
   * say it is still in the account. It is written down still, and served again when the list has it.
   */
  private unconfirmed(device: Device): boolean {
    return device.account !== undefined && Date.now() - device.account.checkedAt > UNCHECKED_MS
  }

  /** End a device's open connections at once, without waiting for it to agree: it may be a computer that will not. */
  private cutOff(deviceId: string): void {
    for (const client of this.sockets.clients) {
      if ((client as WebSocket & { deviceId?: string }).deviceId === deviceId) this.terminate(client, 'revoked')
    }
  }

  /** Put out a computer that was let in by the account, and say why. */
  private close(device: Device, why: LinkClosed): void {
    this.cutOff(device.id)
    this.removeDevice(device.id)
    this.ctx.get('log')?.write('info', 'node.closed', { data: { ...(device.nodeId === undefined ? {} : { peerNodeId: device.nodeId }), why } })
    this.ctx.emit('nodes/closed', device.name, why)
  }

  private publish(told: CoreEvent, snapshot?: CoreEvent): void {
    // What stays with this computer's own window is not sent and not kept for a device catching up.
    let event = forOthers(told)
    if (event === undefined) return
    if (event.type === 'remote') {
      const { lendingGrants: _privateGrants, lendingRequests: _privateRequests, ...remote } = event.remote
      event = { ...event, remote }
    }
    const seq = ++this.seq
    const full = snapshot ?? event
    if (full.type === 'tasks' && event.type === 'tasks/delta') this.boardDeltas.set(full, event)
    if (event.type === 'node/reset' && event.sharingChanged) {
      for (const [position, recent] of this.recent) {
        if (recent.type !== 'node/event' || recent.nodeId !== event.nodeId) continue
        this.recent.delete(position)
        const key = snapshotKey(recent)
        if (key !== undefined) this.snapshots.delete(key)
      }
    }
    // Activity is ephemeral: reconnect snapshots recompute its age at send time.
    if (event.type !== 'activity') {
      const key = snapshotKey(full)
      if (key !== undefined) {
        const older = this.snapshots.get(key)
        if (older !== undefined) this.recent.delete(older)
        this.snapshots.set(key, seq)
      }
      this.recent.set(seq, full)
    }
    const previousReplayFloor = this.replayDropped
    this.trimReplay()
    if (keepAcrossRestart(event) || this.replayDropped !== previousReplayFloor) this.saveReplay()
    // A client can only save a position that we have sent it.
    if (this.listeners.size > 0) this.reserveSequence()
    let encodedFull: string | undefined
    let encodedDelta: string | undefined
    // A device renders another computer's board from the whole board NodeLink rebuilt, never from its changes.
    const encode = (deltas: boolean): string => deltas && snapshot !== undefined && event.type !== 'node/event'
      ? (encodedDelta ??= JSON.stringify({ seq, event }))
      : (encodedFull ??= JSON.stringify({ seq, event: full }))
    for (const listener of this.listeners) listener(encode, full, seq)
  }

  private trimReplay(): void {
    const keep = this.options.recentEvents ?? RECENT_EVENTS
    // A replaced snapshot does not count as an eviction.
    while (this.recent.size > keep) {
      const [seq, event] = this.recent.entries().next().value!
      this.recent.delete(seq)
      const key = snapshotKey(event)
      if (key !== undefined) this.snapshots.delete(key)
      this.dropped = seq
      if (keepAcrossRestart(event)) this.replayDropped = seq
    }
  }

  private saveReplay(): void {
    const recent: ReplayItem[] = [...this.recent].filter(([, event]) => keepAcrossRestart(event)).map(([seq, event]) => ({ seq, event }))
    writeJson(this.replayFile, { boot: this.boot, seq: this.seq, dropped: this.replayDropped, recent } satisfies SavedReplay)
  }

  private reserveSequence(): void {
    if (this.seq < this.reservedThrough) return
    const ceiling = this.seq + SEQUENCE_BLOCK
    writeJson(this.sequenceFile, { boot: this.boot, seq: ceiling })
    this.reservedThrough = ceiling
  }

  private session(deviceId: string): Session {
    let session = this.sessions.get(deviceId)
    if (session === undefined) {
      // Another computer with PerkOS Runtime says which node it is when it links; a phone does not.
      const paired = this.devices().find(device => device.id === deviceId)
      const nodeId = paired?.nodeId
      const host: ApiHost = {
        local: false,
        ...(nodeId === undefined ? {
          scope: paired?.scope ?? 'act',
          ...(paired === undefined ? {} : { device: paired.name, deviceId: paired.id }),
          ...(paired?.mcp === true ? { mcp: true } : {}),
          ...(paired?.supportAccount === undefined ? {} : { supportAccount: paired.supportAccount }),
          ...(paired?.workProjectId === undefined ? {} : { workProjectId: paired.workProjectId }),
          ...(paired?.scope === 'coordinate' && paired.manageAgents === true ? { manageAgents: true } : {}),
          ...(paired?.scope === 'coordinate' && paired.removeProjects === true ? { removeProjects: true } : {}),
          ...(paired?.scope === 'coordinate' && paired.buildTasks === true ? { buildTasks: true } : {}),
          ...(paired?.scope === 'coordinate' && paired.linkRouter === true ? { linkRouter: true } : {}),
          ...(paired?.scope === 'coordinate' && paired.updateComputers === true ? { updateComputers: true } : {}),
        } : { peer: nodeId, ...(paired?.account === undefined ? {} : { sameAccount: true }) }),
        pickFolder: async () => {
          throw new Error('Choose a folder on the computer itself.')
        },
        openExternal: async () => {
          throw new Error('Open links on this device.')
        },
      }
      const makeApi = (apiHost: ApiHost) => createApi(this.ctx, apiHost, nodeId === undefined ? undefined
        : (method, args, change) => this.requestLinkReach(nodeId, deviceId, change, () => {
          const { error } = this.authorizeLink(deviceId, nodeId, method, args)
          if (error !== undefined) throw new Error(error)
        }))
      const own = makeApi(host)
      // For a linked computer: the handlers of each someone it has said is behind a call, made once for each.
      const said = new Map<string, ReturnType<typeof createApi>>()
      session = {
        api: {
          handlers: own.handlers,
          dispose: () => {
            own.dispose()
            for (const each of said.values()) each.dispose()
            said.clear()
          },
        },
        connections: 0,
        said: asking => {
          const key = JSON.stringify([asking.for, asking.scope, asking.agents === true])
          let api = said.get(key)
          if (api === undefined) {
            // Names are the other computer's to choose: only so many are kept, the oldest goes first.
            const oldest = said.size < MAX_SAID ? undefined : said.keys().next().value
            if (oldest !== undefined) {
              said.get(oldest)?.dispose()
              said.delete(oldest)
            }
            api = makeApi({ ...host, asking })
            said.set(key, api)
          }
          return api.handlers
        },
      }
      this.sessions.set(deviceId, session)
    }
    if (session.idle !== undefined) clearTimeout(session.idle)
    delete session.idle
    session.connections += 1
    return session
  }

  private release(deviceId: string, now = false): void {
    const session = this.sessions.get(deviceId)
    if (session === undefined) return
    session.connections = Math.max(session.connections - 1, 0)
    if (session.connections > 0) return
    const end = (): void => {
      session.api.dispose()
      this.sessions.delete(deviceId)
    }
    if (now) end()
    else session.idle = setTimeout(end, SESSION_GRACE_MS).unref()
  }

  private devices(): Device[] {
    const value = readJson(this.devicesFile, [])
    const devices = Array.isArray(value) ? value as Device[] : []
    const old = this.permissionsReady ? devices.filter(device => device.nodeId !== undefined && device.permission === undefined) : []
    if (old.length > 0) {
      for (const device of old) device.permission = this.fullPermission()
      writeJson(this.devicesFile, devices)
      for (const device of old) this.ctx.get('log')?.write('info', 'link.permission_migrated', { data: { peerNodeId: device.nodeId } })
    }
    return devices
  }

  private grantTo(nodeId: string): LinkPermission | undefined {
    return this.devices().find(device => device.nodeId === nodeId)?.permission
  }

  configureLinkedInference(source: LocalInference, confirm: LinkedInferenceProvider['confirm']): () => void {
    const provider = { source, confirm }
    this.linkedInferenceProvider = provider
    this.recheckLinkedInference()
    return () => {
      if (this.linkedInferenceProvider !== provider) return
      this.linkedInferenceProvider = undefined
      this.recheckLinkedInference()
    }
  }

  private releaseLinkedInference(hold: LinkedInferenceHold): boolean {
    if (this.linkedInferenceHold !== hold) return false
    this.linkedInferenceHold = undefined
    hold.turn?.close()
    return hold.provider.source.revokeReservation(hold.id)
  }

  private requireLinkedInferenceHold(hold: LinkedInferenceHold): void {
    if (this.linkedInferenceHold !== hold) throw new LinkedInferenceRefused('The inference reservation is unavailable.')
    try { hold.check() } catch (error) {
      this.releaseLinkedInference(hold)
      throw error
    }
  }

  private recheckLinkedInference(): void {
    const opening = this.linkedInferenceOpening
    if (opening !== undefined) {
      try { opening.check() } catch { opening.abort.abort() }
    }
    const hold = this.linkedInferenceHold
    if (hold !== undefined) {
      try { hold.check() } catch { this.releaseLinkedInference(hold) }
    }
  }

  private linkedInferencePeer(deviceId: string, nodeId: string, key: PublicJwk) {
    const device = this.devices().find(each => each.id === deviceId && each.nodeId === nodeId)
    const permission = device?.permission
    if (device?.key === undefined || thumbprintOf(device.key) !== thumbprintOf(key)
      || this.deviceExpired(device) || this.unconfirmed(device) || this.keyMismatches.has(deviceId)
      || permission === undefined || permissionEnd(permission) !== undefined || !permission.may.includes('see state')) {
      throw new LinkedInferenceRefused('Inference requires a current approved link to this computer.')
    }
    return { peer: { id: nodeId, name: sayable(device.name) || 'Linked computer', fingerprint: nodeFingerprint(device.key) },
      approval: [deviceGrant(device), device.linkKey === undefined ? undefined : thumbprintOf(device.linkKey),
        permission.givenAt, permissionDraft(permission)], until: permission.until }
  }

  private async linkedInferenceChat(method: typeof LINKED_INFERENCE_START | typeof LINKED_INFERENCE_PULL | typeof LINKED_INFERENCE_CANCEL,
    hold: LinkedInferenceHold, id: unknown, body: unknown) {
    if (!isLinkedRequestId(id)) throw new LinkedInferenceRefused('Use the approved inference turn.')
    const current = hold.turn
    if (method === LINKED_INFERENCE_CANCEL) {
      if (current?.id === id) current.close()
      return true
    }
    if (method === LINKED_INFERENCE_PULL) {
      if (current?.id !== id) throw new LinkedInferenceRefused('The inference turn is unavailable.')
      const chunk = await current.pull()
      this.requireLinkedInferenceHold(hold)
      return chunk
    }
    if (current !== undefined) throw new LinkedInferenceRefused('The reservation already has an inference turn running.')
    if (typeof body !== 'string' || Buffer.byteLength(body) > LOCAL_INFERENCE_RESERVATION.maxBodyBytes) {
      throw new LinkedInferenceRefused('The turn exceeds the reservation’s byte limit.')
    }
    const turn = new LinkedInferenceTurn(id, hold.connection, () => {
      if (hold.turn === turn) hold.turn = undefined
    })
    hold.turn = turn
    try {
      const started = await turn.start(signal => hold.provider.source.linkedChat(hold.id, body, signal))
      this.requireLinkedInferenceHold(hold)
      return started
    } catch (error) {
      turn.close()
      throw error
    }
  }

  private async receiveLinkedInference(method: LinkedInferenceMethod,
    args: unknown[], deviceId: string, nodeId: string, key: PublicJwk, connection: AbortSignal) {
    connection.throwIfAborted()
    const current = this.linkedInferencePeer(deviceId, nodeId, key)
    const provider = this.linkedInferenceProvider
    if (provider === undefined) throw new LinkedInferenceRefused('Open Runtime on the inference provider.')
    const chatCall = method === LINKED_INFERENCE_START || method === LINKED_INFERENCE_PULL || method === LINKED_INFERENCE_CANCEL
    const argumentsExpected = method === LINKED_INFERENCE_REQUEST ? 1 : method === LINKED_INFERENCE_START ? 4 : chatCall ? 3 : 2
    const binding = readLinkedInferenceBinding(args[method === LINKED_INFERENCE_REQUEST ? 0 : 1])
    if (binding === undefined || args.length !== argumentsExpected) {
      throw new LinkedInferenceRefused('Use the approved Desk Build seat.')
    }
    if (method !== LINKED_INFERENCE_REQUEST) {
      if (!isLinkedRequestId(args[0])) throw new LinkedInferenceRefused('The inference reservation is unavailable.')
      const hold = this.linkedInferenceHold
      if (hold?.id !== args[0] && (method === LINKED_INFERENCE_RELEASE || method === LINKED_INFERENCE_ACTIVE)) return method === LINKED_INFERENCE_RELEASE
      if (hold?.id !== args[0] || hold.connection !== connection || !isDeepStrictEqual(hold.binding, binding)) {
        if (method === LINKED_INFERENCE_RELEASE) return false
        throw new LinkedInferenceRefused('The inference reservation is unavailable.')
      }
      this.requireLinkedInferenceHold(hold)
      if (method === LINKED_INFERENCE_RELEASE) return this.releaseLinkedInference(hold)
      if (method === LINKED_INFERENCE_ACTIVE) return true
      if (chatCall) return this.linkedInferenceChat(method, hold, args[2], args[3])
      const models = provider.source.linkedModels(hold.id)
      if (models !== undefined) return models
      this.releaseLinkedInference(hold)
      throw new LinkedInferenceRefused('The inference reservation is unavailable.')
    }

    if (this.reachQueue.size > 0 || this.linkedInferenceOpening !== undefined) {
      throw new LinkedInferenceRefused('The provider already has a decision waiting.')
    }
    const check = () => {
      connection.throwIfAborted()
      if (this.linkedInferenceProvider !== provider
        || !isDeepStrictEqual(this.linkedInferencePeer(deviceId, nodeId, key).approval, current.approval)) {
        throw new LinkedInferenceRefused('The provider changed this link while the reservation was open.')
      }
    }
    const abort = new AbortController()
    const opening = { abort, check }
    const signal = AbortSignal.any([connection, abort.signal, AbortSignal.timeout(50_000)])
    this.linkedInferenceOpening = opening
    const checkOpening = () => { signal.throwIfAborted(); check() }
    try {
      return await this.reachQueue.run(async () => {
        checkOpening()
        const { model, sessionSignal } = await provider.source.linkedModel()
        checkOpening()
        const { durationMs, maxBodyBytes, maxOutputTokens, requests } = LOCAL_INFERENCE_RESERVATION
        const expiresAt = Math.min(Date.now() + durationMs, current.until ?? Infinity)
        const offer = { model, expiresAt, requestsLeft: requests, maxBodyBytes, maxOutputTokens }
        const consentSignal = AbortSignal.any([signal, sessionSignal])
        const approved = await provider.confirm(current.peer, binding, offer, consentSignal)
        if (approved === false) throw new LinkedInferenceRefused('The provider did not approve this reservation.')
        const requestLimit = approved === true ? requests : approved
        consentSignal.throwIfAborted()
        checkOpening()
        const { name, fingerprint } = current.peer
        const reservation = await provider.source.reserveForLink({
          model, sessionSignal, expiresAt, signal: connection, check: checkOpening, client: { name, fingerprint, requestLimit },
          ended: id => {
            const hold = this.linkedInferenceHold
            if (hold?.id === id) {
              this.linkedInferenceHold = undefined
              hold.turn?.close()
            }
          },
        })
        try {
          checkOpening()
          if (provider.source.linkedModels(reservation.id) === undefined) {
            throw new LinkedInferenceRefused('The inference reservation is unavailable.')
          }
        } catch (error) {
          provider.source.revokeReservation(reservation.id)
          throw error
        }
        const checkHold = () => {
          check()
          if (Date.now() >= reservation.expiresAt) throw new LinkedInferenceRefused('The inference reservation has expired.')
        }
        this.linkedInferenceHold = { provider, id: reservation.id, binding, connection, check: checkHold }
        return reservation
      }, signal)
    } finally {
      if (this.linkedInferenceOpening === opening) this.linkedInferenceOpening = undefined
    }
  }

  /** Attach the simulated relay and select which outgoing KnowledgeSync links use it. */
  connectKnowledgeRelay(relay: SimulatedKnowledgeRelay, outgoing: readonly string[] = []): () => void {
    this.disconnectKnowledgeRelay?.()
    const self = this.ctx.nodes.self().id
    // Silent: endpoint errors are kept from the relay, which sees only delivery failure.
    const unregister = relay.register(self, (sender, frame) => this.receiveKnowledgeFrame(sender, frame).catch(() => {
      throw new Error('The knowledge relay frame was refused.')
    }))
    const disconnect = [...new Set(outgoing)].map(peer => this.ctx.knowledgeSync.connectRelay(peer, async (method, args) => {
      const target = this.knowledgeRelayTarget(peer)
      const codec = await this.knowledgeRelayEndpoint(target)
      const { id, wire } = await codec.seal(Buffer.from(JSON.stringify({ method, args })))
      const checkTarget = () => {
        const current = this.knowledgeRelayTarget(peer)
        if (thumbprintOf(current.identity) !== thumbprintOf(target.identity) || current.encryption.x !== target.encryption.x) {
          throw new Error('The linked computer changed its keys during knowledge sync.')
        }
      }
      const send = () => {
        checkTarget()
        return relay.exchange(self, peer, wire)
      }
      let reply: SealedNodeFrame
      try { reply = await send() } catch {
        // An acknowledgement can be lost after delivery. Redeliver the same frame ID and bytes.
        reply = await send()
      }
      const opened = await codec.open(reply)
      const outcome = objectOf(JSON.parse(Buffer.from(opened.body).toString('utf8')))
      checkTarget()
      if (outcome.requestId !== id) throw new Error('Invalid knowledge relay acknowledgement.')
      if (typeof outcome.error === 'string') throw new Error(outcome.error)
      if (!Object.hasOwn(outcome, 'result')) throw new Error('Invalid knowledge relay acknowledgement.')
      return outcome.result
    }))
    const close = () => {
      unregister()
      for (const each of disconnect) each()
      if (this.disconnectKnowledgeRelay === close) this.disconnectKnowledgeRelay = undefined
    }
    this.disconnectKnowledgeRelay = close
    return close
  }

  private knowledgeRelayTarget(id: string): KnowledgeRelayPeer {
    const links = readJson(join(this.options.dataDir, 'nodes.json'), [])
    const saved = Array.isArray(links) ? links.find((link): link is Record<string, unknown> =>
      typeof link === 'object' && link !== null && link.id === id) : undefined
    const identity = publicJwk(saved?.key)
    const encryption = encryptionPublicJwk(saved?.encryptionKey)
    if (identity === undefined || encryption === undefined || saved?.encryptionKeySigned !== true || saved.permissionEnded != null) {
      throw new Error('The knowledge relay needs an active link with a signed encryption key.')
    }
    return { id, identity, encryption }
  }

  private knowledgeRelaySender(id: string): { device: Device; peer: KnowledgeRelayPeer } {
    const device = this.devices().find(each => each.nodeId === id)
    const identity = publicJwk(device?.key)
    const encryption = encryptionPublicJwk(device?.encryptionKey)
    if (identity === undefined || encryption === undefined || device?.encryptionKeySigned !== true || device.permission === undefined
      || permissionEnd(device.permission) !== undefined || this.unconfirmed(device) || this.keyMismatches.has(device.id)) {
      throw new Error('The knowledge relay needs an active link with a signed encryption key.')
    }
    return { device, peer: { id, identity, encryption } }
  }

  private async knowledgeRelayEndpoint(peer: KnowledgeRelayPeer) {
    const identity = this.ctx.nodes.key
    const encryption = await nodeEncryptionKey(this.ctx.secrets, false)
    if (identity === undefined || encryption === undefined || encryption.jwk.x !== this.ctx.nodes.encryptionKey?.x) {
      throw new Error('Unlock this computer’s keys before syncing through the relay.')
    }
    return knowledgeRelayCodec({ id: this.ctx.nodes.self().id, identity, encryption: encryption.privateKey }, peer)
  }

  private async receiveKnowledgeFrame(sender: string, frame: SealedNodeFrame): Promise<SealedNodeFrame> {
    const { device, peer } = this.knowledgeRelaySender(sender)
    const codec = await this.knowledgeRelayEndpoint(peer)
    const { id, expiresAt, digest, body } = await codec.open(frame)
    const request = objectOf(JSON.parse(Buffer.from(body).toString('utf8')))
    if (!knowledgeRelayMethod(request.method) || !Array.isArray(request.args)) throw new Error('Invalid knowledge relay call.')
    const { method } = request
    const args = fromJson(request.args)
    const authorize = () => {
      const current = this.knowledgeRelaySender(sender)
      if (current.device.id !== device.id || thumbprintOf(current.peer.identity) !== thumbprintOf(peer.identity)
        || current.peer.encryption.x !== peer.encryption.x) throw new Error('The linked computer changed during knowledge sync.')
      const permission = this.authorizeLink(device.id, sender, method, args)
      if (permission.error !== undefined) throw new Error(permission.error)
      return permission.filter
    }
    authorize()
    const now = Date.now()
    if (expiresAt <= now) throw new Error('The sealed node frame expired.')
    const dir = join(this.options.dataDir, 'knowledge-relay-receipts')
    this.pruneKnowledgeRelayReceipts(dir, now)
    const file = join(dir, `${hashOf(JSON.stringify([sender, thumbprintOf(peer.identity), id]))}.json`)
    const saved = readJson(file, undefined) as KnowledgeRelayReceipt | undefined
    if (saved !== undefined && (saved.digest !== digest || saved.expiresAt !== expiresAt)) throw new Error('The knowledge relay frame ID was reused.')
    const pending = this.knowledgeRelayPending.get(file)
    if (pending !== undefined) return pending
    if (saved?.reply !== undefined) return Buffer.from(saved.reply, 'base64') as unknown as SealedNodeFrame

    const reply = async (outcome: KnowledgeRelayOutcome) => (await codec.seal(Buffer.from(JSON.stringify({ requestId: id, ...outcome })))).wire
    if (saved !== undefined) return reply({ error: 'Knowledge relay delivery was interrupted. Sync again to check both copies.' })
    // Claim before dispatch, then save the sealed reply before returning it. A restart can replay the
    // acknowledgement, or require a fresh sync if it interrupted the handler before the reply was saved.
    writeJson(file, { digest, expiresAt })
    const delivery = Promise.resolve().then(async () => {
      const session = this.session(device.id)
      let outcome: KnowledgeRelayOutcome
      try {
        authorize()
        const handler = session.said(BY_ITSELF)[method]!
        const result = await timed(`remote.call.${method}`, () => handler(...args))
        const filter = authorize()
        outcome = { result: (filter === undefined ? result : filter(result)) ?? null }
      } catch (error) {
        outcome = { error: error instanceof Error ? error.message : 'Knowledge relay call failed.' }
      } finally {
        this.release(device.id, true)
      }
      const sealed = await reply(outcome)
      authorize()
      writeJson(file, { digest, expiresAt, reply: Buffer.from(sealed).toString('base64') })
      return sealed
    })
    this.knowledgeRelayPending.set(file, delivery)
    try { return await delivery } finally { this.knowledgeRelayPending.delete(file) }
  }

  private pruneKnowledgeRelayReceipts(dir: string, now: number): void {
    if (now - this.knowledgeRelayPrunedAt < 5 * 60_000) return
    this.knowledgeRelayPrunedAt = now
    if (!existsSync(dir)) return
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile() || !/^[a-f0-9]{64}\.json$/.test(file.name)) continue
      const path = join(dir, file.name)
      const saved = objectOf(readJson(path, {}))
      if (typeof saved.expiresAt === 'number' && saved.expiresAt <= now && !this.knowledgeRelayPending.has(path)) rmSync(path, { force: true })
    }
  }

  private lendingBorrower(device: Device | undefined): device is Device & { key: PublicJwk; nodeId: string } {
    return device?.nodeId !== undefined && device.key !== undefined && device.mcp !== true
      && !this.deviceExpired(device) && !this.unconfirmed(device) && !this.keyMismatches.has(device.id)
      && (device.permission === undefined || permissionEnd(device.permission) === undefined)
  }

  private pendingLendingRequest(device: Device & { key: PublicJwk }, grants = this.lending.list()) {
    if (device.lendingOffer === undefined) return
    const request = this.lendingDesk.requestFor(device.id)
    if (request === undefined || request.limits.until <= Date.now()) return
    const offer = this.lendingSeats.currentOffer(device.lendingOffer)
    if (offer === undefined) return
    const holder = thumbprintOf(device.key)
    if (grants.some(({ direction, grant }) => direction === 'lent' && grant.holder === holder && grant.issuedAt >= request.at)) return
    const { at: _at, ...details } = request
    return { ...details, deviceId: device.id, borrower: device.name, offer } satisfies LendingRequestView
  }

  async issueLendingGrant(deviceId: string, value: unknown): Promise<void> {
    const draft = lendingDraft(value)
    const caps = lendingSandboxLimits(draft.sandbox)
    const peer = () => {
      const device = this.devices().find(each => each.id === deviceId)
      if (!this.lendingBorrower(device)) {
        throw new Error('Choose an active computer link with a verified key.')
      }
      return device
    }
    const borrower = peer()
    const key = this.ctx.get('nodes')?.key
    if (key === undefined) throw new Error('Unlock this computer’s signing key before lending.')
    if (draft.limits.until <= Date.now()) throw new Error('Choose an expiry in the future.')
    const { seat, limits, terms } = draft
    const profile = this.lendingSeats.resolve(seat.id)
    if (seat.modelRoute !== profile.route.modelRoute) throw new Error('The guest seat’s model route changed. Review it again.')
    const review = this.lendingSeats.offer(profile, { limits, terms })
    const request = this.pendingLendingRequest(borrower)
    const network = request?.network ?? [...this.sockets.clients].map(socket => socket as WatchedSocket)
      .find(socket => socket.deviceId === deviceId && socket.readyState === socket.OPEN)?.lendingPeer?.network
    const offer = borrower.lendingOffer
    if (offer !== undefined && (this.lendingSeats.currentOffer(offer) === undefined || seat.id !== offer.seatId
      || terms.outputOwner !== offer.terms.outputOwner
      || terms.deletionPromise !== offer.terms.deletionPromise || !fitsLimits(limits, request?.limits ?? offer.limits))) {
      throw new Error('Use the offered route and terms and stay within the requested limits.')
    }
    const signal = this.reachLifetime.signal
    const approved = await this.allowQueue.run(() => this.askKeptReach(() => ({
      computer: sayable(borrower.name) || 'Linked computer',
      lendingGrant: true,
      change: {
        summary: `Lend guest seat ${JSON.stringify(profile.name)} until ${new Date(limits.until).toLocaleString()}?`,
        detail: [
          `Borrower fingerprint ${nodeFingerprint(borrower.key)} · ${network ?? 'Network unavailable'}`,
          `Model route ${seat.modelRoute} · ${ROUTE_CLASS_LABELS[profile.route.routeClass]}`,
          ...(profile.route.modelRouteNotice === undefined ? [] : [profile.route.modelRouteNotice]),
          `Lending pack ${review.packLabels?.join(', ') || 'None'}`,
          ...(request === undefined ? [] : [
            `Project ${request.projectName} · ${request.expectedTasks} expected tasks`,
            `Borrower’s purpose ${JSON.stringify(request.purpose)}`,
            ...(request.keepMemory === true ? ['The borrower asked to keep the grant’s memory.'] : []),
          ]),
          `Allowed actions ${draft.may.join(', ')}`,
          `Budget ${limits.taskLimit} accepted results, ${limits.tokenBudget} tokens, ${limits.minuteBudget} minutes`,
          `Concurrency limit in the grant: ${limits.concurrent}. Up to ${limits.maxTaskMinutes} minutes per task.`,
          `Sandbox ${caps.cpus} CPUs, ${caps.memoryMiB} MiB memory, ${caps.diskMiB} MiB disk per task`,
          `Up to ${limits.maxBundleBytes} bundle bytes and ${limits.maxPatchBytes} patch bytes per task`,
          `Egress ${draft.network.egress.join(', ') || 'None'}`,
          `The ${terms.outputOwner} owns the output.`,
          `Deletion promise ${terms.deletionPromise}`,
        ].join('\n'),
      },
    }), signal), signal)
    if (signal.aborted || approved !== true) throw new Error('Confirm the lending grant in this computer’s window.')
    const current = peer()
    if (thumbprintOf(current.key) !== thumbprintOf(borrower.key) || this.ctx.get('nodes')?.key?.thumbprint !== key.thumbprint) {
      throw new Error('A signing key changed while the grant was being confirmed.')
    }
    if (!isDeepStrictEqual(this.pendingLendingRequest(current), request)) throw new Error('The lending request changed. Review it again.')
    const latest = this.lendingSeats.resolve(seat.id)
    if (!isDeepStrictEqual(latest, profile) || !isDeepStrictEqual(this.lendingSeats.offer(latest, { limits, terms }), review)) {
      throw new Error('The guest seat changed. Review it again.')
    }
    this.lending.issue(key, current.key, current.name, draft, {
      prepare: id => this.lendingSeats.prepare(id, profile, request?.keepMemory === true),
      discard: id => this.lendingSeats.discard(id),
    })
  }

  private sendLendingGrants(socket: WatchedSocket, grantId?: string): void {
    const key = this.ctx.get('nodes')?.key
    if (key === undefined || socket.lendingPeer === undefined || socket.readyState !== socket.OPEN) return
    const device = this.devices().find(each => each.id === socket.deviceId)
    if (device?.nodeId === undefined || device.key === undefined || thumbprintOf(device.key) !== socket.lendingPeer.holder
      || this.unconfirmed(device) || this.keyMismatches.has(device.id)
      || (device.permission !== undefined && permissionEnd(device.permission) !== undefined)) return
    for (const update of this.lending.updates(key, socket.lendingPeer.holder, grantId)) {
      socket.send(JSON.stringify({ lendingGrant: update }))
    }
  }

  /** Liveness of computers that joined this one, keyed by computer identity. */
  incomingComputers(): IncomingComputer[] {
    return this.devices().flatMap(device => device.nodeId === undefined ? [] : [{
      id: device.nodeId,
      name: device.name,
      online: (this.online.get(device.id) ?? 0) > 0,
      lastSeenAt: this.computerLastHeard.get(device.id) ?? device.lastSeenAt,
    }])
  }

  private ownedDevice(device: Device): boolean {
    return device.nodeId !== undefined && !this.unconfirmed(device) && ownComputerLink(device.permission)
  }

  private ownedComputers(): OwnedPeer[] {
    const addresses = new Map([...this.ownedSockets.values()].map(({ deviceId, address }) => [deviceId, address]))
    return this.devices().flatMap(device => device.nodeId === undefined || !this.ownedDevice(device)
      || (device.introduced === true && device.lastSeenAt === undefined) ? [] : [{
      id: device.nodeId, name: device.name, key: device.key, byAccount: device.account !== undefined, address: addresses.get(device.id),
    }])
  }

  private ownedIncomingCall(id: string, rollback?: true): OwnedCall | undefined {
    const device = this.devices().find(each => each.nodeId === id && each.key !== undefined && this.ownedDevice(each))
    if (device === undefined) return undefined
    const socket = [...this.ownedSockets].find(([client, peer]) => peer.deviceId === device.id && client.readyState === client.OPEN
      && (rollback !== true || peer.rollback))?.[0]
    if (socket === undefined) return undefined
    return (method, args) => new Promise((resolve, reject) => {
      const replies = this.ownedReplies.get(socket) ?? new Map()
      this.ownedReplies.set(socket, replies)
      const id = randomUUID()
      const finish = (result: unknown, error?: string): void => {
        clearTimeout(timeout)
        replies.delete(id)
        const permissionChanged = rollback === true && !this.devices().some(each => each.id === device.id && this.ownedDevice(each))
        if (error !== undefined || permissionChanged) reject(new Error(error ?? 'This computer no longer shares the rollback log.'))
        else resolve(result)
      }
      const timeout = setTimeout(() => finish(undefined, 'The computer did not answer the link request.'), 30_000).unref()
      replies.set(id, finish)
      socket.send(JSON.stringify({ event: { type: OWNED_REQUEST, id, method, args } }), error => {
        if (error != null) finish(undefined, error.message)
      })
    })
  }

  private fullPermission(): LinkPermission {
    return { agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0, givenAt: Date.now(), givenBy: this.permissionGiver() }
  }

  private permissionGiver(): string {
    return this.ctx.get('profile')?.get().name ?? 'This computer’s person'
  }

  private watchPermissionLimits(): void {
    this.permissionsReady = true
    const devices = this.devices()
    const now = Date.now()
    clearTimeout(this.permissionTimer)
    let next = Infinity
    let expired = false
    for (const { permission } of devices) {
      if (permission?.until === undefined || permission.endedAt !== undefined) continue
      if (permission.until > now) next = Math.min(next, permission.until)
      else {
        permission.endedAt = permission.until
        expired = true
      }
    }
    if (expired) writeJson(this.devicesFile, devices)
    for (const { key, nodeId, permission } of devices) {
      if (key === undefined || nodeId === undefined || permission === undefined) continue
      const at = permissionEnd(permission, now)
      if (at !== undefined) this.lending.endLink(key, 'lent', at)
    }
    if (next !== Infinity) this.permissionTimer = setTimeout(() => this.permissionsChanged(), Math.min(next - now, 2 ** 31 - 1)).unref()
    const projects = this.ctx.get('projects')
    if (devices.some(({ permission }) => permission?.taskLimit !== undefined && permissionEnd(permission) === undefined)) {
      for (const { id } of projects?.list() ?? []) {
        if (!this.doneByProject.has(id)) this.doneByProject.set(id, new Set(projects?.board(id).filter(task => task.status === 'Done').map(task => task.id)))
      }
    } else this.doneByProject.clear()
  }

  private countDone(projectId: string, changes: readonly BoardChange[]): void {
    if (!this.permissionsReady) return
    const devices = this.devices()
    const now = Date.now()
    const limited = devices.filter(({ permission }) => permission?.taskLimit !== undefined && permissionEnd(permission, now) === undefined)
    if (limited.length === 0) return
    const previous = this.doneByProject.get(projectId) ?? new Set<string>()
    const completed: Task[] = []
    if (changes.some(({ id }) => id === undefined)) {
      const done = this.ctx.projects.tasks(projectId, { status: 'Done' })
      this.doneByProject.set(projectId, new Set(done.map(task => task.id)))
      completed.push(...done.filter(task => !previous.has(task.id)))
    } else {
      for (const { id } of changes) {
        if (id === undefined) continue
        const task = this.ctx.projects.task(id, projectId)
        if (task?.status !== 'Done') previous.delete(id)
        else if (!previous.has(id)) {
          previous.add(id)
          completed.push(task)
        }
      }
      this.doneByProject.set(projectId, previous)
    }
    let changed = false
    for (const device of limited) {
      const permission = device.permission!
      const count = completed.filter(task => taskInPermission(permission, task)).length
      if (count === 0) continue
      permission.completed = Math.min(permission.taskLimit!, permission.completed + count)
      if (permission.completed === permission.taskLimit) permission.endedAt = now
      changed = true
    }
    if (changed) {
      writeJson(this.devicesFile, devices)
      this.permissionsChanged()
    }
  }

  private sendPermissionEnd(client: WebSocket, permission: LinkPermission): number {
    if (client.readyState !== client.OPEN) return 0
    const text = JSON.stringify({ permissionEnded: permissionEnd(permission) ?? null })
    client.send(text)
    return Buffer.byteLength(text)
  }

  private permissionsChanged(): RemoteStatus {
    this.watchPermissionLimits()
    this.recheckLinkedInference()
    const status = this.status()
    for (const client of this.sockets.clients) {
      const permission = status.devices.find(device => device.id === (client as WebSocket & { deviceId?: string }).deviceId)?.permission
      if (permission !== undefined) {
        this.sendPermissionEnd(client, permission)
        this.shares.get(client)?.(permission)
      }
    }
    this.ctx.emit('remote/changed', status)
    return status
  }

  setLinkPermission(deviceId: string, value: unknown): RemoteStatus {
    const draft = permissionDraft(value)
    const devices = this.devices()
    const device = devices.find(each => each.id === deviceId && each.nodeId !== undefined)
    if (device === undefined) throw new Error('That computer is no longer linked.')
    const endedAt = device.permission === undefined ? undefined : permissionEnd(device.permission)
    if (device.key !== undefined && endedAt !== undefined) this.lending.endLink(device.key, 'lent', endedAt)
    // A changed permission asks the person again before this computer decides for them.
    if (device.permission === undefined || permissionEnd(device.permission) !== undefined
      || !isDeepStrictEqual(permissionDraft(device.permission), draft)) delete device.decideAgentReach
    device.permission = { ...draft, givenAt: Date.now(), givenBy: this.permissionGiver(), completed: 0 }
    writeJson(this.devicesFile, devices)
    return this.permissionsChanged()
  }

  /** The incoming links whose delegation can be changed from the desktop menu. */
  agentReachLinks(): Array<{ id: string; name: string; delegated: boolean }> {
    return this.devices().filter(device => this.canDelegateReach(device))
      .map(device => ({ id: device.id, name: sayable(device.name) || 'Linked computer', delegated: device.decideAgentReach === true }))
  }

  private canDelegateReach(device: Device): boolean {
    return device.nodeId !== undefined && !this.unconfirmed(device)
      && device.permission !== undefined && permissionEnd(device.permission) === undefined
  }

  private canDecideSharedReach(nodeId: string): boolean {
    const device = this.devices().find(each => each.nodeId === nodeId)
    return device?.decideAgentReach === true && this.canDelegateReach(device) && ownComputerLink(device.permission)
      && this.ctx.get('nodes')?.sharingFrom?.(nodeId)?.syncWrites !== false
  }

  setLinkReach(deviceId: string, delegated: boolean): void {
    const devices = this.devices()
    const device = devices.find(each => each.id === deviceId)
    if (device === undefined || !this.canDelegateReach(device)) throw new Error('That computer does not have an active link.')
    if (delegated) device.decideAgentReach = true
    else delete device.decideAgentReach
    writeJson(this.devicesFile, devices)
    this.changed()
  }

  private requestLinkReach(nodeId: string, deviceId: string, change: LinkReachChange, check: () => void): Promise<void> | void {
    const call = this.linkCallContext.getStore()
    if (call === undefined || call.signal.aborted) throw new Error(REACH_NEEDS_WINDOW)
    const currentDevice = () => {
      const device = this.devices().find(each => each.id === deviceId && each.nodeId === nodeId)
      if (device === undefined || this.unconfirmed(device)) throw new Error('That computer is no longer linked.')
      check()
      return device
    }
    const device = currentDevice()
    if (device.decideAgentReach === true) return
    const confirm = this.confirmReachAtWindow
    if (confirm === undefined) throw new Error(REACH_NEEDS_WINDOW)
    // Only requests still waiting count: one whose signal aborted has already left the queue.
    if (this.reachQueue.size >= 8) throw new Error('There are too many requests waiting for confirmation on the affected computer.')
    const computer = sayable(device.name) || 'A linked computer'
    // Older callers have a fixed reply deadline and cannot wait through multiple reading budgets.
    const signal = call.progress === undefined
      ? AbortSignal.any([call.signal, AbortSignal.timeout(LINK_REACH_PART_MS)]) : call.signal
    call.progress?.()
    const progress = call.progress === undefined ? undefined : setInterval(call.progress, REACH_PROGRESS_MS).unref()
    return this.reachQueue.run(async () => {
      if (signal.aborted) throw new Error(REACH_NEEDS_WINDOW)
      currentDevice()
      let dismiss!: (approved: undefined) => void
      const cancelled = new Promise<undefined>(resolve => { dismiss = resolve })
      using abort = addAbortListener(signal, () => dismiss(undefined))
      const allowed = this.allowAtWindow
      if (allowed !== undefined) {
        allowed.pause.abort()
        await Promise.race([allowed.closed, cancelled])
        if (signal.aborted) throw new Error(REACH_NEEDS_WINDOW)
        currentDevice()
      }
      const approved = await Promise.race([confirm({ computer, change }, signal), cancelled])
      if (signal.aborted || approved !== true) throw new Error('The affected computer did not approve the change.')
      currentDevice()
    }, signal).catch(error => {
      throw signal.aborted && error === signal.reason ? new Error(REACH_NEEDS_WINDOW) : error
    }).finally(() => clearInterval(progress))
  }

  /** Show durable requests one at a time, yielding the window to calls that have a peer waiting on the answer. */
  askSharedReach(): void {
    const oplog = this.ctx.get('oplog')
    if (oplog === undefined || this.confirmReachAtWindow === undefined) return
    if (this.askingSharedReach) {
      this.moreSharedReach = true
      return
    }
    const signal = this.reachLifetime.signal
    this.askingSharedReach = true
    void this.allowQueue.run(async () => {
      while (!signal.aborted) {
        const op = oplog.heldReach(this.reachLater)
        if (op === undefined) return
        const projectId = scopeProject(op.scope)
        const project = projectId === undefined ? undefined : this.ctx.get('projects')?.project(projectId)
        const nameOf = (nodeId: string) => sayable(this.devices().find(device => device.nodeId === nodeId)?.name
          ?? this.ctx.get('nodes')?.list().find(node => node.id === nodeId)?.name ?? '')
        const relay = op.node !== op.peer ? nameOf(op.peer) || 'a linked computer' : undefined
        const computer = nameOf(op.node) || (relay === undefined ? 'A linked computer' : 'An unlisted computer')
        const shared = () => allowsOplogPull(this.ctx, op.peer, op.scope)
          && !this.devices().some(device => device.nodeId === op.peer && this.unconfirmed(device))
        if (!shared()) {
          oplog.answerReach(op.id, false)
          continue
        }
        const summary = [op.change.summary,
          project === undefined ? '' : `Project ${JSON.stringify(project.name)}.`,
          relay === undefined ? '' : `Received through ${JSON.stringify(relay)}.`,
        ].filter(Boolean).join('\n')
        const change = { ...op.change, summary }
        const approved = await this.askKeptReach(() => ({ computer, change, kept: true }), signal)
        if (signal.aborted) return
        if (approved === undefined) this.reachLater.add(op.id)
        else oplog.answerReach(op.id, approved && shared())
      }
    }, signal).catch(error => {
      if (!signal.aborted) this.ctx.get('log')?.error('remote.call', 'remote.ts shared reach', error)
    }).finally(() => {
      this.askingSharedReach = false
      if (this.moreSharedReach) {
        this.moreSharedReach = false
        this.askSharedReach()
      }
    })
  }

  private async askKeptReach(request: () => WindowReachRequest | undefined, signal: AbortSignal): Promise<boolean | undefined> {
    let dismiss!: (approved: undefined) => void
    const cancelled = new Promise<undefined>(resolve => { dismiss = resolve })
    using abort = addAbortListener(signal, () => dismiss(undefined))
    while (!signal.aborted) {
      if (this.reachQueue.size > 0) {
        await Promise.race([this.reachQueue.whenIdle(), cancelled])
        continue
      }
      const ask = request()
      const confirm = this.confirmReachAtWindow
      if (ask === undefined || confirm === undefined) return
      const pause = new AbortController()
      let close!: () => void
      const closed = new Promise<void>(done => { close = done })
      this.allowAtWindow = { pause, closed }
      try {
        const approved = await Promise.race([confirm(ask, AbortSignal.any([signal, pause.signal])), cancelled])
        if (!pause.signal.aborted) return approved
      } finally {
        this.allowAtWindow = undefined
        close()
      }
    }
  }

  /**
   * Restore local command decisions from confirmed operations and ask about commands already in the log
   * from versions that synced them before holding reach changes.
   * @param projectId - one project, or every project when left out.
   * @param writers - the changes that came in and what each computer added in its own change. A link whose switch
   * is on decides for the person only about the commands it added itself; everything else is asked about.
   */
  askSharedAllowed(projectId?: string, writers: readonly AllowWriter[] = []): void {
    const projects = this.ctx.get('projects')
    if (projects === undefined) return
    const linkOf = (node: string) => this.devices().find(each => each.nodeId === node)
    const decides = (node: string) => this.canDecideSharedReach(node)
    const delegated = new Set(writers.flatMap(writer => (decides(writer.node) ? writer.added : [])))
    for (const id of projectId === undefined ? projects.list().map(project => project.id) : [projectId]) {
      this.ctx.get('oplog')?.approveReachCommands(projectScope(id), commands => projects.decideAllowed(id, commands, true))
      const own = projects.pendingAllowed(id).filter(command => delegated.has(command))
      if (own.length > 0 && !this.allowAsks.has(id)) {
        // The decision announces the project; the question about the rest, with its writer, is asked here.
        this.allowAsks.add(id)
        try { projects.decideAllowed(id, own, true) } finally { this.allowAsks.delete(id) }
      } else if (own.length > 0) projects.decideAllowed(id, own, true)
      const pending = projects.pendingAllowed(id)
      if (this.allowAsks.has(id) || pending.length === 0) continue
      // Left for later: asked again only when a command the person has not put off comes in.
      const later = this.allowLater.get(id)
      if (later !== undefined && pending.every(command => later.has(command))) continue
      const confirm = this.confirmReachAtWindow
      // Without a window the commands stay out of effect; the next window asks.
      if (confirm === undefined) continue
      const askers = [...new Set(writers.filter(writer => !decides(writer.node)).map(writer =>
        sayable(linkOf(writer.node)?.name ?? this.ctx.get('nodes')?.list().find(node => node.id === writer.node)?.name ?? '')))]
      const computer = (askers.length === 1 ? askers[0] : '') || 'A linked computer'
      const signal = this.reachLifetime.signal
      this.allowAsks.add(id)
      let decided = false
      void this.allowQueue.run(async () => {
        let shown: string[] = []
        const approved = await this.askKeptReach(() => {
          shown = projects.pendingAllowed(id)
          if (shown.length === 0) return
          return { computer, kept: true, change: {
            summary: `Let agents working on ${JSON.stringify(projects.project(id)?.name ?? id)} run ${shown.length === 1 ? 'this command' : `these ${shown.length} commands`} allowed on another computer?`,
            detail: shown.join('\n'),
          } }
        }, signal)
        if (signal.aborted || shown.length === 0) return
        if (approved === undefined) {
          // It waits in Project settings until a new command arrives or the person decides there.
          this.allowLater.set(id, new Set([...(this.allowLater.get(id) ?? []), ...shown]))
          return
        }
        // Only what is still undecided: a link with its switch on may have approved some meanwhile.
        const open = projects.pendingAllowed(id)
        projects.decideAllowed(id, shown.filter(command => open.includes(command)), approved)
        decided = true
      }, signal).catch(error => {
        if (!signal.aborted) this.ctx.get('log')?.error('remote.call', 'remote.ts allowed commands', error)
      }).finally(() => {
        this.allowAsks.delete(id)
        // Commands that arrived while the person was deciding are asked about next.
        if (decided) this.askSharedAllowed(id)
      })
    }
  }

  endLinkPermission(deviceId: string): RemoteStatus {
    const devices = this.devices()
    const permission = devices.find(each => each.id === deviceId)?.permission
    if (permission === undefined) throw new Error('That computer is no longer linked.')
    permission.endedAt = permissionEnd(permission) ?? Date.now()
    writeJson(this.devicesFile, devices)
    this.permissionsChanged()
    return this.restart(deviceId)
  }

  private enabledSetting(): boolean {
    const value = readJson(this.settingsFile, {})
    return typeof value === 'object' && value !== null && (value as Record<string, unknown>)['enabled'] === true
  }

  private reach(): RemoteReach {
    if (this.options.forceOn === true) return 'network'
    const value = readJson(this.settingsFile, {}) as { reach?: unknown }
    return value?.reach === 'local' ? 'local' : 'network'
  }

  private allows(request: IncomingMessage): boolean {
    const address = request.socket.remoteAddress
    return request.socket instanceof TLSSocket && this.reach() === 'network' ? nearby(address) : loopback(address)
  }

  /** Restart the listener so every connection follows the new reachability. */
  async setReach(reach: RemoteReach): Promise<RemoteStatus> {
    if (reach !== 'local' && reach !== 'network') throw new Error('Choose this computer or your network.')
    if (this.options.forceOn === true) throw new Error('Reachability is managed by perkos serve.')
    const enabled = this.enabledSetting()
    writeJson(this.settingsFile, { enabled, reach })
    await this.stop()
    if (enabled) await this.listen()
    this.changed()
    return this.status()
  }

  /** @returns what the Settings screen shows. */
  status(): RemoteStatus {
    const enabled = this.server !== undefined
    const reach = this.reach()
    const addresses = enabled ? this.urls(reach, true) : { urls: [], ...(reach === 'network' ? { networks: [] } : {}) }
    const fingerprint = this.ctx.get('nodes')?.self().fingerprint
    const lendingGrants = this.lending.list()
    const devices = this.devices()
    const lendingRequests = devices.flatMap(device => {
      const request = this.lendingBorrower(device) ? this.pendingLendingRequest(device, lendingGrants) : undefined
      return request === undefined ? [] : [request]
    })
    return {
      enabled,
      ...(lendingGrants.length === 0 ? {} : { lendingGrants }),
      ...(lendingRequests.length === 0 ? {} : { lendingRequests }),
      ...(process.platform === 'linux' ? {} : { lendingExecutionUnavailable: SANDBOX_UNSUPPORTED }),
      ...(fingerprint === undefined ? {} : { fingerprint }),
      reach,
      port: this.port,
      ...addresses,
      ...(this.pairing !== undefined && this.pairing.expiresAt > Date.now() ? { pairing: { code: this.pairing.code, expiresAt: this.pairing.expiresAt } } : {}),
      devices: devices.map((device): DeviceView & { invitedAgent?: true } => ({
        id: device.id,
        name: device.name,
        ...(device.key === undefined ? {} : { fingerprint: nodeFingerprint(device.key) }),
        ...(this.keyMismatches.has(device.id) ? { problem: KEY_CHANGED } : {}),
        pairedAt: device.pairedAt,
        ...(device.mcp === true ? { mcp: true } : {}),
        ...(device.invitedAgent === true ? { invitedAgent: true } : {}),
        ...(device.lastSeenAt === undefined ? {} : { lastSeenAt: device.lastSeenAt }),
        online: (this.online.get(device.id) ?? 0) > 0,
        ...(device.nodeId === undefined ? { scope: device.scope ?? 'act' } : {
          computer: true, permission: device.permission,
          invitationId: device.invitationId, linkedByAccount: device.account !== undefined,
          encrypted: device.encrypted ?? (device.tlsRequired === true || device.lastSeenAt === undefined ? undefined : false),
          renewal: device.pendingRenewal !== undefined ? 'pending' : device.linkKey !== undefined ? 'renewed' : undefined,
        }),
        ...(device.nodeId === undefined && device.scope === 'coordinate' && device.manageAgents === true ? { manageAgents: true } : {}),
        ...(device.nodeId === undefined && device.scope === 'coordinate' && device.removeProjects === true ? { removeProjects: true } : {}),
        ...(device.nodeId === undefined && device.scope === 'coordinate' && device.buildTasks === true ? { buildTasks: true } : {}),
        ...(device.nodeId === undefined && device.scope === 'coordinate' && device.linkRouter === true ? { linkRouter: true } : {}),
        ...(device.nodeId === undefined && device.scope === 'coordinate' && device.updateComputers === true ? { updateComputers: true } : {}),
      })),
      ...(this.problem === undefined ? {} : { problem: this.problem }),
    }
  }

  supportUrl(): string | undefined {
    if (this.webDeviceUrl !== undefined) return this.webDeviceUrl
    if (this.server !== undefined) return `http://127.0.0.1:${this.port}`
  }

  private changed(): void {
    this.recheckLinkedInference()
    this.ctx.emit('remote/changed', this.status())
  }

  private urls(reach: RemoteReach, forDevices = false): Pick<RemoteStatus, 'urls' | 'networks'> {
    if (reach === 'local') return { urls: [`http://127.0.0.1:${this.port}`, `http://[::1]:${this.port}`] }
    if (forDevices && this.webDeviceUrl !== undefined) {
      return { urls: [this.webDeviceUrl], networks: [{ url: this.webDeviceUrl, label: 'Device HTTPS' }] }
    }
    const networks: { url: string; label: string; address: string }[] = []
    if (this.tlsPort === undefined) return { urls: [], networks: [] }
    for (const [name, entries] of Object.entries(networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.internal || entry.family !== 'IPv4' || !nearby(entry.address)) continue
        networks.push({
          url: `https://${entry.address}:${this.tlsPort}`,
          label: networkLabel(name, entry.address, this.hardwarePorts),
          address: entry.address,
        })
      }
    }
    const urls = networks.map(({ url }) => url)
    networks.sort((a, b) => networkRank(a.label) - networkRank(b.label) || a.address.localeCompare(b.address))
    return { urls, networks: networks.map(({ url, label }) => ({ url, label })) }
  }

  /** Start serving when the saved setting (or `forceOn`) says so. */
  async start(): Promise<void> {
    this.scopeAgentBuilders()
    this.watchPermissionLimits()
    this.watchChats()
    if (this.options.forceOn === true || this.enabledSetting()) await this.listen()
  }

  /** Let other devices in, and remember it. */
  async enable(): Promise<RemoteStatus> {
    this.watchPermissionLimits()
    this.watchChats()
    writeJson(this.settingsFile, { enabled: true, reach: this.reach() })
    await this.listen()
    return this.status()
  }

  private watchChats(): void {
    // A connected device that may act, or a linked computer, can answer an approval.
    this.stopWatchingChats ??= this.ctx.get('chats')?.watching(() => this.someoneMayAct())
  }

  /** Stop serving and close every device's connection; paired devices stay paired. */
  async disable(): Promise<RemoteStatus> {
    writeJson(this.settingsFile, { enabled: false, reach: this.reach() })
    await this.stop()
    this.changed()
    return this.status()
  }

  /** Open a new one-time pairing code. */
  pair(): RemoteStatus {
    this.pairing = this.newPairing()
    this.changed()
    return this.status()
  }

  private newPairing(): Pairing {
    return { code: this.invitations.deviceCode(this.pairing?.code), expiresAt: Date.now() + PAIR_TTL_MS, tries: 0 }
  }

  invite(address: string, draft?: unknown): LinkInvitation {
    const key = this.ctx.get('nodes')?.key
    if (this.server === undefined) throw new Error('This computer could not open network access for the invitation.')
    if (key === undefined) throw new Error('Unlock this computer’s key before inviting another computer.')
    const target = new URL(address)
    if (!['http:', 'https:'].includes(target.protocol) || target.origin !== address) throw new Error('Use the computer’s HTTP or HTTPS address.')
    const permission = { ...this.fullPermission(), ...(draft === undefined ? {} : permissionDraft(draft)) }
    return this.invitations.invite(key, address, permission, this.pairing?.code)
  }

  inviteForLending(address: string, value?: unknown): void {
    if (this.tlsPort === undefined) throw new Error('Turn on encrypted network access before inviting a borrower.')
    if (this.currentInvitation() !== undefined || this.invitations.list().some(request =>
      request.invitationId !== undefined && request.invitationId === this.lendingInvitation?.id)) {
      throw new Error('Finish or cancel the open computer invitation first.')
    }
    const fields = value === undefined ? undefined : objectOf(value)
    const offer = fields === undefined ? undefined
      : this.lendingSeats.offer(this.lendingSeats.resolve(fields.seatId), { limits: fields.limits, terms: fields.terms })
    const { id } = this.invite(address, { agents: [], projects: [], may: [] })
    this.lendingInvitation = offer === undefined ? undefined : { id, offer, secret: randomBytes(24).toString('base64url') }
    this.changed()
  }

  currentInvitation(): LinkInvitation | undefined {
    const current = this.invitations.current()
    const lending = this.lendingInvitation
    if (current === undefined || lending === undefined || current.id !== lending.id) return current
    return { ...current, text: current.text + '&lend=' + lending.secret }
  }

  cancelInvitation(id: string): boolean {
    return this.invitations.cancel(id)
  }

  linkRequests(): LinkRequest[] {
    return this.invitations.list().map(({ key: _key, ...request }) => ({ ...request, network: linkNetwork(request.address) }))
  }

  approveLink(id: string, check: string, reportWrongCheck = false): boolean {
    const recipients = this.devices().filter(device => device.nodeId !== undefined).map(device => device.id)
    let joined: string | undefined
    const decision = this.invitations.decide(id, check, (request, accountId, tls) => {
      // An introduction lets nothing in now: it is kept, and the computer that asked links the pair by itself.
      if (request.introducedBy !== undefined) {
        this.keepIntroduction(request, true)
        this.ctx.get('nodes')?.introductionAnswered(request.introducedBy.id, request.nodeId)
        return { deviceId: request.nodeId }
      }
      if (accountId !== undefined && this.ctx.get('account')?.get() === undefined) return undefined
      const admitted = this.letIn(request.name, { id: request.nodeId, key: request.key, permission: request.permission, accountId, invitationId: request.invitationId, tls })
      if ('error' in admitted) return undefined
      joined = request.name
      return admitted
    })
    if (decision === 'wrong-check' && reportWrongCheck) throw new Error('The check number did not match. The request was denied.')
    if (decision === 'approved' && joined !== undefined) {
      this.changed()
      this.publish({ type: 'link/joined', id, name: joined, recipients })
      this.ctx.get('nodes')?.announceJoin(id, joined)
    }
    return decision === 'approved'
  }

  denyLink(id: string): boolean {
    const request = this.invitations.list().find(each => each.id === id)
    const denied = this.invitations.decide(id) === 'denied'
    if (denied && request?.introducedBy !== undefined) {
      this.keepIntroduction(request, false)
      this.ctx.get('nodes')?.introductionAnswered(request.introducedBy.id, request.nodeId)
    }
    return denied
  }

  /**
   * On the first start with introductions, the person's own computers already linked here count as approved: they
   * were approved when they were linked. Only a link whose key this computer saved counts.
   */
  private seedIntroductions(dataDir: string): void {
    const approved: ReturnType<RemoteAccess['introductions']> = {}
    const at = Date.now()
    const keep = (nodeId: unknown, key: unknown): void => {
      const jwk = publicJwk(key)
      if (typeof nodeId === 'string' && jwk !== undefined) approved[thumbprintOf(jwk)] = { nodeId, approved: true, at, askedBy: '' }
    }
    // Only a link with every action of "One of my computers", still in effect and confirmed: a guest, an ended
    // permission, an account link not confirmed lately, or a grant that never connected is asked about.
    for (const device of this.devices()) {
      if (this.ownedDevice(device) && (device.permission === undefined || permissionEnd(device.permission) === undefined)
        && !(device.introduced === true && device.lastSeenAt === undefined)) keep(device.nodeId, device.key)
    }
    const outgoing = readJson(join(dataDir, 'nodes.json'), []) as Array<{ id?: unknown; key?: unknown; permission?: LinkPermission; permissionEnded?: unknown }>
    for (const node of Array.isArray(outgoing) ? outgoing : []) {
      if (node.permissionEnded == null && ownComputerLink(node.permission)) keep(node.id, node.key)
    }
    writeJson(this.introductionsFile, approved)
  }

  /** A link to that computer ended here: linking it again for another computer asks the person again. */
  private forgetIntroduction(key: PublicJwk | undefined): void {
    if (key === undefined) return
    const kept = this.introductions()
    const thumbprint = thumbprintOf(key)
    if (!(thumbprint in kept)) return
    delete kept[thumbprint]
    writeJson(this.introductionsFile, kept)
  }

  /** The person's answers here about computers another of their computers introduced, by key thumbprint. */
  private introductions(): Record<string, { nodeId: string; approved: boolean; at: number; askedBy: string }> {
    const saved = readJson(this.introductionsFile, {})
    return typeof saved === 'object' && saved !== null && !Array.isArray(saved) ? saved as ReturnType<RemoteAccess['introductions']> : {}
  }

  private keepIntroduction(request: { nodeId: string; key: PublicJwk; introducedBy?: { id: string } }, approved: boolean): void {
    writeJson(this.introductionsFile, { ...this.introductions(),
      [thumbprintOf(request.key)]: { nodeId: request.nodeId, approved, at: Date.now(), askedBy: request.introducedBy?.id ?? '' } })
  }

  /**
   * Let a linked computer introduce a third one only once the person here agreed. The first time, the request waits
   * with the invitations, at this window only, and the computer that asked tries again later; after the person's
   * answer the pair links by itself, or never this way.
   * @param from - the linked computer that asks.
   * @param newcomer - the computer it wants linked with this one.
   * @param permission - what the link would allow.
   * @param address - the address this computer would dial, when it is the one that dials.
   * @throws while the request waits, or once the person declined.
   */
  introduction(from: { id: string; name: string }, newcomer: { id: string; name: string; key: PublicJwk }, permission: LinkPermission, address = ''): void {
    const decided = this.introductions()[thumbprintOf(newcomer.key)]
    if (decided?.nodeId === newcomer.id && decided.approved) return
    const here = sayable(this.ctx.get('nodes')?.self().name ?? '') || 'the other computer'
    const name = sayable(cleanComputerName(newcomer.name)) || 'that computer'
    if (decided?.nodeId === newcomer.id) throw new IntroductionDeclined(`${INTRODUCTION_DECLINED} ${name} on ${here}. Link it with an invitation instead.`)
    // A full queue is a wait too: the computer that asked tries again later.
    if (this.invitations.introduce(from, { nodeId: newcomer.id, name: newcomer.name, key: newcomer.key }, permission, address) === undefined) {
      throw new IntroductionWaits(`${INTRODUCTION_WAITS} ${name} on ${here}. That computer has too many link requests.`)
    }
    throw new IntroductionWaits(`${INTRODUCTION_WAITS} ${name} on ${here}, in Settings, Devices.`)
  }

  pairAgent(permission: unknown, projectId?: unknown): AgentPairing {
    if (this.server === undefined) throw new Error('Turn on access in Settings, Devices first.')
    if (typeof permission !== 'string' || !Object.hasOwn(agentPermissions, permission)) throw new Error('Choose what the agent may do.')
    const project = permission === 'work' && typeof projectId === 'string' ? this.ctx.get('projects')?.project(projectId) : undefined
    if (permission === 'work' && project === undefined) throw new Error('Choose the project the agent may work on.')
    const now = Date.now()
    for (const [key, invitation] of this.agentInvitations) {
      if (invitation.expiresAt <= now) this.agentInvitations.delete(key)
    }
    const code = 'agent-' + randomBytes(32).toString('base64url')
    const expiresAt = now + 15 * 60_000
    this.agentInvitations.set(hash(code), { expiresAt, permission: permission as AgentPermission, projectId: project?.id })
    return { id: randomUUID(), code, expiresAt }
  }

  connectedAgents(): ConnectedAgent[] {
    return this.devices().filter(device => device.mcp === true).map(device => ({
      id: device.id,
      name: device.name,
      permission: device.scope === 'view' ? 'view' : device.buildTasks ? 'work' : 'coordinate',
      projectId: device.workProjectId,
      lastCallAt: this.agentCalls.get(device.id) ?? device.lastCallAt,
      manageAgents: device.manageAgents,
      removeProjects: device.removeProjects,
    }))
  }

  /** Unpair a device and close its connection. */
  revoke(deviceId: string, keepIntroduction = false): RemoteStatus {
    const device = this.devices().find(each => each.id === deviceId)
    const nodes = this.ctx.get('nodes')
    if (device?.nodeId !== undefined && nodes?.key !== undefined) {
      const note = this.linkEnds.keep(nodes.key, { from: nodes.self().id, to: device.nodeId, grant: deviceGrant(device) })
      return this.removeDevice(deviceId, note.proof, keepIntroduction)
    }
    return this.removeDevice(deviceId, undefined, keepIntroduction)
  }

  /** Start a renewal from this computer's window, over the existing pinned link. */
  async renewLink(deviceId: string, retry = false): Promise<RemoteStatus> {
    const devices = this.devices()
    const device = devices.find(each => each.id === deviceId)
    if (device?.nodeId === undefined || this.unconfirmed(device)) throw new Error('That computer has no active link.')
    // A retry from a window that has not seen the cutoff yet must not start another attempt.
    if (retry && device.pendingRenewal === undefined) return this.status()
    if (this.renewalWaits.has(deviceId)) return this.status()
    const socket = [...this.sockets.clients].find(client => {
      const watched = client as WatchedSocket
      return watched.deviceId === deviceId && watched.renewable === true && client.readyState === client.OPEN
    })
    if (socket === undefined) {
      if (device.pendingRenewal !== undefined) return this.status()
      throw new Error('Connect the other computer over the encrypted port and update it to renew this link.')
    }
    const pending = device.pendingRenewal ?? { challenge: randomBytes(24).toString('base64url') }
    const { challenge } = pending
    if (device.pendingRenewal === undefined) {
      writeJson(this.devicesFile, devices.map(each => each.id === deviceId ? { ...each, pendingRenewal: pending } : each))
    }
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error): void => {
        clearTimeout(timeout)
        this.renewalWaits.delete(deviceId)
        if (error === undefined) resolve()
        else reject(error)
      }
      // The window can stop waiting while the holder is still saving the credentials.
      const timeout = setTimeout(finish, RENEW_WAIT_MS).unref()
      this.renewalWaits.set(deviceId, { challenge, finish })
      socket.send(JSON.stringify({ renewLink: challenge }), error => {
        if (error && this.renewalWaits.get(deviceId)?.finish === finish) finish()
      })
      this.changed()
    })
    return this.status()
  }

  private issueRenewal(deviceId: string, socket: WebSocket, values: unknown[]): { token: string } {
    const [challenge, offered, proof] = values
    const devices = this.devices()
    const device = devices.find(each => each.id === deviceId)
    const pending = device?.pendingRenewal
    if (device?.nodeId === undefined || pending === undefined || pending.challenge !== challenge || this.unconfirmed(device)
      || (socket as WatchedSocket).renewable !== true || socket.readyState !== socket.OPEN) {
      throw new Error('There is no matching link renewal.')
    }
    const current = device.linkKey ?? device.key
    const nodes = this.ctx.get('nodes')
    const issuer = nodes?.key
    if (nodes === undefined || issuer === undefined) throw new Error('This computer could not read its link key.')
    const key = current === undefined ? undefined : renewedLinkKey(offered, proof, current, pending.challenge, nodes.self().id)
    if (key === undefined) {
      const error = new Error('The new key must be signed by the current link key.')
      if (pending.issued === undefined) {
        writeJson(this.devicesFile, devices.map(each => each.id === deviceId ? { ...each, pendingRenewal: undefined } : each))
        this.renewalWaits.get(deviceId)?.finish(error)
        this.changed()
      }
      throw error
    }
    const token = issuer.renewalToken(deviceId, pending.challenge, key)
    const tokenHash = hash(token)
    if (pending.issued !== undefined) {
      if (pending.issued.tokenHash !== tokenHash || thumbprintOf(pending.issued.key) !== thumbprintOf(key)) {
        throw new Error('This link renewal already has a replacement key.')
      }
      return { token }
    }
    writeJson(this.devicesFile, devices.map(each => each.id === deviceId ? {
      ...each, pendingRenewal: { ...pending, issued: { tokenHash, key } },
    } : each))
    return { token }
  }

  private activateRenewal(device: Device, next: { tokenHash: string; key: PublicJwk }): void {
    writeJson(this.devicesFile, this.devices().map(each => each.id === device.id ? {
      ...each, pendingRenewal: undefined, grant: deviceGrant(device), tokenHash: next.tokenHash, linkKey: next.key, tlsRequired: true,
    } : each))
    for (const [key, ticket] of this.tickets) if (ticket.deviceId === device.id) this.tickets.delete(key)
    for (const client of this.sockets.clients) {
      if ((client as WatchedSocket).deviceId === device.id) this.terminate(client, 'session-restarted')
    }
    this.renewalWaits.get(device.id)?.finish()
    this.changed()
  }

  /**
   * Let in one of the person's computers because another of their computers asked. The grant is "One of my
   * computers", with no code and no time limit. This computer shows the join and journals who approved it.
   * @param nodeId - the computer being let in.
   * @param name - its name.
   * @param key - its public key.
   * @returns the token it dials with, the grant, and this computer's own identity and key.
   */
  admitOwned(nodeId: unknown, name: unknown, key: unknown, automatic?: { accountId?: string }, from?: { id: string; name: string }): {
    token: string; permission: LinkPermission; deviceId: string; node: { id: string; name: string }; key: PublicJwk; tlsPort?: number
  } {
    if (typeof nodeId !== 'string' || !/^[\w-]{1,64}$/.test(nodeId)) throw new Error('That computer is not one this link can name.')
    const clean = typeof name === 'string' ? cleanComputerName(name) : ''
    if (clean === '') throw new Error('That computer has no name.')
    const offered = publicJwk(key)
    if (offered === undefined) throw new Error('That computer has no key yet. Link it again from this computer.')
    const nodes = this.ctx.get('nodes')
    const self = nodes?.self()
    const ownKey = nodes?.key?.jwk
    if (self === undefined || ownKey === undefined) throw new Error('Unlock this computer’s key before linking.')
    if (nodeId === self.id) throw new Error('That is this computer.')
    // A computer let in for another one uses the encrypted port from its first connection.
    if (this.server === undefined || this.tlsPort === undefined) throw new Error('This computer is not accepting encrypted links.')
    if (automatic !== undefined) {
      if (automatic.accountId !== undefined && this.ctx.get('account')?.get() === undefined) throw new Error(NOT_LINKED['signed-out'])
      const existing = this.devices().find(device => device.nodeId === nodeId)
      // A grant can be left here if its reply was lost. Give an active attempt time to finish before replacing it.
      const stale = existing?.introduced === true && existing.lastSeenAt === undefined
        && Date.now() - existing.pairedAt > 60_000 && this.ownedDevice(existing)
      if (nodes?.hasOutgoingLink(nodeId) || (existing !== undefined && !stale)) throw new Error('These computers already have a link.')
    }
    const permission = this.fullPermission()
    if (from !== undefined) this.introduction(from, { id: nodeId, name: clean, key: offered }, permission)
    const admitted = this.letIn(clean, { id: nodeId, key: offered, permission, accountId: automatic?.accountId,
      tls: true, introduced: automatic !== undefined })
    if ('error' in admitted) throw new Error(admitted.error)
    this.freshOwned.add(admitted.deviceId)
    this.changed()
    this.ownedJoins.set(admitted.deviceId, () => this.ownedJoined(nodeId, clean, offered, from))
    return { token: admitted.token, permission, deviceId: admitted.deviceId, node: { id: self.id, name: self.name }, key: ownKey, tlsPort: this.tlsPort }
  }

  private ownedJoined(id: string, name: string, key: PublicJwk, askedBy?: { id: string; name: string }): void {
    this.ctx.get('log')?.write('info', 'link.approved', { data: { id, fingerprint: nodeFingerprint(key), approvedBy: this.permissionGiver(),
      ...(askedBy === undefined ? {} : { askedBy: { id: askedBy.id, name: cleanComputerName(askedBy.name) || 'A linked computer' } }) } })
    this.ctx.get('nodes')?.noticeJoin(id, name)
  }

  /** Take back a computer just let in, when the other side did not keep the link. A link that has connected stays. */
  dropOwned(nodeId: unknown, grant?: unknown): boolean {
    if (typeof nodeId !== 'string') return false
    const device = this.devices().find(each => each.nodeId === nodeId)
    if (device === undefined || !this.freshOwned.has(device.id) || device.lastSeenAt !== undefined || (this.online.get(device.id) ?? 0) > 0) return false
    if ((device.introduced === true || grant !== undefined) && grant !== device.id) return false
    if (!ownComputerLink(device.permission)) return false
    this.freshOwned.delete(device.id)
    // Taken back before it connected. The end notice stays: the computer may have kept the link after all, as when the
    // answer to the one that asked was lost, and the notice tells it to drop the link. The person's answer still stands.
    this.revoke(device.id, true)
    return true
  }

  /**
   * @param keepIntroduction - keep the person's answer about that computer, as when a grant that never connected is
   *   taken back. Otherwise linking it again for another computer asks the person again.
   */
  private removeDevice(deviceId: string, ended?: string, keepIntroduction = false): RemoteStatus {
    this.freshOwned.delete(deviceId)
    this.ownedJoins.delete(deviceId)
    this.agentCalls.delete(deviceId)
    this.keyMismatches.delete(deviceId)
    const devices = this.devices()
    const removed = devices.find(device => device.id === deviceId)
    const grant = removed?.permission
    if (removed?.nodeId !== undefined && removed.key !== undefined) this.lending.endLink(removed.key, 'lent')
    writeJson(this.devicesFile, devices.filter(device => device.id !== deviceId))
    this.recheckLinkedInference()
    this.renewalWaits.get(deviceId)?.finish(new Error('The link ended before it could be renewed.'))
    if (removed?.nodeId !== undefined) {
      this.ctx.get('nodes')?.forgetJoin(removed.nodeId)
      if (!keepIntroduction) this.forgetIntroduction(removed.key)
    }
    for (const [key, each] of this.tickets) if (each.deviceId === deviceId) this.tickets.delete(key)
    this.proofs.delete(deviceId)
    if (removed?.mcp === true) {
      const orders = this.ctx.get('workOrders')
      const projects = this.ctx.get('projects')
      const self = this.ctx.get('nodes')?.self()
      for (const bot of this.ctx.bots.list()) {
        if (bot.runtime !== 'session' || bot.model !== deviceId) continue
        this.ctx.bots.remove(bot.id)
        orders?.release(bot.id, 'The local agent connection was revoked.')
        if (projects === undefined || self === undefined) continue
        for (const project of projects.list()) {
          if (projects.boardColumns(project.id)) continue
          for (const task of projects.board(project.id)) {
            if (task.agentId !== bot.id || !projects.owns(task) || (task.status !== 'Backlog' && task.status !== 'In progress')) continue
            projects.reassign(task.id, { ownerNode: self.id, ownerName: self.name, pin: null, placement: null })
          }
        }
      }
    }
    for (const client of this.sockets.clients) {
      if ((client as WebSocket & { deviceId?: string }).deviceId !== deviceId) continue
      if (ended !== undefined && client.readyState === client.OPEN) client.send(JSON.stringify({ linkEnded: ended }))
      else if (grant !== undefined) this.shares.get(client)?.({ ...grant, endedAt: Date.now() })
      client.close(4401, 'Unpaired')
    }
    const session = this.sessions.get(deviceId)
    if (session !== undefined) {
      if (session.idle !== undefined) clearTimeout(session.idle)
      session.api.dispose()
      this.sessions.delete(deviceId)
    }
    this.changed()
    return this.status()
  }

  /**
   * Change what a paired phone or browser may do. Its connection is closed so that it comes back with the new
   * limits: the calls it may make are decided when its session starts.
   * @param deviceId - the device.
   * @param scope - `view` to only look, `act` to also talk to the agents and approve their work.
   */
  setScope(deviceId: string, scope: DeviceScope): RemoteStatus {
    const device = this.devices().find(each => each.id === deviceId)
    if (device === undefined) throw new Error('That device is no longer paired.')
    if (device.nodeId !== undefined) throw new Error('A linked computer is not limited this way.')
    if (device.mcp === true && scope === 'act') throw new Error('An MCP agent can look or coordinate.')
    // A device that stops coordinating loses its coordinator permissions.
    writeJson(this.devicesFile, this.devices().map(each => {
      if (each.id !== deviceId) return each
      if (scope === 'coordinate') return { ...each, scope }
      const { manageAgents: _manageAgents, removeProjects: _removeProjects, buildTasks: _buildTasks, linkRouter: _linkRouter, updateComputers: _updateComputers, ...rest } = each
      return { ...rest, scope }
    }))
    return this.restart(deviceId)
  }

  /**
   * Let a device that coordinates create agents and edit them, or stop it. Its connection is closed so that it
   * comes back with the new limits.
   * @param deviceId - the device.
   * @param on - true to let it.
   */
  setManageAgents(deviceId: string, on: boolean): RemoteStatus {
    const device = this.devices().find(each => each.id === deviceId)
    if (device === undefined) throw new Error('That device is no longer paired.')
    if (device.nodeId !== undefined) throw new Error('A linked computer is not limited this way.')
    if (on && device.scope !== 'coordinate') throw new Error('Only a device that coordinates can be let create and edit agents.')
    writeJson(this.devicesFile, this.devices().map(each => {
      if (each.id !== deviceId) return each
      const { manageAgents: _manageAgents, ...rest } = each
      return on ? { ...rest, manageAgents: true } : rest
    }))
    return this.restart(deviceId)
  }

  /** Change whether a coordinating device may delete projects on this computer. */
  setRemoveProjects(deviceId: string, on: boolean): RemoteStatus {
    const device = this.devices().find(each => each.id === deviceId)
    if (device === undefined) throw new Error('That device is no longer paired.')
    if (device.nodeId !== undefined) throw new Error('A linked computer is not limited this way.')
    if (on && device.scope !== 'coordinate') throw new Error('Only a device that coordinates can be let delete projects.')
    writeJson(this.devicesFile, this.devices().map(each => {
      if (each.id !== deviceId) return each
      const { removeProjects: _removeProjects, ...rest } = each
      return on ? { ...rest, removeProjects: true } : rest
    }))
    return this.restart(deviceId)
  }

  /** Change whether a coordinating device may build tasks on this computer. */
  setBuildTasks(deviceId: string, on: boolean): RemoteStatus {
    const device = this.devices().find(each => each.id === deviceId)
    if (device === undefined) throw new Error('That device is no longer paired.')
    if (device.nodeId !== undefined) throw new Error('A linked computer is not limited this way.')
    if (on && device.scope !== 'coordinate') throw new Error('Only a device that coordinates can be let build tasks.')
    writeJson(this.devicesFile, this.devices().map(each => {
      if (each.id !== deviceId) return each
      const { buildTasks: _buildTasks, ...rest } = each
      return on ? { ...rest, buildTasks: true } : rest
    }))
    return this.restart(deviceId)
  }

  /**
   * Let a device that coordinates link computers and choose the router, or stop it. Its connection is closed so
   * that it comes back with the new limits. Off unless the person turns it on, including for a device already paired.
   * @param deviceId - the device.
   * @param on - true to let it.
   */
  setLinkRouter(deviceId: string, on: boolean): RemoteStatus {
    const device = this.devices().find(each => each.id === deviceId)
    if (device === undefined) throw new Error('That device is no longer paired.')
    if (device.nodeId !== undefined) throw new Error('A linked computer is not limited this way.')
    if (on && device.scope !== 'coordinate') throw new Error('Only a device that coordinates can be let link computers and choose the router.')
    writeJson(this.devicesFile, this.devices().map(each => {
      if (each.id !== deviceId) return each
      const { linkRouter: _linkRouter, ...rest } = each
      return on ? { ...rest, linkRouter: true } : rest
    }))
    return this.restart(deviceId)
  }

  /** Change whether a coordinating device may update linked computers. */
  setUpdateComputers(deviceId: string, on: boolean): RemoteStatus {
    const device = this.devices().find(each => each.id === deviceId)
    if (device === undefined) throw new Error('That device is no longer paired.')
    if (device.nodeId !== undefined) throw new Error('A linked computer is not limited this way.')
    if (on && device.scope !== 'coordinate') throw new Error('Only a device that coordinates can be let update computers.')
    writeJson(this.devicesFile, this.devices().map(each => {
      if (each.id !== deviceId) return each
      const { updateComputers: _updateComputers, ...rest } = each
      return on ? { ...rest, updateComputers: true } : rest
    }))
    return this.restart(deviceId)
  }

  /** End a device's session and connections, so that it comes back with what it may do now. */
  private restart(deviceId: string): RemoteStatus {
    const session = this.sessions.get(deviceId)
    if (session !== undefined) {
      if (session.idle !== undefined) clearTimeout(session.idle)
      session.api.dispose()
      this.sessions.delete(deviceId)
    }
    for (const client of this.sockets.clients) {
      // Ended at once, not asked to close: until it closes, a connection still answers with its old limits.
      if ((client as WebSocket & { deviceId?: string }).deviceId === deviceId) this.terminate(client, 'session-restarted')
    }
    this.changed()
    return this.status()
  }

  private async listen(): Promise<void> {
    if (this.server !== undefined) return
    const ended = new Set(this.linkEnds.active().map(note => note.grant))
    if (ended.size > 0) {
      const devices = this.devices()
      const remaining = devices.filter(device => !ended.has(deviceGrant(device)))
      if (remaining.length !== devices.length) {
        for (const device of devices) {
          if (device.nodeId !== undefined && device.key !== undefined && ended.has(deviceGrant(device))) this.lending.endLink(device.key, 'lent')
        }
        writeJson(this.devicesFile, remaining)
      }
    }
    const localHosts = ['127.0.0.1', '::1']
    const secureHosts = this.reach() === 'local' ? localHosts : ['0.0.0.0']
    try {
      const encryptedFailed = (error: unknown): undefined => {
        this.ctx.get('log')?.error('remote.start', 'remote.ts start encrypted port', error)
        return undefined
      }
      const certificate = (() => {
        try { return this.ctx.get('nodes')?.key?.certificate() } catch (error: unknown) { return encryptedFailed(error) }
      })()
      const start = async (server: Server, host: string, port: number, tls: boolean): Promise<void> => {
        server.on('upgrade', (request, socket, head) => {
          const url = new URL(request.url ?? '/', 'http://local')
          if (url.pathname === lending.LENDING_PATH) {
            socket.once('error', () => socket.destroy())
            socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n')
            return
          }
          const params = url.searchParams
          const admitted = this.admit(request, params)
          if (admitted === undefined) {
            // The caller may drop the socket while the refusal is being sent.
            socket.once('error', () => socket.destroy())
            socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
            return
          }
          if (admitted.reload) {
            // A page loaded before this version: it gets nothing but the word to load the page again, which then asks
            // for a ticket. Refusing it would read there as "unpaired", and the device would forget its token.
            this.sockets.handleUpgrade(request, socket, head, client => {
              this.reserveSequence()
              client.send(JSON.stringify({ reset: true, seq: this.seq, boot: this.boot }))
              client.close(4426, 'Load the page again')
            })
            return
          }
          const { deviceId, key } = admitted
          const since = params.has('since') ? Number(params.get('since')) : NaN
          const boot = params.get('boot') ?? undefined
          const deltas = params.get('boardVersion') === String(BOARD_VERSION)
          const peerHandshake = request.headers[PEER_LINK_HEADER] === '1'
          const eventChunks = request.headers[LINK_EVENT_CHUNKS] === '1'
          const boardResume = request.headers[BOARD_RESUME_HEADER] === '1'
          const lendingGrants = request.headers[LENDING_GRANTS_HEADER] === '1'
          this.sockets.handleUpgrade(request, socket, head, client => {
            if (tls && key !== undefined && request.headers[LINK_RENEW_HEADER] === LINK_RENEW_VERSION) (client as WatchedSocket).renewable = true
            this.connect(client, deviceId, key, Number.isInteger(since) && since >= 0 ? since : undefined, boot, deltas, peerHandshake, eventChunks, boardResume, lendingGrants, tls, request.socket)
          })
        })
        await new Promise<void>((done, fail) => {
          server.once('error', fail)
          server.listen(port, host, () => {
            server.off('error', fail)
            done()
          })
        })
        this.servers.add(server)
      }
      const handle = (request: IncomingMessage, response: ServerResponse): void => { void this.handle(request, response) }
      for (const host of localHosts) {
        const plain = createServer(handle)
        await start(plain, host, this.port, false)
        this.server ??= plain
      }
      if (certificate !== undefined) {
        for (const host of secureHosts) {
          try {
            const secure = createHttpsServer({ ...certificate, minVersion: 'TLSv1.3' }, handle)
            secure.on('connection', socket => {
              this.tlsConnections.add(socket)
              socket.once('close', () => this.tlsConnections.delete(socket))
            })
            const configuredPort = this.port === REMOTE_PORT || this.options.forceOn === true ? encryptedPort(this.port) : 0
            await start(secure, host, this.tlsPort ?? configuredPort, true)
            const address = secure.address()
            if (address !== null && typeof address === 'object') this.tlsPort = address.port
          } catch (error: unknown) {
            encryptedFailed(error)
          }
        }
      }
      this.problem = this.reach() === 'network' && this.tlsPort === undefined
        ? 'Could not start encrypted access for other devices. Local programs can still connect.' : undefined
      if (this.reach() === 'network') {
        try {
          const web = deviceHttps(this.options.dataDir, this.port)
          if (web !== undefined) {
            const secure = createHttpsServer({ key: web.key, cert: web.cert, minVersion: 'TLSv1.3' }, handle)
            secure.on('connection', socket => {
              this.tlsConnections.add(socket)
              socket.once('close', () => this.tlsConnections.delete(socket))
            })
            await start(secure, web.address, this.port, true)
            this.webDeviceUrl = web.url
          }
        } catch (error: unknown) {
          encryptedFailed(error)
          this.problem = 'Could not start device HTTPS. Check its hostname, address and certificate in the Runtime data folder.'
        }
      }
      let tickedAt = performance.now()
      this.ticker = setInterval(() => {
        const now = performance.now()
        this.tick(now, now - tickedAt - TICK_MS)
        tickedAt = now
      }, TICK_MS)
      this.ticker.unref()
      this.hardwarePorts = undefined
      if (platform() === 'darwin') {
        const server = this.server
        execFile('networksetup', ['-listallhardwareports'], { timeout: 2000 }, (error, stdout) => {
          if (this.server !== server) return
          this.hardwarePorts = error ? undefined : parseHardwarePorts(stdout)
          this.changed()
        })
      }
    } catch (error: unknown) {
      await this.stop()
      this.ctx.get('log')?.error('remote.start', 'remote.ts start', error, { expected: (error as NodeJS.ErrnoException).code === 'EADDRINUSE' })
      this.problem = (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
        ? `Port ${this.port} is already in use on this computer.`
        : `Could not start: ${error instanceof Error ? error.message : String(error)}`
    }
    this.changed()
  }

  /** Stop serving and stop numbering core events: the app is closing. */
  async dispose(): Promise<void> {
    this.disconnectKnowledgeRelay?.()
    ownedListeners.delete(this.ctx.root)
    sharedReachDelegation.delete(this.ctx.root)
    this.confirmReachAtWindow = undefined
    this.linkedInferenceProvider = undefined
    this.recheckLinkedInference()
    this.lendingSeats.dispose()
    clearTimeout(this.permissionTimer)
    this.stopEvents()
    this.stopAgentProjects()
    this.stopWatchingChats?.()
    for (const stop of this.stopAccount) stop()
    await this.stop()
    await this.lendingPlugin.dispose()
  }

  /** Tell every device the stream is alive, and end sockets that stopped answering pings. */
  private tick(now: number, lag: number): void {
    for (const client of this.sockets.clients) {
      const watched = client as WatchedSocket
      if (watched.readyState !== watched.OPEN) continue
      if (watched.tls === false && this.peerLinks.has(watched) && !plainNodeLinksAllowed()) {
        this.terminate(watched, 'session-restarted')
        continue
      }
      const use = watched.deviceId === undefined ? undefined : this.deviceUse.get(watched.deviceId)
      if (use !== undefined && Date.now() - use.at >= DEVICE_IDLE_MS) {
        watched.close(4401, 'Pairing expired')
        continue
      }
      if (watched.pingAt !== undefined && heartbeatExpired(now - watched.pingAt, TICK_MS, lag)) {
        this.terminate(watched, 'silence')
        continue
      }
      if (watched.pingAt === undefined) {
        watched.pingAt = now
        watched.ping()
      }
      watched.send(JSON.stringify({ tick: this.seq }))
    }
    this.invitations.expire()
    this.linkEnds.active()
  }

  private terminate(client: WebSocket, reason: LinkEnd): void {
    const journal = this.peerLinks.get(client)
    if (journal !== undefined) journal.reason ??= reason
    client.terminate()
  }

  /** Close the server and every connection. */
  async stop(): Promise<void> {
    this.reachLifetime.abort()
    this.reachLifetime = new AbortController()
    if (this.ticker !== undefined) clearInterval(this.ticker)
    this.ticker = undefined
    this.tickets.clear()
    for (const wait of this.renewalWaits.values()) wait.finish()
    for (const client of this.sockets.clients) this.terminate(client, 'stopped')
    for (const [deviceId, session] of this.sessions) {
      if (session.idle !== undefined) clearTimeout(session.idle)
      session.api.dispose()
      this.sessions.delete(deviceId)
    }
    this.server = undefined
    this.tlsPort = undefined
    this.webDeviceUrl = undefined
    for (const socket of this.tlsConnections) socket.destroy()
    await Promise.all([...this.servers].map(async server => {
      const closed = new Promise<void>(done => server.close(() => done()))
      server.closeAllConnections()
      await closed
    }))
    this.servers.clear()
  }

  private deviceOf(token: string | null | undefined, acceptNext = false): Device | undefined {
    if (token === null || token === undefined || token === '') return undefined
    const wanted = Buffer.from(hash(token))
    return this.devices().find(device => {
      const matches = (hash: string): boolean => {
        const stored = Buffer.from(hash)
        return stored.length === wanted.length && timingSafeEqual(stored, wanted)
      }
      const issued = device.pendingRenewal?.issued
      return (matches(device.tokenHash) || (acceptNext && issued !== undefined && matches(issued.tokenHash)))
        && !this.deviceExpired(device)
    })
  }

  private deviceExpired(device: Device): boolean {
    return device.nodeId === undefined && Date.now() - Math.max(device.pairedAt, device.lastSeenAt ?? 0,
      device.lastCallAt ?? 0, this.deviceUse.get(device.id)?.at ?? 0) >= DEVICE_IDLE_MS
  }

  private saveDeviceUse(id: string, at: number): void {
    const devices = this.devices()
    if (devices.some(device => device.id === id && (device.lastSeenAt ?? 0) < at)) {
      writeJson(this.devicesFile, devices.map(device => device.id === id ? { ...device, lastSeenAt: at } : device))
    }
  }

  /** Keep active RPCs current in memory and save at most once a minute per device. */
  private usedDevice(id: string, save = false): void {
    const at = Date.now()
    const use = this.deviceUse.get(id)
    if (use !== undefined) use.at = at
    if (save || (use !== undefined && at - use.savedAt >= 60_000)) {
      this.saveDeviceUse(id, at)
      if (use !== undefined) use.savedAt = at
    }
  }

  /**
   * The proofs taken in the last minutes, for each computer that proves its key: each by its id, with when it may
   * be forgotten. Kept apart for each computer, so that one of them cannot fill the room of the others.
   */
  private readonly proofs = new Map<string, Map<string, number>>()

  /**
   * Whether a request carries a proof that the computer holding this key made it, for this computer: signed with
   * the key, naming this computer, for this way of asking and this page, just now, and not seen before.
   * @param request - the request.
   * @param device - the computer, with the key it showed when it was let in.
   * @param page - the page asked, such as `/ticket`.
   */
  private proves(request: IncomingMessage, device: Device & { key: PublicJwk }, page: string, tokenHash?: string): boolean {
    const header = request.headers['dpop']
    const said = signedBy(typeof header === 'string' ? header : undefined, device.key, 'dpop+jwt')
    if (said === undefined) return false
    const { htm, htu, iat, jti, aud } = said
    if (htm !== request.method || typeof htu !== 'string' || typeof iat !== 'number' || typeof jti !== 'string' || jti === '' || jti.length > 100) return false
    // Made for this computer and no other: that computer sends a proof to each one it is linked to, and one of
    // them, or someone listening on the network, must not be able to use it here.
    const self = this.ctx.get('nodes')?.self().id
    if (self === undefined || aud !== self) return false
    if (tokenHash !== undefined && said.ath !== Buffer.from(tokenHash, 'hex').toString('base64url')) return false
    try {
      const target = new URL(htu)
      if (target.pathname !== page || (request.socket instanceof TLSSocket && target.protocol !== 'https:')) return false
    } catch {
      return false
    }
    const now = Date.now()
    if (Math.abs(now - iat * 1000) > PROOF_SKEW_MS) return false
    const taken = this.proofs.get(device.id) ?? new Map<string, number>()
    for (const [id, until] of taken) if (until < now) taken.delete(id)
    // Taken once: the same proof sent again is someone else's copy of it. With no room to remember another, none
    // is taken, rather than one that could then be used twice.
    if (taken.has(jti) || taken.size >= MAX_PROOFS) return false
    // Remembered a little longer than a proof stays in time, so that none is forgotten while it could still be used.
    taken.set(jti, now + 2 * PROOF_SKEW_MS + 1000)
    this.proofs.set(device.id, taken)
    return true
  }

  private refusesKey(device: Device, shown: PublicJwk | undefined): boolean {
    if (device.key === undefined || (shown !== undefined && thumbprintOf(device.key) === thumbprintOf(shown))) return false
    if (!this.keyMismatches.has(device.id)) {
      this.keyMismatches.add(device.id)
      this.ctx.get('log')?.write('info', 'node.key_mismatch', { data: { fingerprint: nodeFingerprint(shown ?? device.key) } })
      this.changed()
    }
    return true
  }

  private needsProof(device: Device): boolean {
    return device.proofRequired === true || (device.account !== undefined && device.key !== undefined)
  }

  private admitTicket(request: IncomingMessage, device: Device): { ticket: string; expiresAt: number; key?: PublicJwk; keyProof?: string } | { error: string; proof: true } {
    const tls = request.socket instanceof TLSSocket
    if (!tls && deviceRequiresTls(device)) {
      return { error: plainNodeLinksAllowed() ? 'Use the encrypted link port.' : ENCRYPTED_NODE_LINK_REQUIRED, proof: true }
    }
    if (device.nodeId === undefined) {
      this.usedDevice(device.id, true)
      return this.ticket(device.id, tls)
    }
    const shown = proofKey(request.headers['dpop'])
    const token = this.bearer(request)
    const issued = device.pendingRenewal?.issued
    const next = tls && token !== undefined && issued?.tokenHash === hash(token) ? issued : undefined
    const expected = next?.key ?? device.linkKey ?? device.key
    if (device.proofRequired === true && expected === undefined) return { error: NEEDS_KEY, proof: true }
    const candidate = shown ?? expected
    const bound = next?.tokenHash ?? (device.linkKey === undefined ? undefined : device.tokenHash)
    const proved = candidate !== undefined && this.proves(request, { ...device, key: candidate }, '/ticket', bound) ? candidate : undefined
    if (proved !== undefined && this.refusesKey({ ...device, key: expected }, proved)) return { error: KEY_CHANGED, proof: true }
    if ((tls || this.needsProof(device)) && proved === undefined) return { error: NEEDS_KEY, proof: true }
    if (next !== undefined) this.activateRenewal(device, next)
    const ticket = this.ticket(device.id, tls, proved)
    const key = this.ctx.get('nodes')?.key
    const nonce = request.headers[TICKET_NONCE]
    if (key === undefined || typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(nonce)) return ticket
    return { ...ticket, key: key.jwk, keyProof: key.sign(TICKET_PROOF, { nonce, ticket: ticket.ticket }) }
  }

  /** The device a request names with its token, whether or not it is served right now. */
  private named(request: IncomingMessage): Device | undefined {
    return this.deviceOf(this.bearer(request))
  }

  private bearer(request: IncomingMessage): string | undefined {
    const header = request.headers.authorization
    return header?.startsWith('Bearer ') === true ? header.slice(7).trim() : undefined
  }

  /** @returns a ticket that opens one connection for this device, soon. */
  private ticket(deviceId: string, tls: boolean, key?: PublicJwk): { ticket: string; expiresAt: number } {
    const now = Date.now()
    for (const [key, each] of this.tickets) if (each.expiresAt <= now) this.tickets.delete(key)
    // The oldest go first: a device that asks again has no use for the one it asked for before.
    while (this.tickets.size >= MAX_TICKETS) this.tickets.delete(this.tickets.keys().next().value as string)
    const ticket = randomBytes(24).toString('base64url')
    const expiresAt = now + TICKET_TTL_MS
    this.tickets.set(hash(ticket), { deviceId, expiresAt, tls, ...(key === undefined ? {} : { key }) })
    return { ticket, expiresAt }
  }

  /**
   * Who may open a connection: the holder of a ticket, which a browser asks for first because it cannot send a
   * header with a WebSocket, or a program that sends its token in the header.
   * @returns the device, its verified key if any, and whether it may only be told to load the page again.
   * Returns undefined when it may not connect.
   */
  private admit(request: IncomingMessage, params: URLSearchParams): { deviceId: string; reload: boolean; key?: PublicJwk } | undefined {
    if (!this.allows(request)) return undefined
    const tls = request.socket instanceof TLSSocket
    const ticket = params.get('ticket')
    if (ticket !== null && ticket !== '') {
      const key = hash(ticket)
      const found = this.tickets.get(key)
      if (found === undefined || found.tls !== tls) return undefined
      this.tickets.delete(key)
      if (found.expiresAt <= Date.now()) return undefined
      // The device may have been unpaired or pinned to a key since this ticket was issued.
      const device = this.devices().find(each => each.id === found.deviceId)
      if (device === undefined || this.deviceExpired(device) || this.unconfirmed(device) || (!tls && deviceRequiresTls(device))) return undefined
      if (found.key === undefined ? this.needsProof(device) : this.refusesKey({ ...device, key: device.linkKey ?? device.key }, found.key)) return undefined
      return { deviceId: device.id, reload: false, ...(found.key === undefined ? {} : { key: device.key ?? found.key }) }
    }
    // Links that require a proof come in with a ticket only.
    const sent = this.named(request)
    if (sent !== undefined) {
      if (this.unconfirmed(sent) || this.needsProof(sent) || (tls ? sent.nodeId !== undefined : deviceRequiresTls(sent))) return undefined
      return { deviceId: sent.id, reload: false }
    }
    if (tls) return undefined
    // Before tickets, the token was named in the address. A linked computer on an older version still does, and is
    // served; a page a device loaded before this version is only told to load the page again. Both can go once no
    // computer runs a version from before tickets.
    const older = this.deviceOf(params.get('token'))
    return older === undefined || this.unconfirmed(older) || this.needsProof(older) || deviceRequiresTls(older) ? undefined : { deviceId: older.id, reload: older.nodeId === undefined }
  }

  /**
   * Save the encryption key a linked computer advertised, when its signature checks against the pinned identity key.
   * An older computer sends no signature: its key is still taken, on the pinned link, and marked unsigned, unless the
   * saved key came signed. A refused key is journaled and the saved one kept.
   */
  private learnEncryptionKey(deviceId: string, pinned: PublicJwk, offered: unknown, signature: unknown): void {
    const learned = offeredEncryptionKey(offered, signature, pinned)
    if (learned === undefined) return
    const { key: encryptionKey } = learned
    const devices = this.devices()
    const device = devices.find(each => each.id === deviceId)
    if (device === undefined) return
    const nodes = this.ctx.get('nodes')
    if (learned.refused !== undefined) {
      nodes?.encryptionKeyRefused(device.nodeId ?? deviceId, encryptionKey, learned.refused)
      return
    }
    const unsigned = learned.unsigned === true
    const take = takeEncryptionKey(device, encryptionKey, unsigned)
    if (take === 'refuse') nodes?.encryptionKeyRefused(device.nodeId ?? deviceId, encryptionKey, 'unsigned-after-signed')
    if (take !== 'save') return
    if (device.encryptionKey !== undefined && device.encryptionKey.x !== encryptionKey.x) {
      nodes?.encryptionKeyReplaced(device.nodeId ?? deviceId, device.encryptionKey, encryptionKey)
    }
    const { encryptionKeyUnsigned: _unsigned, encryptionKeySigned: _signed, ...kept } = device
    writeJson(this.devicesFile, devices.map(each => each.id === deviceId ? { ...kept, encryptionKey,
      ...(unsigned ? { encryptionKeyUnsigned: true as const } : { encryptionKeySigned: true as const }) } : each))
  }

  private connect(client: WebSocket, deviceId: string, key: PublicJwk | undefined, since: number | undefined, boot: string | undefined, deltas: boolean, peerHandshake: boolean, eventChunks: boolean, boardResume: boolean, lendingGrants: boolean, tls: boolean, socket?: Socket): void {
    const address = socket?.remoteAddress
    const bootstrapStarted = performance.now()
    const watched = client as WatchedSocket
    watched.deviceId = deviceId
    watched.tls = tls
    const devices = this.devices()
    const device = devices.find(each => each.id === deviceId)
    const connectedAt = Date.now()
    if (device !== undefined && device.nodeId === undefined) this.deviceUse.set(deviceId, { at: connectedAt, savedAt: connectedAt })
    this.freshOwned.delete(deviceId)
    const joined = this.ownedJoins.get(deviceId)
    this.ownedJoins.delete(deviceId)
    const heard = (): void => { if (device?.nodeId !== undefined) this.computerLastHeard.set(deviceId, Date.now()) }
    heard()
    // A computer let in by the account just connected: is it still in the account?
    if (device?.account !== undefined) void this.ctx.get('account')?.checkLinks(true)
    client.on('pong', () => {
      watched.pingAt = undefined
      heard()
    })
    this.online.set(deviceId, (this.online.get(deviceId) ?? 0) + 1)
    const mcpDevice = devices.some(device => device.id === deviceId && device.mcp === true)
    const learnedKey = devices.some(device => device.id === deviceId && device.key === undefined) ? key : undefined
    writeJson(this.devicesFile, devices.map(device => device.id === deviceId ? {
      ...device, lastSeenAt: connectedAt, ...(learnedKey === undefined ? {} : { key: learnedKey }),
      ...(tls && device.nodeId !== undefined ? { tlsRequired: true, encrypted: true } : {}),
    } : device))
    if (tls && device?.nodeId !== undefined) {
      if (device.encrypted !== true) this.ctx.get('log')?.write('info', 'link.encrypted', { data: { nodeId: device.nodeId, direction: 'incoming' } })
      for (const other of this.sockets.clients) {
        const peer = other as typeof watched
        if (peer.deviceId === deviceId && peer.tls === false) this.terminate(peer, 'session-restarted')
      }
    }
    if (key !== undefined) this.keyMismatches.delete(deviceId)
    if (learnedKey !== undefined) this.ctx.get('log')?.write('info', 'node.key_learned', { data: { fingerprint: nodeFingerprint(learnedKey) } })
    this.changed()
    const linked = this.devices().find(device => device.id === deviceId)
    const peer = linked?.nodeId
    if (lendingGrants && tls && peer !== undefined && key !== undefined && linked?.key !== undefined
      && thumbprintOf(key) === thumbprintOf(linked.key)) {
      watched.lendingPeer = { holder: thumbprintOf(key), network: address === undefined ? undefined : linkNetwork(address) }
    }
    const connection = peer === undefined ? undefined : new AbortController()
    const reachSignal = connection === undefined ? undefined : AbortSignal.any([connection.signal, this.reachLifetime.signal])
    if (peer !== undefined && joined !== undefined) joined()
    else if (peer !== undefined && device?.introduced === true && device.lastSeenAt === undefined && key !== undefined) this.ownedJoined(peer, device.name, key)
    let bootstrapBytes = linked?.permission === undefined ? 0 : this.sendPermissionEnd(client, linked.permission)
    this.sendLendingGrants(watched)
    if (peer !== undefined) this.ctx.emit('nodes/event', peer, { type: 'activity/link', online: true })
    const session = this.session(deviceId)
    const { api } = session
    const connectionOpen = (): boolean => {
      if (client.readyState !== client.OPEN) return false
      if (peer === undefined || tls || plainNodeLinksAllowed()) return true
      this.terminate(client, 'session-restarted')
      return false
    }
    const send = (payload: unknown): void => {
      if (connectionOpen()) client.send(JSON.stringify(payload))
    }
    const chunkEvents = peer !== undefined && eventChunks
    type EventFrame = { text: string; offset: number; done?: () => void }
    const events = new LinkQueue()
    let frame: EventFrame | undefined
    // The board bootstrap waits for each frame before queuing the next one.
    let waitingBoard: { text: string; key?: string; initial: boolean; done: () => void } | undefined
    let sending = false
    let bootstrapping = peer !== undefined
    const sendNextEvent = (): void => {
      if (!connectionOpen()) return
      if (frame === undefined) {
        const text = events.shift()
        if (text === undefined) {
          sending = false
          return
        }
        frame = { text, offset: 0 }
        if (waitingBoard?.text === text) {
          frame.done = waitingBoard.done
          waitingBoard = undefined
        }
      }
      const { text, offset, done } = frame
      const end = offset + LINK_EVENT_CHARS
      const lastChunk = !chunkEvents || end >= text.length
      const wire = !chunkEvents || text.length <= LINK_EVENT_CHARS ? text : JSON.stringify({ eventChunk: text.slice(offset, end), lastChunk })
      if (lastChunk) frame = undefined
      else frame.offset = end
      // Hand over one bounded frame at a time. A reply can pass every event chunk still waiting here.
      client.send(wire, error => {
        if (lastChunk || error) done?.()
        if (error) client.terminate()
        else setImmediate(sendNextEvent)
      })
    }
    const clearEvents = (): void => {
      frame?.done?.()
      waitingBoard?.done()
      events.clear()
      frame = undefined
      waitingBoard = undefined
    }
    type EventOptions = { initial?: boolean; key?: string; done?: () => void }
    const enqueue = (encode: () => string, { initial = bootstrapping, key, done }: EventOptions = {}): void => {
      if (!connectionOpen()) { done?.(); return }
      const text = encode()
      // Count the UTF-8 JSON payload once, before WebSocket chunk framing.
      if (initial) bootstrapBytes += Buffer.byteLength(text)
      if (!sending && text.length <= LINK_EVENT_CHARS && client.bufferedAmount < LINK_EVENT_CHARS) {
        if (done === undefined) client.send(text)
        else client.send(text, error => {
          if (error) client.terminate()
          done()
        })
        return
      }
      const fits = events.push(text, key)
      const socketBytes = client.bufferedAmount
      const bytes = events.queuedChars + (frame?.text.length ?? 0) + socketBytes
      if (!fits || bytes > LINK_QUEUE_CHARS) {
        this.ctx.get('log')?.write('warn', 'link.queue_full', { data: {
          deviceId, peerNodeId: peer, bytes, socketBytes, entries: events.length,
        } })
        client.terminate()
        clearEvents()
        done?.()
        return
      }
      if (done !== undefined) waitingBoard = { text, key, initial, done }
      else if (key !== undefined && waitingBoard?.key === key) {
        // A live snapshot can replace a bootstrap snapshot before it reaches the wire.
        if (waitingBoard.initial) bootstrapBytes += Buffer.byteLength(text) - Buffer.byteLength(waitingBoard.text)
        waitingBoard.text = text
      }
      if (sending) return
      sending = true
      setImmediate(sendNextEvent)
    }
    const enqueuePayload = (payload: unknown, options?: EventOptions): void => enqueue(() => JSON.stringify(payload), options)
    let grant = linked?.permission
    const sharedEvent = (event: CoreEvent): CoreEvent | undefined => {
      if (peer !== undefined && NOT_TO_LINKED_COMPUTERS.has(event.type)) return undefined
      if (event.type === 'link/joined') return peer !== undefined && event.recipients?.includes(deviceId)
        ? { type: event.type, id: event.id, name: event.name } : undefined
      if ((event.type === 'turn/done' || event.type === 'turn/revised')
        && event.message.card?.kind === 'proposal' && event.message.card.deskSetup === true) return undefined
      if (peer === undefined && event.type === 'turn/done' && (event.message.sparkyFolderJob !== undefined
        || event.message.card?.kind === 'proposal' && event.message.card.folderProjectId !== undefined)) return undefined
      return peer === undefined ? event : grant === undefined ? undefined : linkEvent(this.ctx, grant, event)
    }
    const sendEvent = (event: CoreEvent): void => {
      const visible = sharedEvent(event)
      if (visible !== undefined) enqueuePayload({ event: visible })
    }
    let lastShare = ''
    const sendShare = (permission: LinkPermission, discardPending = false): boolean => {
      const visible = permissionEnd(permission) === undefined && permission.may.includes('see state')
      const agents = visible ? permission.agents : []
      const projects = visible ? permission.projects : []
      const roster = fullShare(permission) ? undefined : this.ctx.get('roster')?.forLink(agents, projects)
      const self = this.ctx.get('nodes')?.self()
      const syncWrites = fullShare(permission) && LINK_ACTIONS.every(action => permission.may.includes(action))
      const builderLimitEditable = linkCall(this.ctx, permission, 'nodes.setBuilderLimit', []).allowed
      const deskDecisionReadUntil = deskHandoffLinkAllowed(permission) ? permission.until ?? null : false
      const payload = JSON.stringify({ event: { type: 'link/share', share: { agents, projects, syncWrites, builderLimitEditable, deskDecisionReadUntil,
        roster: roster ?? (!fullShare(permission) && self !== undefined
          ? { nodeId: self.id, name: self.name, version: self.version, busy: 0, agents: [] } : undefined) } } })
      if (payload === lastShare || client.readyState !== client.OPEN) return false
      // Reconnect with the new grant before draining any events filtered using the old one.
      if (discardPending && (frame !== undefined || events.length > 0)) {
        client.terminate()
        return false
      }
      lastShare = payload
      enqueue(() => payload)
      return true
    }
    const sendSnapshots = (): void => {
      sendEvent({ type: 'bots', bots: this.ctx.get('bots')?.list() ?? [] })
      sendEvent({ type: 'projects', projects: this.ctx.get('projects')?.list() ?? [] })
      sendEvent({ type: 'work', work: this.ctx.get('work')?.states() ?? [] })
    }
    const projects = this.ctx.get('projects')
    const sharedProjectIds = (): Set<string> => {
      if (peer === undefined) return new Set(projects?.list().map(project => project.id))
      const permission = grant
      return new Set(permission === undefined || permissionEnd(permission) !== undefined || !permission.may.includes('see state') ? []
        : projects?.list().filter(project => includesId(permission.projects, project.id) && !projects.isLocalOnly(project.id)).map(project => project.id))
    }
    let pendingBoards = sharedProjectIds()
    const readyBoards = new Set<string>()
    const pendingRelayedBoards = new Map<string, Extract<CoreEvent, { type: 'node/event' }>>()
    const sendBoards = async (pending: Set<string>, positions: Map<string, BoardPosition>, initial: boolean): Promise<boolean> => {
      for (const id of pending) {
        // Let heartbeats and calls run before building the next board. Wait until this one's last frame is handed off.
        await yieldTimer(0)
        if (client.readyState !== client.OPEN || pendingBoards !== pending) return false
        pending.delete(id)
        if (projects?.project(id) === undefined) continue
        const board = projects.publishedBoard(id)
        const position = positions.get(id)
        if (position !== undefined && position.epoch === board.epoch && position.revision === board.revision) {
          readyBoards.add(id)
          continue
        }
        const visible = sharedEvent(board)
        if (visible === undefined) continue
        const delta = deltas && grant?.agents === 'all' ? this.boardDeltas.get(board) : undefined
        const event = delta !== undefined && position !== undefined && position.epoch === delta.epoch
          && position.revision === (delta.baseRevision ?? delta.revision - 1) ? delta : visible
        readyBoards.add(id)
        const key = event.type === 'tasks' ? snapshotKey(event) : undefined
        await new Promise<void>(done => enqueuePayload({ event }, { initial, key, done }))
      }
      for (const key of pendingRelayedBoards.keys()) {
        await yieldTimer(0)
        if (client.readyState !== client.OPEN || pendingBoards !== pending) return false
        const board = pendingRelayedBoards.get(key)
        pendingRelayedBoards.delete(key)
        const event = board === undefined ? undefined : sharedEvent(board)
        if (event !== undefined) await new Promise<void>(done => enqueuePayload({ event }, { initial, key, done }))
      }
      return client.readyState === client.OPEN && pendingBoards === pending
    }
    const initialGrant = grant
    let resumeTimer: NodeJS.Timeout | undefined
    let recordBootstrap: ((complete: boolean) => void) | undefined
    const startBoards = (positions = new Map<string, BoardPosition>(), initial = true): void => {
      clearTimeout(resumeTimer)
      resumeTimer = undefined
      void sendBoards(pendingBoards, positions, initial).then(complete => {
        if (initial) recordBootstrap?.(complete)
      }, (error: unknown) => {
        if (initial) recordBootstrap?.(false)
        this.ctx.get('log')?.error('link.socket', 'remote.ts board bootstrap', error, { expected: true })
        this.terminate(client, 'socket-error')
      })
    }
    if (initialGrant !== undefined) {
      sendShare(initialGrant)
      const agents = this.ctx.get('bots')?.list() ?? []
      const projects = this.ctx.get('projects')?.list() ?? []
      const visible = permissionEnd(initialGrant) === undefined && initialGrant.may.includes('see state')
      const agentsSent = visible ? agents.filter(agent => includesId(initialGrant.agents, agent.id)).length : 0
      const projectsSent = visible ? projects.filter(project => includesId(initialGrant.projects, project.id)).length : 0
      recordBootstrap = complete => {
        recordBootstrap = undefined
        this.ctx.get('log')?.write('info', 'link.filtered', { data: {
          peerNodeId: peer, agentsSent, agentsWithheld: agents.length - agentsSent, projectsSent, projectsWithheld: projects.length - projectsSent,
          bytes: bootstrapBytes, ms: performance.now() - bootstrapStarted, complete,
        } })
      }
      this.shares.set(client, permission => {
        grant = permission
        if (!sendShare(permission, true)) return
        readyBoards.clear()
        pendingBoards = sharedProjectIds()
        if (permissionEnd(permission) === undefined && permission.may.includes('see state')) sendSnapshots()
        startBoards(undefined, resumeTimer !== undefined)
      })
    }
    const journal = peer === undefined ? undefined : new PeerLinkJournal(this.ctx.get('log'), peer, 'incoming', linkTlsDetails(socket))
    const startedAt = Date.now()
    const started = performance.now()
    let handshakeTimer: NodeJS.Timeout | undefined
    if (journal !== undefined) {
      this.peerLinks.set(client, journal)
      if (peerHandshake) {
        const nodes = this.ctx.get('nodes')
        enqueuePayload({ peerLink: { at: startedAt, version: nodes?.version?.version, queuedCalls: true, exactReviewSendBack: true,
          encryptionKey: tls && key !== undefined ? nodes?.encryptionKey : undefined,
          encryptionKeySignature: tls && key !== undefined ? nodes?.encryptionKeySignature() : undefined } })
        handshakeTimer = setTimeout(() => journal.connect(), 5_000).unref()
      } else journal.connect()
    }
    client.on('error', error => {
      if (journal !== undefined) journal.reason ??= 'socket-error'
      this.ctx.get('log')?.error('link.socket', 'remote.ts socket', error, { expected: true })
    })
    const load = peer === undefined ? this.ctx.get('nodeLoad')?.stream(api.handlers['nodes.call']!, event => send({ event })) : undefined
    // A device that dropped names the last event it saw: it gets what it missed, or starts over when that is gone
    // or when its cursor cannot be replayed.
    this.reserveSequence()
    const hello = { seq: this.seq, boot: this.boot, run: this.run }
    const resume = peer !== undefined && boardResume && deltas ? { boardResume: [...pendingBoards] } : undefined
    if (since === undefined) enqueuePayload({ hello, ...resume })
    else if (boot !== this.boot || since > this.seq) enqueuePayload({ reset: true, ...hello, ...resume })
    else if (since >= this.seq) enqueuePayload({ hello, ...resume })
    else if (since >= this.dropped) {
      for (const [seq, event] of this.recent) {
        if (seq <= since) continue
        if (event.type === 'tasks') continue
        const visible = sharedEvent(event)
        if (visible === undefined) continue
        if (event.type === 'node/event' && event.event.type === 'tasks') {
          pendingRelayedBoards.set(snapshotKey(event)!, event)
          continue
        }
        enqueuePayload({ seq, event: visible })
      }
      enqueuePayload({ hello, ...resume })
    } else enqueuePayload({ reset: true, ...hello, ...resume })
    // A previously linked computer may be connecting for the first time or may have lost its cursor.
    if (peer !== undefined && (since === undefined || boot !== this.boot || since > this.seq || since < this.dropped)) {
      for (const [seq, event] of this.recent) {
        if (event.type === 'link/joined' && (since === undefined || boot !== this.boot || since > this.seq || seq > since)) sendEvent(event)
      }
    }
    for (const board of this.ctx.get('nodes')?.boardSnapshots() ?? []) {
      const event = { type: 'node/event', ...board } as const
      pendingRelayedBoards.set(snapshotKey(event)!, event)
    }
    if (grant !== undefined && !fullShare(grant)) sendSnapshots()
    const listener = (encode: (deltas: boolean) => string, event: CoreEvent, seq: number): void => {
      if (client.readyState !== client.OPEN) return
      // Before the full-share shortcut below: these never reach a linked computer.
      if (peer !== undefined && NOT_TO_LINKED_COMPUTERS.has(event.type)) return
      // Keep the latest copy for any relayed board still waiting to be built into a frame.
      if (event.type === 'node/event' && event.event.type === 'tasks') {
        const key = snapshotKey(event)!
        if (pendingRelayedBoards.has(key)) {
          pendingRelayedBoards.set(key, event)
          return
        }
      }
      if (event.type === 'node/reset' && event.sharingChanged) {
        for (const [key, board] of pendingRelayedBoards) {
          if (board.nodeId === event.nodeId) pendingRelayedBoards.delete(key)
        }
      }
      if (event.type === 'tasks') {
        if (pendingBoards.has(event.projectId) || peer !== undefined && projects?.isLocalOnly(event.projectId)) return
        if (peer === undefined || grant !== undefined && fullShare(grant)) {
          const sendDelta = deltas && (peer === undefined || readyBoards.has(event.projectId))
          enqueue(() => encode(sendDelta), { key: sendDelta ? undefined : snapshotKey(event) })
          readyBoards.add(event.projectId)
          return
        }
      }
      if (event.type !== 'link/joined' && (peer === undefined || (grant !== undefined && fullShare(grant)))) {
        // A relayed board is always sent whole, so a newer one replaces a waiting older one.
        enqueue(() => encode(deltas), { key: event.type === 'node/event' ? snapshotKey(event) : undefined })
        return
      }
      if (grant !== undefined && event.type === 'oplog' && event.scope === 'global') sendShare(grant)
      const visible = sharedEvent(event)
      if (visible !== undefined) enqueuePayload({ seq, event: visible }, { key: visible.type === 'tasks' ? snapshotKey(visible) : undefined })
    }
    this.listeners.add(listener)
    for (const run of this.ctx.get('work')?.states() ?? []) {
      if (run.activityAt !== undefined) sendEvent({ type: 'activity', taskId: run.taskId, text: run.activity, ageMs: Date.now() - run.activityAt })
    }
    bootstrapping = false
    if (resume !== undefined && pendingBoards.size > 0) resumeTimer = setTimeout(() => startBoards(), 5_000).unref()
    else startBoards(undefined, peer !== undefined)

    client.on('message', raw => {
      if (!connectionOpen()) return
      const use = this.deviceUse.get(deviceId)
      if (use !== undefined && Date.now() - use.at >= DEVICE_IDLE_MS) {
        client.close(4401, 'Pairing expired')
        return
      }
      let message: { id?: unknown; method?: unknown; args?: unknown; activity?: unknown; as?: unknown; requestId?: unknown; reachProgress?: unknown; boardPositions?: unknown; renewLinkFailed?: unknown; peerLinkAck?: { at?: unknown; version?: unknown; encryptionKey?: unknown; encryptionKeySignature?: unknown } }
      try {
        message = JSON.parse(String(raw)) as typeof message
      } catch {
        // Not a call: nothing to answer.
        return
      }
      // Text that is JSON and no message (null, a number, a list) is no call either. Reading a field of it would
      // throw here, where nothing catches it.
      if (typeof message !== 'object' || message === null || Array.isArray(message)) return
      if (message.renewLinkFailed !== undefined) {
        const wait = this.renewalWaits.get(deviceId)
        if (watched.renewable === true && wait !== undefined && wait.challenge === message.renewLinkFailed) wait.finish()
        return
      }
      if (resumeTimer !== undefined && Array.isArray(message.boardPositions)) {
        startBoards(boot === this.boot ? readBoardPositions(message.boardPositions) : undefined)
        return
      }
      const ack = message.peerLinkAck
      if (journal !== undefined && peerHandshake && ack != null && typeof ack === 'object') {
        if (handshakeTimer !== undefined && tls && key !== undefined) this.learnEncryptionKey(deviceId, key, ack.encryptionKey, ack.encryptionKeySignature)
        clearTimeout(handshakeTimer)
        handshakeTimer = undefined
        journal.connect(linkHandshake(ack.version, ack.at, startedAt, performance.now() - started))
        return
      }
      const { id, method, args } = message
      if (peer !== undefined && message.activity !== undefined && method === undefined) {
        this.ctx.nodes.receiveActivity(peer, message.activity)
        return
      }
      if (typeof id !== 'number' || typeof method !== 'string') return
      const values = fromJson(args)
      if (method === LINK_RENEW_CALL) {
        try {
          send({ id, result: this.issueRenewal(deviceId, client, values) })
        } catch (error) {
          send({ id, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (method === 'link.joined') {
        const accepted = peer !== undefined && this.ctx.nodes.receiveJoin(values[0], values[1])
        send({ id, result: accepted })
        return
      }
      if (method === 'nodes.acceptUpdateRelease') {
        const caller = this.devices().find(device => device.id === deviceId)
        if (!tls || peer === undefined || caller?.nodeId !== peer || !this.ownedDevice(caller)
          || key === undefined || caller.key === undefined || thumbprintOf(key) !== thumbprintOf(caller.key)) {
          send({ id, error: 'Approve updates only over an encrypted link to one of your computers.' })
          return
        }
      }
      // These stay off the API table. Pairing messages are between the computers on this socket.
      const ownedMethod = OWNED_METHODS.find(each => each === method)
      if (ownedMethod !== undefined || method === 'nodes.ownedReady' || method === 'nodes.ownedReply') {
        const caller = this.devices().find(device => device.id === deviceId)
        if (peer === undefined || caller?.nodeId !== peer || message.as !== undefined) {
          send({ id, error: LINK_FROM_OWNED })
          return
        }
        if (!this.ownedDevice(caller)) {
          send({ id, error: LINK_GUEST })
          return
        }
        const automatic = method === 'nodes.grantOwned' && (values[3] as { automatic?: unknown } | undefined)?.automatic === true
          || method === 'nodes.acceptOwned' && (values[5] as { automatic?: unknown } | undefined)?.automatic === true
        if ((automatic || method === 'nodes.ownedPeers' || method === 'nodes.ownedReady' || method === 'nodes.ownedReply')
          && (!tls || key === undefined || caller.key === undefined || thumbprintOf(key) !== thumbprintOf(caller.key))) {
          send({ id, error: LINK_FROM_OWNED })
          return
        }
        const nodes = this.ctx.get('nodes')
        if (method === 'nodes.ownedReady') {
          if (!this.ownedSockets.has(client)) {
            const rollback = values[0] === OWNED_ROLLBACK_READ
            this.ownedSockets.set(client, { deviceId, address, rollback })
            nodes?.checkOwnedLinks(true)
            if (rollback) this.ctx.emit('nodes/rollback-ready', peer)
          }
          send({ id, result: true })
          return
        }
        if (method === 'nodes.ownedReply') {
          const [request, result, error] = values
          if (typeof request === 'string') this.ownedReplies.get(client)?.get(request)?.(result, typeof error === 'string' ? error : undefined)
          send({ id, result: true })
          return
        }
        if (nodes === undefined || ownedMethod === undefined) {
          send({ id, error: 'Unlock this computer’s key before linking.' })
          return
        }
        void nodes.ownedRequest(ownedMethod, values, caller.account !== undefined, { id: peer, name: caller.name })
          .then(result => send({ id, result: result ?? null }), (error: unknown) => {
            this.ctx.get('log')?.error('remote.call', `remote.ts ${method}`, error)
            send({ id, error: error instanceof Error ? error.message : String(error) })
          })
        return
      }
      if (linkedInferenceMethod(method)) {
        const asking = askingOf(message.as)
        const allowed = method === LINKED_INFERENCE_REQUEST
          ? asking?.for.kind === 'person' && asking.for.device === undefined
          : asking?.for.kind === 'sparky'
        if (peer === undefined || !tls || key === undefined || reachSignal === undefined || !allowed || asking?.scope !== undefined) {
          send({ id, error: 'Use the approved Desktop seat over its encrypted computer link.' })
          return
        }
        void this.receiveLinkedInference(method, values, deviceId, peer, key, reachSignal)
          .then(result => send({ id, result }), (error: unknown) => {
            send({ id, error: error instanceof LinkedInferenceRefused ? error.message : 'The inference reservation is unavailable.' })
          })
        return
      }
      const startedWith = grant
      let permission: ReturnType<RemoteAccess['authorizeLink']> | undefined
      try {
        permission = peer === undefined ? undefined : this.authorizeLink(deviceId, peer, method, values)
      } catch {
        send({ id, error: 'This computer could not check the link’s permission.' })
        return
      }
      if (permission?.error !== undefined) {
        send({ id, error: permission.error })
        return
      }
      if (recoveryCall(method)) {
        const asking = askingOf(message.as)
        if (peer === undefined || !tls || key === undefined || reachSignal === undefined
          || asking?.for.kind !== 'person' || asking.for.device !== undefined || asking.scope !== undefined) {
          send({ id, error: 'Private recovery needs the window on a computer connected by encrypted link.' })
          return
        }
        const identity = thumbprintOf(key)
        const signal = AbortSignal.any([reachSignal, AbortSignal.timeout(50_000)])
        const checkPeer = () => {
          signal.throwIfAborted()
          const device = this.devices().find(each => each.id === deviceId && each.nodeId === peer)
          if (device?.key === undefined || thumbprintOf(device.key) !== identity || device.encryptionKeySigned !== true
            || device.encryptionKey === undefined || device.permission === undefined || !ownComputerLink(device.permission)
            || permissionEnd(device.permission) !== undefined || this.unconfirmed(device) || this.keyMismatches.has(deviceId)) {
            throw new Error('Private recovery needs a current link to one of your computers with a signed encryption key.')
          }
          return { id: peer, name: sayable(device.name) || 'A linked computer', identity, fingerprint: nodeFingerprint(device.key), key: device.encryptionKey }
        }
        const confirm = async (operation: RecoveryOperation, scope: string, computer: RecoveryPeer): Promise<void> => {
          const ask = this.confirmRecoveryAtWindow
          if (ask === undefined) throw new Error('Open Runtime on the computer holding the recovery copy.')
          if (this.reachQueue.size > 0) throw new Error('The recovery computer already has a decision waiting.')
          await this.reachQueue.run(async () => {
            checkPeer()
            if (!(await ask(operation, scope, computer, signal))) throw new Error('The recovery computer did not approve.')
            checkPeer()
          }, signal)
        }
        void receiveRecoveryCall(this.ctx.secrets, this.ctx.nodes.self().id, method, values, checkPeer, confirm)
          .then(result => send({ id, result }), (error: unknown) => {
            send({ id, error: error instanceof Error ? error.message : 'Private recovery did not finish.' })
          })
        return
      }
      if (peer !== undefined && !tls) {
        const mode = method === 'knowledge.sync.read' ? values[3]
          : method === 'knowledge.sync.apply' ? values[4]
          : method === 'knowledge.sync.entries' && (values[3] !== PRIVATE_SCOPE_SYNC_VERSION || values[4] !== undefined) ? values[2]
          : undefined
        if (privateSyncUsesKey(privateSyncAccess(mode))) {
          send({ id, error: PRIVATE_SYNC_REQUIRES_TLS })
          return
        }
      }
      if (accountSupportCalls.has(method) && (!loopback(address) || tls)) {
        send({ id, error: 'Use the paired MCP coordinator on this computer to report with your PerkOS session.' })
        return
      }
      // A linked computer says who is behind each call there, and the call is kept under what that someone could do
      // here. A phone or browser says nothing of the kind: what it may do is what this computer gave it.
      let handlers = api.handlers
      if (peer !== undefined && message.as !== undefined) {
        const asking = askingOf(message.as)
        if (asking === undefined) {
          send({ id, error: NOT_SAID })
          return
        }
        handlers = session.said(asking)
      }
      const handler = method === 'nodes.watchLoad' && peer === undefined
        ? load?.watch ?? (() => false)
        : Object.hasOwn(handlers, method) ? handlers[method] : undefined
      if (handler === undefined) {
        send({ id, error: `Unknown call ${method}.` })
        return
      }
      if (peer !== undefined && method === 'tasks.sendBack' && message.requestId !== undefined) {
        if (!isLinkedRequestId(message.requestId)) {
          send({ id, error: 'Invalid linked request ID.' })
          return
        }
        void this.receiveSendBack(deviceId, message.requestId, values, message.as, handler)
          .then(outcome => send({ id, ...outcome }), (error: unknown) => {
            this.ctx.get('log')?.error('remote.call', `remote.ts ${method}`, error)
            send({ id, error: error instanceof Error ? error.message : String(error) })
          })
        return
      }
      if (peer === undefined) this.usedDevice(deviceId)
      if (mcpDevice) this.agentCalls.set(deviceId, Date.now())
      const invoke = () => timed(`remote.call.${method}`, () => handler(...values))
      const progress = message.reachProgress === true ? () => send({ reachWaiting: id }) : undefined
      Promise.resolve()
        .then(() => {
          if (reachSignal !== undefined) return this.linkCallContext.run({ signal: reachSignal, progress }, invoke)
          if (method === 'nodes.call' && (progress !== undefined || mcpDevice)) return linkedReachProgress.run(progress ?? false, invoke)
          return invoke()
        })
        .then(result => {
          if (peer === undefined) return result
          if (client.readyState !== client.OPEN) return undefined
          const current = grant === startedWith && grant !== undefined && permissionEnd(grant) === undefined
            ? permission! : this.authorizeLink(deviceId, peer, method, values)
          if (current.error !== undefined) throw new Error(current.error)
          return current.filter === undefined ? result : current.filter(result)
        })
        .then(result => send({ id, result: result ?? null }), (error: unknown) => {
          this.ctx.get('log')?.error('remote.call', `remote.ts ${method}`, error)
          send({ id, error: error instanceof Error ? error.message : String(error) })
        })
    })
    client.on('close', code => {
      connection?.abort()
      clearTimeout(resumeTimer)
      recordBootstrap?.(false)
      clearEvents()
      clearTimeout(handshakeTimer)
      const remaining = Math.max((this.online.get(deviceId) ?? 1) - 1, 0)
      const lastSeenAt = remaining === 0 ? this.deviceUse.get(deviceId)?.at ?? this.computerLastHeard.get(deviceId) : undefined
      const lastCallAt = this.agentCalls.get(deviceId)
      if (lastCallAt !== undefined || lastSeenAt !== undefined) {
        try {
          const devices = this.devices()
          if (devices.some(device => device.id === deviceId
            && (lastCallAt !== undefined || (lastSeenAt !== undefined && (device.lastSeenAt ?? 0) < lastSeenAt)))) {
            writeJson(this.devicesFile, devices.map(device => device.id === deviceId ? {
              ...device, ...(lastCallAt === undefined ? {} : { lastCallAt }), ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
            } : device))
          }
          this.agentCalls.delete(deviceId)
          if (remaining === 0) this.computerLastHeard.delete(deviceId)
        } catch (error) {
          this.ctx.get('log')?.error('remote.call', 'remote.ts close', error)
        }
      }
      if (remaining === 0) this.deviceUse.delete(deviceId)
      journal?.disconnect(code === 4401 ? 'revoked' : 'closed')
      load?.dispose()
      if (peer !== undefined) this.ctx.emit('nodes/event', peer, { type: 'activity/link', online: false })
      this.listeners.delete(listener)
      this.ownedSockets.delete(client)
      for (const finish of this.ownedReplies.get(client)?.values() ?? []) finish(undefined, 'The link to that computer was closed.')
      this.release(deviceId)
      this.online.set(deviceId, remaining)
      this.changed()
    })
    if (watched.renewable === true && linked?.pendingRenewal !== undefined) {
      send({ renewLink: linked.pendingRenewal.challenge })
    }
  }

  private async receiveSendBack(deviceId: string, requestId: string, args: unknown[], asking: unknown, handler: Handler): Promise<{ error?: string }> {
    const payload = hash(JSON.stringify([args.slice(0, 2), asking]))
    const key = hash(JSON.stringify([deviceId, requestId]))
    const file = join(this.options.dataDir, 'linked-send-backs', `${key}.json`)
    const running = this.sendBacks.get(key)
    const saved = readJson(file, undefined) as { payload: string; error?: string } | undefined
    const known = running ?? saved
    if (known !== undefined && known.payload !== payload) throw new Error('This request ID already belongs to another send-back.')
    if (running !== undefined) return running.done
    if (saved !== undefined) return { error: saved.error }
    const done = Promise.resolve()
      .then(() => timed('remote.call.tasks.sendBack', () => handler(args[0], args[1], { [LINKED_SEND_BACK]: { requestId, noteId: key } })))
      .then(() => ({}), (error: unknown) => {
        this.ctx.get('log')?.error('remote.call', 'remote.ts tasks.sendBack', error)
        return { error: error instanceof Error ? error.message : String(error) }
      })
      .then(outcome => {
        try { writeJson(file, { payload, ...outcome }) } catch (error) {
          this.ctx.get('log')?.error('remote.call', 'remote.ts send-back receipt', error)
        }
        return outcome
      })
    this.sendBacks.set(key, { payload, done })
    try { return await done } finally { this.sendBacks.delete(key) }
  }

  private authorizeLink(deviceId: string, peerNodeId: string, method: string, args: unknown[]): { error?: string; filter?: (result: unknown) => unknown } {
    if (WORK_CALLS.has(method)) return { error: WORK_PERMISSION }
    const permission = this.devices().find(device => device.id === deviceId)?.permission
    if (permission === undefined) return { error: 'That computer is no longer linked.' }
    const ended = permissionEnd(permission)
    const { action, allowed, filter } = linkCall(this.ctx, permission, method, args, ended)
    if (ended === undefined && allowed) return { filter }
    this.ctx.get('log')?.write('info', 'link.refused', { data: { peerNodeId, action } })
    return { error: ended === undefined ? `This computer is not allowed to ${action} here.` : endMessage(ended) }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const tls = request.socket instanceof TLSSocket
    if (!this.allows(request)) {
      response.writeHead(403).end(tls ? 'Only devices on this network can reach PerkOS Runtime.' : 'Use HTTPS to reach PerkOS Runtime from another device.')
      return
    }
    const url = new URL(request.url ?? '/', 'http://local')
    if (url.pathname === supportApiPath || url.pathname === supportMcpPath) {
      try {
        await serveSupport(request, response, url.pathname, tls)
      } catch {
        if (!response.headersSent) response.writeHead(500, { 'cache-control': 'no-store' })
        response.end()
      }
      return
    }
    if (!tls && request.method === 'POST' && NODE_LINK_POSTS.has(url.pathname) && !plainNodeLinksAllowed()) {
      response.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({ error: ENCRYPTED_NODE_LINK_REQUIRED }))
      return
    }
    if (url.pathname === lending.LENDING_PATH) {
      if (this.lendingListener === undefined) {
        response.writeHead(404, { 'cache-control': 'no-store' }).end()
        return
      }
      await this.lendingListener(request, response, () => {
        const issuer = this.ctx.get('nodes')?.key?.thumbprint
        if (!tls || issuer === undefined) return
        return {
          issuer,
          offer: secret => {
            const invitation = this.lendingInvitation
            if (invitation !== undefined && invitation.id === this.invitations.current()?.id && sameSecret(invitation.secret, secret)) {
              return this.lendingSeats.currentOffer(invitation.offer)
            }
          },
          borrower: () => {
            const device = this.named(request)
            if (this.lendingBorrower(device)) return {
              id: device.id, key: device.key, offer: () => this.lendingSeats.currentOffer(device.lendingOffer),
            }
          },
        }
      })
      return
    }
    if (request.method === 'POST' && url.pathname === TLS_DISCOVERY) {
      const key = this.ctx.get('nodes')?.key
      const nonce = url.searchParams.get('nonce')
      if (nonce === null || !/^[A-Za-z0-9_-]{32}$/.test(nonce)) response.writeHead(400).end()
      else if (key === undefined || this.tlsPort === undefined) response.writeHead(503).end()
      else response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({ key: key.jwk, proof: key.sign(TLS_PROOF, { nonce, port: this.tlsPort }) }))
      return
    }
    // Lets a device tell an unpaired token from a computer it cannot reach.
    // A computer that is known and not served for now (see `unconfirmed`) is answered 403, not 401: unpaired is
    // for good, and it would stop trying; this one keeps trying and is back by itself when the account's list has it.
    if (url.pathname === '/auth') {
      const device = this.named(request)
      const allowed = device !== undefined && !this.unconfirmed(device)
        && (device.nodeId === undefined || (!tls && !deviceRequiresTls(device)))
      if (allowed && device.nodeId === undefined) this.usedDevice(device.id, true)
      const status = allowed ? 204 : device === undefined ? 401 : 403
      response.writeHead(status, { 'cache-control': 'no-store' }).end()
      return
    }
    if (request.method === 'POST' && url.pathname === LINK_END_PATH) {
      this.receiveLinkEnd(request, response)
      return
    }
    if (request.method === 'POST' && url.pathname === '/ticket') {
      const token = this.bearer(request)
      const device = this.deviceOf(token, tls)
      const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' }
      if (device === undefined) {
        const grant = tls ? request.headers[LINK_GRANT] : undefined
        const tokenGrant = token === undefined ? undefined : grantId(hash(token))
        const ended = token === undefined ? undefined : this.linkEnds.active().find(note => note.grant === tokenGrant || note.grant === grant)
        response.writeHead(401, { ...headers, ...(ended === undefined ? {} : { [LINK_ENDED]: ended.proof }) }).end(JSON.stringify({ error: 'This device is not paired.' }))
      } else if (this.unconfirmed(device)) response.writeHead(403, headers).end(JSON.stringify({ error: 'This link is paused until the PerkOS Cloud account can be checked.' }))
      else {
        try {
          const admitted = this.admitTicket(request, device)
          response.writeHead('error' in admitted ? 403 : 200, headers).end(JSON.stringify(admitted))
        } catch (error) {
          this.ctx.get('log')?.error('remote.call', 'remote.ts ticket', error)
          response.writeHead(500, headers).end(JSON.stringify({ error: 'Could not open the link. Try again.' }))
        }
      }
      return
    }
    if (request.method === 'POST' && ['/pair/computer', '/pair/computer/finish', '/pair/computer/status'].includes(url.pathname)) {
      await this.pairComputer(request, response, url.pathname)
      return
    }
    if (request.method === 'POST' && url.pathname === '/pair') {
      await this.pairDevice(request, response)
      return
    }
    if (request.method === 'POST' && (url.pathname === '/pair/account' || url.pathname === '/pair/account/finish')) {
      await this.linkByAccount(request, response, url.pathname === '/pair/account/finish')
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405).end()
      return
    }
    this.serveFile(url.pathname, response)
  }

  private receiveLinkEnd(request: IncomingMessage, response: ServerResponse): void {
    const grant = request.headers[LINK_GRANT]
    const proof = request.headers[LINK_ENDED]
    if (typeof grant !== 'string' || !/^[0-9a-f]{64}$/.test(grant) || typeof proof !== 'string' || proof.length > LEGACY_PROOF_MAX_CHARS) {
      response.writeHead(400).end()
      return
    }
    const device = this.devices().find(each => each.nodeId !== undefined && deviceGrant(each) === grant)
    const from = device?.nodeId
    const nodes = this.ctx.get('nodes')
    const to = nodes?.self().id
    if (device !== undefined && from !== undefined) {
      if (to === undefined || !verifiesEnd(proof, device.key, { from, to, grant })) {
        response.writeHead(403).end()
        return
      }
      this.removeDevice(device.id)
      heardLinkEnd(this.ctx, device.name, from, request.headers[LINK_END_DELIVERY] === 'told-now' ? 'told-now' : 'told-at-next-contact')
    }
    // Retrying after a lost response is harmless, even if a new invitation was approved meanwhile.
    const key = nodes?.key
    response.writeHead(204, {
      'cache-control': 'no-store',
      ...(key === undefined ? {} : { [LINK_END_ACK]: acknowledgeEnd(key, grant, proof) }),
    }).end()
  }

  private async pairComputer(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
    const json = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
    }
    try {
      let raw = ''
      for await (const chunk of request) {
        raw += String(chunk)
        if (raw.length > MAX_BODY) return json(413, { error: 'Too long.' })
      }
      const nodes = this.ctx.get('nodes')
      const [status, body] = this.invitations.exchange(path, objectOf(JSON.parse(raw)), nodes?.key,
        nodes?.self(), request.socket.remoteAddress ?? '', id => this.devices().some(device => device.id === id),
        request.socket instanceof TLSSocket, this.tlsPort)
      json(status, body)
    } catch {
      json(400, { error: 'That computer could not accept the link exchange.' })
    }
  }

  private async pairDevice(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const json = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
    }
    let body = ''
    for await (const chunk of request) {
      body += String(chunk)
      if (body.length > MAX_BODY) {
        json(413, { error: 'Too long.' })
        return
      }
    }
    let mcp = false
    let code = ''
    let name = ''
    try {
      const parsed = objectOf(JSON.parse(body))
      if (parsed.node !== undefined) {
        json(403, { error: 'Use a computer invitation to link a computer.' })
        return
      }
      mcp = parsed.mcp === true && loopback(request.socket.remoteAddress)
      code = typeof parsed.code === 'string' ? parsed.code.trim() : ''
      name = typeof parsed.name === 'string' ? parsed.name.trim().slice(0, 60) : ''
    } catch {
      json(400, { error: 'Send the code as JSON.' })
      return
    }
    if (code.startsWith('agent-')) {
      if (!mcp) {
        return json(403, { error: 'Use this invitation from an MCP client on this computer.' })
      }
      const key = hash(code)
      const invitation = this.agentInvitations.get(key)
      if (invitation?.used) return json(410, { error: 'This invitation was already used. Copy a new invitation prompt in Settings.' })
      if (invitation === undefined || invitation.expiresAt <= Date.now()) {
        return json(410, { error: 'This invitation is expired or invalid. Copy a new invitation prompt in Settings.' })
      }
      const project = invitation.projectId === undefined ? undefined : this.ctx.projects.project(invitation.projectId)
      if (invitation.permission === 'work' && project === undefined) {
        return json(410, { error: 'The invited project no longer exists. Copy a new invitation prompt in Settings.' })
      }
      let admitted: ReturnType<RemoteAccess['letIn']>
      try {
        admitted = this.letIn(name || 'Local agent', undefined, true, invitation)
      } catch (error) {
        this.ctx.get('log')?.error('remote.call', 'remote.ts pairDevice', error)
        return json(500, { error: 'PerkOS could not save the agent connection. Try pairing again.' })
      }
      if ('error' in admitted) return json(403, admitted)
      invitation.used = true
      this.changed()
      return json(200, admitted)
    }

    const pairing = this.pairing
    if (pairing === undefined || pairing.expiresAt <= Date.now()) {
      return json(410, { error: 'There is no open code. Open a new one on the computer, in Settings, under Devices.' })
    }
    if (!sameSecret(pairing.code, code)) {
      pairing.tries += 1
      if (pairing.tries >= PAIR_TRIES) this.pairing = undefined
      this.changed()
      return json(401, { error: pairing.tries >= PAIR_TRIES ? 'Too many wrong codes. Open a new one on the computer.' : 'That code does not match.' })
    }
    this.pairing = undefined
    const admitted = this.letIn(name, undefined, mcp)
    if ('error' in admitted) return json(403, admitted)
    this.changed()
    json(200, admitted)
  }

  /**
   * Let a device in: give it its own token and write it down.
   * @returns what it is answered: its token, and which node this is.
   */
  private scopeAgentBuilders(pending?: Device): void {
    const projects = this.ctx.get('projects')
    const nodeId = this.ctx.get('nodes')?.self().id
    if (projects === undefined || nodeId === undefined || this.updatingAgentProjects) return
    const scopes = new Map(this.devices().map(device => [device.id, device.workProjectId]))
    if (pending !== undefined) scopes.set(pending.id, pending.workProjectId)
    const bots = this.ctx.bots.list().filter(bot => bot.runtime === 'session' && scopes.get(bot.model) !== undefined)
    if (bots.length === 0) return
    this.updatingAgentProjects = true
    try {
      for (const project of projects.list()) {
        const current = project.excludedBuildAgents ?? []
        const missing = bots.filter(bot => bot.orgId === project.orgId && scopes.get(bot.model) !== project.id)
          .map(bot => nodeId + ':' + bot.id).filter(id => !current.includes(id))
        if (missing.length > 0) projects.update(project.id, { excludedBuildAgents: [...current, ...missing] })
      }
    } finally {
      this.updatingAgentProjects = false
    }
  }

  private letIn(name: string, node?: { id: string; key: PublicJwk; permission: LinkPermission; accountId?: string; invitationId?: string; tls: boolean; introduced?: boolean },
    mcp = false, invitation?: { permission: AgentPermission; projectId?: string }): { deviceId: string; token: string; node?: unknown; key?: PublicJwk; permission?: LinkPermission } | { error: string } {
    const devices = this.devices()
    const replaced = node === undefined ? [] : devices.filter(each => each.nodeId === node.id)
    if (replaced.some(each => this.refusesKey(each, node?.key))) return { error: KEY_CHANGED }
    const token = randomBytes(32).toString('base64url')
    const device: Device = { id: randomUUID(), name: name || 'A device', tokenHash: hash(token), pairedAt: Date.now() }
    if (node !== undefined) {
      device.nodeId = node.id
      device.key = node.key
      device.permission = node.permission
      if (node.invitationId !== undefined) {
        device.invitationId = node.invitationId
        if (this.lendingInvitation?.id === node.invitationId) device.lendingOffer = this.lendingInvitation.offer
      }
      device.proofRequired = true
      if (node.introduced === true) device.introduced = true
      if (node.tls || replaced.some(each => each.tlsRequired === true)) device.tlsRequired = true
      if (replaced.some(each => each.encrypted === true)) device.encrypted = true
      if (node.accountId !== undefined) device.account = { deviceId: node.accountId, checkedAt: Date.now() }
    } else device.scope = invitation === undefined || invitation.permission === 'view' ? 'view' : 'coordinate'
    if (mcp) device.mcp = true
    if (invitation !== undefined) device.invitedAgent = true
    if (mcp && invitation?.permission === 'coordinate') {
      const account = this.ctx.get('account')?.supportAccount()
      if (account !== undefined) device.supportAccount = account
    }
    if (invitation?.permission === 'work') {
      device.buildTasks = true
      device.workProjectId = invitation.projectId
    }
    const gone = new Set(replaced.map(each => each.id))
    const project = device.workProjectId === undefined ? undefined : this.ctx.projects.project(device.workProjectId)
    const bot = project === undefined ? undefined : this.ctx.bots.create({
      name: device.name, role: 'builder', runtime: 'session', model: device.id, instructions: '', orgId: project.orgId,
    })
    try {
      if (bot !== undefined) this.scopeAgentBuilders(device)
      writeJson(this.devicesFile, [...devices.filter(each => !gone.has(each.id)), device])
    } catch (error) {
      if (bot !== undefined) this.ctx.bots.remove(bot.id)
      throw error
    }
    for (const old of replaced) {
      this.freshOwned.delete(old.id)
      this.keyMismatches.delete(old.id)
      for (const client of this.sockets.clients) {
        if ((client as WebSocket & { deviceId?: string }).deviceId === old.id) client.close(4401, 'Linked again')
      }
    }
    const own = this.ctx.get('nodes')
    const self = own?.self()
    const grant = node?.permission
    const identity = self === undefined || grant === undefined || fullShare(grant)
      ? self : { id: self.id, name: self.name, ...versionForLink(self, grant.may.includes('see state') && permissionEnd(grant) === undefined) }
    return { token, deviceId: device.id, permission: device.permission, ...(identity === undefined ? {} : { node: identity }),
      ...(node === undefined || own?.key === undefined ? {} : { key: own.key.jwk }) }
  }

  /**
   * Link another computer of the same PerkOS account, with no code.
   *
   * A code proves a person stood at both computers. Two computers signed in to the same account can prove the
   * same thing to each other: each shows the sign-in service's statement that it belongs to the account, and
   * signs a number the other just made up with the key that statement names. A copied statement is of no use
   * without the key, and a signature cannot be used again, because the number is new each time.
   *
   * It takes two requests. The first shows the other computer's statement and its number; this computer
   * answers with its own statement, its signature over that number, and a number of its own. The second brings
   * the other computer's signature over that and its committed share, then waits for local approval.
   *
   * @param finish - true for the second request.
   */
  private async linkByAccount(request: IncomingMessage, response: ServerResponse, finish: boolean): Promise<void> {
    const json = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
    }
    const asked = Date.now()
    this.linkAsks = this.linkAsks.filter(at => asked - at < 60_000)
    if (this.linkAsks.length >= LINK_ASKS_PER_MINUTE) {
      request.resume()
      json(429, { error: 'That computer was asked to link too many times. Try again in a minute, or ask for an invitation.' })
      return
    }
    this.linkAsks.push(asked)
    let raw = ''
    for await (const chunk of request) {
      raw += String(chunk)
      // A statement and a key are longer than a code.
      if (raw.length > MAX_BODY * 2) {
        json(413, { error: 'Too long.' })
        return
      }
    }
    let sent: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')
      sent = parsed as Record<string, unknown>
    } catch {
      json(400, { error: 'Send the link as JSON.' })
      return
    }
    const account = this.ctx.get('account')
    const own = account === undefined ? undefined : await account.linking(true)
    if (account === undefined || own === undefined) {
      json(409, { error: NOT_LINKED['signed-out'] })
      return
    }
    const now = Date.now()
    for (const [id, waiting] of this.linking) if (waiting.expiresAt <= now) this.linking.delete(id)

    if (finish) {
      const id = typeof sent['challenge'] === 'string' ? sent['challenge'] : ''
      const waiting = this.linking.get(id)
      // One try: whoever answers wrong starts over.
      this.linking.delete(id)
      if (waiting === undefined) {
        json(410, { error: 'That link ran out. Start it again.' })
        return
      }
      const said = signedBy(sent['proof'], waiting.peer.jwk, LINK_PROOF)
      if (said === undefined || said['use'] !== 'perkos-link' || said['nonce'] !== waiting.nonce || said['from'] !== waiting.peer.deviceId || said['to'] !== own.deviceId) {
        json(401, { error: 'This computer could not prove it holds its key. Nothing was linked.' })
        return
      }
      try {
        if (waiting.exchange === undefined || said.proves !== true) throw new Error()
        const { channel, payload } = waiting.exchange.finish(objectOf(sent.exchange))
        const info = { ...payload, nodeId: waiting.peer.nodeId, name: waiting.peer.name }
        const permission = this.grantTo(waiting.peer.nodeId ?? '') ?? this.fullPermission()
        const pending = this.invitations.queue(id, channel, waiting.peer.jwk, info, request.socket.remoteAddress ?? '',
          permission, this.ctx.get('nodes')?.self(), own.key, request.socket instanceof TLSSocket, waiting.peer.deviceId)
        if (pending === undefined) return json(429, { error: 'That computer has too many link requests.' })
        json(202, pending)
      } catch {
        json(400, { error: 'That computer could not accept the link exchange.' })
      }
      return
    }

    const nonce = sent['nonce']
    if (typeof nonce !== 'string' || nonce.length < 16 || nonce.length > 128) {
      json(400, { error: 'Send a number to sign.' })
      return
    }
    const peer = await account.peer(sent['certificate'], sent['jwk'])
    if ('refused' in peer) {
      json(403, { error: NOT_LINKED[peer.refused] })
      return
    }
    if (peer.deviceId === own.deviceId) {
      json(400, { error: 'That is this computer.' })
      return
    }
    if (this.linking.size >= LINKS_WAITING) {
      json(429, { error: 'That computer has too many links waiting. Try again in a minute.' })
      return
    }
    const challenge = randomBytes(16).toString('base64url')
    const mine = randomBytes(32).toString('base64url')
    let exchange: ReturnType<typeof answerExchange> | undefined
    if (sent.exchange !== undefined) {
      try {
      exchange = answerExchange(own.key, challenge, objectOf(sent.exchange), this.tlsPort)
        if (thumbprintOf(exchange.peer) !== thumbprintOf(peer.jwk)) throw new Error()
      } catch {
        return json(400, { error: 'This computer could not verify the link exchange.' })
      }
    }
    this.linking.set(challenge, { peer, nonce: mine, expiresAt: now + LINK_TTL_MS, exchange })
    json(200, {
      challenge,
      exchange: exchange?.answer,
      certificate: own.certificate,
      jwk: own.key.jwk,
      nonce: mine,
      // This computer's signature over the other one's number: it holds the key its statement names.
      proof: own.key.sign(LINK_PROOF, { use: 'perkos-link', nonce, from: own.deviceId, to: peer.deviceId, iat: Math.floor(now / 1000) }),
    })
  }

  private serveFile(pathname: string, response: ServerResponse): void {
    const root = resolve(this.options.webRoot)
    const index = join(root, 'index.html')
    if (!existsSync(index)) {
      response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' }).end('PerkOS Runtime has no built window to serve yet. Run `npm run build` on the computer.')
      return
    }
    let decoded = '/'
    try {
      decoded = decodeURIComponent(pathname)
    } catch {
      // A malformed path is served the window, like any unknown path.
    }
    const candidate = resolve(root, `.${decoded}`)
    const inside = candidate === root || candidate.startsWith(`${root}${sep}`)
    const file = inside && existsSync(candidate) && statSync(candidate).isFile() ? candidate : index
    const type = TYPES[extname(file)] ?? 'application/octet-stream'
    response.writeHead(200, {
      'content-type': type,
      'cache-control': file === index ? 'no-store' : 'public, max-age=3600',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    })
    createReadStream(file).pipe(response)
  }
}
