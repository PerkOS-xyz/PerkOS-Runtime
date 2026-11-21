import { randomInt, randomUUID } from 'node:crypto'
import type { LinkInvitation, LinkPermission, LinkRequest } from '../../shared/contract'
import { nodeFingerprint, type PublicJwk } from '../../shared/key'
import { cleanComputerName } from '../../shared/computer-name'
import { answerExchange, type LinkChannel, sameSecret } from './link-exchange'
import { type NodeKey, thumbprintOf } from './node-key'

const TTL = 600_000
const TRIES = 5
const code = (): string => String(randomInt(1_000_000)).padStart(6, '0')
type LinkDecision = 'approved' | 'denied' | 'wrong-check' | 'unavailable'
type LinkStep = 'invited' | 'requested' | 'wrong_code' | 'approved' | 'denied' | 'expired' | 'cancelled'
type Exchange = ReturnType<typeof answerExchange>
type Request = Omit<LinkRequest, 'network'> & { key: PublicJwk }
type Pending = { request: Request; channel: LinkChannel; accountId?: string; tls: boolean }
type Decision = { poll: string; expiresAt: number; tls: boolean; grant?: { deviceId: string; sealed: string } }

export class LinkRequests {
  private invitation?: LinkInvitation
  private wrong: number[] = []
  private readonly exchanges = new Map<string, { exchange: Exchange; invitation: string; expiresAt: number }>()
  private readonly pending = new Map<string, Pending>()
  private readonly decisions = new Map<string, Decision>()

  constructor(private readonly journal: (step: LinkStep, id: string, fingerprint: string, request?: Request) => void) {}

  /** Keep a new code distinct from the other open codes. */
  deviceCode(...otherCodes: (string | undefined)[]): string {
    let next = code()
    while (next === this.invitation?.code || otherCodes.includes(next)) next = code()
    return next
  }

  invite(key: NodeKey, address: string, permission: LinkPermission, ...deviceCodes: (string | undefined)[]): LinkInvitation {
    this.expire()
    if (this.wrong.length >= TRIES) throw new Error('Too many wrong codes. Wait before opening another invitation.')
    const id = randomUUID()
    const fingerprint = nodeFingerprint(key.jwk)
    const next = this.deviceCode(...deviceCodes)
    const text = 'perkos-link://invite?' + new URLSearchParams({ address, code: next, fingerprint })
    this.closeInvitation()
    this.invitation = { id, code: next, fingerprint, expiresAt: Date.now() + TTL, text, permission }
    this.journal('invited', id, fingerprint)
    return structuredClone(this.invitation)
  }

  current(): LinkInvitation | undefined {
    this.expire()
    return structuredClone(this.invitation)
  }

  cancel(id: string): boolean {
    this.expire()
    if (this.invitation?.id !== id) return false
    this.closeInvitation('cancelled')
    return true
  }

  private closeInvitation(step: 'expired' | 'cancelled' = 'expired'): void {
    const invitation = this.invitation
    if (invitation === undefined) return
    this.invitation = undefined
    this.exchanges.clear()
    this.journal(step, invitation.id, invitation.fingerprint)
  }

  expire(): void {
    const now = Date.now()
    this.wrong = this.wrong.filter(at => now - at < TTL)
    if (this.invitation !== undefined && this.invitation.expiresAt <= now) this.closeInvitation()
    for (const [id, { request }] of this.pending) if (request.expiresAt <= now) {
      this.pending.delete(id)
      this.journal('expired', id, request.fingerprint, request)
    }
    for (const entries of [this.decisions, this.exchanges]) {
      for (const [id, entry] of entries) if (entry.expiresAt <= now) entries.delete(id)
    }
  }

