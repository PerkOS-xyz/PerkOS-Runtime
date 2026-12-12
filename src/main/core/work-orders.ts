import { randomUUID } from 'node:crypto'

export interface TaskWorkerRun {
  projectId: string
  taskId: string
  runId: string
  ownerNode: string
  ownerCounter: number
}

type TaskWorkerAssignment = TaskWorkerRun & { deviceId: string }

export interface WorkOrder {
  agentId: string
  folder: string
  prompt: string
  offeredAt: number
  takenAt?: number
  assignment?: TaskWorkerAssignment & { id: string }
}

interface PendingOrder {
  order: WorkOrder
  stopTimer: () => void
  finish: (result: string | Error) => void
}

export class WorkOrders {
  private readonly orders = new Map<string, PendingOrder>()

  async offer(
    order: { agentId: string; folder: string; prompt: string },
    { signal, takeWithinMs = 10 * 60_000, assignment }: { signal?: AbortSignal; takeWithinMs?: number; assignment?: TaskWorkerAssignment } = {},
  ): Promise<string> {
    const { agentId } = order
    if (this.orders.has(agentId)) throw new Error('This agent already has an open work order.')
    if (signal?.aborted) throw new Error('Stopped.')

    return new Promise((resolve, reject) => {
      const stop = () => this.release(agentId, 'Stopped.')
      const timer = setTimeout(() => {
        this.release(agentId, 'The outside session did not take the task in time.')
      }, takeWithinMs).unref()
      const stopTimer = () => clearTimeout(timer)
      this.orders.set(agentId, {
        order: { ...order, offeredAt: Date.now(), ...(assignment === undefined ? {} : { assignment: { ...assignment, id: randomUUID() } }) },
        stopTimer,
        finish: result => {
          this.orders.delete(agentId)
          stopTimer()
          signal?.removeEventListener('abort', stop)
          if (result instanceof Error) reject(result)
          else resolve(result)
        },
      })
      signal?.addEventListener('abort', stop, { once: true })
    })
  }

  open(agentId: string): WorkOrder | undefined {
    const pending = this.orders.get(agentId)
    return pending && { ...pending.order }
  }

  take(agentId: string): WorkOrder | undefined {
    const pending = this.orders.get(agentId)
    if (!pending) return undefined
    pending.order.takenAt ??= Date.now()
    pending.stopTimer()
    return { ...pending.order }
  }

  handIn(agentId: string, summary: string): boolean {
    const pending = this.orders.get(agentId)
    if (!pending || !summary.trim()) return false
    pending.finish(summary)
    return true
  }

  release(agentId: string, reason: string): boolean {
    const pending = this.orders.get(agentId)
    if (!pending) return false
    pending.finish(new Error(reason))
    return true
  }
}
