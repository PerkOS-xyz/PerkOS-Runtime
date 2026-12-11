import { createHash } from 'node:crypto'
import type { LendingGrant, LendingJournal, LendingJournalEntry, LendingJournalEvent, LendingOutcome, LendingReceipt, LendingRevokedUsage, LendingTaskRef, SettledLendingReceipt } from '../../../shared/contract'
import { LEGACY_PROOF_MAX_CHARS } from '../../core/crypto-policy'
import { proofKey, signedBy, thumbprintOf, type NodeKey } from '../../core/node-key'

export type { LendingJournal, LendingJournalEvent, LendingReceipt, LendingTaskJournalEvent, SettledLendingReceipt } from '../../../shared/contract'

const ENTRY_PROOF = 'perkos-lending-journal-v1+jwt'
const RECEIPT_PROOF = 'perkos-lending-receipt-v1+jwt'
const OUTCOME_PROOF = 'perkos-lending-outcome-v1+jwt'
const REVOCATION_USAGE_PROOF = 'perkos-lending-revoked-usage-v1+jwt'
const DELETION = 'sandbox and bundle deleted'
const outcomes = ['accepted', 'sent back', 'rejected'] as const
type ReceiptBody = Omit<LendingReceipt, 'signature'>
type ReceiptDetails = Omit<ReceiptBody, 'deletion'>

type GrantIdentity = Pick<LendingGrant, 'id' | 'issuer' | 'holder'>
type EntryBody = Omit<LendingJournalEntry, 'signature'>

export const emptyLendingJournal = (): LendingJournal => ({ entries: [], head: null })
export const lendingContentHash = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

