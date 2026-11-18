/**
 * The `runtimes` service: the registry runtime plugins add themselves to.
 * A plugin registers inside `ctx.effect()` so unloading it removes it.
 */
import { type Context, Service } from '@deepseek-ai/cordis'
import type { RuntimeStatus } from '../../shared/contract'
import type { BotRuntime } from './runtime'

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
  private last = ''
  private latest: RuntimeStatus[] = []

  constructor(ctx: Context) {
    super(ctx, 'runtimes')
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

  private async read(runtime: BotRuntime, force: boolean): Promise<RuntimeStatus> {
    const status = await runtime.status(force)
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
