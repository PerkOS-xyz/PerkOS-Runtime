import type { WorkState } from './contract'

export interface Activity { text: string; at: number }
export const THINKING = 'Thinking...'
export const AGENT_WAIT = 'Waiting for the agent to finish '
export const FULL_BUILDER_WAIT = 'Waits for a free slot on this computer'
export const BUILDER_SPACING_WAIT = 'Starts in about '
const PREVIOUS_FULL_BUILDER_WAIT = 'This computer is at its builder limit'

const builderWaitPrefixes = [AGENT_WAIT, FULL_BUILDER_WAIT, BUILDER_SPACING_WAIT, PREVIOUS_FULL_BUILDER_WAIT] as const
type BuilderWait = `${typeof builderWaitPrefixes[number]}${string}`

export function isBuilderWait(text: string | undefined): text is BuilderWait {
  return text !== undefined && builderWaitPrefixes.some(prefix => text.startsWith(prefix))
}

export function activityLimit(text: string): number {
  return isBuilderWait(text) ? 4096 : 120
}
export function cutMiddle(text: string, budget: number): string {
  budget = Math.max(3, Math.floor(budget))
  if (text.length <= budget) return text
  const quietPrefix = text.match(/^Quiet for \d+ (?:min|hr) · /)?.[0].length ?? 0
  const tail = Math.min(Math.ceil((budget - 1) * .6), Math.max(1, budget - quietPrefix - 1))
  return `${text.slice(0, budget - tail - 1)}…${text.slice(-tail)}`
}
/** Two rows in the measured monospace font, allowing room for line breaks. */
export function activityBudget(width: number, characterWidth: number): number {
  return Math.max(3, Math.floor(width / characterWidth) * 2 - 3)
}

/** Bound untrusted activity again at the receiving window. */
export function incomingActivity(previous: Activity | undefined, text: string | undefined, at: number): Activity | undefined {
  if (text === undefined) return undefined
  if (!Number.isFinite(at) || (previous !== undefined && at < previous.at)) return previous
  return { text: cutMiddle(text.replace(/[\r\n\t]+/g, ' '), activityLimit(text)), at }
}
export function cardActivity(input: { run?: WorkState; away?: 'working' | 'queued'; remote?: Activity; online: boolean; now: number; agent: string; computer: string }): { text: string; moving: boolean; quiet: boolean } {
  const { run, away, remote, online, now, agent, computer } = input
  if (run?.state === 'queued' || away === 'queued') {
    const queuedActivity = run?.activity ?? (online ? remote?.text : undefined)
    return { text: queuedActivity ?? `Waiting for ${agent}${away === 'queued' ? ` on ${computer}` : ' to finish another task'}`, moving: false, quiet: false }
  }
  const activity = run === undefined
    ? online && !isBuilderWait(remote?.text) ? remote : undefined
    : { text: run.activity ?? THINKING, at: run.activityAt ?? now }
  if (activity === undefined) return { text: `${agent} is working on ${computer}…`, moving: false, quiet: false }
  const minutes = Math.max(1, Math.floor((now - activity.at) / 60_000))
  const quiet = now - activity.at >= 60_000
  const age = minutes >= 60 ? `${Math.floor(minutes / 60)} hr` : `${minutes} min`
  return { text: quiet ? `Quiet for ${age} · ${activity.text}` : activity.text, quiet, moving: !quiet }
}

/** One latest-value slot per task, with trailing delivery and explicit lifetime. */
export class ActivityThrottle {
  private slots = new Map<string, { sent: number; value: Activity | undefined; timer?: ReturnType<typeof setTimeout> }>()
  constructor(private send: (taskId: string, activity: Activity | undefined) => void) {}
  update(id: string, value: Activity): void {
    let slot = this.slots.get(id)
    if (slot === undefined) { slot = { sent: -Infinity, value }; this.slots.set(id, slot) }
    slot.value = value
    const flush = (): void => {
      if (slot!.timer !== undefined) clearTimeout(slot!.timer)
      slot!.timer = undefined
      slot!.sent = Date.now()
      this.send(id, slot!.value)
    }
    if (Date.now() - slot.sent >= 1000) flush()
    else if (slot.timer === undefined) slot.timer = setTimeout(flush, 1000 - (Date.now() - slot.sent))
  }
  forget(id: string): void {
    const slot = this.slots.get(id)
    if (slot?.timer !== undefined) clearTimeout(slot.timer)
    this.slots.delete(id)
    this.send(id, undefined)
  }
  dispose(): void {
    for (const slot of this.slots.values()) if (slot.timer !== undefined) clearTimeout(slot.timer)
    this.slots.clear()
  }
}

export function boardActivityVisible(status: string, run: unknown, away: unknown): boolean {
  return status === 'In progress' && (run !== undefined || away !== undefined)
}
export function activityDisplay(state: ReturnType<typeof cardActivity>, budget: number): string {
  return state.moving || state.quiet ? cutMiddle(state.text, budget) : state.text
}

/** Keep the final path component together when the head wraps. */
export function activityParts(text: string): [string, string] {
  const end = text.match(/^(.*[/\\])([^/\\]+)$/)
  return end ? [end[1]!, end[2]!] : [text, '']
}
/** Shrink against real layout, since word wrapping is not character wrapping. */
export function fitActivityBudget(initial: number, fits: (budget: number) => boolean): number {
  let budget = initial
  while (budget > 3 && !fits(budget)) budget--
  return budget
}
