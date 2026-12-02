import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Knowledge } from '../src/main/core/knowledge'
import { LendingGrants } from '../src/main/core/lending-grant'
import { NodeKey } from '../src/main/core/node-key'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { LendingDesk } from '../src/main/plugins/lending/desk'
import { LendingSeats } from '../src/main/plugins/lending/seat'
import { LENDING_ROUTE_NOTICE, type LendingGrantDraft, type LendingSeatDraft, type RouteClass } from '../src/shared/contract'
import { businessScope } from '../src/shared/knowledge-privacy'
import { sharedData } from './shared-data'

const key = () => new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
const draft: LendingSeatDraft = { name: 'Guest builder', role: 'Builder', runtime: 'local', model: '', instructions: 'Guest instructions.', pack: [] }
const terms = { outputOwner: 'borrower', deletionPromise: 'Delete at the end.' } as const
let dir: string
let ctx: Context
let seats: LendingSeats
let grants: LendingGrants
const changed = vi.fn(() => seats.reap())

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-lending-seat-'))
  ctx = new Context()
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  await ctx.plugin(Knowledge, { dir: join(dir, 'vault') })
  await ctx.plugin(Runtimes)
  for (const [id, routeClass, subscription] of [
    ['local', 'local', false], ['subscription', 'own-vendor', true], ['api', 'paid-api', true], ['free', 'free', false],
  ] as const) {
    ctx.runtimes.add({ id, async *chat() {}, status: async () => ({
      id, label: id, routeClass, subscription, where: 'Fixture', local: routeClass === 'local',
      state: 'ready', detail: 'Ready', models: ['model'], defaultModel: 'model', actions: [],
    }) })
  }
  await ctx.runtimes.refresh()
  changed.mockReset().mockImplementation(() => seats.reap())
  grants = new LendingGrants(join(dir, 'grants.json'), changed)
  seats = new LendingSeats(ctx, dir, grants)
})

afterEach(async () => {
  seats?.dispose()
  vi.useRealTimers()
  await ctx.fiber.dispose()
  rmSync(dir, { recursive: true, force: true })
})

function scope() {
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Lender project' })
  return `project:${project.id}`
}

function note(scopeId: string, title: string, body: string) {
  const { id } = ctx.knowledge.write(scopeId, { title, category: 'Rules', body })
  return { id, scopeId }
}

const limits = (until = Date.now() + 60_000): LendingGrantDraft['limits'] => ({
  until, taskLimit: 2, tokenBudget: 100, minuteBudget: 5, concurrent: 1,
  maxBundleBytes: 1000, maxPatchBytes: 1000, maxTaskMinutes: 3,
})

function issue(options: { until?: number; keep?: boolean } = {}) {
  const profile = seats.resolve(seats.list()[0]!.id)
  const lender = key()
  const borrower = key()
  const grant = grants.issue(lender, borrower.jwk, 'Borrower', {
    seat: { id: profile.id, modelRoute: profile.route.modelRoute }, may: ['submit'],
    limits: limits(options.until), terms, network: { egress: [] },
  }, { prepare: id => seats.prepare(id, profile, options.keep === true), discard: id => seats.discard(id) })
  return { id: grant.id, lender, borrower, file: join(dir, 'lending-seat-sessions', `${grant.id}.json`) }
}

it('builds grant prompts from guest instructions and explicitly copied notes', () => {
  const project = scope()
  const picked = note(project, 'Selected checklist', 'Original copied text.')
  note(project, 'Project rules', 'Unselected project text.')
  note('global', 'Global rules', 'Unselected global text.')
  ctx.bots.create({ ...draft, instructions: 'Ordinary agent instructions.' })

  seats.save(undefined, draft)
  expect(seats.context(issue().id).prompt).toBe(draft.instructions)
  const { id } = seats.list()[0]!
  seats.save(id, { ...draft, pack: [picked] })
  ctx.knowledge.write(project, { ...picked, title: 'Selected checklist', category: 'Rules', body: 'Source edit.' })
  const grant = issue()
  expect(seats.context(grant.id)).toEqual({
    prompt: 'Guest instructions.\n\n### Selected checklist\n\nOriginal copied text.',
    memory: '', runtime: 'local', model: '', routeClass: 'local',
  })
  const offer = seats.offer(seats.resolve(id), { limits: limits(), terms })
  expect(offer.packLabels).toEqual(['Selected checklist'])
  expect(JSON.stringify(offer)).not.toMatch(/Guest instructions|Original copied text|Unselected|Ordinary agent|scopeId/)
  seats.save(id, { ...draft, instructions: 'Edited guest instructions.' })
  expect(seats.context(grant.id).prompt).toContain('Original copied text.')
  expect(seats.context(issue().id).prompt).toBe('Edited guest instructions.')
})

it('rejects Private notes and withholds copied notes when their effective label becomes Private', () => {
  const project = scope()
  const inherited = note(project, 'Project note', 'Project text.')
  const privateNote = note('global', 'Private title', 'Private text.')
  ctx.knowledge.setPrivacy({ kind: 'note', id: privateNote.id }, 'private')
  expect(() => seats.save(undefined, { ...draft, pack: [privateNote] })).toThrow('Private notes')

  seats.save(undefined, { ...draft, pack: [inherited] })
  const grant = issue()
  const profile = seats.resolve(seats.list()[0]!.id)
  const offer = seats.offer(profile, { limits: limits(), terms })
  ctx.knowledge.setPrivacy({ kind: 'scope', id: businessScope(ctx.orgs.active()!) }, 'private')
  expect(() => seats.save(undefined, { ...draft, pack: [inherited] })).toThrow('Private notes')
  expect(seats.context(grant.id).prompt).toBe(draft.instructions)
  expect(seats.currentOffer(offer)).toBeUndefined()
  expect(seats.offer(profile, { limits: limits(), terms }).packLabels).toEqual([])
})

