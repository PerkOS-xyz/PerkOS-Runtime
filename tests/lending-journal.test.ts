import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { LendingGrants } from '../src/main/core/lending-grant'
import { NodeKey } from '../src/main/core/node-key'
import { countersignLendingReceipt, lendingContentHash, lendingReceiptHash, lendingReceipts, signLendingReceipt,
  verifiedPatchReceipt, verifiesLendingJournal, verifiesLendingReceipt, type LendingTaskJournalEvent } from '../src/main/plugins/lending/journal'
import { LENDING_ACTIONS } from '../src/shared/contract'

const key = () => new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'perkos-lending-journal-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function fixture() {
  const lender = key()
  const borrower = key()
  const lenderFile = join(dir, 'lent.json')
  const lenderStore = () => new LendingGrants(lenderFile, () => {}, () => lender)
  const lent = lenderStore()
  const borrowed = new LendingGrants(join(dir, 'borrowed.json'), () => {}, () => borrower)
  const grant = lent.issue(lender, borrower.jwk, 'Borrower', {
    seat: { id: 'guest', modelRoute: 'builtin/local' }, may: [...LENDING_ACTIONS],
    limits: { until: Date.now() + 120_000, taskLimit: 1, tokenBudget: 100, minuteBudget: 10, concurrent: 1,
      maxBundleBytes: 60, maxPatchBytes: 60, maxTaskMinutes: 3 },
    network: { egress: [] }, terms: { outputOwner: 'borrower', deletionPromise: 'Delete the sandbox and bundle.' },
  })
  const sync = () => borrowed.receive('Lender', lender.jwk, borrower, lent.updates(lender, borrower.thumbprint, grant.id)[0]!)
  sync()
  const ref = { grantId: grant.id, taskId: 'task', counter: 1 }
  const details = { ...ref, bundleHash: lendingContentHash('bundle'), patchHash: lendingContentHash('patch'),
    modelRoute: grant.seat.modelRoute, tokens: 3, minutes: 1.25, startedAt: grant.issuedAt, endedAt: grant.issuedAt + 75_000 }
  return { lender, borrower, lenderFile, lenderStore, lent, borrowed, grant, sync, ref, details }
}

it('keeps an independent signed journal per grant and checks its author and chain', () => {
  const { lent, borrowed, lender, borrower, grant, ref, details, sync } = fixture()
  const submitted = { kind: 'submitted', task: ref, textHash: lendingContentHash('private brief'), bundleHash: details.bundleHash } as const
  const events: LendingTaskJournalEvent[] = [
    submitted,
    { kind: 'started', task: ref }, { kind: 'asked', task: ref, questionId: 'question' }, { kind: 'answered', task: ref, questionId: 'question' },
    { kind: 'finished', task: ref, tokens: 3, minutes: 1.25 }, { kind: 'delivered', task: ref },
  ]
  for (const event of events) {
    lent.recordTaskEvent(lender, event)
    borrowed.recordTaskEvent(borrower, event)
  }
  expect(() => lent.recordTaskEvent(borrower, events[0]!)).toThrow('different node')
  lent.recordUsage(grant.id, { tasks: 0, tokens: 5, minutes: 1 })
  sync()
  lent.end(grant.id)
  sync()
  const another = lent.issue(lender, borrower.jwk, 'Borrower', grant)
  expect(lent.journal(another.id).entries.map(entry => entry.event.kind)).toEqual(['issued'])
  for (const [store, author] of [[lent, lender], [borrowed, borrower]] as const) {
    const journal = store.journal(grant.id)
    const checks = [
      (copy: typeof journal) => { copy.entries[0]!.signature += 'x' },
      (copy: typeof journal) => { copy.entries[1]!.event = { ...submitted, textHash: lendingContentHash('changed') } },
      (copy: typeof journal) => { copy.entries[1]!.at += 1 },
      (copy: typeof journal) => { copy.entries.splice(1, 1) },
      (copy: typeof journal) => { copy.entries.reverse() },
      (copy: typeof journal) => { copy.entries.pop() },
    ]
    expect(journal.entries.map(entry => entry.event.kind)).toEqual(['issued', ...events.map(event => event.kind), 'changed', 'ended'])
    expect(verifiesLendingJournal(journal, grant, author.thumbprint)).toBe(true)
    expect(verifiesLendingJournal(journal, another, author.thumbprint)).toBe(false)
    expect(JSON.stringify(journal)).not.toContain('private brief')
    for (const tamper of checks) {
      const copy = structuredClone(journal)
      tamper(copy)
      expect(verifiesLendingJournal(copy, grant, author.thumbprint)).toBe(false)
    }
  }
})

