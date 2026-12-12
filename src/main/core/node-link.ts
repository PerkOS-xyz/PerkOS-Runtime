/**
 * The connection from this computer to a linked computer's PerkOS Runtime: the
 * same WebSocket and API the person's other devices use, kept up across bad
 * networks. It reconnects with growing pauses, asks for the events it missed,
 * and treats a silent socket as a dead one.
 */
import { applyBoardEvent, BOARD_VERSION, type BoardSnapshot } from '../../shared/board-events'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { request } from 'node:https'
import { KEY_CHANGED, NodeKey, TICKET_NONCE, TICKET_PROOF, offeredEncryptionKey, publicJwk, readLinkSecret, signedBy, thumbprintOf, type EncryptionKeyRefusal, type LinkCredentials, type PublicJwk } from './node-key'
import { LINK_ENDED, LINK_GRANT, type EndDelivery } from './link-ended'
import { LENDING_GRANTS_HEADER, verifiesLendingGrant } from './lending-grant'
import { callLendingDesk } from '../plugins/lending'
import { WebSocket } from 'ws'
import type { CoreEvent, EncryptionPublicJwk, LendingDeskCalls, LendingGrant, LendingGrantUpdate } from '../../shared/contract'
import { AT_THE_WINDOW, BY_ITSELF, type Asking } from '../../shared/initiator'
import { heartbeatExpired, LINK_EVENT_CHARS, LINK_EVENT_CHUNKS, LINK_LAG_ALLOWANCE_MS, linkedTimeout, waitsForLinkReach } from '../../shared/linked-timeout'
import { BOARD_RESUME_HEADER, linkHandshake, PEER_LINK_HEADER, type LinkEnd, type LinkHandshake } from './peer-link-journal'
import { timed } from './perf'
import { ENCRYPTED_NODE_LINK_REQUIRED, plainNodeLinksAllowed } from './link-retirement'
import { readJson, writeJson } from './store'
import { MAIN_TEST_CALL, MAIN_TEST_RUN_MS } from './main-test-call'
import { LINKED_INFERENCE_REQUEST, linkedInferenceMethod } from '../../shared/linked-inference'
import { discoverTls, linkTlsDetails, PinnedLinkAgent, tlsAddress, WrongComputer, type LinkTlsDetails } from './link-tls'

/** The other computer ticks every 10 s; this long without a word means the socket died. */
const SILENCE_MS = 25_000
const WATCH_MS = 5_000
const RETRY_MIN_MS = 800
const RETRY_MAX_MS = 15_000
const POSITION_SAVE_MS = 5_000
/** The longest a call may take before it fails. */
const CALL_MS = 60_000

/** Relay confirmation progress to the outer call, or keep its fixed deadline if it cannot receive progress. */
export const linkedReachProgress = new AsyncLocalStorage<(() => void) | false>()
export const LINK_RENEW_HEADER = 'x-perkos-link-renew'
export const LINK_RENEW_VERSION = '2'
export const LINK_RENEW_CALL = 'link.renew'
export type BorrowedTaskCall = 'lend.submit' | 'lend.status' | 'lend.result' | 'lend.cancel' | 'lend.outcome'

export interface LinkEvents {
  /** The new connection has yet to confirm its sharing permissions. */
  awaitingShare?(): void
  /** The link opened or closed. */
  state(open: boolean, encrypted?: boolean, tls?: LinkTlsDetails): void
  connected?(handshake?: LinkHandshake): void
  disconnected?(reason: LinkEnd): void
  permissionEnded?(at: number | null): void
  lendingGrant?(update: LendingGrantUpdate): void
  share?(share: Extract<CoreEvent, { type: 'link/share' }>['share']): boolean
  /** An event from the other computer, once, in order. */
  event(event: CoreEvent, snapshot?: BoardSnapshot): void
  /** The other computer could not replay what was missed (too much, or it restarted): reload what shows from it. */
  reset(sharingChanged?: true): void
  /** The other computer no longer knows this one. The link stops. */
  unpaired(): void
  ended?(proof: unknown, delivery: EndDelivery): boolean
  /** The other computer knows this one and did not take its proof that it holds its key. The link keeps trying. */
  refused?(reason: string): void
  /** The socket reported an error (a dropped network, a refused connection): the link retries by itself. */
  failed?(error: Error): void
  wrongComputer?(shown?: PublicJwk): void
}

