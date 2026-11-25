import type { ListenerEvent, ListenerMailInbox } from '../../shared/contract'
import { LISTENER_MAIL_UNAVAILABLE, normalizeListenerEvent } from '../../shared/listeners'
import { LISTENER_LIMITS } from './listener-store'

export interface ListenerMailMessage {
  id: string
  sender?: string
  /** Set only when the provider attests to this address. */
  verifiedSender?: string
  subject?: string
  receivedAt: number
}

interface ListenerMailReader {
  inbox: ListenerMailInbox
  /** Synchronous validity check for this credential lease, including after a read. */
  current(): boolean
  /** Snapshot an exclusive checkpoint at the current end of this inbox. */
  checkpoint(signal: AbortSignal): Promise<string>
  /** Read one ordered page strictly after cursor. The next cursor covers the entire page. */
  read(cursor: string, limit: number, signal: AbortSignal): Promise<{ cursor: string; messages: ListenerMailMessage[] }>
}

/** Implemented by a configured provider using its own read-only credential provisioning. */
export interface ListenerMailProvider {
  version: 1
  resolve(inboxId: string, signal: AbortSignal): Promise<ListenerMailInbox | undefined>
  open(inbox: ListenerMailInbox, signal: AbortSignal): Promise<ListenerMailReader | undefined>
}

function opaque(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\p{Cc}]/u.test(value)
}

function validInbox(value: ListenerMailInbox | undefined): value is ListenerMailInbox {
  return Boolean(value && [value.providerId, value.accountId, value.inboxId].every(id => opaque(id, 256)))
}

export function sameMailInbox(a: ListenerMailInbox, b: ListenerMailInbox): boolean {
  return a.providerId === b.providerId && a.accountId === b.accountId && a.inboxId === b.inboxId
}

export class ListenerMailAdapter {
  constructor(private readonly provider?: ListenerMailProvider) {}

  async bind(inboxId: string, signal: AbortSignal): Promise<ListenerMailInbox> {
    if (!opaque(inboxId, 256)) throw new Error('Enter the provisioned inbox ID.')
    try {
      const inbox = this.provider?.version === 1 ? await this.provider.resolve(inboxId, signal) : undefined
      if (!validInbox(inbox) || inbox.inboxId !== inboxId) throw new Error()
      const binding = { providerId: inbox.providerId, accountId: inbox.accountId, inboxId }
      await this.open(binding, signal)
      return binding
    } catch {
      throw new Error(LISTENER_MAIL_UNAVAILABLE)
    }
  }

  async checkpoint<T>(inbox: ListenerMailInbox, signal: AbortSignal, enable: (cursor: string) => T): Promise<T> {
    let cursor: string
    try {
      const reader = await this.open(inbox, signal)
      cursor = await reader.checkpoint(signal)
      if (!opaque(cursor, 4096)) throw new Error()
      this.check(reader, inbox, signal)
    } catch {
      throw new Error(LISTENER_MAIL_UNAVAILABLE)
    }
    return enable(cursor)
  }

  async poll(inbox: ListenerMailInbox, cursor: string, signal: AbortSignal,
    handle: (next: string, deliveries: { id: string; event: ListenerEvent }[]) => void): Promise<void> {
    const reader = await this.open(inbox, signal)
    const limit = LISTENER_LIMITS.pendingPerListener
    const page = await reader.read(cursor, limit, signal)
    if (!opaque(page.cursor, 4096) || !Array.isArray(page.messages) || page.messages.length > limit ||
      (page.messages.length > 0 && page.cursor === cursor)) throw new Error('Invalid inbox page.')
    const deliveries = page.messages.map(({ id, sender, verifiedSender, subject, receivedAt }) => {
      if (!opaque(id, 256) || !Number.isSafeInteger(receivedAt) || receivedAt < 0 || receivedAt > 8.64e15) {
        throw new Error('Invalid inbox message metadata.')
      }
      return { id, event: normalizeListenerEvent('email', {
        sender, verifiedsender: verifiedSender, subject, received: new Date(receivedAt).toISOString(),
      }) }
    })
    this.check(reader, inbox, signal)
    if (page.cursor !== cursor) handle(page.cursor, deliveries)
  }

  private async open(inbox: ListenerMailInbox, signal: AbortSignal): Promise<ListenerMailReader> {
    signal.throwIfAborted()
    const reader = this.provider?.version === 1 ? await this.provider.open({ ...inbox }, signal) : undefined
    if (!reader) throw new Error(LISTENER_MAIL_UNAVAILABLE)
    this.check(reader, inbox, signal)
    return reader
  }

  private check(reader: ListenerMailReader, inbox: ListenerMailInbox, signal: AbortSignal): void {
    signal.throwIfAborted()
    if (!validInbox(reader.inbox) || !sameMailInbox(reader.inbox, inbox) || !reader.current()) {
      throw new Error(LISTENER_MAIL_UNAVAILABLE)
    }
  }
}
