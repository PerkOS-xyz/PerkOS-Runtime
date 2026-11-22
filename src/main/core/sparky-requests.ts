import { join } from 'node:path'
import { readJson, writeJson } from './store'

export type RequestPart = { projectId: string; key: string; brief: string; taskIds: string[]; told?: true }
export type SparkyRequest = { id: string; words: string; at: number; parts: RequestPart[] }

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
}
