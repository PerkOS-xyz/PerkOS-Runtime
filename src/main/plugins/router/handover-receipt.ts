import { createHash } from 'node:crypto'

export interface HandoverOperation {
  id: string
  projectId: string
  counter: number
  receiptOnly?: true
}

export function handoverOperationId(projectId: string, taskId: string, owner: string, counter: number,
  router: string, to: { ownerNode: string; agentId?: string }): string {
  return createHash('sha256').update(JSON.stringify([
    'router-handover-v1', projectId, taskId, owner, counter, router, to.ownerNode, to.agentId ?? null,
  ])).digest('hex')
}

export function validHandoverCounter(counter: unknown): counter is number {
  return typeof counter === 'number' && Number.isSafeInteger(counter) && counter > 0 && counter < Number.MAX_SAFE_INTEGER
}
