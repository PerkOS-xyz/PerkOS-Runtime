/**
 * Asking this computer's person about a change that widens an agent's reach. The person approves only what they
 * were shown: a change too long for one message is asked about in parts, each shown in full, and nothing is approved
 * before the last part. Kept free of Electron so the rules can be tested.
 */
import type { LinkReachChange } from './link-permission'
import { LINK_REACH_PART_MS } from '../shared/linked-timeout'

/** Most lines and characters one message shows without the window cutting them. */
export const PAGE_LINES = 12
export const PAGE_CHARS = 1200

export interface LinkReachRequest {
  computer: string
  change: LinkReachChange
  /**
   * Set when the answer is kept on this computer, as for commands another computer allowed: the person can then
   * leave it for later, and Return, Esc or a closed window leave it undecided instead of declining it.
   */
  kept?: true
}

/** What one message box shows; `response` is the index of the pressed button, undefined when no answer came. */
export interface ReachMessage {
  message: string
  detail: string
  buttons: string[]
  defaultId: number
  cancelId: number
}

export type ShowReachMessage = (message: ReachMessage, signal: AbortSignal) => Promise<number | undefined>

/** Text a person can read: control and format characters, which could hide or reorder words, are left out. */
export function visible(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, char => char === '\n' ? char : '')
}

/**
 * Split a change's detail into parts that each fit one message, without leaving anything out.
 * @param detail - the full detail.
 * @returns the parts in order; joined by new lines they give back every character of `detail`.
 */
export function reachPages(detail: string): string[] {
  if (detail === '') return []
  const lines = detail.split('\n').flatMap(line => {
    if (line.length <= PAGE_CHARS) return [line]
    const pieces: string[] = []
    for (let start = 0; start < line.length; start += PAGE_CHARS) pieces.push(line.slice(start, start + PAGE_CHARS))
    return pieces
  })
  const pages: string[][] = []
  let page: string[] = []
  let chars = 0
  for (const line of lines) {
    const size = line.length + (page.length === 0 ? 0 : 1)
    if (page.length > 0 && (page.length >= PAGE_LINES || chars + size > PAGE_CHARS)) {
      pages.push(page)
      page = []
      chars = 0
    }
    chars += line.length + (page.length === 0 ? 0 : 1)
    page.push(line)
  }
  if (page.length > 0) pages.push(page)
  return pages.map(each => each.join('\n'))
}

/**
 * Ask about a change, in as many messages as it takes to show all of it.
 * @param request - who asks and what would change.
 * @param show - shows one message and waits for the answer.
 * @param signal - closes the current message if the request goes away.
 * @returns true once the person approved the last part, false when they declined, and undefined when nothing was
 * decided: a kept question left for later or dismissed, or a window that went away.
 */
export async function confirmReach(request: LinkReachRequest, show: ShowReachMessage, signal = new AbortController().signal): Promise<boolean | undefined> {
  const summary = visible(request.change.summary)
  const pages = reachPages(visible(request.change.detail ?? ''))
  const count = Math.max(pages.length, 1)
  for (let index = 0; index < count; index += 1) {
    const last = index === count - 1
    const part = count === 1 ? '' : ` (part ${index + 1} of ${count})`
    const go = last ? (request.kept ? 'Approve' : 'Allow change') : 'Next'
    // A kept answer can wait: Return and Esc land on Decide later. A one-time request is simply refused.
    const buttons = request.kept ? ['Decide later', 'Decline', go] : ['Decline', go]
    if (signal.aborted) return undefined
    const message = {
      message: `${visible(request.computer)} is asking to change agent access${part}`,
      detail: [index === 0 ? summary : '', pages[index] ?? ''].filter(Boolean).join('\n\n'),
      buttons,
      defaultId: 0,
      cancelId: 0,
    }
    const deadline = request.kept ? undefined : new AbortController()
    const reading = deadline === undefined ? signal : AbortSignal.any([signal, deadline.signal])
    const timer = deadline === undefined ? undefined : setTimeout(() => deadline.abort(), LINK_REACH_PART_MS).unref()
    let answer: number | undefined
    try {
      answer = await show(message, reading)
      if (reading.aborted) return undefined
    } finally {
      clearTimeout(timer)
    }
    if (answer === undefined || answer < 0 || answer >= buttons.length) return undefined
    if (answer !== buttons.length - 1) return request.kept && answer === 0 ? undefined : false
  }
  return true
}

/**
 * One question at a time. A question waiting its turn leaves as soon as its own signal aborts, so an expired one
 * neither holds the questions after it nor counts toward a limit.
 */
export class QuestionQueue {
  private readonly waiting: Array<() => void> = []
  private idle = Promise.resolve()
  private finish?: () => void

  /** The questions shown or waiting. */
  get size(): number {
    return this.waiting.length + (this.finish === undefined ? 0 : 1)
  }

  /** Resolves when every question currently taking or waiting for a turn has left. */
  whenIdle(): Promise<void> {
    return this.idle
  }

  /**
   * @param ask - shows the question once its turn comes; it should end soon after `signal` aborts.
   * @param signal - ends the wait for a turn.
   * @returns what `ask` returns; rejects with the signal's reason when it aborts before the turn.
   */
  run<T>(ask: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason)
        return
      }
      const start = (): void => {
        signal?.removeEventListener('abort', leave)
        Promise.resolve().then(ask).then(resolve, reject).finally(() => {
          const next = this.waiting.shift()
          if (next !== undefined) next()
          else {
            this.finish?.()
            this.finish = undefined
          }
        })
      }
      const leave = (): void => {
        const index = this.waiting.indexOf(start)
        if (index === -1) return
        this.waiting.splice(index, 1)
        reject(signal!.reason)
      }
      if (this.finish === undefined) {
        this.idle = new Promise<void>(done => { this.finish = done })
        start()
        return
      }
      this.waiting.push(start)
      signal?.addEventListener('abort', leave, { once: true })
    })
  }
}
