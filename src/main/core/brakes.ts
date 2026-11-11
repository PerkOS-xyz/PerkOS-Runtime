/**
 * The `brakes` service: the emergency stop for every linked computer.
 *
 * Stop writes one record in the shared global scope, so it reaches every
 * computer linked to this one. Each computer that sees it stopped aborts the
 * work and reviews it runs, and while it stays stopped nothing starts on its
 * own: no task, review, merge, Sparky repair or update. Stopped tasks keep
 * their place, marked as paused. Resume clears the record everywhere and
 * lets the paused tasks go on.
 */
import { type Context, Service } from '@deepseek-ai/cordis'
import type { EmergencyStop } from '../../shared/contract'
import type {} from './log'
import type {} from './nodes'
import type {} from './oplog'
import type {} from './work'

declare module '@deepseek-ai/cordis' {
  interface Context {
    brakes: Brakes
  }
  interface Events {
    /** The emergency stop was pressed or released, here or on a linked computer. */
    'brakes/changed'(state: EmergencyStop): void
  }
}

const SCOPE = 'global'
const ENTITY = 'control'
const ID = 'emergency-stop'
/** What a task stopped by the emergency stop says, so Resume finds it again. */
export const PAUSED = 'Paused by the emergency stop.'

export class Brakes extends Service {
  static readonly inject = ['oplog', 'nodes']

  /** Whether this computer already stopped its own work for the current stop. */
  private applied = false
  private first = true
  private last = ''

  constructor(ctx: Context) {
    super(ctx, 'brakes')
    ctx.on('oplog/changed', scope => { if (scope === SCOPE) this.changed() })
    queueMicrotask(() => this.changed())
  }

  /** @returns whether everything is stopped, and who stopped it when. */
  state(): EmergencyStop {
    const fields = this.ctx.oplog.get(SCOPE, ENTITY, ID)
    if (fields?.['stopped'] !== true) return { stopped: false }
    return {
      stopped: true,
      ...(typeof fields['by'] === 'string' ? { by: fields['by'] } : {}),
      ...(typeof fields['at'] === 'number' ? { at: fields['at'] } : {}),
    }
  }

  /** True while the emergency stop holds. */
  get stopped(): boolean {
    return this.state().stopped
  }

  /** Stop everything on every linked computer. */
  stop(): EmergencyStop {
    const self = this.ctx.nodes.self()
    this.ctx.oplog.write(SCOPE, ENTITY, ID, { stopped: true, by: self.name, at: Date.now() })
    this.changed()
    return this.state()
  }

  /** Let everything go on again, on every linked computer. */
  resume(): EmergencyStop {
    const self = this.ctx.nodes.self()
    this.ctx.oplog.write(SCOPE, ENTITY, ID, { stopped: false, by: self.name, at: Date.now() })
    this.changed()
    return this.state()
  }

  private changed(): void {
    const state = this.state()
    const key = JSON.stringify(state)
    if (state.stopped && !this.applied) {
      this.applied = true
      const stopped = this.ctx.get('work')?.stopAll(PAUSED) ?? 0
      this.ctx.get('log')?.write('warn', 'brakes.stopped', { msg: `Everything stopped by ${state.by ?? 'a computer'}`, data: { stopped } })
    } else if (!state.stopped && (this.applied || this.first)) {
      // Also on start: this computer may have been off when someone pressed Resume.
      const wasStopped = this.applied
      this.applied = false
      const resumed = this.ctx.get('work')?.resumePaused(PAUSED) ?? 0
      if (wasStopped || resumed > 0) this.ctx.get('log')?.write('info', 'brakes.resumed', { msg: `Everything resumed by ${state.by ?? 'a computer'}`, data: { resumed } })
    }
    this.first = false
    if (key !== this.last) {
      this.last = key
      this.ctx.emit('brakes/changed', state)
    }
  }
}