function digest(value: object): string {
  return lendingContentHash(JSON.stringify(value, (_name, child: unknown) => {
    if (child === undefined || (typeof child === 'number' && !Number.isFinite(child))) {
      throw new Error('Invalid lending record value.')
    }
    if (child === null || typeof child !== 'object' || Array.isArray(child)) return child
    return Object.fromEntries(Object.entries(child).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  }))
}

function verifies(value: object, proof: unknown, author: string, type: string): boolean {
  if (typeof proof !== 'string' || proof.length > LEGACY_PROOF_MAX_CHARS
    || proof.split('.').some(part => Buffer.from(part, 'base64url').toString('base64url') !== part)) return false
  const key = proofKey(proof)
  return key !== undefined && thumbprintOf(key) === author && signedBy(proof, key, type)?.digest === digest(value)
}

const whole = (value: unknown, min = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{64}$/.test(value)
const taskId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,100}$/.test(value)
const minutesUsed = (value: number): boolean => Number.isFinite(value) && value >= 0

function validReceiptBody(body: ReceiptBody, grant: GrantIdentity): boolean {
  const { grantId, counter, bundleHash, patchHash, tokens, minutes, modelRoute, startedAt, endedAt, deletion } = body
  return Object.keys(body).length === 11 && grantId === grant.id && taskId(body.taskId)
    && whole(counter) && hash(bundleHash) && hash(patchHash) && whole(tokens) && minutesUsed(minutes)
    && typeof modelRoute === 'string' && modelRoute.trim() !== '' && modelRoute.length <= 200
    && whole(startedAt, 1) && whole(endedAt, startedAt) && deletion === DELETION
}

/** Call after the sandbox and all retained copies of the bundle have been deleted. */
export function signLendingReceipt(key: NodeKey, grant: GrantIdentity, details: ReceiptDetails): LendingReceipt {
  const body: ReceiptBody = { ...details, deletion: DELETION }
  if (key.thumbprint !== grant.issuer || !validReceiptBody(body, grant)) throw new Error('Invalid lending receipt.')
  return { ...body, signature: key.sign(RECEIPT_PROOF, { digest: digest(body) }, true) }
}

export function lendingReceiptHash({ outcome: _outcome, countersignature: _proof, ...receipt }:
  LendingReceipt & Partial<Pick<SettledLendingReceipt, 'outcome' | 'countersignature'>>): string {
  return digest(receipt)
}

export function verifiesLendingReceipt(value: unknown, grant: GrantIdentity): value is LendingReceipt | SettledLendingReceipt {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { outcome, countersignature, signature, ...body } = value as SettledLendingReceipt
  try {
    if (!validReceiptBody(body, grant) || !verifies(body, signature, grant.issuer, RECEIPT_PROOF)) return false
    if (!('outcome' in value) && !('countersignature' in value)) return true
    return outcomes.includes(outcome)
      && verifies({ receiptHash: lendingReceiptHash({ ...body, signature }), outcome }, countersignature, grant.holder, OUTCOME_PROOF)
  } catch {
    return false // Malformed records cannot be verified.
  }
}

export function countersignLendingReceipt(key: NodeKey, grant: GrantIdentity, receipt: LendingReceipt, outcome: LendingOutcome): SettledLendingReceipt {
  if (key.thumbprint !== grant.holder || !outcomes.includes(outcome) || 'outcome' in receipt || !verifiesLendingReceipt(receipt, grant)) {
    throw new Error('This borrower cannot countersign the lending receipt.')
  }
  const countersignature = key.sign(OUTCOME_PROOF, { digest: digest({ receiptHash: lendingReceiptHash(receipt), outcome }) }, true)
  return { ...receipt, outcome, countersignature }
}

export function verifiedPatchReceipt(value: unknown, grant: LendingGrant, ref: LendingTaskRef, patch: Buffer): LendingReceipt {
  if (!verifiesLendingReceipt(value, grant) || 'outcome' in value || !sameLendingClaim(value, ref)
    || value.modelRoute !== grant.seat.modelRoute || value.startedAt < grant.issuedAt || value.patchHash !== lendingContentHash(patch)) {
    throw new Error('The lending receipt does not match the returned patch and claim.')
  }
  return value
}

function validEvent(event: LendingJournalEvent, grant: GrantIdentity): boolean {
  switch (event.kind) {
    case 'issued':
    case 'changed':
      return Object.keys(event).length === 2 && Object.keys(event.usage).length === 3
        && whole(event.usage.tasks) && whole(event.usage.tokens) && minutesUsed(event.usage.minutes)
    case 'ended':
      return Object.keys(event).length === 2 && whole(event.endedAt, 1)
    case 'receipt':
    case 'accepted':
    case 'sent back':
    case 'rejected':
      return Object.keys(event).length === 2 && verifiesLendingReceipt(event.receipt, grant)
        && ('outcome' in event.receipt ? event.kind === event.receipt.outcome : event.kind === 'receipt')
    default: {
      const { task } = event
      if (Object.keys(task).length !== 3 || task.grantId !== grant.id || !taskId(task.taskId) || !whole(task.counter)) return false
      const size = Object.keys(event).length
      if (event.kind === 'submitted') return size === 4 && hash(event.textHash) && hash(event.bundleHash)
      if (event.kind === 'finished') return size === 4 && whole(event.tokens) && minutesUsed(event.minutes)
      if (event.kind === 'asked' || event.kind === 'answered') return size === 3 && taskId(event.questionId)
      return size === 2 && ['started', 'delivered'].includes(event.kind)
    }
  }
}

export function verifiesLendingJournal(journal: LendingJournal, grant: GrantIdentity, author: string): boolean {
  if (author !== grant.issuer && author !== grant.holder) return false
  try {
    let previous: string | null = null
    for (const entry of journal.entries) {
      const { signature, ...body } = entry
      if (body.previous !== previous || body.author !== author || body.grantId !== grant.id || !whole(body.at, 1)
        || !validEvent(body.event, grant) || !verifies(body, signature, author, ENTRY_PROOF)) return false
      previous = digest(entry)
    }
    return journal.head === previous
  } catch {
    return false // Treat an unreadable chain as invalid.
  }
}

export function appendLendingEvent(journal: LendingJournal, grant: GrantIdentity, key: NodeKey, event: LendingJournalEvent,
  at = Date.now()): LendingJournal {
  if (!verifiesLendingJournal(journal, grant, key.thumbprint)) throw new Error('The lending journal was altered or has a different author.')
  if (!whole(at, 1) || !validEvent(event, grant)) {
    throw new Error('Invalid lending journal event.')
  }
  const body: EntryBody = { grantId: grant.id, author: key.thumbprint, at, previous: journal.head, event }
  const entry = { ...body, signature: key.sign(ENTRY_PROOF, { digest: digest(body) }, true) }
  return { entries: [...journal.entries, entry], head: digest(entry) }
}

export function lendingReceipts(journal: LendingJournal): Array<LendingReceipt | SettledLendingReceipt> {
  const receipts = new Map<string, LendingReceipt | SettledLendingReceipt>()
  for (const { event } of journal.entries) {
    if ('receipt' in event) receipts.set(lendingReceiptHash(event.receipt), event.receipt)
  }
  return [...receipts.values()]
}

type RevokedUsageBody = Omit<LendingRevokedUsage, 'signature'>

function revokedUsageProof(grant: LendingGrant, body: RevokedUsageBody) {
  return { grantSignature: grant.signature, ...body }
}

function validRevokedUsage(body: RevokedUsageBody, grant: LendingGrant): boolean {
  return Object.keys(body).length === 5 && Object.keys(body.task).length === 3 && body.task.grantId === grant.id
    && taskId(body.task.taskId) && whole(body.task.counter) && hash(body.bundleHash)
    && whole(body.endedAt, grant.issuedAt) && whole(body.tokens) && minutesUsed(body.minutes)
}

export function signLendingRevokedUsage(key: NodeKey, grant: LendingGrant, body: RevokedUsageBody): LendingRevokedUsage {
  if (key.thumbprint !== grant.issuer || !validRevokedUsage(body, grant)) throw new Error('Invalid revoked lending use.')
  return { ...body, signature: key.sign(REVOCATION_USAGE_PROOF, { digest: digest(revokedUsageProof(grant, body)) }, true) }
}

/** The caller already verified this journal's author and chain. */
export function supportsLendingRevokedUsage(value: unknown, grant: LendingGrant, journal: LendingJournal,
  requireFinished = true): value is LendingRevokedUsage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { signature, ...body } = value as LendingRevokedUsage
  try {
    if (!validRevokedUsage(body, grant) || !verifies(revokedUsageProof(grant, body), signature, grant.issuer, REVOCATION_USAGE_PROOF)) return false
    // A receipt for a returned patch and a revocation closure cannot meter the same claim.
    if (lendingReceipts(journal).some(each => sameLendingClaim(each, body.task))) return false
    const revokedAt = journal.entries.findIndex(({ event }) => event.kind === 'ended' && event.endedAt === body.endedAt)
    if (revokedAt < 0) return false
    const activity = journal.entries.flatMap(({ event }, index) =>
      'task' in event && sameLendingClaim(event.task, body.task) ? [{ event, index }] : [])
    const submitted = activity.filter(({ event }) => event.kind === 'submitted')
    const started = activity.some(({ event, index }) => event.kind === 'started' && index < revokedAt)
    const finished = activity.filter(({ event }) => event.kind === 'finished')
    return submitted.length === 1 && submitted.every(({ event, index }) => event.kind === 'submitted'
      && event.bundleHash === body.bundleHash && index < revokedAt) && started
      && (finished.length === 1 || (!requireFinished && finished.length === 0))
      && finished.every(({ event, index }) => event.kind === 'finished' && index > revokedAt
        && event.tokens === body.tokens && event.minutes === body.minutes)
  } catch {
    return false
  }
}

export function sameLendingClaim(a: LendingTaskRef, b: LendingTaskRef): boolean {
  return a.grantId === b.grantId && a.taskId === b.taskId && a.counter === b.counter
}
