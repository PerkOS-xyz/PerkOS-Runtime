/**
 * The `connections` service: the providers a person can connect (contributed
 * by plugins) and the ones they did connect, kept in
 * `<dataDir>/connections.json`. Keys go to the `secrets` service; this file
 * and every view sent to a window hold no key.
 */
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { ConnectionSection, ConnectionView } from '../../shared/contract'
import { readJson, writeJson } from './store'

declare module '@deepseek-ai/cordis' {
  interface Context {
    connections: Connections
  }
  interface Events {
    /** A provider was added, connected, disconnected or failed. */
    'connections/changed'(views: ConnectionView[]): void
  }
}

/** A provider a plugin offers on the Connections screen. */
export interface ConnectionProvider {
  id: string
  label: string
  section: ConnectionSection
  method: 'none' | 'key'
  summary: string
  keyUrl?: string
  keyPlaceholder?: string
  caveat?: string
  /**
   * Check the key (or that the service answers, for `none`) and list the models on offer.
   * @param key - the pasted key, for `key` providers.
   * @param signal - aborts the check.
   * @returns the model ids. Throws with a sentence the person can act on.
   */
  check(key: string | undefined, signal: AbortSignal): Promise<string[]>
  /** An authenticated probe on explicit connect when the model list is public. */
  validateKey?(key: string, models: readonly string[], signal: AbortSignal): Promise<void>
}

/** A provider the person connected, as a runtime uses it. */
export interface ActiveConnection {
  provider: ConnectionProvider
  models: string[]
  key: string | undefined
}

interface Stored {
  models: string[]
  checkedAt: number
  error?: string
}

/** How long a connect check may take before it counts as unreachable. */
const CHECK_TIMEOUT_MS = 20_000

const secretRef = (providerId: string): string => `connection/${providerId}`

function readStored(value: unknown): Stored | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { models, checkedAt, error } = value as Record<string, unknown>
  if (!Array.isArray(models) || typeof checkedAt !== 'number') return undefined
  return {
    models: models.filter((model): model is string => typeof model === 'string'),
    checkedAt,
    ...(typeof error === 'string' ? { error } : {}),
  }
}

export interface ConnectionsConfig {
  dataDir: string
}

export class Connections extends Service {
  static readonly inject = ['secrets']

  private readonly file: string
  private readonly registered = new Map<string, ConnectionProvider>()
  private readonly stored = new Map<string, Stored>()

  constructor(ctx: Context, config: ConnectionsConfig) {
    super(ctx, 'connections')
    this.file = join(config.dataDir, 'connections.json')
    const raw = readJson(this.file, {})
    for (const [id, value] of typeof raw === 'object' && raw !== null ? Object.entries(raw) : []) {
      const stored = readStored(value)
      if (stored !== undefined) this.stored.set(id, stored)
    }
  }

  /**
   * Offer a provider. Call inside `ctx.effect()` of the registering plugin.
   * Unregistering keeps the person's connection, so reloading the plugin keeps it too.
   * @param provider - the provider.
   * @returns the disposer that removes it from the screen.
   */
  register(provider: ConnectionProvider): () => void {
    if (this.registered.has(provider.id)) throw new Error(`connection provider "${provider.id}" is already registered`)
    this.registered.set(provider.id, provider)
    this.changed()
    return () => {
      this.registered.delete(provider.id)
      this.changed()
    }
  }

  /** @returns every offered provider with its state, in registration order. */
  views(): ConnectionView[] {
    return [...this.registered.values()].map(provider => this.view(provider))
  }

  /**
   * Connected providers among the given ones, in the order given, for a runtime to answer with.
   * @param providerIds - the providers the runtime serves.
   * @returns those connected and not failed, each with its key.
   */
  async active(providerIds: readonly string[]): Promise<ActiveConnection[]> {
    const active: ActiveConnection[] = []
    for (const id of providerIds) {
      const provider = this.registered.get(id)
      const stored = this.stored.get(id)
      if (provider === undefined || stored === undefined || stored.error !== undefined) continue
      const key = provider.method === 'key' ? await this.ctx.secrets.get(secretRef(id)) : undefined
      if (provider.method === 'key' && key === undefined) continue
      active.push({ provider, models: stored.models, key })
    }
    return active
  }

