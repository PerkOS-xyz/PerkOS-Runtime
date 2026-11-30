export function linkedTimeout(computer: string): string {
  return `${computer} did not answer in time. The request may still have been applied there. Check that computer's card in Nodes before retrying.`
}
/** Covers the measured 5.1 s main-process pause plus network and timer jitter. */
export const LINK_LAG_ALLOWANCE_MS = 6_000

export function heartbeatExpired(silentMs: number, timeoutMs: number, timerLagMs: number): boolean {
  // A delayed local timer can run before already-buffered socket traffic.
  return silentMs > timeoutMs + LINK_LAG_ALLOWANCE_MS + Math.max(0, timerLagMs)
}

