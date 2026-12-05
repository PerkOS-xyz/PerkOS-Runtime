import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import {
  labelAllows, LENDING_ROUTE_NOTICE, type LendingNoteRef, type LendingOffer,
  type LendingRoute, type LendingSeatDraft, type LendingSeatView,
} from '../../../shared/contract'
import { strictestLabel } from '../../../shared/knowledge-privacy'
import { modelName, ROUTE_CLASS_LABELS } from '../../../shared/model-choice'
import type { Knowledge } from '../../core/knowledge'
import { knowledgeRouteClass } from '../../core/knowledge-privacy'
import { lendingLimits, lendingTerms, type LendingGrants } from '../../core/lending-grant'
import { objectOf } from '../../core/link-exchange'
import { trustedRoutes } from '../../core/runtimes'
import { readJson, writeJson } from '../../core/store'

type PackNote = ReturnType<Knowledge['copyForLending']>[number]
type Seat = Omit<LendingSeatDraft, 'pack'> & { id: string; pack: PackNote[] }
type GrantSeat = Seat & { route: LendingRoute }
type Session = { seat?: GrantSeat; memory: string; keepMemory: boolean }

function line(value: unknown, field: string, max = 200): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max || /[\p{Cc}\p{Cf}]/u.test(value)) {
    throw new Error(`Enter a valid ${field}.`)
  }
  return value.trim()
}

/** Guest profiles and grant state live in the lender's data folder, outside the ordinary agents and chats. */
export class LendingSeats {
  private readonly profiles: string
  private readonly sessions: string
  private expiry?: NodeJS.Timeout

  constructor(private readonly ctx: Context, private readonly dataDir: string, private readonly grants: LendingGrants) {
    this.profiles = join(dataDir, 'lending-seats.json')
    this.sessions = join(dataDir, 'lending-seat-sessions')
    this.reap()
  }

  private stored(): Seat[] { return readJson(this.profiles, []) as Seat[] }

  private route({ runtime, model }: Pick<Seat, 'runtime' | 'model'>): LendingRoute | undefined {
    const status = this.ctx.get('runtimes')?.known().find(item => item.id === runtime)
    if (status?.state !== 'ready' || (model !== '' && !status.models.includes(model) && model !== status.defaultModel)) return
    const routeClass = knowledgeRouteClass(status, model)
    if (routeClass === undefined) return
    return {
      modelRoute: modelName(status, runtime, model), routeClass,
      ...(status.subscription === true && routeClass === 'own-vendor' ? { modelRouteNotice: LENDING_ROUTE_NOTICE } : {}),
    }
  }

  list(): LendingSeatView[] {
    return this.stored().map(seat => ({
      ...seat, pack: seat.pack.map(({ id, scopeId }) => ({ id, scopeId })), route: this.route(seat),
    }))
  }

  save(id: unknown, value: unknown): void {
    const { name, role, instructions, runtime, model, pack } = objectOf(value)
    if (typeof instructions !== 'string' || instructions.trim() === '' || instructions.length > 32_000) {
      throw new Error('Enter guest instructions of up to 32,000 characters.')
    }
    if (typeof model !== 'string' || !Array.isArray(pack)) throw new Error('Choose a model and lending pack.')
    const current = this.stored()
    if (id !== undefined && id !== null && !current.some(each => each.id === id)) throw new Error('That guest seat is unavailable.')
    const selection = { runtime: line(runtime, 'model runtime'), model }
    if (this.route(selection) === undefined) throw new Error('Choose an available model route with a known class.')
    const refs = new Map<string, LendingNoteRef>()
    for (const value of pack) {
      const ref = objectOf(value)
      const scopeId = line(ref.scopeId, 'note scope')
      const id = line(ref.id, 'note ID')
      refs.set(JSON.stringify([scopeId, id]), { scopeId, id })
    }
    const seat = {
      id: typeof id === 'string' ? id : randomUUID(), name: line(name, 'seat name'), role: line(role, 'seat role'),
      instructions: instructions.trim(), ...selection, pack: refs.size === 0 ? [] : this.ctx.knowledge.copyForLending([...refs.values()]),
    }
    writeJson(this.profiles, typeof id === 'string' ? current.map(each => each.id === id ? seat : each) : [...current, seat])
  }

  resolve(id: unknown): GrantSeat {
    const seat = this.stored().find(each => each.id === id)
    if (seat === undefined) throw new Error('Choose a guest seat from this computer’s Agents screen.')
    const route = this.route(seat)
    if (route === undefined) throw new Error('The guest seat’s model route is unavailable.')
    return { ...seat, route }
  }

