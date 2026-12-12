import { LEGACY_PROOF_MAX_CHARS } from './crypto-policy'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { LENDING_ACTIONS, type LendingAction, type LendingAudit, type LendingAuditSummary, type LendingGrant, type LendingGrantDraft, type LendingGrantUpdate, type LendingGrantView, type LendingLimits, type LendingOutcome, type LendingReconciliation, type LendingRevokedUsage, type LendingSandboxLimits, type LendingTaskRef, type LendingUsage } from '../../shared/contract'
import { appendLendingEvent, emptyLendingJournal, lendingReceiptHash, lendingReceipts, sameLendingClaim, verifiesLendingJournal,
  signLendingRevokedUsage, supportsLendingRevokedUsage, verifiesLendingReceipt, type LendingJournal, type LendingJournalEvent, type LendingReceipt,
  type LendingTaskJournalEvent, type SettledLendingReceipt } from '../plugins/lending/journal'
import { signEnd, verifiesEnd } from './link-ended'
import { proofKey, signedBy, thumbprintOf, type NodeKey, type PublicJwk } from './node-key'
import { readJson, writeJson } from './store'

export type { LendingReconciliation } from '../../shared/contract'

const PROOF = 'perkos-lending-grant+jwt'
const METER_PROOF = 'perkos-lending-audit-meter+jwt'
const GRANT_END_PROOF = 'perkos-lending-audit-grant-end-v1+jwt'
export const LENDING_GRANTS_HEADER = 'perkos-lending-grants'
const EMPTY_USAGE: LendingUsage = { tasks: 0, tokens: 0, minutes: 0 }
type GrantBody = Omit<LendingGrant, 'signature'>
type Notice = 'warning' | 'exhausted' | 'ended'
type KeptGrant = LendingGrantView & { issuerKey: PublicJwk; endProof?: string; linkEndedAt?: number; journal?: LendingJournal; revokedUsage?: LendingRevokedUsage }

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
  if (typeof signature !== 'string' || signature.length > LEGACY_PROOF_MAX_CHARS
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

function addUsage(before: LendingUsage, delta: LendingUsage): LendingUsage {
  const usage = usageOf({ tasks: before.tasks + delta.tasks, tokens: before.tokens + delta.tokens, minutes: before.minutes + delta.minutes })
  if (usage === undefined) throw new Error('Lending usage is out of range.')
  return usage
}

function meteredAgainst(meter: LendingUsage, receipts: LendingUsage, receiptCount: number): boolean {
  // Minutes are stored as numbers. Allow only floating-point addition error.
  const tolerance = Number.EPSILON * Math.max(1, receipts.minutes, meter.minutes) * Math.max(1, receiptCount)
  return meter.tasks === receipts.tasks && meter.tokens === receipts.tokens
    && Math.abs(meter.minutes - receipts.minutes) <= tolerance
}

const claimKey = ({ taskId, counter }: LendingTaskRef): string => JSON.stringify([taskId, counter])

function auditSummary(record: KeptGrant, journal: LendingJournal, receipts: ReturnType<typeof lendingReceipts>): LendingAuditSummary {
  const meteredUsage = usageOf(record.usage)
  const observed = new Set(journal.entries.flatMap(({ event }) => 'task' in event ? [claimKey(event.task)] : []))
  const accepted = new Set<string>()
  const receiptUsage = { tokens: 0, minutes: 0 }
  let countersignedReceipts = 0
  for (const receipt of receipts) {
    observed.delete(claimKey(receipt))
    receiptUsage.tokens += receipt.tokens
    receiptUsage.minutes += receipt.minutes
    if ('outcome' in receipt) {
      countersignedReceipts++
      if (receipt.outcome === 'accepted') accepted.add(receipt.taskId)
    }
  }
  const revoked = supportsLendingRevokedUsage(record.revokedUsage, record.grant, journal) ? record.revokedUsage : undefined
  if (revoked !== undefined) {
    observed.delete(claimKey(revoked.task))
    receiptUsage.tokens += revoked.tokens
    receiptUsage.minutes += revoked.minutes
  }
  const count = receipts.length + (revoked === undefined ? 0 : 1)
  const balanced = meteredUsage !== undefined && meteredAgainst(meteredUsage, { tasks: accepted.size, ...receiptUsage }, count)
  const reconciliation = meteredUsage === undefined ? 'unavailable' : !balanced ? 'difference'
    : observed.size > 0 || countersignedReceipts !== receipts.length ? 'pending'
    : count === 0 ? 'no-activity' : 'matched'
  const at = grantEnd(record)
  const access: LendingAuditSummary['access'] = at === undefined
    ? { state: record.grant.limits.until <= Date.now() ? 'expired' : 'active', journalSigned: false }
    : { state: record.endedAt === undefined ? 'link-ended' : 'grant-ended', at,
        journalSigned: journal.entries.some(({ event }) => event.kind === 'ended' && event.endedAt === at) }
  return { direction: record.direction, acceptedTasks: accepted.size, signedReceipts: receipts.length, countersignedReceipts,
    claimsWithoutReceipt: observed.size, receiptUsage, ...(revoked === undefined ? {} : { hasRevokedUsage: true }),
    ...(meteredUsage === undefined ? {} : { meteredUsage }), reconciliation, access }
}

type ClaimReceipt = Pick<LendingReceipt, 'taskId' | 'tokens' | 'minutes'> & { hash: string; outcome?: LendingOutcome }
type ClaimEvidence = { receipt?: ClaimReceipt; revoked?: LendingRevokedUsage; divergent?: true }

function auditMeter(proof: unknown, grant: LendingGrant, head: LendingJournal['head'], author: string): LendingUsage | undefined {
  const key = proofKey(proof)
  if (key === undefined || thumbprintOf(key) !== author) return undefined
  const claims = signedBy(proof, key, METER_PROOF)
  if (claims?.grantId !== grant.id || claims.head !== head) return undefined
  return usageOf(claims.usage)
}

function recordedGrantEnd(grant: LendingGrant, journal: LendingJournal, endedAt: unknown) {
  if (typeof endedAt !== 'number' || !Number.isSafeInteger(endedAt)
    || endedAt < grant.issuedAt || endedAt >= grant.limits.until) return undefined
  return journal.entries.find(({ event }) => event.kind === 'ended' && event.endedAt === endedAt)
}

function auditGrantEnd(proof: unknown, grant: LendingGrant, journal: LendingJournal, author: string): number | undefined {
  const key = proofKey(proof)
  if (key === undefined || thumbprintOf(key) !== author) return undefined
  const claims = signedBy(proof, key, GRANT_END_PROOF)
  if (claims?.grantId !== grant.id || claims.head !== journal.head || claims.grantDigest !== digest(grant)) return undefined
  const end = recordedGrantEnd(grant, journal, claims.endedAt)
  return end?.event.kind === 'ended' ? end.event.endedAt : undefined
}

function readAuditCopy(value: unknown, direction: LendingGrantView['direction']) {
  const { grant, issuerKey, journal, meteringProof, revokedUsage, grantEndProof } = fields(value)
  const chain = journal as LendingJournal | undefined
  try {
    if (!chain || !Array.isArray(chain.entries) || !verifiesLendingGrant(grant, issuerKey as PublicJwk)) return undefined
    const author = direction === 'lent' ? grant.issuer : grant.holder
    if (!verifiesLendingJournal(chain, grant, author)) return undefined
  } catch {
    return undefined // A malformed file cannot establish the contract or author.
  }
  const claims = new Map<string, ClaimEvidence>()
  for (const { event } of chain.entries) {
    const ref = 'task' in event ? event.task : 'receipt' in event ? event.receipt : undefined
    if (ref === undefined) continue
    const key = claimKey(ref)
    const activity = claims.get(key) ?? {}
    claims.set(key, activity)
    if (!('receipt' in event)) continue
    const { receipt } = event
    if (receipt.modelRoute !== grant.seat.modelRoute || receipt.startedAt < grant.issuedAt) return undefined
    const hash = lendingReceiptHash(receipt)
    const outcome = 'outcome' in receipt ? receipt.outcome : undefined
    const existing = activity.receipt
    if (existing === undefined) {
      activity.receipt = { hash, outcome, taskId: receipt.taskId, tokens: receipt.tokens, minutes: receipt.minutes }
    } else if (existing.hash !== hash || (existing.outcome !== undefined && outcome !== undefined && existing.outcome !== outcome)) {
      activity.divergent = true
    } else if (outcome !== undefined) {
      existing.outcome = outcome
    }
  }
  if (supportsLendingRevokedUsage(revokedUsage, grant, chain)) {
    const activity = claims.get(claimKey(revokedUsage.task))
    if (activity !== undefined) activity.revoked = revokedUsage
  }
  const author = direction === 'lent' ? grant.issuer : grant.holder
  return { grant, claims, signed: chain.entries.length > 0, meter: auditMeter(meteringProof, grant, chain.head, author),
    grantEndAt: auditGrantEnd(grantEndProof, grant, chain, author) }
}

/** Compare two audit exports against the caller's locally verified grant. Agreement covers the supplied copies. */
export function reconcileLendingAudits(expectedGrant: LendingGrant, lenderCopy: unknown, borrowerCopy: unknown): LendingReconciliation {
  const lender = readAuditCopy(lenderCopy, 'lent')
  if (lender === undefined) return { state: 'invalid', invalid: 'lender' }
  const borrower = readAuditCopy(borrowerCopy, 'borrowed')
  if (borrower === undefined) return { state: 'invalid', invalid: 'borrower' }
  if (!isDeepStrictEqual(lender.grant, expectedGrant) || !isDeepStrictEqual(borrower.grant, expectedGrant)) {
    return { state: 'invalid', invalid: 'contract' }
  }

  let matchedReceipts = 0
  let matchedRevocations = 0
  let pendingClaims = 0
  let divergentClaims = 0
  let observedUsage = { ...EMPTY_USAGE }
  const accepted = new Set<string>()
  for (const claim of new Set([...lender.claims.keys(), ...borrower.claims.keys()])) {
    const lent = lender.claims.get(claim)
    const borrowed = borrower.claims.get(claim)
    const left = lent?.receipt
    const right = borrowed?.receipt
    const leftRevoked = lent?.revoked
    const rightRevoked = borrowed?.revoked
    if (lent?.divergent || borrowed?.divergent || (left !== undefined && right !== undefined
      && (left.hash !== right.hash || (left.outcome !== undefined && right.outcome !== undefined && left.outcome !== right.outcome)))) {
      divergentClaims++
      continue
    }
    if (leftRevoked !== undefined || rightRevoked !== undefined) {
      if (left !== undefined || right !== undefined || (leftRevoked !== undefined && rightRevoked !== undefined
        && !isDeepStrictEqual(leftRevoked, rightRevoked))) { divergentClaims++; continue }
      if (leftRevoked === undefined || rightRevoked === undefined || lender.meter === undefined || borrower.meter === undefined) {
        pendingClaims++
        continue
      }
      try {
        observedUsage = addUsage(observedUsage, { tasks: 0, tokens: leftRevoked.tokens, minutes: leftRevoked.minutes })
        matchedRevocations++
      } catch { return { state: 'invalid', invalid: 'usage' } }
      continue
    }
    if (left?.outcome === undefined || right?.outcome === undefined) {
      pendingClaims++
      continue
    }
    matchedReceipts++
    const newTask = left.outcome === 'accepted' && !accepted.has(left.taskId)
    if (newTask) accepted.add(left.taskId)
    try {
      observedUsage = addUsage(observedUsage, { tasks: newTask ? 1 : 0, tokens: left.tokens, minutes: left.minutes })
    } catch {
      return { state: 'invalid', invalid: 'usage' }
    }
  }
  const count = matchedReceipts + matchedRevocations
  const state = divergentClaims > 0 ? 'divergent'
    : pendingClaims > 0 || !lender.signed || !borrower.signed ? 'pending'
      : count === 0 ? 'no-activity' : 'matched'
  const comparison: Exclude<LendingReconciliation, { state: 'invalid' }> = {
    state, matchedReceipts, pendingClaims, divergentClaims, observedUsage,
    ...(matchedRevocations === 0 ? {} : { matchedRevocations }),
    ...(lender.grantEndAt === undefined || lender.grantEndAt !== borrower.grantEndAt ? {} : { agreedGrantEndAt: lender.grantEndAt }),
  }
  if (state !== 'matched') return comparison
  if (lender.meter === undefined || borrower.meter === undefined) return { ...comparison, metering: 'unverified' }
  const agreed = meteredAgainst(lender.meter, observedUsage, count)
    && meteredAgainst(borrower.meter, observedUsage, count)
    && meteredAgainst(lender.meter, borrower.meter, count)
  return { ...comparison, metering: agreed ? 'agreed' : 'different' }
}

function endClaims(grant: LendingGrant, at: number) {
  return { from: grant.issuer, to: grant.holder, grant: `lending:${grant.id}`, at }
}

export class LendingGrants {
  private auditFailure = (id: string, error: unknown): void => { console.error('Lending journal write failed', id, error) }

  constructor(private readonly file: string,
    private readonly changed: (grant: LendingGrantView, notices: Notice[]) => void,
    private signingKey?: () => NodeKey | undefined) {}

  configureJournal(key: () => NodeKey | undefined, report: (id: string, error: unknown) => void): void {
    this.signingKey = key
    this.auditFailure = report
  }

  private stored(): KeptGrant[] { return readJson(this.file, []) as KeptGrant[] }

  list(): LendingGrantView[] {
    return this.stored().map(record => {
      const { grant, usage, direction, peerName } = record
      const endedAt = grantEnd(record)
      return { grant, usage, direction, peerName, ...(endedAt === undefined ? {} : { endedAt }) }
    })
  }

  private keep(current: KeptGrant[], next: KeptGrant, before?: KeptGrant): void {
    this.persist(current, next)
    this.notify(next, before)
  }

  private persist(current: KeptGrant[], next: KeptGrant): void {
    writeJson(this.file, [...current.filter(record => record.grant.id !== next.grant.id), next])
  }

  private notify(next: KeptGrant, before?: KeptGrant): void {
    const previousBudget = before === undefined ? 0 : budget(before)
    const used = budget(next)
    const notices: Notice[] = []
    if (previousBudget < 0.8 && used >= 0.8) notices.push('warning')
    if (previousBudget < 1 && used >= 1) notices.push('exhausted')
    if ((before === undefined || grantEnd(before) === undefined) && grantEnd(next) !== undefined) notices.push('ended')
    const { grant, usage, direction, peerName } = next
    const endedAt = grantEnd(next)
    this.changed({ grant, usage, direction, peerName, ...(endedAt === undefined ? {} : { endedAt }) }, notices)
  }

  private journalFor(record: KeptGrant): LendingJournal {
    const journal = record.journal ?? emptyLendingJournal()
    const author = record.direction === 'lent' ? record.grant.issuer : record.grant.holder
    if (!verifiesLendingGrant(record.grant, record.issuerKey) || !verifiesLendingJournal(journal, record.grant, author)) {
      throw new Error('The lending journal failed verification.')
    }
    return journal
  }

  private append(record: KeptGrant, key: NodeKey, event: LendingJournalEvent): KeptGrant {
    const author = record.direction === 'lent' ? record.grant.issuer : record.grant.holder
    if (key.thumbprint !== author) throw new Error('The lending journal belongs to a different node.')
    if (!verifiesLendingGrant(record.grant, record.issuerKey)) throw new Error('The lending journal failed verification.')
    return { ...record, journal: appendLendingEvent(record.journal ?? emptyLendingJournal(), record.grant, key, event) }
  }

  private localAuthor(record: KeptGrant): NodeKey | undefined {
    const key = this.signingKey?.()
    const author = record.direction === 'lent' ? record.grant.issuer : record.grant.holder
    return key?.thumbprint === author ? key : undefined
  }

  private audit(id: string, write: () => void): void {
    try { write() }
    catch (error) { this.auditFailure(id, error) }
  }

  private auditEnd(id: string, key?: NodeKey, first?: LendingJournalEvent): void {
    this.audit(id, () => {
      const current = this.stored()
      const record = current.find(each => each.grant.id === id)
      const endedAt = record && grantEnd(record)
      if (record === undefined || endedAt === undefined) return
      const author = key ?? this.localAuthor(record)
      if (author === undefined && this.signingKey === undefined) return
      if (author === undefined) throw new Error('The lending journal signing key is unavailable.')
      const next = first === undefined ? record : this.append(record, author, first)
      const ended = this.append(next, author, { kind: 'ended', endedAt })
      writeJson(this.file, current.map(each => each === record ? ended : each))
    })
  }

  journal(grantId: string): LendingJournal {
    const record = this.stored().find(record => record.grant.id === grantId)
    if (record === undefined) throw new Error('This computer does not have that lending grant.')
    return this.journalFor(record)
  }

  auditTrail(grantId: string): LendingAudit {
    const record = this.stored().find(each => each.grant.id === grantId)
    if (record === undefined) throw new Error('This computer does not have that lending grant.')
    const journal = this.journalFor(record)
    const receipts = lendingReceipts(journal)
    const summary = auditSummary(record, journal, receipts)
    const author = this.localAuthor(record)
    const meteringProof = author === undefined || summary.meteredUsage === undefined ? undefined
      : author.sign(METER_PROOF, { grantId, head: journal.head, usage: summary.meteredUsage }, true)
    const endedAt = record.endedAt
    const end = recordedGrantEnd(record.grant, journal, endedAt)
    // The signed journal observation keeps this evidence usable after the delivery notice expires.
    // A link disconnect can write the same journal event, so only attest an explicit grant end.
    const grantEndProof = author === undefined || endedAt === undefined || end === undefined
      || (record.direction === 'borrowed' && !verifiesEnd(record.endProof, record.issuerKey, endClaims(record.grant, endedAt), end.at))
      ? undefined : author.sign(GRANT_END_PROOF, { grantId, head: journal.head, endedAt, grantDigest: digest(record.grant) }, true)
    return { grant: record.grant, issuerKey: record.issuerKey, journal, receiptHashes: receipts.map(lendingReceiptHash),
      summary, ...(meteringProof === undefined ? {} : { meteringProof }),
      ...(grantEndProof === undefined ? {} : { grantEndProof }),
      ...(supportsLendingRevokedUsage(record.revokedUsage, record.grant, journal) ? { revokedUsage: record.revokedUsage } : {}) }
  }

  reconcileAudit(grantId: string, peerCopy: unknown): LendingReconciliation {
    const local = this.auditTrail(grantId)
    return local.summary.direction === 'lent'
      ? reconcileLendingAudits(local.grant, local, peerCopy)
      : reconcileLendingAudits(local.grant, peerCopy, local)
  }

  recordTaskEvent(key: NodeKey, event: LendingTaskJournalEvent, once = false): void {
    const current = this.stored()
    const before = current.find(record => record.grant.id === event.task.grantId)
    if (before === undefined) throw new Error('This computer does not have that lending grant.')
    if (once && this.journalFor(before).entries.some(entry => isDeepStrictEqual(entry.event, event))) return
    const next = this.append(before, key, event)
    writeJson(this.file, current.map(record => record === before ? next : record))
  }

  /** The first receipt meters the run on the lender. Only the borrower's acceptance meters a task. */
  recordReceipt(key: NodeKey, receipt: LendingReceipt | SettledLendingReceipt, meterRun = true): void {
    const current = this.stored()
    const before = current.find(record => record.grant.id === receipt.grantId)
    if (before === undefined) throw new Error('This computer does not have that lending grant.')
    const { grant, direction } = before
    const author = direction === 'lent' ? grant.issuer : grant.holder
    if (key.thumbprint !== author || !verifiesLendingReceipt(receipt, grant)
      || receipt.modelRoute !== grant.seat.modelRoute || receipt.startedAt < grant.issuedAt) {
      throw new Error('Invalid lending receipt for this grant and node.')
    }
    const receipts = lendingReceipts(this.journalFor(before))
    const previous = receipts.find(each => sameLendingClaim(each, receipt))
    if (previous !== undefined && lendingReceiptHash(previous) !== lendingReceiptHash(receipt)) {
      throw new Error('This claim already has a different lending receipt.')
    }
    const outcome = 'outcome' in receipt ? receipt.outcome : undefined
    if (outcome === undefined) {
      if (previous !== undefined) return
    } else {
      if (previous === undefined) throw new Error('Record the lender’s receipt before its outcome.')
      if ('outcome' in previous) {
        if (previous.outcome === outcome) return
        throw new Error('This lending receipt already has a different outcome.')
      }
    }
    const event: LendingJournalEvent = 'outcome' in receipt ? { kind: receipt.outcome, receipt } : { kind: 'receipt', receipt }
    const next = this.append(before, key, event)
    if (direction === 'lent') {
      const accepted = outcome === 'accepted' && !receipts.some(each => each.taskId === receipt.taskId
        && 'outcome' in each && each.outcome === 'accepted')
      if (accepted && before.usage.tasks >= grant.limits.taskLimit) throw new Error('This lending grant has used its task limit.')
      const meter = outcome === undefined && meterRun
      next.usage = addUsage(before.usage, { tasks: accepted ? 1 : 0, tokens: meter ? receipt.tokens : 0, minutes: meter ? receipt.minutes : 0 })
    }
    this.keep(current, next, before)
  }

  issue(key: NodeKey, holder: PublicJwk, peerName: string, draft: LendingGrantDraft,
    session?: { prepare: (id: string) => void; discard: (id: string) => void }): LendingGrant {
    const grant = signLendingGrant(key, holder, draft)
    const record = this.append({ grant, peerName, issuerKey: key.jwk, direction: 'lent', usage: EMPTY_USAGE }, key,
      { kind: 'issued', usage: EMPTY_USAGE })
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
    return this.stored().flatMap(({ direction, grant, usage, endedAt, linkEndedAt, revokedUsage }) => {
      if (direction !== 'lent' || grant.issuer !== key.thumbprint || grant.holder !== holder
        || linkEndedAt !== undefined || (only !== undefined && grant.id !== only)) return []
      return [{ grant, usage, ...(endedAt === undefined ? {} : { endedAt, endProof: signEnd(key, endClaims(grant, endedAt)),
        ...(revokedUsage === undefined ? {} : { revokedUsage }) }) }]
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
      if (endedAt === before.endedAt && isDeepStrictEqual(usage, before.usage)) {
        this.receiveRevokedUsage(grant.id, holder, update.revokedUsage)
        return
      }
    }
    let next: KeptGrant = { ...before, grant, usage, peerName, direction: 'borrowed', issuerKey, endedAt, endProof }
    const event = before === undefined ? { kind: 'issued', usage } as const
      : isDeepStrictEqual(usage, before.usage) ? undefined : { kind: 'changed', usage } as const
    if (endedAt !== undefined && before?.endedAt !== endedAt) {
      this.persist(current, next)
      try { this.notify(next, before) }
      finally { this.auditEnd(grant.id, holder, event) }
      this.receiveRevokedUsage(grant.id, holder, update.revokedUsage)
      return
    }
    if (event !== undefined) next = this.append(next, holder, event)
    this.keep(current, next, before)
    this.receiveRevokedUsage(grant.id, holder, update.revokedUsage)
  }

  private receiveRevokedUsage(id: string, holder: NodeKey, value: unknown): void {
    if (value === undefined) return
    this.audit(id, () => {
      const current = this.stored()
      const before = current.find(record => record.direction === 'borrowed' && record.grant.id === id)
      if (before?.endedAt === undefined || before.revokedUsage !== undefined || before.linkEndedAt !== undefined) return
      const journal = this.journalFor(before)
      if (!supportsLendingRevokedUsage(value, before.grant, journal, false) || value.endedAt !== before.endedAt
        || value.tokens > before.usage.tokens || value.minutes > before.usage.minutes) return
      const event = { kind: 'finished', task: value.task, tokens: value.tokens, minutes: value.minutes } as const
      const next = journal.entries.some(entry => isDeepStrictEqual(entry.event, event)) ? before : this.append(before, holder, event)
      this.keep(current, { ...next, revokedUsage: value }, before)
    })
  }

  /** Replay only immutable audit evidence. The lender's ordinary usage write already metered this work. */
  recordRevokedUsage(task: LendingTaskRef, bundleHash: string, tokens: number, minutes: number): void {
    this.audit(task.grantId, () => {
      const current = this.stored()
      const before = current.find(record => record.direction === 'lent' && record.grant.id === task.grantId)
      if (before?.endedAt === undefined || before.revokedUsage !== undefined || before.linkEndedAt !== undefined) return
      const key = this.localAuthor(before)
      if (key === undefined) return
      const revokedUsage = signLendingRevokedUsage(key, before.grant, { task, bundleHash, tokens, minutes, endedAt: before.endedAt })
      if (!supportsLendingRevokedUsage(revokedUsage, before.grant, this.journalFor(before))) return
      this.keep(current, { ...before, revokedUsage }, before)
    })
  }

  end(id: string): void {
    const current = this.stored()
    const before = current.find(record => record.direction === 'lent' && record.grant.id === id)
    if (before === undefined) throw new Error('This computer did not issue that grant.')
    if (grantEnd(before) !== undefined) return
    const next = { ...before, endedAt: Math.max(Date.now(), before.grant.issuedAt) }
    this.persist(current, next)
    try { this.notify(next, before) }
    finally { this.auditEnd(id) }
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
    const failures: unknown[] = []
    for (const { before, next } of ended) {
      try { this.notify(next, before) }
      catch (error) { failures.push(error) }
    }
    for (const { before } of ended) {
      if (grantEnd(before) === undefined) this.auditEnd(before.grant.id)
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Could not notify all lending grants of the closed link.')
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
    const usage = addUsage(before.usage, change)
    if (isDeepStrictEqual(usage, before.usage)) return
    let next = { ...before, usage }
    this.audit(id, () => {
      const author = this.localAuthor(before)
      if (author !== undefined) next = this.append(next, author, { kind: 'changed', usage })
      else if (this.signingKey !== undefined) throw new Error('The lending journal signing key is unavailable.')
    })
    this.keep(current, next, before)
  }
}
