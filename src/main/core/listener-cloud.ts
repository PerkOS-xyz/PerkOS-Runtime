import type { ListenerCloudAvailability, ListenerCloudBinding, ListenerCloudEnvelope } from '../../shared/contract'
import { LISTENER_CLOUD_UNAVAILABLE } from '../../shared/listeners'
import type { ListenerStore } from './listener-store'

export const LISTENER_CLOUD_VERSION = 1
export const LISTENER_CLOUD_LIMITS = { batch: 32, replayMs: 24 * 60 * 60_000 } as const

export type ListenerCloudConfiguration = {
  state: 'active' | 'paused' | 'revoked'
  binding: ListenerCloudBinding
}

/** V1 transport supplied by an authenticated account/node session.
 * Pull leaves unacknowledged events eligible for replay until expiry or cancellation
 * of the binding. The transport must bound and decode responses before returning
 * them and honor AbortSignal on both operations. Acknowledgements are idempotent.
 */
export interface ListenerCloudTransport {
  version: typeof LISTENER_CLOUD_VERSION
  pull(request: { binding: ListenerCloudBinding; limit: number }, signal: AbortSignal): Promise<
    | { state: 'online'; events: readonly ListenerCloudEnvelope[] }
    | { state: 'offline' }
  >
  acknowledge(receipt: {
    binding: ListenerCloudBinding
    eventId: string
    disposition: 'accepted' | 'duplicate'
  }, signal: AbortSignal): Promise<void>
}

const bindingFields = ['accountId', 'projectId', 'nodeId', 'listenerId', 'revision', 'ingressId'] as const
const validId = (id: unknown): id is string => typeof id === 'string' && id.trim().length > 0 && id.length <= 256
const sameBinding = (left: ListenerCloudBinding | undefined, right: ListenerCloudBinding) =>
  Boolean(left && bindingFields.every(field => left[field] === right[field]))

type ReplayResult =
  | { state: 'unavailable' | 'offline' | 'cancelled' | 'inactive' }
  | { state: 'online'; acknowledged: number; refused: number; deferred: number }

export class ListenerCloudAdapter {
  constructor(
    private readonly store: Pick<ListenerStore, 'acceptCloud'>,
    private readonly transport?: ListenerCloudTransport,
    private readonly now: () => number = Date.now,
  ) {}

  availability(): ListenerCloudAvailability {
    return this.transport?.version === LISTENER_CLOUD_VERSION
      ? { state: 'available' }
      : { state: 'unavailable', reason: LISTENER_CLOUD_UNAVAILABLE }
  }

  /** Read current local configuration again after every network wait. Config
   * changes and account sign-out must also abort the session's in-flight I/O.
   */
  async replay(current: () => ListenerCloudConfiguration | undefined, signal: AbortSignal): Promise<ReplayResult> {
    const transport = this.transport
    if (transport?.version !== LISTENER_CLOUD_VERSION) return { state: 'unavailable' }
    if (signal.aborted) return { state: 'cancelled' }
    const config = current()
    if (config?.state !== 'active' || !bindingFields.every(field => validId(config.binding[field]))) {
      return { state: 'inactive' }
    }
    const binding = Object.freeze({ ...config.binding })
    const stillActive = () => {
      const latest = current()
      return latest?.state === 'active' && sameBinding(latest.binding, binding)
    }
    try {
      const batch = await transport.pull({ binding, limit: LISTENER_CLOUD_LIMITS.batch }, signal)
      if (signal.aborted) return { state: 'cancelled' }
      if (!stillActive()) return { state: 'inactive' }
      if (batch.state === 'offline') return { state: 'offline' }
      if (!Array.isArray(batch.events) || batch.events.length > LISTENER_CLOUD_LIMITS.batch) {
        throw new Error('Cloud listener transport exceeded the replay batch limit.')
      }
      const result = { state: 'online' as const, acknowledged: 0, refused: 0, deferred: 0 }
      for (const event of batch.events) {
        if (signal.aborted) return { state: 'cancelled' }
        if (!stillActive()) return { state: 'inactive' }
        const isCurrent = event?.version === LISTENER_CLOUD_VERSION && sameBinding(event.binding, binding)
        const at = this.now()
        if (!isCurrent || !validId(event.eventId) || !Number.isSafeInteger(event.receivedAt) ||
          !Number.isSafeInteger(event.expiresAt) || event.receivedAt < 0 || event.receivedAt > at ||
          event.expiresAt <= at || event.expiresAt - event.receivedAt > LISTENER_CLOUD_LIMITS.replayMs) {
          result.refused++
          continue
        }
        const disposition = this.store.acceptCloud(binding, event)
        if (disposition === 'refused') { result.refused++; continue }
        if (disposition === 'full') { result.deferred++; continue }
        await transport.acknowledge({ binding, eventId: event.eventId, disposition }, signal)
        result.acknowledged++
      }
      return signal.aborted ? { state: 'cancelled' } : result
    } catch (failure) {
      if (signal.aborted) return { state: 'cancelled' }
      throw failure
    }
  }
}
