import type { Context } from '@deepseek-ai/cordis'
import { readBoardPass } from './projects'
import { join } from 'node:path'
import { needsYou } from '../../shared/needs-you'
import { sparkyOf } from '../../shared/setup'
import type { Oplog } from './oplog'
import { readJson, writeJson } from './store'

export type RequestPart = {
  projectId: string; key: string; brief: string; taskIds: string[]; told?: true
  reportedFinished?: true
  reportedNeedsPerson?: string[]
}
export type SparkyRequest = { id: string; words: string; at: number; parts: RequestPart[]; closed?: true }

const SCOPE = 'global'
const ENTITY = 'sparky-request'
type SharedPart = Pick<RequestPart, 'projectId' | 'key' | 'taskIds'>

function isSharedPart(value: unknown): value is SharedPart {
  if (typeof value !== 'object' || value === null) return false
  const { projectId, key, taskIds } = value as Record<string, unknown>
  return typeof projectId === 'string' && typeof key === 'string' && Array.isArray(taskIds)
    && taskIds.every(id => typeof id === 'string')
}

function readShared(id: string, fields: Record<string, unknown> | undefined, local?: SparkyRequest): SparkyRequest | undefined {
  if (fields === undefined) return undefined
  const { at, parts } = fields
  if (typeof at !== 'number' || !Array.isArray(parts) || !parts.every(isSharedPart)) return undefined
  return {
    id, at, words: local?.words ?? '',
    parts: parts.map(({ projectId, key, taskIds }, index) => {
      const reportedNeedsPerson = taskIds.filter(taskId => fields[`${index}:needs-person:${taskId}`] === true)
      return {
        projectId, key, taskIds, brief: local?.parts.find(part => part.projectId === projectId && part.key === key)?.brief ?? '',
        ...(fields[`${index}:told`] === true && { told: true }),
        ...(fields[`${index}:finished`] === true && { reportedFinished: true }),
        ...(reportedNeedsPerson.length > 0 && { reportedNeedsPerson }),
      }
    }),
    ...(fields['closed'] === true && { closed: true }),
  }
}

function progressFields(request: SparkyRequest): Record<string, true> {
  // Independent, permanent marks let linked computers record progress concurrently.
  const fields: Record<string, true> = {}
  if (request.closed) fields['closed'] = true
  for (const [index, part] of request.parts.entries()) {
    if (part.told) fields[`${index}:told`] = true
    if (part.reportedFinished) fields[`${index}:finished`] = true
    for (const taskId of part.reportedNeedsPerson ?? []) fields[`${index}:needs-person:${taskId}`] = true
  }
  return fields
}

export class SparkyRequests {
  private readonly file: string

  constructor(dataDir: string, private readonly oplog: Pick<Oplog, 'get' | 'list' | 'write' | 'has'>) {
    this.file = join(dataDir, 'sparky-requests.json')
  }

  private local(): SparkyRequest[] {
    return readJson(this.file, []) as SparkyRequest[]
  }

  private publish(request: SparkyRequest): void {
    const { id, at, parts } = request
    this.oplog.write(SCOPE, ENTITY, id, {
      at, parts: parts.map(({ projectId, key, taskIds }) => ({ projectId, key, taskIds })),
      ...progressFields(request),
    })
  }

  list(): SparkyRequest[] {
    const requests = new Map(this.local().map(request => [request.id, request]))
    const shared = this.oplog.list(SCOPE, ENTITY)
    const sharedIds = new Set(shared.map(({ id }) => id))
    for (const { id, fields } of shared) {
      const request = readShared(id, fields, requests.get(id))
      if (request !== undefined) requests.set(id, request)
    }
    for (const request of requests.values()) {
      // Import open requests from before this computer started using the shared log.
      if (!request.closed && !sharedIds.has(request.id)) this.publish(request)
    }
    const ordered = [...requests.values()].sort((a, b) => a.at - b.at)
    return ordered.filter((request, index) => !request.closed || index >= ordered.length - 50)
  }