it('authenticates the lender receipt and binds the borrower’s outcome to that receipt and grant', () => {
  const { lender, borrower, grant, ref, details } = fixture()
  const receipt = signLendingReceipt(lender, grant, details)
  expect(receipt.deletion).toBe('sandbox and bundle deleted')
  expect(verifiesLendingReceipt(receipt, grant)).toBe(true)
  expect(verifiedPatchReceipt(receipt, grant, ref, Buffer.from('patch'))).toEqual(receipt)
  expect(() => verifiedPatchReceipt(receipt, grant, ref, Buffer.from('different patch'))).toThrow('returned patch and claim')
  expect(() => verifiedPatchReceipt(receipt, grant, { ...ref, counter: ref.counter + 1 }, Buffer.from('patch')))
    .toThrow('returned patch and claim')
  expect(() => signLendingReceipt(borrower, grant, details)).toThrow('Invalid lending receipt')
  expect(() => countersignLendingReceipt(lender, grant, receipt, 'accepted')).toThrow('cannot countersign')
  const signed = countersignLendingReceipt(borrower, grant, receipt, 'sent back')
  expect(verifiesLendingReceipt(signed, grant)).toBe(true)
  expect(lendingReceiptHash(signed)).toBe(lendingReceiptHash(receipt))
  expect(verifiesLendingReceipt({ ...signed, outcome: 'accepted' }, grant)).toBe(false)
  expect(verifiesLendingReceipt({ ...signed, countersignature: undefined }, grant)).toBe(false)
  expect(verifiesLendingReceipt(signed, { ...grant, holder: key().thumbprint })).toBe(false)
  expect(verifiesLendingReceipt(signed, { ...grant, id: 'different-grant' })).toBe(false)
  const replacement = signLendingReceipt(lender, grant, { ...details, patchHash: lendingContentHash('another patch') })
  expect(verifiesLendingReceipt({ ...replacement, outcome: signed.outcome, countersignature: signed.countersignature }, grant)).toBe(false)
  for (const field of Object.keys(receipt)) {
    expect(verifiesLendingReceipt({ ...receipt, [field]: 'altered' }, grant), field).toBe(false)
  }
})

it('spends run budgets on each claim and counts a task on acceptance, with retry and restart safety', () => {
  const { lent, borrowed, lenderStore, lender, borrower, grant, details, sync } = fixture()
  const settle = (outcome: 'accepted' | 'sent back' | 'rejected', counter: number, taskId = details.taskId) => {
    const receipt = signLendingReceipt(lender, grant, { ...details, counter, taskId })
    const settled = countersignLendingReceipt(borrower, grant, receipt, outcome)
    lent.recordReceipt(lender, receipt)
    borrowed.recordReceipt(borrower, receipt)
    borrowed.recordReceipt(borrower, settled)
    lent.recordReceipt(lender, settled)
    lenderStore().recordReceipt(lender, receipt)
    lenderStore().recordReceipt(lender, countersignLendingReceipt(borrower, grant, receipt, outcome))
    sync()
    return receipt
  }
  const sentBack = settle('sent back', 1)
  expect(() => lent.recordReceipt(lender, countersignLendingReceipt(borrower, grant, sentBack, 'accepted'))).toThrow('different outcome')
  expect(() => lent.recordReceipt(lender, signLendingReceipt(lender, grant, { ...details, tokens: 99 }))).toThrow('different lending receipt')
  settle('rejected', 2)
  expect(lent.list()[0]?.usage).toEqual({ tasks: 0, tokens: 6, minutes: 2.5 })
  expect(lent.authorize(grant.id, borrower.thumbprint, 'submit')).toEqual(grant)
  settle('accepted', 3)
  expect(() => lenderStore().authorize(grant.id, borrower.thumbprint, 'submit')).toThrow('used its budget')
  settle('accepted', 4)
  expect(lenderStore().list()[0]?.usage).toEqual({ tasks: 1, tokens: 12, minutes: 5 })
  expect(borrowed.list()[0]?.usage).toEqual(lent.list()[0]?.usage)
  const receipts = lendingReceipts(lenderStore().journal(grant.id))
  expect(receipts.map(each => 'outcome' in each && each.outcome)).toEqual(['sent back', 'rejected', 'accepted', 'accepted'])
  expect(lendingReceipts(borrowed.journal(grant.id))).toEqual(receipts)
  for (const store of [lenderStore(), borrowed]) {
    expect(store.auditTrail(grant.id).summary).toMatchObject({
      acceptedTasks: 1, signedReceipts: 4, countersignedReceipts: 4, claimsWithoutReceipt: 0,
      receiptUsage: { tokens: 12, minutes: 5 }, meteredUsage: { tasks: 1, tokens: 12, minutes: 5 },
      reconciliation: 'matched', access: { state: 'active', journalSigned: false },
    })
  }
})

