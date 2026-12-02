import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LENDING_ACTIONS, type LendingGrant, type LendingGrantDraft } from '../src/shared/contract'
import { LendingGrants, lendingSandboxLimits, signLendingGrant, verifiesLendingGrant } from '../src/main/core/lending-grant'
import { NodeKey } from '../src/main/core/node-key'

const key = () => new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
const draft = (): LendingGrantDraft => ({
  seat: { id: 'guest-seat', modelRoute: 'builtin/local' },
  may: [...LENDING_ACTIONS],
  limits: { until: Date.now() + 60_000, taskLimit: 10, tokenBudget: 100, minuteBudget: 10, concurrent: 1,
    maxBundleBytes: 10_000, maxPatchBytes: 5_000, maxTaskMinutes: 3 },
  network: { egress: ['example.org'] },
  terms: { outputOwner: 'borrower', deletionPromise: 'Delete the workspace after 24 hours.' },
})

it('keeps legacy signatures verifiable and signs the explicit sandbox limits for new grants', () => {
  const lender = key()
  const borrower = key()
  const legacy = signLendingGrant(lender, borrower.jwk, draft())
  expect(verifiesLendingGrant(legacy, lender.jwk)).toBe(true)
  expect(() => lendingSandboxLimits(legacy.sandbox)).toThrow('explicit CPU, memory and disk limits')
  const caps = { cpus: 2, memoryMiB: 512, diskMiB: 128 }
  const current = signLendingGrant(lender, borrower.jwk, { ...draft(), sandbox: caps })
  expect(verifiesLendingGrant(current, lender.jwk)).toBe(true)
  expect(verifiesLendingGrant({ ...current, sandbox: { ...caps, diskMiB: 129 } }, lender.jwk)).toBe(false)
  expect(verifiesLendingGrant({ ...current, sandbox: undefined }, lender.jwk)).toBe(false)
  expect(() => signLendingGrant(lender, borrower.jwk, { ...draft(), sandbox: { ...caps, memoryMiB: 0 } })).toThrow('sandbox memory')
})

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'perkos-lending-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('binds every field of the JSON grant to the lender’s key', () => {
  const lender = key()
  const borrower = key()
  const grant = signLendingGrant(lender, borrower.jwk, draft())
  expect(grant).toMatchObject({ issuer: lender.thumbprint, holder: borrower.thumbprint })
  expect(verifiesLendingGrant(JSON.parse(JSON.stringify(grant)), lender.jwk)).toBe(true)
  expect(verifiesLendingGrant(Object.fromEntries(Object.entries(grant).reverse()), lender.jwk)).toBe(true)
  expect(verifiesLendingGrant(grant, borrower.jwk)).toBe(false)
  const mutations: Array<Partial<LendingGrant>> = [
    { id: crypto.randomUUID() }, { issuedAt: grant.issuedAt - 1 }, { issuer: borrower.thumbprint }, { holder: lender.thumbprint },
    { seat: { ...grant.seat, id: 'another' } }, { seat: { ...grant.seat, modelRoute: 'another' } },
    { may: ['submit'] }, { network: { egress: ['elsewhere.example'] } },
    { terms: { ...grant.terms, outputOwner: 'lender' } }, { terms: { ...grant.terms, deletionPromise: 'Keep forever.' } },
    { signature: 'changed' },
    ...Object.entries(grant.limits).map(([name, value]) => ({ limits: { ...grant.limits, [name]: value + 1 } })),
  ]
  for (const change of mutations) expect(verifiesLendingGrant({ ...grant, ...change }, lender.jwk), JSON.stringify(change)).toBe(false)
  expect(verifiesLendingGrant({ ...grant, projects: 'all' }, lender.jwk)).toBe(false)
})

