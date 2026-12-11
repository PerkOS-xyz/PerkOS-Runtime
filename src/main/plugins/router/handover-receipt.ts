import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readJson, writeJson } from '../../core/store'

export interface HandoverOperation {
  id: string
  projectId: string
  counter: number
  receiptOnly?: true
  placementGeneration?: string
}

export function handoverOperationId(projectId: string, taskId: string, owner: string, counter: number,
  router: string, to: { ownerNode: string; agentId?: string }, placementGeneration?: string): string {
  const identity = [projectId, taskId, owner, counter, router, to.ownerNode, to.agentId ?? null]
  const data = placementGeneration === undefined ? ['router-handover-v1', ...identity]
    : ['router-placement-v1', ...identity, placementGeneration]
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

export function validPlacementGeneration(generation: unknown): generation is string {
  return typeof generation === 'string' && /^task:[1-9]\d{0,15}:[\da-f-]{36}:[\da-f-]{36}$/.test(generation)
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
        && validHandoverCounter(row.operation.counter) && (row.operation.placementGeneration === undefined
          || validPlacementGeneration(row.operation.placementGeneration))
    })
  }

  save(query: HandoverQuery): void {
    writeJson(this.file, [...this.read().filter(other => other.taskId !== query.taskId), query])
  }

  remove(finished: Set<string>): void {
    if (finished.size > 0) writeJson(this.file, this.read().filter(row => !finished.has(row.operation.id)))
  }
}