export interface LinkOptions {
  /**
   * Sign a proof that this computer holds its key for one request.
   * @returns the value of the `DPoP` header, or undefined when this computer has no key.
   */
  prove?: (request: { method: string; url: string }) => Promise<string | undefined>
  /** Check the key proved in the ticket response, or the absence of one on older computers. */
  acceptKey?: (key: PublicJwk | undefined) => boolean
  /** Remember a verified key when the socket opens. */
  learnKey?: (key: PublicJwk) => void
  encryptionKey?: () => EncryptionPublicJwk | undefined
  /** This computer's encryption key signed with its identity key, sent with the key. */
  encryptionKeySignature?: () => string | undefined
  /** Save the other computer's encryption key; `unsigned` when an older computer sent it with no signature. */
  learnEncryptionKey?: (key: EncryptionPublicJwk, unsigned: boolean) => void
  /** The other computer sent an encryption key whose signature cannot be checked or does not check. */
  refuseEncryptionKey?: (key: EncryptionPublicJwk, reason: EncryptionKeyRefusal) => void
  pin?: () => { key?: PublicJwk; tlsRequired?: boolean; tlsPort?: number }
  requireTls?: (port: number) => void
  renewal?: { peerId: string; grant: string; key: () => NodeKey | undefined; save: (secret: string) => Promise<void> }
  retryMinMs?: number
  retryMaxMs?: number
  silenceMs?: number
  positionFile?: string
  version?: () => string | undefined
  computerName?: () => string | undefined
}

interface Message {
  seq?: number
  event?: CoreEvent
  peerLink?: { version?: string; at?: number; queuedCalls?: boolean; exactReviewSendBack?: boolean; encryptionKey?: unknown; encryptionKeySignature?: unknown }
  eventChunk?: string
  lastChunk?: boolean
  permissionEnded?: number | null
  lendingGrant?: LendingGrantUpdate
  linkEnded?: unknown
  renewLink?: unknown
  hello?: { seq: number; boot?: string }
  boardResume?: string[]
  reset?: boolean
  boot?: string
  tick?: number
  reachWaiting?: number
  id?: number
  result?: unknown
  error?: string
}

/** Failed to deliver a call or receive its reply. A remote refusal is a plain Error. */
export class LinkUnavailable extends Error {}

