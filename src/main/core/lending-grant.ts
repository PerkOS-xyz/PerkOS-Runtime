import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { LENDING_ACTIONS, type LendingAction, type LendingGrant, type LendingGrantDraft, type LendingGrantUpdate, type LendingGrantView, type LendingLimits, type LendingSandboxLimits, type LendingUsage } from '../../shared/contract'
import { signEnd, verifiesEnd } from './link-ended'
import { signedBy, thumbprintOf, type NodeKey, type PublicJwk } from './node-key'
import { readJson, writeJson } from './store'

const PROOF = 'perkos-lending-grant+jwt'
export const LENDING_GRANTS_HEADER = 'perkos-lending-grants'
const EMPTY_USAGE: LendingUsage = { tasks: 0, tokens: 0, minutes: 0 }
type GrantBody = Omit<LendingGrant, 'signature'>
type Notice = 'warning' | 'exhausted' | 'ended'
type KeptGrant = LendingGrantView & { issuerKey: PublicJwk; endProof?: string; linkEndedAt?: number }

/** A closed device link also ends the local record, independently of its signed grant history. */
function grantEnd(grant: KeptGrant): number | undefined {
  return grant.endedAt ?? grant.linkEndedAt
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'lending/received'(name: string, issuer: PublicJwk, holder: NodeKey, update: LendingGrantUpdate): void
    'lending/link-ended'(issuer: PublicJwk, at: number): void
    'lending/notice'(seat: string, notice: Notice): void
  }
}

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function label(value: unknown, name: string, max = 200): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max || /[\p{Cc}\p{Cf}]/u.test(value)) {
    throw new Error(`Enter a valid ${name}.`)
  }
  return value.trim()
}

function positive(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(`Enter a positive whole number for ${name}.`)
  return value
}

export function lendingLimits(value: unknown): LendingLimits {
  const { until, taskLimit, tokenBudget, minuteBudget, concurrent, maxBundleBytes, maxPatchBytes, maxTaskMinutes } = fields(value)
  if (typeof until !== 'number' || !Number.isFinite(new Date(until).getTime())) throw new Error('Choose a valid expiry.')
  if (concurrent !== 1) throw new Error('A guest seat can run one task at a time.')
  return {
    until, taskLimit: positive(taskLimit, 'task limit'), tokenBudget: positive(tokenBudget, 'token budget'),
    minuteBudget: positive(minuteBudget, 'minute budget'), concurrent: 1,
    maxBundleBytes: positive(maxBundleBytes, 'bundle bytes'), maxPatchBytes: positive(maxPatchBytes, 'patch bytes'),
    maxTaskMinutes: positive(maxTaskMinutes, 'minutes per task'),
  }
}

export function lendingTerms(value: unknown): LendingGrantDraft['terms'] {
  const { outputOwner, deletionPromise } = fields(value)
  if (outputOwner !== 'borrower' && outputOwner !== 'lender') throw new Error('Choose who owns the output.')
  return { outputOwner, deletionPromise: label(deletionPromise, 'deletion promise', 1200) }
}

export function lendingSandboxLimits(value: unknown): LendingSandboxLimits {
  if (value === undefined) throw new Error('Sandbox execution requires explicit CPU, memory and disk limits in the grant.')
  const { cpus, memoryMiB, diskMiB } = fields(value)
  const limits = { cpus: positive(cpus, 'sandbox CPUs'), memoryMiB: positive(memoryMiB, 'sandbox memory MiB'),
    diskMiB: positive(diskMiB, 'sandbox disk MiB') }
  if (limits.memoryMiB < 16 || limits.memoryMiB > 1_048_576 || limits.diskMiB > 1_048_576) {
    throw new Error('Sandbox memory must be 16–1,048,576 MiB and disk must be 1–1,048,576 MiB.')
  }
  return limits
}

export function lendingDraft(value: unknown): LendingGrantDraft {
  const { seat, may, limits, sandbox, network, terms } = fields(value)
  const { id, modelRoute } = fields(seat)
  const { egress } = fields(network)
  if (!Array.isArray(may) || may.length === 0 || may.some(action => !LENDING_ACTIONS.includes(action))) {
    throw new Error('Choose which actions the borrower may use.')
  }
  if (!Array.isArray(egress) || egress.length > 32
    || egress.some(host => typeof host !== 'string' || !/^[\w.-]+(?::\d{1,5})?$/.test(host) || host.length > 253
      || (sandbox !== undefined && host.includes(':') && (+host.split(':')[1]! < 1 || +host.split(':')[1]! > 65535)))) {
    throw new Error('Enter up to 32 egress hostnames, with optional ports.')
  }
  return {
    seat: { id: label(id, 'guest seat ID'), modelRoute: label(modelRoute, 'model route') },
    may: [...new Set<LendingAction>(may)],
    limits: lendingLimits(limits),
    ...(sandbox === undefined ? {} : { sandbox: lendingSandboxLimits(sandbox) }),
    network: { egress: [...new Set<string>(egress)] },
    terms: lendingTerms(terms),
  }
}