  private packFor(seat: GrantSeat): PackNote[] {
    if (seat.pack.length === 0) return []
    const labelOf = this.ctx.knowledge.lendingLabels()
    const trusted = trustedRoutes(this.dataDir)
    return seat.pack.filter(note => {
      const label = strictestLabel([note.privacy, labelOf(note)])
      return label !== 'private' && labelAllows(label, seat.route.routeClass, trusted)
    })
  }

  offer(seat: GrantSeat, draft: { limits: unknown; terms: unknown }): LendingOffer {
    const limits = lendingLimits(draft.limits)
    if (limits.until <= Date.now()) throw new Error('Choose an expiry in the future.')
    return {
      seatId: seat.id, agent: { name: seat.name, role: seat.role }, ...seat.route,
      packLabels: this.packFor(seat).map(note => note.title), limits, terms: lendingTerms(draft.terms),
    }
  }

  currentOffer(offer: LendingOffer | undefined): LendingOffer | undefined {
    if (offer?.seatId === undefined) return
    try {
      if (isDeepStrictEqual(this.offer(this.resolve(offer.seatId), offer), offer)) return offer
    } catch { /* The seat or its route is unavailable. */ }
  }

  private file(id: string): string { return join(this.sessions, `${id}.json`) }

  prepare(id: string, seat: GrantSeat, keepMemory: boolean): void {
    writeJson(this.file(id), { seat: { ...seat, pack: this.packFor(seat) }, memory: '', keepMemory } satisfies Session)
  }

  discard(id: string): void {
    const file = this.file(id)
    rmSync(file, { force: true })
    rmSync(`${file}.tmp`, { force: true })
  }

  private active(id: string): Session & { seat: GrantSeat } {
    const record = this.grants.list().find(each => each.direction === 'lent' && each.grant.id === id)
    if (record === undefined || record.endedAt !== undefined || record.grant.limits.until <= Date.now()) {
      throw new Error('The guest seat’s grant has ended.')
    }
    const state = readJson(this.file(id), undefined) as Session | undefined
    if (state?.seat === undefined) throw new Error('The grant has no guest seat.')
    if (state.seat.id !== record.grant.seat.id || state.seat.route.modelRoute !== record.grant.seat.modelRoute) {
      throw new Error('The guest seat does not match the grant’s approved model route.')
    }
    return { ...state, seat: state.seat }
  }

  /** The guest runner gets only this grant's prompt and memory, with the approved route. */
  context(id: string, resolveDefault = false) {
    const { seat, memory } = this.active(id)
    if (!isDeepStrictEqual(this.route(seat), seat.route)) throw new Error('The guest seat’s approved model route changed.')
    const model = resolveDefault && seat.model === ''
      ? this.ctx.get('runtimes')?.known().find(runtime => runtime.id === seat.runtime)?.defaultModel ?? '' : seat.model
    return {
      runtime: seat.runtime, model, routeClass: seat.route.routeClass, memory,
      prompt: [seat.instructions, ...this.packFor(seat).map(note => note.text)].join('\n\n'),
    }
  }

  remember(id: string, memory: string): void {
    writeJson(this.file(id), { ...this.active(id), memory })
  }

  keepMemory(id: string, keepMemory: boolean): void {
    const state = readJson(this.file(id), undefined) as Session | undefined
    if (state?.seat !== undefined) writeJson(this.file(id), { ...state, keepMemory })
  }

  reap(): void {
    this.dispose()
    if (!existsSync(this.sessions)) return
    const lent = new Map(this.grants.list().filter(record => record.direction === 'lent').map(record => [record.grant.id, record]))
    let next = Infinity
    const now = Date.now()
    for (const name of readdirSync(this.sessions)) {
      if (/^[\da-f-]{36}\.json\.tmp$/.test(name)) rmSync(join(this.sessions, name), { force: true })
      if (!/^[\da-f-]{36}\.json$/.test(name)) continue
      const record = lent.get(name.slice(0, -5))
      if (record !== undefined && record.endedAt === undefined && record.grant.limits.until > now) {
        next = Math.min(next, record.grant.limits.until)
        continue
      }
      const file = join(this.sessions, name)
      const state = readJson(file, undefined) as Session | undefined
      if (record === undefined || state?.keepMemory !== true) rmSync(file, { force: true })
      else if (state.seat !== undefined) writeJson(file, { memory: state.memory, keepMemory: true } satisfies Session)
    }
    if (Number.isFinite(next)) this.expiry = setTimeout(() => this.reap(), Math.min(next - now, 2 ** 31 - 1)).unref()
  }

  dispose(): void { clearTimeout(this.expiry) }
}
