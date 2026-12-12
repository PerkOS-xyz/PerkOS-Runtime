import { createHash } from 'node:crypto'
import { isLinkedRequestId } from '../../shared/linked-timeout'
import type { PendingTaskNote } from '../../shared/task-note'
import type { Secrets } from './secrets'

type StoredTaskNote = PendingTaskNote & { ownerNode: string }

const operations = new WeakMap<Secrets, Map<string, Promise<void>>>()

export function taskNoteSlot(orgId: string, projectId: string, taskId: string): string {
  return 'pending-task-note/' + createHash('sha256').update(JSON.stringify([orgId, projectId, taskId])).digest('hex')
}

function withSlot<T>(secrets: Secrets, slot: string, operation: () => Promise<T>): Promise<T> {
  const waiting = operations.get(secrets) ?? new Map<string, Promise<void>>()
  operations.set(secrets, waiting)
  const result = (waiting.get(slot) ?? Promise.resolve()).then(operation)
  const done = result.then(() => undefined, () => undefined)
  waiting.set(slot, done)
  void done.then(() => { if (waiting.get(slot) === done) waiting.delete(slot) })
  return result
}

async function read(secrets: Secrets, slot: string): Promise<StoredTaskNote | undefined> {
  if (!secrets.has(slot)) return undefined
  try {
    const stored = await secrets.get(slot)
    const pending = JSON.parse(stored ?? 'null') as Partial<StoredTaskNote> | null
    if (pending && isLinkedRequestId(pending.requestId) && typeof pending.note === 'string' && pending.note.length <= 4_000
      && typeof pending.revision === 'string' && pending.revision.length <= 4_096
      && typeof pending.ownerNode === 'string' && pending.ownerNode !== '') {
      return { requestId: pending.requestId, note: pending.note, revision: pending.revision, ownerNode: pending.ownerNode }
    }
  } catch { /* Leave the saved draft in place if it cannot be opened. */ }
  throw new Error('Unlock this computer’s keychain to recover the pending note.')
}

export function pendingTaskNote(secrets: Secrets, slot: string): Promise<PendingTaskNote | undefined> {
  return withSlot(secrets, slot, async () => {
    const saved = await read(secrets, slot)
    return saved === undefined ? undefined : { note: saved.note, revision: saved.revision, requestId: saved.requestId }
  })
}

export function keepTaskNote(secrets: Secrets, slot: string, draft: PendingTaskNote, currentOwner: () => string | undefined): Promise<string> {
  return withSlot(secrets, slot, async () => {
    const existing = await read(secrets, slot)
    if (existing !== undefined) {
      if (existing.requestId === draft.requestId && existing.revision === draft.revision && existing.note === draft.note) return existing.ownerNode
      throw new Error('Retry or discard the pending note before sending another one.')
    }
    const ownerNode = currentOwner()
    if (ownerNode === undefined) throw new Error('This run changed. Open the active run before sending a note.')
    await secrets.set(slot, JSON.stringify({ ...draft, ownerNode }))
    return ownerNode
  })
}

export function discardTaskNote(secrets: Secrets, slot: string, requestId: string): Promise<void> {
  return withSlot(secrets, slot, async () => {
    if ((await read(secrets, slot))?.requestId === requestId) secrets.delete(slot)
  })
}