/** Sign the entire JSON body independent of the ordering of object keys. */
function digest(body: GrantBody): string {
  const json = JSON.stringify(body, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
    const object = fields(value)
    return Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]))
  })
  return createHash('sha256').update(json).digest('base64url')
}

export function signLendingGrant(key: NodeKey, holder: PublicJwk, value: unknown, now = Date.now()): LendingGrant {
  const draft = lendingDraft(value)
  if (draft.limits.until <= now) throw new Error('Choose an expiry in the future.')
  const body: GrantBody = { ...draft, id: randomUUID(), issuedAt: now, issuer: key.thumbprint, holder: thumbprintOf(holder) }
  return { ...body, signature: key.sign(PROOF, { digest: digest(body) }) }
}

export function verifiesLendingGrant(value: unknown, key: PublicJwk): value is LendingGrant {
  const { signature, ...body } = fields(value)
  if (typeof signature !== 'string' || signature.length > 4096
    || signature.split('.').some(part => Buffer.from(part, 'base64url').toString('base64url') !== part)) return false
  const { id, issuedAt, issuer, holder } = body
  if (typeof id !== 'string' || !/^[\da-f-]{36}$/.test(id) || typeof issuedAt !== 'number'
    || !Number.isSafeInteger(issuedAt) || issuedAt < 1 || issuer !== thumbprintOf(key)
    || typeof holder !== 'string' || !/^[\w-]{43}$/.test(holder)) return false
  const proof = signedBy(signature, key, PROOF)
  if (proof === undefined) return false
  try {
    const draft = lendingDraft(body)
    const expected = { ...draft, id, issuedAt, issuer, holder }
    return draft.limits.until > issuedAt && isDeepStrictEqual(body, expected) && proof.digest === digest(expected)
  } catch {
    // A malformed signed document does not grant anything.
    return false
  }
}

function budget({ usage, grant: { limits } }: LendingGrantView): number {
  return Math.max(usage.tasks / limits.taskLimit, usage.tokens / limits.tokenBudget, usage.minutes / limits.minuteBudget)
}

function usageOf(value: unknown): LendingUsage | undefined {
  const { tasks, tokens, minutes } = fields(value)
  if (typeof tasks !== 'number' || !Number.isSafeInteger(tasks) || tasks < 0
    || typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens < 0
    || typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0) return undefined
  return { tasks, tokens, minutes }
}

function endClaims(grant: LendingGrant, at: number) {
  return { from: grant.issuer, to: grant.holder, grant: `lending:${grant.id}`, at }
}

export class LendingGrants {
  constructor(private readonly file: string,
    private readonly changed: (grant: LendingGrantView, notices: Notice[]) => void) {}

  private stored(): KeptGrant[] { return readJson(this.file, []) as KeptGrant[] }

  list(): LendingGrantView[] {
    return this.stored().map(record => {
      const { grant, usage, direction, peerName } = record
      const endedAt = grantEnd(record)
      return { grant, usage, direction, peerName, ...(endedAt === undefined ? {} : { endedAt }) }
    })
  }

  private keep(current: KeptGrant[], next: KeptGrant, before?: KeptGrant): void {
    writeJson(this.file, [...current.filter(record => record.grant.id !== next.grant.id), next])
    this.notify(next, before)
  }

  private notify(next: KeptGrant, before?: KeptGrant): void {
    const previousBudget = before === undefined ? 0 : budget(before)
    const used = budget(next)
    const notices: Notice[] = []
    if (previousBudget < 0.8 && used >= 0.8) notices.push('warning')
    if (previousBudget < 1 && used >= 1) notices.push('exhausted')
    if ((before === undefined || grantEnd(before) === undefined) && grantEnd(next) !== undefined) notices.push('ended')
    this.changed(next, notices)
  }

  issue(key: NodeKey, holder: PublicJwk, peerName: string, draft: LendingGrantDraft,
    session?: { prepare: (id: string) => void; discard: (id: string) => void }): LendingGrant {
    const grant = signLendingGrant(key, holder, draft)
    const record: KeptGrant = { grant, peerName, issuerKey: key.jwk, direction: 'lent', usage: EMPTY_USAGE }
    try {
      session?.prepare(grant.id)
      writeJson(this.file, [...this.stored(), record])
    } catch (error) {
      session?.discard(grant.id)
      throw error
    }
    this.notify(record)
    return grant
  }

