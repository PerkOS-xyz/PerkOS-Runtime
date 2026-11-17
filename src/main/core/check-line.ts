import type { Log, LogFields } from './log'

export interface CheckTurn {
  code: string
  signal?: AbortSignal
  waiting?: (code: string) => void
  ready?: () => void
  log?: Log
  fields?: LogFields
}

/** FIFO shared by work and merge checks on this computer. */
export class CheckLine {
  private active?: CheckTurn
  private pending: Array<{ turn: CheckTurn; start: () => void }> = []

  get running(): number { return this.active === undefined ? 0 : 1 }

  async run<T>(turn: CheckTurn, checks: () => Promise<T>): Promise<T> {
    turn.signal?.throwIfAborted()
    const since = performance.now()
    const waited = this.active !== undefined
    await new Promise<void>((resolve, reject) => {
      const entry = { turn, start: () => {
        turn.signal?.removeEventListener('abort', abort)
        this.active = turn
        resolve()
      } }
      const abort = () => {
        this.pending = this.pending.filter(item => item !== entry)
        reject(turn.signal?.reason ?? new Error('Stopped.'))
      }
      if (!this.active) entry.start()
      else {
        this.pending.push(entry)
        turn.signal?.addEventListener('abort', abort, { once: true })
        turn.log?.write('info', 'check.waiting', { ...turn.fields, data: { runningTaskCode: this.active.code, durationMs: 0 } })
        turn.waiting?.(this.active.code)
      }
    })
    try {
      turn.signal?.throwIfAborted()
      if (waited) turn.log?.write('info', 'check.started', { ...turn.fields, data: { durationMs: Math.round(performance.now() - since) } })
      turn.ready?.()
      return await checks()
    } finally {
      this.active = undefined
      const next = this.pending.shift()
      next?.start()
      if (next) for (const entry of this.pending) entry.turn.waiting?.(next.turn.code)
    }
  }
}

export const checkLine = new CheckLine()
