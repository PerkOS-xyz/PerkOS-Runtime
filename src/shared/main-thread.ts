export const MAIN_THREAD_BUSY = 'perf.main_thread_busy'

export interface MainThreadWarning {
  at: number
  op: string
  callsPerMinute: number
  secondsPerMinute: number
}

export function mainThreadWarningText(warning: MainThreadWarning): string {
  const { op, callsPerMinute, secondsPerMinute } = warning
  return `${op} kept the main thread busy for five minutes (${Math.round(callsPerMinute)} calls/min, ${secondsPerMinute.toFixed(1)} seconds/min).`
}