  updates(key: NodeKey, holder: string, only?: string): LendingGrantUpdate[] {
    return this.stored().flatMap(({ direction, grant, usage, endedAt, linkEndedAt }) => {
      if (direction !== 'lent' || grant.issuer !== key.thumbprint || grant.holder !== holder
        || linkEndedAt !== undefined || (only !== undefined && grant.id !== only)) return []
      return [{ grant, usage, ...(endedAt === undefined ? {} : { endedAt, endProof: signEnd(key, endClaims(grant, endedAt)) }) }]
    })
  }

  receive(peerName: string, issuerKey: PublicJwk, holder: NodeKey, update: LendingGrantUpdate): void {
    const { grant, endedAt, endProof } = update
    if (!verifiesLendingGrant(grant, issuerKey) || grant.holder !== holder.thumbprint) return
    if (endedAt === undefined ? endProof !== undefined : !Number.isSafeInteger(endedAt) || endedAt < grant.issuedAt
      || !verifiesEnd(endProof, issuerKey, endClaims(grant, endedAt))) return
    const current = this.stored()
    const before = current.find(record => record.grant.id === grant.id)
    let usage = usageOf(update.usage)
    if (usage === undefined) {
      if (endedAt === undefined) return
      usage = before?.usage ?? EMPTY_USAGE
    }
    if (before !== undefined) {
      if (before.direction !== 'borrowed' || !isDeepStrictEqual(grant, before.grant)
        || before.linkEndedAt !== undefined || (before.endedAt !== undefined && before.endedAt !== endedAt)) return
      if (usage.tasks < before.usage.tasks || usage.tokens < before.usage.tokens || usage.minutes < before.usage.minutes) {
        if (endedAt === undefined) return
        usage = { tasks: Math.max(usage.tasks, before.usage.tasks), tokens: Math.max(usage.tokens, before.usage.tokens),
          minutes: Math.max(usage.minutes, before.usage.minutes) }
      }
      if (endedAt === before.endedAt && isDeepStrictEqual(usage, before.usage)) return
    }
    this.keep(current, { grant, usage, peerName, direction: 'borrowed', issuerKey, endedAt, endProof }, before)
  }

  end(id: string): void {
    const current = this.stored()
    const before = current.find(record => record.direction === 'lent' && record.grant.id === id)
    if (before === undefined) throw new Error('This computer did not issue that grant.')
    if (grantEnd(before) === undefined) this.keep(current, { ...before, endedAt: Math.max(Date.now(), before.grant.issuedAt) }, before)
  }

  endLink(peer: PublicJwk, direction: LendingGrantView['direction'], at = Date.now()): void {
    const peerId = thumbprintOf(peer)
    const matchingPeer = direction === 'lent' ? 'holder' : 'issuer'
    const ended: Array<{ before: KeptGrant; next: KeptGrant }> = []
    const records = this.stored().map(before => {
      if (before.direction !== direction || before.grant[matchingPeer] !== peerId || before.linkEndedAt !== undefined) return before
      const next = { ...before, linkEndedAt: Math.max(at, before.grant.issuedAt) }
      ended.push({ before, next })
      return next
    })
    if (ended.length === 0) return
    writeJson(this.file, records)
    for (const { before, next } of ended) this.notify(next, before)
  }

  /** Check the lender's current record before acting on a grant. */
  authorize(id: string, holder: string, action: LendingAction | 'end', now = Date.now(), deskIssuer?: string,
    returningPatch = false): LendingGrant {
    const record = this.stored().find(each => each.direction === 'lent' && each.grant.id === id && each.grant.holder === holder)
    const finalResult = action === 'result' && returningPatch
    const canSettle = finalResult || (action === 'cancel' && deskIssuer !== undefined)
    if (record === undefined || grantEnd(record) !== undefined || (!canSettle && record.grant.limits.until <= now)
      || (deskIssuer !== undefined && record.grant.issuer !== deskIssuer)
      || (action !== 'end' && !record.grant.may.includes(action))) {
      throw new Error('This lending grant does not allow the call.')
    }
    if (!canSettle && (deskIssuer !== undefined || action === 'submit') && budget(record) >= 1) {
      throw new Error('This lending grant has used its budget.')
    }
    return record.grant
  }

  /** Meter tokens and minutes on the lender. Count a task only when the borrower accepts its result. */
  recordUsage(id: string, delta: LendingUsage): void {
    const current = this.stored()
    const before = current.find(record => record.direction === 'lent' && record.grant.id === id)
    if (before === undefined) throw new Error('This computer did not issue that grant.')
    const change = usageOf(delta)
    if (change === undefined) throw new Error('Lending usage must be nonnegative.')
    const usage = usageOf({
      tasks: before.usage.tasks + change.tasks, tokens: before.usage.tokens + change.tokens, minutes: before.usage.minutes + change.minutes,
    })
    if (usage === undefined) throw new Error('Lending usage is out of range.')
    if (!isDeepStrictEqual(usage, before.usage)) this.keep(current, { ...before, usage }, before)
  }
}