it('keeps the signed evidence and a verified end across restarts and stale deliveries', () => {
  const lender = key()
  const borrower = key()
  const stranger = key()
  const lenderFile = join(dir, 'lender.json')
  const borrowerFile = join(dir, 'borrower.json')
  const lent = new LendingGrants(lenderFile, vi.fn())
  const notice = vi.fn()
  const borrowed = new LendingGrants(borrowerFile, notice)
  const grant = lent.issue(lender, borrower.jwk, 'Borrower', draft())
  expect(lent.updates(lender, stranger.thumbprint)).toEqual([])
  const [active] = lent.updates(lender, borrower.thumbprint)
  borrowed.receive('Lender', stranger.jwk, borrower, active!)
  borrowed.receive('Lender', lender.jwk, stranger, active!)
  expect(borrowed.list()).toEqual([])
  borrowed.receive('Lender', lender.jwk, borrower, active!)
  expect(new LendingGrants(borrowerFile, vi.fn()).list()[0]?.grant).toEqual(grant)
  borrowed.receive('Lender', lender.jwk, borrower, { ...active!, usage: { tasks: 3, tokens: 10, minutes: 2 } })
  expect(lent.authorize(grant.id, borrower.thumbprint, 'submit')).toEqual(grant)
  expect(() => lent.authorize(grant.id, stranger.thumbprint, 'submit')).toThrow('does not allow')
  expect(() => lent.authorize(grant.id, borrower.thumbprint, 'submit', grant.limits.until)).toThrow('does not allow')
  lent.end(grant.id)
  const [ended] = lent.updates(lender, borrower.thumbprint)
  borrowed.receive('Lender', lender.jwk, borrower, { ...ended!, endedAt: ended!.endedAt! + 1 })
  expect(borrowed.list()[0]?.endedAt).toBeUndefined()
  borrowed.receive('Lender', lender.jwk, borrower, { ...ended!, usage: { tasks: 1, tokens: 20, minutes: 1 } })
  borrowed.receive('Lender', lender.jwk, borrower, active!)
  expect(notice.mock.calls.map(([, notices]) => notices)).toEqual([[], [], ['ended']])
  expect(borrowed.list()[0]?.endedAt).toBe(ended!.endedAt)
  expect(borrowed.list()[0]?.usage).toEqual({ tasks: 3, tokens: 20, minutes: 2 })
  const restarted = new LendingGrants(lenderFile, vi.fn())
  expect(() => restarted.authorize(grant.id, borrower.thumbprint, 'status')).toThrow('does not allow')
  const renewed = restarted.issue(lender, borrower.jwk, 'Borrower', draft())
  expect(renewed.id).not.toBe(grant.id)
  expect(() => restarted.authorize(grant.id, borrower.thumbprint, 'submit')).toThrow('does not allow')
  expect(restarted.authorize(renewed.id, borrower.thumbprint, 'submit')).toEqual(renewed)
  restarted.end(renewed.id)
  const [invalidUsage] = restarted.updates(lender, borrower.thumbprint, renewed.id)
  borrowed.receive('Lender', lender.jwk, borrower, { ...invalidUsage!, usage: { tasks: -1, tokens: 0, minutes: 0 } })
  expect(borrowed.list().find(each => each.grant.id === renewed.id)).toMatchObject({
    endedAt: invalidUsage!.endedAt, usage: { tasks: 0, tokens: 0, minutes: 0 },
  })
})

it.each([
  ['tasks', 10], ['tokens', 100], ['minutes', 10],
] as const)('warns at 80%% of the %s budget and refuses more submissions at 100%%', (meter, cap) => {
  const lender = key()
  const borrower = key()
  const notices = vi.fn()
  const file = join(dir, 'grants.json')
  const lent = new LendingGrants(file, notices)
  const { id } = lent.issue(lender, borrower.jwk, 'Borrower', draft())
  const other = lent.issue(lender, borrower.jwk, 'Borrower', draft())
  const add = (amount: number) => lent.recordUsage(id, { tasks: 0, tokens: 0, minutes: 0, [meter]: amount })
  add(cap * 0.8 - 1)
  expect(notices.mock.lastCall?.[1]).toEqual([])
  add(1)
  expect(notices.mock.lastCall?.[1]).toEqual(['warning'])
  expect(lent.authorize(id, borrower.thumbprint, 'submit').id).toBe(id)
  add(cap * 0.2)
  expect(notices.mock.lastCall?.[1]).toEqual(['exhausted'])
  add(1)
  expect(notices.mock.lastCall?.[1]).toEqual([])
  const restarted = new LendingGrants(file, vi.fn())
  expect(() => restarted.authorize(id, borrower.thumbprint, 'submit')).toThrow('used its budget')
  expect(restarted.authorize(id, borrower.thumbprint, 'result').id).toBe(id)
  expect(restarted.authorize(other.id, borrower.thumbprint, 'submit').id).toBe(other.id)
})