it('withholds unsafe note titles from the picker and offer and copies only eligible selections', () => {
  const picked = note(scope(), 'Selected checklist', 'Safe text.')
  const privateNote = note('global', 'Private checklist', 'Private text.')
  ctx.knowledge.setPrivacy({ kind: 'note', id: privateNote.id }, 'private')
  const blocked = { id: 'credential-appendix', scopeId: 'global' }
  writeFileSync(join(ctx.knowledge.folder(), 'Global', 'Credential appendix.md'),
    `---\nperkos-id: ${blocked.id}\ntoken: ghp_${'a'.repeat(36)}\n---\nOrdinary-looking text.\n`)
  expect(ctx.knowledge.notes('global').map(each => each.title)).toContain('Credential appendix')

  const { handlers } = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} })
  expect(handlers['remote.lendingNotes']!()).toEqual([
    { ...picked, title: 'Selected checklist', scope: 'Lender project' },
  ])
  expect(() => seats.save(undefined, { ...draft, pack: [picked, blocked] }))
    .toThrow(/^A selected note cannot be added to a lending pack\.$/)
  expect(seats.list()).toEqual([])

  seats.save(undefined, { ...draft, pack: [picked] })
  const profile = seats.resolve(seats.list()[0]!.id)
  expect(seats.offer(profile, { limits: limits(), terms }).packLabels).toEqual(['Selected checklist'])
  expect(seats.context(issue().id).prompt).toBe('Guest instructions.\n\n### Selected checklist\n\nSafe text.')
})

it('discards the provisional guest session when writing the grant fails', () => {
  seats.save(undefined, draft)
  const prepare = vi.spyOn(seats, 'prepare')
  mkdirSync(join(dir, 'grants.json.tmp'))

  expect(() => issue({ keep: true })).toThrow(expect.objectContaining({ code: 'EISDIR' }))
  expect(prepare).toHaveBeenCalledOnce()
  expect(grants.list()).toEqual([])
  expect(readdirSync(join(dir, 'lending-seat-sessions'))).toEqual([])
  expect(changed).not.toHaveBeenCalled()
})

it('preserves the saved grant and guest session when notification fails', () => {
  seats.save(undefined, draft)
  changed.mockImplementationOnce(() => { throw new Error('Notification failed.') })

  expect(() => issue()).toThrow('Notification failed.')
  const [record] = new LendingGrants(join(dir, 'grants.json'), vi.fn()).list()
  expect(record).toMatchObject({ direction: 'lent', grant: { id: expect.any(String) } })
  expect(seats.context(record!.grant.id)).toMatchObject({ prompt: draft.instructions, memory: '' })
})

it.each<[string, RouteClass]>([['local', 'local'], ['subscription', 'own-vendor'], ['api', 'paid-api'], ['free', 'free']])(
  'advertises the chosen %s route with its K4 class', (runtime, routeClass) => {
    seats.save(undefined, { ...draft, runtime })
    const profile = seats.resolve(seats.list()[0]!.id)
    const offer = seats.offer(profile, { limits: limits(), terms })
    expect(offer).toMatchObject({ modelRoute: `${runtime} · model`, routeClass })
    expect(offer.modelRouteNotice).toBe(runtime === 'subscription' ? LENDING_ROUTE_NOTICE : undefined)
  },
)

it('isolates memory and removes it on lender revocation, unlink, and expiry', () => {
  vi.useFakeTimers()
  seats.save(undefined, draft)
  const revoked = issue()
  const unlinked = issue()
  const expired = issue({ until: Date.now() + 1000 })
  seats.remember(revoked.id, 'Revoked memory')
  seats.remember(unlinked.id, 'Unlinked memory')
  expect(seats.context(expired.id).memory).toBe('')
  seats.remember(expired.id, 'Expired memory')
  grants.end(revoked.id)
  grants.endLink(unlinked.borrower.jwk, 'lent')
  expect(existsSync(revoked.file)).toBe(false)
  expect(existsSync(unlinked.file)).toBe(false)
  expect(seats.context(expired.id).memory).toBe('Expired memory')
  vi.advanceTimersByTime(1000)
  expect(existsSync(expired.file)).toBe(false)
  expect(() => seats.remember(expired.id, 'Late write')).toThrow('has ended')
})

it('retains only memory when the borrower asks at request time or when ending the grant', () => {
  seats.save(undefined, draft)
  const kept = issue({ keep: true })
  const ended = issue()
  const desk = new LendingDesk(join(dir, 'desk'), grants, () => {}, seats)
  seats.remember(kept.id, 'Keep this memory')
  seats.remember(ended.id, 'Also keep this')
  grants.end(kept.id)
  expect(desk.call('lend.end', { grantId: ended.id, keepMemory: true }, ended.borrower.thumbprint, ended.lender.thumbprint)).toEqual({ ended: true })
  expect(JSON.parse(readFileSync(kept.file, 'utf8'))).toEqual({ memory: 'Keep this memory', keepMemory: true })
  expect(JSON.parse(readFileSync(ended.file, 'utf8'))).toEqual({ memory: 'Also keep this', keepMemory: true })
  expect(() => seats.context(ended.id)).toThrow('has ended')
})