export class NodeLink {
  private socket: WebSocket | undefined
  private readonly boards = new Map<string, BoardSnapshot>()
  private lastSeq = 0
  private boot: string | undefined
  private heard = 0
  private attempt = 0
  private retry: NodeJS.Timeout | undefined
  private watchdog: NodeJS.Timeout | undefined
  private positionSave: NodeJS.Timeout | undefined
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; reachProgress?: () => void }>()
  private stopped = false
  private round = 0
  private closeLink?: (reason: LinkEnd) => void
  private callQueueSupported?: boolean
  private exactReviewSupported = false
  private credentials: LinkCredentials
  private renewing?: Promise<void>

  get supportsQueuedCalls(): boolean | undefined {
    return this.open ? this.callQueueSupported : undefined
  }

  get supportsExactReviewSendBack(): boolean {
    return this.open && this.exactReviewSupported
  }

  /**
   * @param url - the other computer's address, such as http://100.64.0.2:3170.
   * @param credentials - this computer's saved token and any link key, optionally already decoded.
   * @param on - where the link reports.
   * @param options - pauses, for tests.
   */
  constructor(private readonly url: string, credentials: string | LinkCredentials, private readonly on: LinkEvents, private readonly options: LinkOptions = {}) {
    this.credentials = typeof credentials === 'string' ? readLinkSecret(credentials) : credentials
    if (options.positionFile === undefined) return
    const saved = readJson(options.positionFile, undefined) as { seq: number; boot: string } | undefined
    if (saved !== undefined) {
      this.lastSeq = saved.seq
      this.boot = saved.boot
    }
  }

  private savePosition(): void {
    clearTimeout(this.positionSave)
    this.positionSave = undefined
    if (this.options.positionFile !== undefined && this.boot !== undefined) {
      writeJson(this.options.positionFile, { seq: this.lastSeq, boot: this.boot })
    }
  }

  private schedulePositionSave(): void {
    if (this.positionSave !== undefined || this.options.positionFile === undefined || this.boot === undefined) return
    this.positionSave = setTimeout(() => this.savePosition(), POSITION_SAVE_MS)
    this.positionSave.unref()
  }

  /** @returns whether calls can go now. */
  get open(): boolean {
    return this.socket?.readyState === WebSocket.OPEN && (plainNodeLinksAllowed() || !this.socket.url.startsWith('ws:'))
  }

  get encrypted(): boolean {
    return this.open && this.socket?.url.startsWith('wss:') === true
  }

  boardSnapshots(): Iterable<BoardSnapshot> {
    return this.boards.values()
  }

  /** Connect, and stay connected until `stop`. */
  start(): void {
    this.stopped = false
    let checkedAt = performance.now()
    this.watchdog = setInterval(() => {
      const now = performance.now()
      if (!plainNodeLinksAllowed() && this.socket?.url.startsWith('ws:')) {
        this.closeLink?.('session-restarted')
      } else if (this.open && heartbeatExpired(now - this.heard, this.options.silenceMs ?? SILENCE_MS, now - checkedAt - WATCH_MS)) {
        this.closeLink?.('silence')
      }
      checkedAt = now
    }, WATCH_MS)
    this.watchdog.unref()
    this.connect()
  }

  /** Try again now instead of after the current pause, such as when the network comes back. */
  wake(): void {
    if (this.stopped || this.socket !== undefined || this.retry === undefined) return
    clearTimeout(this.retry)
    this.retry = undefined
    this.attempt = 0
    this.connect()
  }

  /** Close the link and fail the calls still waiting. */
  stop(): void {
    this.stopped = true
    if (this.positionSave !== undefined) this.savePosition()
    if (this.retry !== undefined) clearTimeout(this.retry)
    if (this.watchdog !== undefined) clearInterval(this.watchdog)
    this.retry = undefined
    this.watchdog = undefined
    this.closeLink?.('stopped')
    this.failPending('The link to that computer was closed.')
  }

  /**
   * Call a method of the other computer's API.
   * @param method - such as `chats.send`.
   * @param args - its arguments.
   * @param asking - who is behind the call here. The other computer keeps the call under what they could do at it.
   * Saying nothing is taken there as a computer asking, with all a computer may do: so it is never left out by
   * oversight, only passed as undefined on purpose, for a message that waited since before computers said who asks.
   * @returns what it returned; rejects with its error, or when the link is down.
   */
  async call<T>(method: string, args: unknown[], asking: Asking | undefined, requestId?: string): Promise<T> {
    return timed('NodeLink.call', async () => this.callSocket<T>(method, args, asking, requestId))
  }

  /** Use the same authenticated link for the fixed lending desk without exposing its credentials. */
  async borrowTask<M extends BorrowedTaskCall>(grant: LendingGrant, method: M, args: LendingDeskCalls[M]['args'],
    signal?: AbortSignal): Promise<LendingDeskCalls[M]['result']> {
    signal?.throwIfAborted()
    const socket = this.socket
    const lender = this.options.pin?.().key
    const holder = this.options.renewal?.key()
    if (socket === undefined || !this.encrypted || this.renewing !== undefined || lender === undefined || holder === undefined) {
      throw new LinkUnavailable('The lending desk needs an active encrypted computer link.')
    }
    if (!verifiesLendingGrant(grant, lender) || grant.holder !== holder.thumbprint || args.grantId !== grant.id) {
      throw new Error('The lending grant does not match this computer link.')
    }
    const origin = new URL(socket.url)
    origin.protocol = 'https:'
    const { token } = this.credentials
    const result = await callLendingDesk({ address: origin.origin, lender, borrower: { token, key: holder } }, method, args, grant, signal)
    signal?.throwIfAborted()
    const pin = this.options.pin?.().key
    if (this.socket !== socket || !this.encrypted || this.renewing !== undefined || this.credentials.token !== token
      || pin === undefined || thumbprintOf(pin) !== grant.issuer || this.options.renewal?.key()?.thumbprint !== grant.holder) {
      throw new LinkUnavailable('The computer link changed during the lending call.')
    }
    return result
  }

  /** Use the pinned socket directly. Inference reservations never wait in the outbox. */
  async callLinkedInference(method: string, args: unknown[]): Promise<unknown> {
    if (!linkedInferenceMethod(method)) throw new Error('Unknown linked inference call.')
    const socket = this.socket
    const peer = this.options.pin?.().key
    const local = this.options.renewal?.key()?.thumbprint
    if (socket === undefined || !this.encrypted || this.renewing !== undefined || peer === undefined || local === undefined) {
      throw new LinkUnavailable('Linked inference requires a connected encrypted computer link.')
    }
    const { token } = this.credentials
    const result = await this.callSocket(method, args, method === LINKED_INFERENCE_REQUEST ? AT_THE_WINDOW : BY_ITSELF, undefined)
    const current = this.options.pin?.().key
    if (this.socket !== socket || !this.encrypted || this.renewing !== undefined || this.credentials.token !== token
      || current === undefined || thumbprintOf(current) !== thumbprintOf(peer) || this.options.renewal?.key()?.thumbprint !== local) {
      throw new LinkUnavailable('The computer link changed during the inference request.')
    }
    return result
  }

  private async callSocket<T>(method: string, args: unknown[], asking: Asking | undefined, requestId: string | undefined): Promise<T> {
    const socket = this.socket
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw new LinkUnavailable('Not connected.')
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(Object.assign(new LinkUnavailable(linkedTimeout(this.options.computerName?.() ?? this.url)), { name: 'TimeoutError' }))
      }, CALL_MS + LINK_LAG_ALLOWANCE_MS + (method === MAIN_TEST_CALL ? MAIN_TEST_RUN_MS : 0))
      timer.unref()
      const forwardProgress = linkedReachProgress.getStore()
      const reachProgress = forwardProgress !== false && waitsForLinkReach(method) ? () => {
        timer.refresh()
        forwardProgress?.()
      } : undefined
      this.pending.set(id, { resolve: value => resolve(value as T), reject, timer, reachProgress })
      try {
        socket.send(JSON.stringify({ id, method, args, as: asking, requestId, reachProgress: reachProgress === undefined ? undefined : true }), error => {
          if (!error || !this.pending.delete(id)) return
          clearTimeout(timer)
          reject(new LinkUnavailable(error.message))
        })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  activity(event: CoreEvent): void {
    if (this.open) this.socket?.send(JSON.stringify({ activity: event }))
  }

  /**
   * @param key - what lets this computer in: a ticket, or on an older version there, the token itself.
   * @returns the address of the other computer's socket.
   */
  private target(key: { ticket: string } | { token: string }, base: string): string {
    const target = new URL('/ws', base)
    target.searchParams.set('boardVersion', String(BOARD_VERSION))
    target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:'
    if ('ticket' in key) target.searchParams.set('ticket', key.ticket)
    else target.searchParams.set('token', key.token)
    if (this.boot !== undefined) {
      target.searchParams.set('since', String(this.lastSeq))
      target.searchParams.set('boot', this.boot)
    }
    return target.toString()
  }

  /**
   * Ask the other computer for a ticket that opens one connection. The token goes in a header and never in the
   * address, where logs would keep it.
   * @returns the ticket; the token for a computer on a version that has no tickets yet; `unpaired` when that
   *   computer no longer knows this one; why, when it knows this one and did not take its proof; undefined when it
   *   did not answer.
   */
  private async admission(base: string, agent?: PinnedLinkAgent): Promise<{ ticket: string; key?: PublicJwk } | { token: string } | { refused: string } | { ended: string } | 'unpaired' | undefined> {
    const page = new URL('/ticket', base)
    if (page.protocol === 'http:' && !plainNodeLinksAllowed()) return { refused: ENCRYPTED_NODE_LINK_REQUIRED }
    const { token, key: linkKey } = this.credentials
    if (linkKey !== undefined && agent === undefined) return undefined
    const nonce = randomBytes(24).toString('base64url')
    const renewal = this.options.renewal
    // Silent: without a proof the ticket is asked for plainly, and a refusal comes back as `refused`.
    const proof = linkKey === undefined ? await this.options.prove?.({ method: 'POST', url: page.toString() }).catch(() => undefined)
      : linkKey.proof({ method: 'POST', url: page.toString(), for: renewal?.peerId, accessToken: token })
    const headers = { authorization: `Bearer ${token}`, [TICKET_NONCE]: nonce, ...(proof === undefined ? {} : { dpop: proof }),
      ...(linkKey !== undefined && renewal !== undefined ? { [LINK_GRANT]: renewal.grant } : {}) }
    const answer = agent === undefined
      ? await fetch(page, { method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(15_000) })
      : await this.pinnedTicket(page, agent, headers)
    if (answer.status === 401) {
      const ended = answer.headers.get(LINK_ENDED)
      return ended === null ? 'unpaired' : { ended }
    }
    if (answer.status === 404 || answer.status === 405) return agent === undefined ? { token } : undefined
    // Silent: a body that is not JSON has no ticket, which is answered as no ticket below.
    const body = await answer.json().catch(() => ({})) as { ticket?: unknown; error?: unknown; proof?: unknown; key?: unknown; keyProof?: unknown }
    // Known there, and its proof not taken: said, so the person is not left with a link that only looks away.
    if (body === null || typeof body !== 'object') return undefined
    if (answer.status === 403 && body.proof === true && typeof body.error === 'string') return { refused: body.error }
    if (!answer.ok || typeof body.ticket !== 'string') return undefined
    const key = publicJwk(body.key)
    if (body.key !== undefined || body.keyProof !== undefined) {
      const claims = key === undefined ? undefined : signedBy(body.keyProof, key, TICKET_PROOF)
      if (claims?.['nonce'] !== nonce || claims['ticket'] !== body.ticket) return { refused: KEY_CHANGED }
    }
    return { ticket: body.ticket, ...(key === undefined ? {} : { key }) }
  }

  /** Keep the signed end notice header on ticket replies, including over TLS. */
  private async pinnedTicket(page: URL, agent: PinnedLinkAgent, headers: Record<string, string>): Promise<Response> {
    const incoming = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = request(page, { method: 'POST', agent, headers, signal: AbortSignal.timeout(15_000) }, resolve)
      outgoing.on('error', reject)
      outgoing.end()
    })
    const status = incoming.statusCode ?? 502
    const chunks: Buffer[] = []
    let length = 0
    for await (const chunk of incoming as AsyncIterable<Buffer>) {
      length += chunk.length
      if (length > 256 * 1024) throw new Error('The encrypted link response was too large.')
      chunks.push(chunk)
    }
    const ended = incoming.headers[LINK_ENDED]
    const body = status === 204 || status === 205 || status === 304 ? null : new Uint8Array(Buffer.concat(chunks))
    return new Response(body, { status, headers: typeof ended === 'string' ? { [LINK_ENDED]: ended } : undefined })
  }

  private connect(): void {
    if (this.stopped) return
    // Only the latest try dials: a link stopped and started again while one was asking must not open twice.
    const round = ++this.round
    const current = (): boolean => !this.stopped && round === this.round
    const attempt = async (): Promise<void> => {
      if (this.renewing !== undefined) await this.renewing
      if (!current()) return
      const pin = this.options.pin?.()
      let expected = pin?.key
      if (expected === undefined && pin?.tlsRequired === true) return this.schedule()
      let base = this.url
      let agent: PinnedLinkAgent | undefined
      let learnedPort: number | undefined
      const encryptedAdmission = (key: PublicJwk, port: number) => {
        if (pin?.key === undefined) learnedPort = port
        else this.options.requireTls?.(port)
        base = tlsAddress(this.url, port)
        agent = new PinnedLinkAgent(key)
        return this.admission(base, agent)
      }
      const discover = async (key: PublicJwk, previousPort?: number) => {
        const port = await discoverTls(this.url, key)
        if (!current()) return undefined
        if (port !== undefined && port !== previousPort) return encryptedAdmission(key, port)
        if (pin?.tlsRequired === true || previousPort !== undefined) throw new Error('The encrypted link port is unavailable.')
        return this.admission(this.url)
      }
      let key
      if (expected !== undefined && pin?.tlsPort !== undefined) {
        try {
          key = await encryptedAdmission(expected, pin.tlsPort)
        } catch (error) {
          if (error instanceof WrongComputer || !current()) throw error
          key = await discover(expected, pin.tlsPort)
        }
      } else {
        key = expected === undefined ? await this.admission(this.url) : await discover(expected)
      }
      if (!current()) return
      if (this.options.pin !== undefined && expected === undefined && key !== undefined && typeof key === 'object' && 'ticket' in key && key.key !== undefined) {
        // Bootstrap older records using the existing signed ticket reply. If TLS is available, discard the plain ticket.
        expected = key.key
        const port = await discoverTls(this.url, expected)
        if (!current()) return
        if (port !== undefined) {
          key = await encryptedAdmission(expected, port)
        }
      }
      if (!current()) return
      if (agent !== undefined && expected !== undefined && typeof key === 'object' && 'ticket' in key
        && key.key !== undefined && thumbprintOf(expected) !== thumbprintOf(key.key)) throw new WrongComputer(key.key)
      if (key === 'unpaired') {
        this.stop()
        this.on.unpaired()
      } else if (key !== undefined && 'ended' in key) {
        if (!this.on.ended?.(key.ended, 'told-at-next-contact')) this.schedule()
      } else if (key === undefined) this.schedule()
      else if ('refused' in key) {
        // Said only for the try that is still the link's: one that was stopped meanwhile has nothing to say.
        this.on.refused?.(key.refused)
        this.schedule()
      } else if (this.options.acceptKey?.('ticket' in key ? key.key : undefined) === false) {
        this.on.refused?.(KEY_CHANGED)
        this.schedule()
      } else {
        const target = this.target(key, base)
        if (target.startsWith('ws:') && !plainNodeLinksAllowed()) return this.schedule()
        this.dial(target, 'token' in key, 'ticket' in key ? key.key ?? expected : undefined, agent, learnedPort)
      }
    }
    void attempt().catch((error: Error) => {
      if (!current()) return
      if (error instanceof WrongComputer) this.on.wrongComputer?.(error.shown)
      else this.on.failed?.(error)
      this.schedule()
    })
  }

  private renew(socket: WebSocket, challenge: string): void {
    const renewal = this.options.renewal
    const current = this.credentials.key ?? renewal?.key()
    if (renewal === undefined || current === undefined || this.renewing !== undefined) return
    const renew = async (): Promise<void> => {
      let proposal = this.credentials.proposal
      if (proposal?.challenge !== challenge) {
        proposal = { challenge, ...current.renewLink(challenge, renewal.peerId) }
        const prepared = { ...this.credentials, proposal }
        // A lost issue reply or a restart must leave this key available for the same challenge.
        await renewal.save(NodeKey.linkSecret(prepared))
        this.credentials = prepared
      }
      if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) return
      const { key, proof } = proposal
      const reply = await this.call<{ token?: unknown }>(LINK_RENEW_CALL, [challenge, key.jwk, proof], undefined)
      const token = reply?.token
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) || token === this.credentials.token) {
        throw new Error('The other computer did not issue a fresh link token.')
      }
      const next = { token, key }
      await renewal.save(NodeKey.linkSecret(next))
      this.credentials = next
      if (this.socket === socket) this.closeLink?.('session-restarted')
    }
    this.renewing = renew().catch((error: Error) => {
      this.on.failed?.(error)
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ renewLinkFailed: challenge }))
    }).finally(() => { this.renewing = undefined })
  }

  /**
   * @param target - the socket's address.
   * @param byToken - whether the token itself opens it. A refusal then means this computer is unpaired there; a
   *   refused ticket only means it was too late, and the next try asks for another.
   * @param key - the verified public key the other computer attached to its ticket.
   */
  private dial(target: string, byToken: boolean, key?: PublicJwk, agent?: PinnedLinkAgent, learnedPort?: number): void {
    const startedAt = Date.now()
    const started = performance.now()
    const renewable = agent !== undefined && this.options.renewal?.key() !== undefined
    const socket = new WebSocket(target, { agent, handshakeTimeout: 15_000,
      headers: { [PEER_LINK_HEADER]: '1', [LINK_EVENT_CHUNKS]: '1', [BOARD_RESUME_HEADER]: '1',
        ...(agent === undefined || this.on.lendingGrant === undefined ? {} : { [LENDING_GRANTS_HEADER]: '1' }),
        ...(renewable ? { [LINK_RENEW_HEADER]: LINK_RENEW_VERSION } : {}) }, allowSynchronousEvents: false })
    this.socket = socket
    let reason: LinkEnd | undefined
    let reported = false
    const connected = (handshake?: LinkHandshake): void => {
      if (reported) return
      reported = true
      this.callQueueSupported ??= false
      clearTimeout(handshakeTimer)
      this.on.connected?.(handshake)
    }
    let handshakeTimer: NodeJS.Timeout | undefined
    let opened = false
    let ended = false
    const end = (): void => {
      if (ended) return
      ended = true
      clearTimeout(handshakeTimer)
      if (this.socket === socket) {
        this.socket = undefined
        this.closeLink = undefined
        this.callQueueSupported = undefined
        this.exactReviewSupported = false
      }
      if (opened) {
        connected()
        this.on.disconnected?.(reason ?? 'closed')
        this.failPending(reason === 'stopped' ? 'The link to that computer was closed.' : 'Lost the connection to that computer.')
        this.on.state(false)
      }
      this.schedule()
    }
    this.closeLink = why => {
      reason ??= why
      socket.terminate()
      end()
    }
    let tls: LinkTlsDetails | undefined
    socket.once('upgrade', response => { tls = linkTlsDetails(response.socket) })
    socket.on('open', () => {
      this.on.awaitingShare?.()
      if (key !== undefined) this.options.learnKey?.(key)
      if (learnedPort !== undefined) this.options.requireTls?.(learnedPort)
      opened = true
      handshakeTimer = setTimeout(() => connected(), 5_000).unref()
      this.heard = performance.now()
      this.attempt = 0
      this.on.state(true, agent !== undefined, tls)
    })
    let chunks: string[] = []
    let chunkChars = 0
    let sentBoardPositions = false
    socket.on('message', raw => {
      if (this.socket !== socket) return
      if (target.startsWith('ws:') && !plainNodeLinksAllowed()) return this.closeLink?.('session-restarted')
      this.heard = performance.now()
      const handshake = (data: Message): void => {
        if (renewable && typeof data.renewLink === 'string' && /^[A-Za-z0-9_-]{32}$/.test(data.renewLink)) {
          this.renew(socket, data.renewLink)
        }
        if (!sentBoardPositions && Array.isArray(data.boardResume) && (data.hello !== undefined || data.reset === true)) {
          sentBoardPositions = true
          // Share changes have already been applied. Board revisions are independent of the event cursor.
          const shared = new Set(data.boardResume)
          for (const id of this.boards.keys()) if (!shared.has(id)) this.boards.delete(id)
          const boardPositions = [...this.boards.values()].flatMap(({ projectId, epoch, revision }) =>
            epoch === undefined || revision === undefined ? [] : [[projectId, epoch, revision]])
          socket.send(JSON.stringify({ boardPositions }))
        }
        if (reported) return
        const peer = data.peerLink
        if (peer != null && typeof peer === 'object') {
          this.callQueueSupported = peer.queuedCalls === true
          this.exactReviewSupported = peer.exactReviewSendBack === true
          const at = Date.now()
          // The socket is pinned to the other computer's identity key, which also signs its encryption key.
          const encryptionKey = agent === undefined ? undefined : this.options.encryptionKey?.()
          const encryptionKeySignature = encryptionKey === undefined ? undefined : this.options.encryptionKeySignature?.()
          const offered = agent === undefined ? undefined : offeredEncryptionKey(peer.encryptionKey, peer.encryptionKeySignature, key)
          if (offered?.refused !== undefined) this.options.refuseEncryptionKey?.(offered.key, offered.refused)
          else if (offered !== undefined) this.options.learnEncryptionKey?.(offered.key, offered.unsigned === true)
          socket.send(JSON.stringify({ peerLinkAck: { at, version: this.options.version?.(), encryptionKey, encryptionKeySignature } }))
          connected(linkHandshake(peer.version, peer.at, startedAt, performance.now() - started))
        } else if (data.hello !== undefined || data.reset === true) connected()
      }
      this.receive(String(raw), handshake, agent !== undefined, (part, last) => {
        chunkChars += part.length
        if (part.length === 0 || part.length > LINK_EVENT_CHARS || chunkChars > 100 * 1024 * 1024) {
          this.closeLink?.('socket-error')
          return
        }
        chunks.push(part)
        if (!last) return
        const event = chunks.join('')
        chunks = []
        chunkChars = 0
        this.receive(event, handshake, agent !== undefined)
      })
    })
    socket.on('ping', () => {
      if (this.socket === socket) this.heard = performance.now()
    })
    socket.on('unexpected-response', (request, response) => {
      request.destroy()
      if (response.statusCode === 401 && byToken) {
        this.stop()
        this.on.unpaired()
        return
      }
      end()
    })
    // A failed connection also closes; the close decides what comes next.
    // The close that follows ends the attempt and schedules the next; the error is only journalled.
    socket.on('error', error => {
      if (ended) return
      reason ??= 'socket-error'
      try {
        if (error instanceof WrongComputer) this.on.wrongComputer?.(error.shown)
        else this.on.failed?.(error)
      } catch { /* Reporting must not stop the retry. */ }
    })
    socket.on('close', code => {
      if (code === 4401) reason ??= 'revoked'
      end()
    })
  }

  private receive(raw: string, handshake: (data: Message) => void, encrypted: boolean, chunk?: (part: string, last: boolean) => void): void {
    let data: Message
    try {
      data = JSON.parse(raw) as Message
    } catch {
      return
    }
    if (typeof data !== 'object' || data === null) return
    if (typeof data.eventChunk === 'string') {
      chunk?.(data.eventChunk, data.lastChunk === true)
      return
    }
    if (data.linkEnded !== undefined && this.on.ended?.(data.linkEnded, 'told-now')) return
    if (data.lendingGrant !== undefined) {
      if (encrypted && data.lendingGrant !== null && typeof data.lendingGrant === 'object') this.on.lendingGrant?.(data.lendingGrant)
      return
    }
    if (data.reset === true && (!Array.isArray(data.boardResume) || data.boot !== this.boot)) this.boards.clear()
    handshake(data)
    if (data.permissionEnded === null || (typeof data.permissionEnded === 'number' && Number.isFinite(new Date(data.permissionEnded).getTime()))) {
      this.on.permissionEnded?.(data.permissionEnded)
      return
    }
    if (data.reset === true) {
      this.lastSeq = data.seq ?? 0
      this.boot = data.boot
      this.on.reset()
      this.savePosition()
      return
    }
    if (data.hello !== undefined) {
      this.lastSeq = data.hello.seq
      this.boot = data.hello.boot
      this.savePosition()
      return
    }
    if (data.event !== undefined) {
      if (data.seq !== undefined) {
        if (data.seq <= this.lastSeq) return
        this.lastSeq = data.seq
      }
      const event = data.event
      if (event.type === 'link/share') {
        const { share } = event
        const selection = (value: unknown) => value === 'all' || (Array.isArray(value) && value.every(id => typeof id === 'string'))
        if (share == null || !selection(share.agents) || !selection(share.projects) || typeof share.syncWrites !== 'boolean') return
        if (!encrypted) delete share.deskDecisionReadUntil
        if (this.on.share?.(share)) {
          this.boards.clear()
          this.on.reset(true)
        }
      } else if (event.type === 'tasks/delta' || event.type === 'tasks') {
        const board = applyBoardEvent(this.boards.get(event.projectId), event)
        if (board === undefined) return
        this.boards.set(event.projectId, board)
        this.on.event(event, event.type === 'tasks/delta' ? board : undefined)
      } else this.on.event(event)
      if (data.seq !== undefined) {
        const event = data.event
        if (event.type === 'task/milestone' || event.type === 'node/reset'
          || (event.type === 'node/event' && event.event.type === 'task/milestone')) this.savePosition()
        else this.schedulePositionSave()
      }
      return
    }
    if (typeof data.reachWaiting === 'number') {
      this.pending.get(data.reachWaiting)?.reachProgress?.()
      return
    }
    if (typeof data.id !== 'number') return
    const waiting = this.pending.get(data.id)
    this.pending.delete(data.id)
    if (waiting === undefined) return
    clearTimeout(waiting.timer)
    if (data.error !== undefined) waiting.reject(new Error(data.error))
    else waiting.resolve(data.result === null ? undefined : data.result)
  }

  private schedule(): void {
    if (this.stopped || this.retry !== undefined) return
    const min = this.options.retryMinMs ?? RETRY_MIN_MS
    const max = this.options.retryMaxMs ?? RETRY_MAX_MS
    const pause = Math.min(min * 2 ** this.attempt, max) * (0.6 + Math.random() * 0.8)
    this.attempt += 1
    this.retry = setTimeout(() => {
      this.retry = undefined
      this.connect()
    }, pause)
    this.retry.unref()
  }

  private failPending(reason: string): void {
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer)
      waiting.reject(new LinkUnavailable(reason))
    }
    this.pending.clear()
  }
}
