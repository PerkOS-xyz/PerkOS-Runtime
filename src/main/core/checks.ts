/**
 * The `checks` service: what the app looks at while the welcome screen is up.
 * Each check runs once per start and reports as it finishes, so the welcome
 * can show them one by one. A check that finds something to fix says so; none
 * of them blocks the app from opening.
 */
import { type Context, Service } from '@deepseek-ai/cordis'
import type { RuntimeStatus, StartupCheck } from '../../shared/contract'

declare module '@deepseek-ai/cordis' {
  interface Context {
    checks: Checks
  }
  interface Events {
    /** A startup check started or finished. */
    'checks/changed'(checks: StartupCheck[]): void
  }
}

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`

/** "A", "A and B", "A, B and C". */
const list = (items: readonly string[]): string => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`)

/**
 * One sentence on a group of runtimes: which can answer, and which need something.
 * @param runtimes - the group.
 * @param none - what to say when the group is empty.
 * @returns the check's state and detail.
 */
export function describeRuntimes(runtimes: readonly RuntimeStatus[], none: string): Pick<StartupCheck, 'state' | 'detail'> {
  if (runtimes.length === 0) return { state: 'ok', detail: none }
  const ready = runtimes.filter(runtime => runtime.state === 'ready').map(runtime => runtime.label)
  const waiting = runtimes.filter(runtime => runtime.state !== 'ready' && runtime.state !== 'unavailable').map(runtime => runtime.label)
  const parts = [
    ready.length === 0 ? '' : `${list(ready)} ${ready.length === 1 ? 'is' : 'are'} ready`,
    waiting.length === 0 ? '' : `${list(waiting)} ${waiting.length === 1 ? 'needs' : 'need'} setting up`,
  ].filter(Boolean)
  return { state: ready.length > 0 ? 'ok' : 'warn', detail: parts.length === 0 ? none : `${parts.join('; ')}.` }
}

export class Checks extends Service {
  static readonly inject = ['runtimes', 'connections', 'bots', 'orgs', 'projects', 'work']

  private items: StartupCheck[] = [
    { id: 'team', label: 'Your agents and businesses', state: 'waiting', detail: '' },
    { id: 'work', label: 'Unfinished work', state: 'waiting', detail: '' },
    { id: 'local', label: 'Models on this computer', state: 'waiting', detail: '' },
    { id: 'subscriptions', label: 'Your subscriptions', state: 'waiting', detail: '' },
    { id: 'free', label: 'Free models online', state: 'waiting', detail: '' },
  ]

  private started: Promise<void> | undefined
  private closed = false

  constructor(ctx: Context) {
    super(ctx, 'checks')
    ctx.effect(() => () => { this.closed = true })
  }

  /** @returns every check and where it stands. */
  list(): StartupCheck[] {
    return this.items.map(item => ({ ...item }))
  }

  /**
   * Run the checks once; later calls wait for the same run.
   * @returns when every check has finished.
   */
  run(): Promise<void> {
    // The app starts the run and does not wait for it. When the app closes first, the services the rest of the
    // run reads are gone: that is the end of the run, not an error. Anything else still fails it.
    this.started ??= this.runAll().catch((error: unknown) => {
      if (!this.closed) throw error
    })
    return this.started
  }

  private async runAll(): Promise<void> {
    await this.check('team', async () => {
      const agents = this.ctx.bots.list().length
      const businesses = this.ctx.orgs.list().length
      const projects = this.ctx.projects.list().length
      return { state: 'ok', detail: `${plural(agents, 'agent')}, ${plural(businesses, 'business', 'businesses')} and ${plural(projects, 'project')}.` }
    })
    await this.check('work', async () => {
      const moved = this.ctx.work.recover()
      return moved === 0
        ? { state: 'ok', detail: 'Nothing was left halfway.' }
        : { state: 'warn', detail: `${plural(moved, 'task')} the app closed on went back to Backlog, ready to start again.` }
    })
    const statuses = await this.ctx.runtimes.statuses()
    await this.check('local', async () => describeRuntimes(statuses.filter(runtime => runtime.local), 'No local runtime is installed.'))
    await this.check('subscriptions', async () => describeRuntimes(statuses.filter(runtime => runtime.subscription === true), 'None of Claude Code, Codex or Grok is installed.'))
    await this.check('free', async () => {
      const results = await this.ctx.connections.recheck()
      if (results.length === 0) return { state: 'ok', detail: 'None connected yet. Kilo Gateway works with no key.' }
      const answered = results.filter(result => result.ok).map(result => result.label)
      const silent = results.filter(result => !result.ok)
      if (silent.length === 0) return { state: 'ok', detail: `${list(answered)} ${answered.length === 1 ? 'answers' : 'answer'}.` }
      return { state: 'warn', detail: [answered.length === 0 ? '' : `${list(answered)} ${answered.length === 1 ? 'answers' : 'answer'}.`, ...silent.map(result => `${result.label} did not: ${result.reason}`)].filter(Boolean).join(' ') }
    })
    await this.ctx.runtimes.refresh()
  }

  private async check(id: string, run: () => Promise<Pick<StartupCheck, 'state' | 'detail'>>): Promise<void> {
    this.set(id, { state: 'running', detail: '' })
    try {
      this.set(id, await run())
    } catch (error) {
      // One failing check never stops the others or the app.
      this.set(id, { state: 'warn', detail: error instanceof Error ? error.message : String(error) })
    }
  }

  private set(id: string, patch: Pick<StartupCheck, 'state' | 'detail'>): void {
    this.items = this.items.map(item => (item.id === id ? { ...item, ...patch } : item))
    this.ctx.emit('checks/changed', this.list())
  }
}
