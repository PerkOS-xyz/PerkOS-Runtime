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
    void this.refresh()
    return () => {
      this.entries.delete(runtime.id)
      void this.refresh()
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
  async statuses(): Promise<RuntimeStatus[]> {
    return Promise.all([...this.entries.values()].map(async runtime => ({ ...await runtime.status(), ...((runtime.route === undefined || runtime.chatOnly === true) && runtime.worksInFolders !== true ? {} : { tools: true }) })))
  }

  /** @returns the statuses from the last refresh, without asking the runtimes again. */
  known(): RuntimeStatus[] {
    return this.latest
  }

  /** Re-read every status and announce it when anything changed. */
  async refresh(): Promise<void> {
    const statuses = await this.statuses()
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
    await this.refresh()
  }
}
