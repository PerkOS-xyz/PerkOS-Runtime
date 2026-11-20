import { MAIN_THREAD_BUSY, type MainThreadWarning } from '../../shared/main-thread'
import type { Log } from './log'

export async function mainThreadWarnings(log: Log | undefined, now: number, limit = 20): Promise<MainThreadWarning[]> {
  const page = await log?.query({
    eventPrefix: MAIN_THREAD_BUSY, level: 'warn',
    from: new Date(now - 86_400_000).toISOString(), to: new Date(now).toISOString(), limit,
  })
  return (page?.entries ?? []).flatMap(entry => {
    const data = entry.data as Partial<MainThreadWarning> | null
    const at = Date.parse(entry.ts)
    if (entry.event !== MAIN_THREAD_BUSY || !Number.isFinite(at) || typeof data?.op !== 'string'
      || typeof data.callsPerMinute !== 'number' || !Number.isFinite(data.callsPerMinute)
      || typeof data.secondsPerMinute !== 'number' || !Number.isFinite(data.secondsPerMinute)) return []
    return [{ at, op: data.op, callsPerMinute: data.callsPerMinute, secondsPerMinute: data.secondsPerMinute }]
  })
}
