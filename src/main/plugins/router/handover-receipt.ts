import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readJson, writeJson } from '../../core/store'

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

export interface HandoverQuery {
  taskId: string
  from: string
  to: { ownerNode: string; agentId?: string }
  operation: HandoverOperation
  deadline: number
}

export class HandoverQueries {
  private readonly file: string

  constructor(dataDir: string) {
    this.file = join(dataDir, 'router-handover-queries.json')
  }

  read(): HandoverQuery[] {
    const rows = readJson(this.file, [])
    if (!Array.isArray(rows)) throw new Error('The handover queries are unreadable.')
    return rows.filter((value): value is HandoverQuery => {
      const row = value as Partial<HandoverQuery> | undefined | null
      return typeof row?.taskId === 'string' && typeof row.from === 'string' && typeof row.to?.ownerNode === 'string'
        && (row.to.agentId === undefined || typeof row.to.agentId === 'string') && Number.isSafeInteger(row.deadline)
        && typeof row.operation?.id === 'string' && typeof row.operation.projectId === 'string'
        && validHandoverCounter(row.operation.counter)
    })
  }

  save(query: HandoverQuery): void {
    writeJson(this.file, [...this.read().filter(other => other.taskId !== query.taskId), query])
  }

  remove(finished: Set<string>): void {
    if (finished.size > 0) writeJson(this.file, this.read().filter(row => !finished.has(row.operation.id)))
  }
}