  add(request: SparkyRequest): SparkyRequest {
    const requests = this.list()
    const existing = requests.find(each => each.id === request.id)
      ?? readShared(request.id, this.oplog.get(SCOPE, ENTITY, request.id))
    if (existing !== undefined) return existing
    const record = { ...request, words: Array.from(request.words).slice(0, 300).join('') }
    const keep = new Set([...requests.slice(-49), ...requests.filter(each => !each.closed)].map(each => each.id))
    writeJson(this.file, [...this.local().filter(each => keep.has(each.id)), record])
    this.publish(record)
    return record
  }

  markTold(id: string, projectId: string): void {
    const request = readShared(id, this.oplog.get(SCOPE, ENTITY, id))
    const index = request?.parts.findIndex(part => part.projectId === projectId) ?? -1
    if (index >= 0) this.oplog.write(SCOPE, ENTITY, id, { [`${index}:told`]: true })
  }

  save(request: SparkyRequest): void {
    if (this.oplog.has(SCOPE, ENTITY, request.id)) this.oplog.write(SCOPE, ENTITY, request.id, progressFields(request))
  }
}

export function watchRequests(ctx: Context, dataDir: string): void {
  const store = new SparkyRequests(dataDir, ctx.oplog)
  ctx.effect(() => {
    // The pass uses synchronous board, chat and store methods, so timer passes cannot overlap.
    const timer = setInterval(() => {
      try {
        const requests = store.list().filter(request => !request.closed)
        if (requests.length === 0) return
        const sparky = sparkyOf(ctx.bots.list())
        if (sparky === undefined) return
        const boards = readBoardPass(ctx.projects)
        const changed = new Set<SparkyRequest>()
        const needsPerson = new Map<string, ReturnType<typeof needsYou>>()
        const post = (key: string[], content: string, sparkyProjectName?: string) => ctx.chats.postOnce(sparky.id, {
          id: 'request-report-' + JSON.stringify(key), role: 'assistant', source: 'PerkOS Runtime', at: Date.now(), content,
          ...(sparkyProjectName === undefined ? {} : { sparkyProjectName }),
        })
        for (const request of requests) {
          const subject = request.words ? `"${request.words}"` : 'the Sparky Admin request'
          let finished = 0
          for (const part of request.parts) {
            const board = boards.get(part.projectId)
            if (board === undefined) continue
            const { project, tasks, byId } = board
            const report = (outcome: 'finished' | 'needs-person', content: string, taskId?: string) => {
              post([request.id, part.key, outcome, ...(taskId === undefined ? [] : [taskId])], content, project.name)
              if (taskId === undefined) part.reportedFinished = true
              else (part.reportedNeedsPerson ??= []).push(taskId)
              changed.add(request)
              ctx.log.write('info', 'sparky.request_part', { projectId: project.id, taskId, data: { requestId: request.id, outcome } })
            }
            if (part.taskIds.every(id => byId.get(id)?.status === 'Done')) {
              finished++
              if (!part.reportedFinished) report('finished', `${project.name} finished its part of ${subject} (${part.taskIds.length} tasks).`)
              continue
            }
            let waits = needsPerson.get(project.id)
            if (waits === undefined) {
              waits = needsYou(project, tasks, ctx.coordinator.messages(project.id))
              needsPerson.set(project.id, waits)
            }
            for (const item of waits) {
              if (item.taskId === undefined || !part.taskIds.includes(item.taskId) || part.reportedNeedsPerson?.includes(item.taskId)) continue
              const label = [item.code, item.name].filter(Boolean).join(' ')
              report('needs-person', `${project.name} needs you for its part of ${subject}: ${label}.`, item.taskId)
            }
          }
          if (finished !== request.parts.length) continue
          post([request.id, 'closed'], `${finished} projects finished ${subject}.`)
          request.closed = true
          changed.add(request)
        }
        if (changed.size > 0) ctx.oplog.transaction(() => { for (const request of changed) store.save(request) })
      } catch (error) {
        ctx.log.error('scheduler.look', 'sparky-requests.ts refresh', error)
      }
    }, 60_000)
    timer.unref()
    return () => clearInterval(timer)
  })
}