  exchange(path: string, sent: Record<string, unknown>, key: NodeKey | undefined, self: { id: string; name: string } | undefined, address: string, linked: (deviceId: string) => boolean, tls: boolean, tlsPort?: number): [number, unknown] {
    this.expire()
    const id = typeof sent.id === 'string' ? sent.id : ''
    if (path.endsWith('/status')) {
      const pending = this.pending.get(id)
      const decision = this.decisions.get(id)
      const poll = pending?.channel.poll ?? decision?.poll
      if (poll === undefined || !sameSecret(poll, sent.poll)) return [410, { error: 'That link request expired.' }]
      if (!tls && (pending?.tls === true || decision?.tls === true)) return [403, { error: 'Use the encrypted link port.' }]
      if (pending !== undefined && sent.cancel === true) this.decide(id)
      else if (pending !== undefined) return [202, {}]
      if (decision?.grant !== undefined && linked(decision.grant.deviceId)) return [200, { grant: decision.grant.sealed }]
      return [403, { error: 'That link request was denied.' }]
    }
    const invitation = this.invitation
    if (invitation === undefined || key === undefined) return [410, { error: 'There is no open computer invitation.' }]
    if (!path.endsWith('/finish')) {
      if (this.exchanges.size >= 16) return [429, { error: 'That computer has too many exchanges in progress.' }]
      const id = randomUUID()
      const exchange = answerExchange(key, id, sent, tlsPort)
      this.exchanges.set(id, { exchange, invitation: invitation.id, expiresAt: Date.now() + 60_000 })
      return [200, exchange.answer]
    }
    const started = this.exchanges.get(id)
    this.exchanges.delete(id)
    if (started?.invitation !== invitation.id) return [410, { error: 'That invitation changed or expired.' }]
    const { channel, payload } = started.exchange.finish(sent)
    if (!sameSecret(invitation.code, payload.code)) {
      this.wrong.push(Date.now())
      this.journal('wrong_code', invitation.id, nodeFingerprint(started.exchange.peer))
      if (this.wrong.length >= TRIES) this.closeInvitation()
      return [401, { error: 'That code does not match.' }]
    }
    const waiting = this.queue(id, channel, started.exchange.peer, payload, address, invitation.permission, self, key, tls, undefined, invitation.id)
    if (waiting === undefined) return [429, { error: 'That computer has too many link requests.' }]
    this.invitation = undefined
    this.exchanges.clear()
    return [202, waiting]
  }

  queue(id: string, channel: LinkChannel, key: PublicJwk, payload: Record<string, unknown>, address: string,
    permission: LinkPermission, self: { id: string; name: string } | undefined, own: NodeKey, tls: boolean, accountId?: string, invitationId?: string) {
    this.expire()
    if (this.pending.size >= 3 || this.decisions.size >= 128) return undefined
    const nodeId = payload.nodeId
    if (typeof nodeId !== 'string' || !/^[\w-]{1,64}$/.test(nodeId) || nodeId === self?.id || thumbprintOf(key) === own.thumbprint) throw new Error('Choose another computer with a valid identity.')
    const fingerprint = nodeFingerprint(key)
    const requestedAt = Date.now()
    const expiresAt = requestedAt + TTL
    const name = typeof payload.name === 'string' ? cleanComputerName(payload.name) : ''
    const field = (value: unknown): string => typeof value === 'string' ? value.slice(0, 80) : ''
    const request: Request = { id, nodeId, name: name || 'A computer', system: field(payload.system), version: field(payload.version),
      requestedAt, expiresAt, address, fingerprint, key, permission, invitationId, permissionSource: accountId === undefined ? 'invitation' : 'account link' }
    this.pending.set(id, { request, channel, accountId, tls })
    this.journal('requested', id, fingerprint, request)
    return { id, expiresAt, waiting: channel.seal('waiting', { name: self?.name }) }
  }

  get count(): number { return this.pending.size }

  list(): Request[] {
    this.expire()
    return Array.from(this.pending.values(), ({ request }) => structuredClone(request))
  }

  decide(id: string, check?: string, admit?: (request: Request, accountId: string | undefined, tls: boolean) => { deviceId: string } | undefined): LinkDecision {
    this.expire()
    const pending = this.pending.get(id)
    if (pending === undefined) return 'unavailable'
    const { request, channel, accountId, tls } = pending
    const matches = sameSecret(channel.check, check)
    const admitted = matches ? admit?.(request, accountId, tls) : undefined
    const grant = admitted === undefined ? undefined : { deviceId: admitted.deviceId, sealed: channel.seal('grant', admitted) }
    this.pending.delete(id)
    this.decisions.set(id, { poll: channel.poll, expiresAt: request.expiresAt, grant, tls })
    this.journal(grant === undefined ? 'denied' : 'approved', id, request.fingerprint, request)
    if (grant !== undefined) return 'approved'
    return admit !== undefined && !matches ? 'wrong-check' : 'denied'
  }

  hasAccountRequests(): boolean {
    this.expire()
    return [...this.pending.values()].some(pending => pending.accountId !== undefined)
  }

  denyAccounts(refused: (accountId: string, requestedAt: number) => boolean): void {
    for (const [id, { accountId, request }] of this.pending) {
      if (accountId !== undefined && refused(accountId, request.requestedAt)) this.decide(id)
    }
  }
}
