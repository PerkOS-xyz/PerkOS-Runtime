import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { needsYou } from '../../shared/needs-you'
import { sparkyOf } from '../../shared/setup'
import { readJson, writeJson } from './store'

export type RequestPart = {
  projectId: string; key: string; brief: string; taskIds: string[]; told?: true
  reportedFinished?: true
  reportedNeedsPerson?: string[]
}
export type SparkyRequest = { id: string; words: string; at: number; parts: RequestPart[]; closed?: true }

export class SparkyRequests {
  private readonly file: string

  constructor(dataDir: string) {
    this.file = join(dataDir, 'sparky-requests.json')
  }

  list(): SparkyRequest[] {
    return readJson(this.file, []) as SparkyRequest[]
  }

  add(request: SparkyRequest): SparkyRequest {
    const requests = this.list()
    const existing = requests.find(each => each.id === request.id)
    if (existing !== undefined) return existing
    const record = { ...request, words: Array.from(request.words).slice(0, 300).join('') }
    writeJson(this.file, [...requests, record].slice(-50))
    return record
  }

  markTold(id: string, projectId: string): void {
    const requests = this.list()
    const part = requests.find(each => each.id === id)?.parts.find(each => each.projectId === projectId)
    if (part === undefined || part.told) return
    part.told = true
    writeJson(this.file, requests)
  }

  save(request: SparkyRequest): void {
    writeJson(this.file, this.list().map(each => each.id === request.id ? request : each))
  }
}

export function watchRequests(ctx: Context, dataDir: string): void {
  const store = new SparkyRequests(dataDir)
  ctx.effect(() => {
    // The pass uses synchronous board, chat and store methods, so timer passes cannot overlap.
    const timer = setInterval(() => {
      try {
        const requests = store.list().filter(request => !request.closed)
        if (requests.length === 0) return
        const sparky = sparkyOf(ctx.bots.list())
        if (sparky === undefined) return
        const projects = new Map(ctx.projects.list().map(project => [project.id, project]))
        const post = (key: string[], content: string, sparkyProjectName?: string) => ctx.chats.postOnce(sparky.id, {
          id: 'request-report-' + JSON.stringify(key), role: 'assistant', source: 'PerkOS Runtime', at: Date.now(), content,
          ...(sparkyProjectName === undefined ? {} : { sparkyProjectName }),
        })
        for (const request of requests) {
          let finished = 0
          for (const part of request.parts) {
            const project = projects.get(part.projectId)
            if (project === undefined) continue
            const board = ctx.projects.board(project.id)
            const report = (outcome: 'finished' | 'needs-person', content: string, taskId?: string) => {
              post([request.id, part.key, outcome, ...(taskId === undefined ? [] : [taskId])], content, project.name)
              if (taskId === undefined) part.reportedFinished = true
              else (part.reportedNeedsPerson ??= []).push(taskId)
              store.save(request)
              ctx.log.write('info', 'sparky.request_part', { projectId: project.id, taskId, data: { requestId: request.id, outcome } })
            }
            if (part.taskIds.every(id => board.some(task => task.id === id && task.status === 'Done'))) {
              finished++
              if (!part.reportedFinished) report('finished', `${project.name} finished its part of "${request.words}" (${part.taskIds.length} tasks).`)
              continue
            }
            for (const item of needsYou(project, board, ctx.coordinator.messages(project.id))) {
              if (item.taskId === undefined || !part.taskIds.includes(item.taskId) || part.reportedNeedsPerson?.includes(item.taskId)) continue
              const label = [item.code, item.name].filter(Boolean).join(' ')
              report('needs-person', `${project.name} needs you for its part of "${request.words}": ${label}.`, item.taskId)
            }
          }
          if (finished !== request.parts.length) continue
          post([request.id, 'closed'], `${finished} projects finished "${request.words}".`)
          request.closed = true
          store.save(request)
        }
      } catch (error) {
        ctx.log.error('scheduler.look', 'sparky-requests.ts refresh', error)
      }
    }, 60_000)
    timer.unref()
    return () => clearInterval(timer)
  })
}
