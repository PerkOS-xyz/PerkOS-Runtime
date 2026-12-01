/**
 * The `runtimes` service: the registry runtime plugins add themselves to.
 * A plugin registers inside `ctx.effect()` so unloading it removes it.
 */
import { type Context, Service } from '@deepseek-ai/cordis'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RouteClass, RuntimeStatus } from '../../shared/contract'
import { DEFAULT_TRUSTED_ROUTES, isTrustedRoute, ROUTE_CLASSES, ROUTE_CLASS_LABELS } from '../../shared/model-choice'
import type { BotRuntime } from './runtime'
import { writeJson } from './store'

/** A computer's own preferences. No shared operation carries these. */
export function trustedRoutes(dataDir: string): RouteClass[] {
  let stored: unknown
  try {
    stored = JSON.parse(readFileSync(join(dataDir, 'trusted-routes.json'), 'utf8'))
  } catch (error) {
    // A missing file gets the first-run defaults. A damaged or unreadable file grants no trust.
    return error instanceof Error && 'code' in error && error.code === 'ENOENT' ? [...DEFAULT_TRUSTED_ROUTES] : []
  }
  return Array.isArray(stored) ? ROUTE_CLASSES.filter(route => isTrustedRoute(route, stored)) : []
}

export function setTrustedRoute(dataDir: string, route: unknown, trusted: unknown): RouteClass[] {
  if (typeof route !== 'string' || !Object.hasOwn(ROUTE_CLASS_LABELS, route) || typeof trusted !== 'boolean') {
    throw new Error('Choose a valid model route class and trust setting.')
  }
  const previous = trustedRoutes(dataDir)
  const next = ROUTE_CLASSES.filter(item => item === route ? trusted : isTrustedRoute(item, previous))
  writeJson(join(dataDir, 'trusted-routes.json'), next)
  return next
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    runtimes: Runtimes
  }
  interface Events {
    /** A runtime was added or removed, or its status changed. */
    'runtimes/changed'(statuses: RuntimeStatus[]): void
  }
}

export class Runtimes extends Service {
  private readonly entries = new Map<string, BotRuntime>()
  private readonly connectionRests = new Map<string, { until: number; timer: NodeJS.Timeout }>()
  private last = ''
  private latest: RuntimeStatus[] = []

  constructor(ctx: Context) {
    super(ctx, 'runtimes')
    ctx.effect(() => () => {
      for (const rest of this.connectionRests.values()) clearTimeout(rest.timer)
      this.connectionRests.clear()
    })
  }

  /**
   * Add a runtime. Call inside `ctx.effect()` of the registering plugin.
   * @param runtime - the runtime to add.
   * @returns the disposer that removes it.
   */
  add(runtime: BotRuntime): () => void {
    if (this.entries.has(runtime.id)) throw new Error(`runtime "${runtime.id}" is already registered`)
    this.entries.set(runtime.id, runtime)
    void this.refresh(runtime.id)
    return () => {
      this.entries.delete(runtime.id)
      this.publish(this.latest.filter(status => status.id !== runtime.id))
    }
  }

  /**
   * @param id - runtime id.
   * @returns the runtime, or undefined when no plugin provides it.
   */
  get(id: string): BotRuntime | undefined {
    return this.entries.get(id)
  }

  /** @returns every runtime's current status, in registration order. */
  async statuses(force = false): Promise<RuntimeStatus[]> {
    return Promise.all([...this.entries.values()].map(runtime => this.read(runtime, force)))
  }

  connectionRestUntil(id: string): number | undefined {
    const until = this.connectionRests.get(id)?.until
    return until !== undefined && until > Date.now() ? until : undefined
  }

  restConnection(id: string, until: number): void {
    clearTimeout(this.connectionRests.get(id)?.timer)
    const refresh = () => {
      // Silent: the next regular status refresh can publish the change.
      void this.refresh(id).catch(() => undefined)
    }
    const timer = setTimeout(() => {
      this.connectionRests.delete(id)
      refresh()
    }, until - Date.now())
    timer.unref()
    this.connectionRests.set(id, { until, timer })
    refresh()
  }

  async read(runtime: BotRuntime, force = false): Promise<RuntimeStatus> {
    const report = await runtime.status(force)
    const current = runtime.accessLevels === undefined ? report : { ...report, accessLevels: runtime.accessLevels }
    const until = this.connectionRestUntil(runtime.id)
    const reason = 'The model service dropped the connection.'
    const status: RuntimeStatus = until === undefined ? current : {
      ...current, state: 'busy', models: [], detail: reason,
      cooling: [...(current.cooling ?? []), { label: current.label, until, reason }],
    }
    return (runtime.route !== undefined && runtime.chatOnly !== true) || runtime.worksInFolders === true ? { ...status, tools: true } : status
  }

  /** @returns the statuses from the last refresh, without asking the runtimes again. */
  known(): RuntimeStatus[] {
    return this.latest
  }

  /** Re-read all statuses, or just one runtime, and announce changes. Force bypasses sign-in caches. */
  async refresh(id?: string, force = false): Promise<void> {
    const entries = [...this.entries.values()].filter(runtime => id === undefined || runtime.id === id)
    const updated = await Promise.all(entries.map(async runtime => ({ runtime, status: await this.read(runtime, force) })))
    const latest = new Map(this.latest.map(status => [status.id, status]))
    for (const { runtime, status } of updated) {
      if (this.entries.get(runtime.id) === runtime) latest.set(runtime.id, status)
    }
    this.publish([...this.entries.keys()].flatMap(runtimeId => latest.get(runtimeId) ?? []))
  }

  private publish(statuses: RuntimeStatus[]): void {
    this.latest = statuses
    const snapshot = JSON.stringify(statuses)
    if (snapshot === this.last) return
    this.last = snapshot
    this.ctx.emit('runtimes/changed', statuses)
  }

  /**
   * Run a runtime action, then refresh.
   * @param runtimeId - runtime id.
   * @param actionId - action id from its status.
   */
  async act(runtimeId: string, actionId: string): Promise<void> {
    const runtime = this.entries.get(runtimeId)
    if (runtime?.act === undefined) throw new Error(`runtime "${runtimeId}" has no actions`)
    await runtime.act(actionId)
    await this.refresh(runtimeId)
  }
}