it('distinguishes missing receipts, unmetered receipt usage, and verified grant or link ends', () => {
  const { lent, lender, borrower, borrowed, grant, details, ref, lenderStore, sync } = fixture()
  const summary = () => lenderStore().auditTrail(grant.id).summary
  expect(summary().reconciliation).toBe('no-activity')
  const submit = { kind: 'submitted', task: ref, bundleHash: details.bundleHash, textHash: lendingContentHash('private brief') } as const
  lent.recordTaskEvent(lender, submit)
  lent.recordTaskEvent(lender, submit)
  expect(summary()).toMatchObject({ claimsWithoutReceipt: 1, reconciliation: 'pending' })
  const receipt = signLendingReceipt(lender, grant, details)
  lent.recordReceipt(lender, receipt, false)
  expect(summary()).toMatchObject({
    signedReceipts: 1, countersignedReceipts: 0, claimsWithoutReceipt: 0, reconciliation: 'difference',
    receiptUsage: { tokens: 3, minutes: 1.25 }, meteredUsage: { tasks: 0, tokens: 0, minutes: 0 },
  })
  lent.recordUsage(grant.id, { tasks: 0, tokens: 3, minutes: 1.25 })
  expect(summary().reconciliation).toBe('pending')
  lent.recordReceipt(lender, countersignLendingReceipt(borrower, grant, receipt, 'accepted'))
  expect(summary()).toMatchObject({ acceptedTasks: 1, countersignedReceipts: 1, reconciliation: 'matched' })
  expect(JSON.stringify(summary())).not.toMatch(/private brief|bundleHash|receiptHash|taskId|countersignature/)

  lent.end(grant.id)
  sync()
  const endedAt = lent.list()[0]!.endedAt
  expect(summary().access).toEqual({ state: 'grant-ended', at: endedAt, journalSigned: true })
  expect(borrowed.auditTrail(grant.id).summary.access).toEqual(summary().access)
  expect(() => lenderStore().authorize(grant.id, borrower.thumbprint, 'submit')).toThrow('does not allow')

  const other = lent.issue(lender, borrower.jwk, 'Borrower', grant)
  lent.endLink(borrower.jwk, 'lent')
  expect(lent.auditTrail(other.id).summary.access).toMatchObject({ state: 'link-ended', journalSigned: true })
  expect(() => lent.authorize(other.id, borrower.thumbprint, 'submit')).toThrow('does not allow')
})

it('shows a grant ended locally when the journal could not sign the end', () => {
  const { lent, borrower, grant, lenderStore } = fixture()
  const errors: unknown[] = []
  lent.configureJournal(() => undefined, (_id, error) => errors.push(error))
  lent.end(grant.id)
  expect(errors).toHaveLength(1)
  expect(lenderStore().auditTrail(grant.id).summary.access).toMatchObject({ state: 'grant-ended', journalSigned: false })
  expect(() => lenderStore().authorize(grant.id, borrower.thumbprint, 'submit')).toThrow('does not allow')
})

it('refuses to settle a second task when another delivery has already used the last acceptance', () => {
  const { lent, lender, borrower, grant, details } = fixture()
  const first = signLendingReceipt(lender, grant, details)
  const second = signLendingReceipt(lender, grant, { ...details, taskId: 'another-task' })
  const accepted = countersignLendingReceipt(borrower, grant, first, 'accepted')
  expect(() => lent.recordReceipt(lender, accepted)).toThrow('before its outcome')
  lent.recordReceipt(lender, first)
  lent.recordReceipt(lender, second)
  lent.recordReceipt(lender, accepted)
  expect(() => lent.recordReceipt(lender, countersignLendingReceipt(borrower, grant, second, 'accepted'))).toThrow('used its task limit')
  expect(lendingReceipts(lent.journal(grant.id))).toEqual([accepted, second])
  expect(lent.list()[0]?.usage).toEqual({ tasks: 1, tokens: 6, minutes: 2.5 })
})

it('preserves verified receipts when the separate usage record cannot be read', () => {
  const { lent, lender, lenderStore, lenderFile, grant, details } = fixture()
  const receipt = signLendingReceipt(lender, grant, details)
  lent.recordReceipt(lender, receipt)
  const stored = JSON.parse(readFileSync(lenderFile, 'utf8'))
  stored[0].usage.tokens = 'unreadable'
  writeFileSync(lenderFile, JSON.stringify(stored))
  const audit = lenderStore().auditTrail(grant.id)
  expect(audit.receiptHashes).toEqual([lendingReceiptHash(receipt)])
  expect(audit.summary).toMatchObject({ reconciliation: 'unavailable', receiptUsage: { tokens: 3, minutes: 1.25 } })
  expect(audit.summary.meteredUsage).toBeUndefined()
})

it('refuses to read or extend a changed journal on disk', () => {
  const { lenderFile, lenderStore, lender, grant, details } = fixture()
  const stored = JSON.parse(readFileSync(lenderFile, 'utf8'))
  stored[0].journal.entries[0].event.usage.tokens += 1
  writeFileSync(lenderFile, JSON.stringify(stored))
  expect(() => lenderStore().journal(grant.id)).toThrow('failed verification')
  expect(() => lenderStore().recordReceipt(lender, signLendingReceipt(lender, grant, details))).toThrow('failed verification')
  expect(lenderStore().list()[0]?.usage).toEqual({ tasks: 0, tokens: 0, minutes: 0 })
})