  /**
   * Check a provider and keep it. The key is stored only after the check passes.
   * @param providerId - the provider.
   * @param key - the pasted key, for `key` providers.
   * @returns the provider's new view.
   */
  async connect(providerId: string, key?: string): Promise<ConnectionView> {
    const provider = this.registered.get(providerId)
    if (provider === undefined) throw new Error('That provider is not available.')
    const trimmed = key?.trim() ?? ''
    if (provider.method === 'key' && trimmed === '') throw new Error(`Paste your ${provider.label} key first.`)
    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS)
    const models = await provider.check(provider.method === 'key' ? trimmed : undefined, signal)
    if (provider.method === 'key') {
      await provider.validateKey?.(trimmed, models, signal)
      await this.ctx.secrets.set(secretRef(providerId), trimmed)
    }
    this.stored.set(providerId, { models, checkedAt: Date.now() })
    this.save()
    return this.view(provider)
  }

  /** @param providerId - the provider to forget, together with its key. */
  disconnect(providerId: string): void {
    this.ctx.secrets.delete(secretRef(providerId))
    if (this.stored.delete(providerId)) this.save()
    else this.changed()
  }

  /**
   * Ask every connected provider again whether it answers, as the app starts, and keep its fresh model list.
   * A provider that does not answer is reported, not marked failed: the computer may simply be offline.
   * @returns one result per connected provider.
   */
  async recheck(): Promise<Array<{ label: string; ok: boolean; reason?: string }>> {
    const results: Array<{ label: string; ok: boolean; reason?: string }> = []
    for (const [id, stored] of this.stored) {
      const provider = this.registered.get(id)
      if (provider === undefined || stored.error !== undefined) continue
      const key = provider.method === 'key' ? await this.ctx.secrets.get(secretRef(id)) : undefined
      if (provider.method === 'key' && key === undefined) {
        results.push({ label: provider.label, ok: false, reason: 'its key cannot be read on this computer' })
        continue
      }
      try {
        const models = await provider.check(key, AbortSignal.timeout(CHECK_TIMEOUT_MS))
        this.stored.set(id, { ...stored, models, checkedAt: Date.now() })
        results.push({ label: provider.label, ok: true })
      } catch (error) {
        results.push({ label: provider.label, ok: false, reason: error instanceof Error ? error.message : String(error) })
      }
    }
    if (results.some(result => result.ok)) this.save()
    return results
  }

  /**
   * Mark a connected provider as failing, so runtimes skip it until the person connects it again.
   * @param providerId - the provider.
   * @param detail - what the person should do, such as connecting with a new key.
   */
  fail(providerId: string, detail: string): void {
    const stored = this.stored.get(providerId)
    if (stored === undefined) return
    this.stored.set(providerId, { ...stored, error: detail })
    this.save()
  }

  private view(provider: ConnectionProvider): ConnectionView {
    const stored = this.stored.get(provider.id)
    return {
      providerId: provider.id,
      label: provider.label,
      section: provider.section,
      method: provider.method,
      summary: provider.summary,
      ...(provider.keyUrl === undefined ? {} : { keyUrl: provider.keyUrl }),
      ...(provider.keyPlaceholder === undefined ? {} : { keyPlaceholder: provider.keyPlaceholder }),
      ...(provider.caveat === undefined ? {} : { caveat: provider.caveat }),
      state: stored === undefined ? 'off' : stored.error === undefined ? 'on' : 'error',
      ...(stored?.error === undefined ? {} : { detail: stored.error }),
      models: stored?.models ?? [],
    }
  }

  private save(): void {
    writeJson(this.file, Object.fromEntries(this.stored))
    this.changed()
  }

  private changed(): void {
    this.ctx.emit('connections/changed', this.views())
  }
}
