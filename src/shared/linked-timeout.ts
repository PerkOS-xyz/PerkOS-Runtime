export function linkedTimeout(computer: string): string {
  return `${computer} did not answer in time. The request may still have been applied there. Check that computer's card in Nodes before retrying.`
}

export function linkedQueued(computer: string): string {
  return `Queued for ${computer}, will be applied when it answers.`
}

export const LINK_EVENT_CHUNKS = 'x-perkos-event-chunks'
export const LINK_EVENT_CHARS = 32 * 1024

/** Reading time for each part of a confirmation on the affected computer. */
export const LINK_REACH_PART_MS = 50_000

// The linked API calls that may ask the affected window to confirm a change in agent access.
export const REACH_CALLS: ReadonlySet<unknown> = new Set([
  'bots.create', 'bots.update', 'desks.create', 'projects.folderStart', 'projects.folderDecide',
  'projects.setFolderPath', 'projects.setAllowed', 'projects.setAccess', 'chats.setFolderPath', 'chats.setAccess',
])

export function waitsForLinkReach(method: unknown): boolean {
  return REACH_CALLS.has(method)
}

export function isLinkedRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
}

/** Covers the measured 5.1 s main-process pause plus network and timer jitter. */
export const LINK_LAG_ALLOWANCE_MS = 6_000

export function heartbeatExpired(silentMs: number, timeoutMs: number, timerLagMs: number): boolean {
  // A delayed local timer can run before already-buffered socket traffic.
  return silentMs > timeoutMs + LINK_LAG_ALLOWANCE_MS + Math.max(0, timerLagMs)
}

