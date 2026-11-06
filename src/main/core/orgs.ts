/**
 * The `orgs` service: the person's businesses (organizations in PerkOS Cloud)
 * and which one is open, kept in `<dataDir>/orgs.json`. The first start makes
 * a default business, so there is always one to work in.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Org } from '../../shared/contract'
import { field } from './json'
import { readJson, writeJson } from './store'

declare module '@deepseek-ai/cordis' {
  interface Context {
    orgs: Orgs
  }
  interface Events {
    /** A business was added or renamed, or another one was opened. */
    'orgs/changed'(orgs: Org[], activeOrgId: string): void
  }
}

export interface OrgsConfig {
  dataDir: string
}

const DEFAULT_NAME = 'My business'

function readOrg(value: unknown): Org | undefined {
  const id = field(value, 'id')
  const name = field(value, 'name')
  const createdAt = field(value, 'createdAt')
  if (typeof id !== 'string' || typeof name !== 'string' || typeof createdAt !== 'number') return undefined
  return { id, name, isDefault: field(value, 'isDefault') === true, createdAt }
}

function cleanName(name: string): string {
  const trimmed = name.trim().slice(0, 60)
  if (trimmed === '') throw new Error('A business needs a name.')
  return trimmed
}

export class Orgs extends Service {
  private readonly file: string
  private items: Org[]
  private activeId: string

  constructor(ctx: Context, config: OrgsConfig) {
    super(ctx, 'orgs')
    this.file = join(config.dataDir, 'orgs.json')
    const stored = readJson(this.file, null)
    const list = field(stored, 'orgs')
    this.items = Array.isArray(list) ? list.map(readOrg).filter((org): org is Org => org !== undefined) : []
    const active = field(stored, 'active')
    if (this.items.length === 0) this.items = [{ id: randomUUID(), name: DEFAULT_NAME, isDefault: true, createdAt: Date.now() }]
    if (!this.items.some(org => org.isDefault)) this.items[0] = { ...(this.items[0] as Org), isDefault: true }
    this.activeId = typeof active === 'string' && this.items.some(org => org.id === active) ? active : this.defaultOrg().id
    if (stored === null) this.save()
  }

  /** @returns every business, oldest first. */
  list(): Org[] {
    return this.items.map(org => ({ ...org }))
  }

  /** @returns the business created at first start. */
  defaultOrg(): Org {
    return this.items.find(org => org.isDefault) ?? (this.items[0] as Org)
  }

  /** @returns the id of the business that is open. */
  active(): string {
    return this.activeId
  }

  /**
   * @param id - a business id.
   * @returns whether that business exists.
   */
  has(id: string): boolean {
    return this.items.some(org => org.id === id)
  }

  /**
   * Add a business and open it.
   * @param name - its name.
   * @returns the new business.
   */
  create(name: string): Org {
    const org: Org = { id: randomUUID(), name: cleanName(name), isDefault: false, createdAt: Date.now() }
    this.items.push(org)
    this.activeId = org.id
    this.save()
    return { ...org }
  }

  /**
   * @param id - the business.
   * @param name - its new name.
   * @returns the renamed business.
   */
  rename(id: string, name: string): Org {
    const index = this.items.findIndex(org => org.id === id)
    const current = this.items[index]
    if (current === undefined) throw new Error('That business no longer exists.')
    const next = { ...current, name: cleanName(name) }
    this.items[index] = next
    this.save()
    return { ...next }
  }

  /** @param id - the business to open. */
  setActive(id: string): void {
    if (!this.has(id)) throw new Error('That business no longer exists.')
    if (this.activeId === id) return
    this.activeId = id
    this.save()
  }

  private save(): void {
    writeJson(this.file, { active: this.activeId, orgs: this.items })
    this.ctx.emit('orgs/changed', this.list(), this.activeId)
  }
}
