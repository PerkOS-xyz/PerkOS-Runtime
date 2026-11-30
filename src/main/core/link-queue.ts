/** Most events a slow client may have waiting before its link is closed so it reconnects and resumes. */
export const LINK_QUEUE_EVENTS = 2_048
/**
 * Most characters a slow client may have waiting (queued here plus held by its socket). A new link's first sync
 * alone was 37 MB on 2026-11-30 (16 projects' boards), so the cap leaves room for that and only stops runaway growth.
 */
export const LINK_QUEUE_CHARS = 128 * 1024 * 1024

type Entry = { text: string; key?: string }

/**
 * The events waiting for one client's socket. A whole board that is replaced by a newer one before it is sent
 * is dropped, so a slow client holds at most one waiting copy of each board, and the queue is bounded by size as
 * well as by count: relayed boards are whole boards, each several megabytes.
 */
export class LinkQueue {
  private entries: Entry[] = []
  private chars = 0

  get length(): number { return this.entries.length }

  /** Characters waiting here, not counting the frame already being sent. */
  get queuedChars(): number { return this.chars }

  /**
   * Add one encoded event. With a key, an older waiting event with the same key is dropped first; the new one goes
   * to the end so events keep their order. Returns false when the queue is over its count or size limit.
   */
  push(text: string, key?: string, heldBySocket = 0): boolean {
    if (key !== undefined) {
      const index = this.entries.findIndex(entry => entry.key === key)
      if (index >= 0) {
        this.chars -= this.entries[index]!.text.length
        this.entries.splice(index, 1)
      }
    }
    this.entries.push(key === undefined ? { text } : { text, key })
    this.chars += text.length
    return this.entries.length <= LINK_QUEUE_EVENTS && this.chars + heldBySocket <= LINK_QUEUE_CHARS
  }

  shift(): string | undefined {
    const entry = this.entries.shift()
    if (entry === undefined) return undefined
    this.chars -= entry.text.length
    return entry.text
  }

  clear(): void {
    this.entries = []
    this.chars = 0
  }
}
