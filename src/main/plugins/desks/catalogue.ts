import { join } from 'node:path'
import { type Desk, type DeskPickerCatalogue, deskCard, readDesk } from '../../../shared/desks'
import { readJson, writeJson } from '../../core/store'
import { CATALOGUE_INTERVAL, DeskRateLimit, readPublicCatalogue, reasonOf, record } from './catalogue-api'
import snapshot from './public-snapshot.json'

type DeskEvent = 'desks.read' | 'desks.read_failed' | 'desks.rejected'

interface SavedCatalogue {
  readAt: number
  desks: Desk[]
  // Older versions support projects created before descriptors were saved with the project.
  previous: Desk[]
}

export class DeskCatalogue {
  private saved: SavedCatalogue
  private readonly file: string | undefined
  private readonly abort = new AbortController()
  private nextRead = 0
  private pending: Promise<void> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private failed = false

  constructor(dataDir: string | undefined, private readonly fetcher: typeof fetch,
    private readonly journal: (event: DeskEvent, data: Record<string, unknown>) => void) {
    this.file = dataDir === undefined ? undefined : join(dataDir, 'desk-catalogue.json')
    try {
      const cached = this.file === undefined ? undefined : record(readJson(this.file, undefined))
      if (typeof cached?.['readAt'] === 'number' && Number.isFinite(cached['readAt']) && Array.isArray(cached['desks'])) {
        const retryAt = cached['retryAt']
        const retry = typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt : undefined
        this.failed = retry !== undefined
        this.saved = { readAt: cached['readAt'], desks: this.validate(cached['desks']), previous: this.validate(Array.isArray(cached['previous']) ? cached['previous'] : []) }
        this.nextRead = retry ?? this.saved.readAt + CATALOGUE_INTERVAL
        this.journal('desks.read', { count: this.saved.desks.length, from: 'kept' })
        return
      }
    } catch (error) {
      this.journal('desks.read_failed', { reason: reasonOf(error) })
    }
    this.saved = { readAt: snapshot.readAt, desks: this.validate(snapshot.desks), previous: [] }
  }

  private validate(values: unknown[]): Desk[] {
    return values.flatMap(value => {
      try {
        return [readDesk(value)]
      } catch (error) {
        this.reject(String(record(value)?.['id'] ?? '(unknown)'), reasonOf(error))
        return []
      }
    })
  }

  private reject(id: string, reason: string): void {
    this.journal('desks.rejected', { id, reason })
  }

  desks(): Desk[] {
    return this.saved.desks
  }

  version(id: string, version: number): Desk | undefined {
    return this.saved.desks.find(desk => desk.id === id && desk.version === version)
      ?? this.saved.previous.find(desk => desk.id === id && desk.version === version)
  }

  async picker(): Promise<DeskPickerCatalogue> {
    // Once a request has failed, retry in the background while the kept desks stay usable.
    const refresh = this.refresh()
    if (!this.failed) await refresh
    return { desks: this.saved.desks.map(deskCard), ...(this.failed ? { offlineSince: this.saved.readAt } : {}) }
  }

  private refresh(): Promise<void> | undefined {
    if (this.abort.signal.aborted || this.pending !== undefined) return this.pending
    if (Date.now() < this.nextRead) {
      if (this.timer === undefined) this.schedule()
      return
    }
    this.nextRead = Date.now() + CATALOGUE_INTERVAL
    this.pending = this.read().finally(() => {
      this.pending = undefined
      this.schedule()
    })
    return this.pending
  }

  private async read(): Promise<void> {
    try {
      const desks = await readPublicCatalogue(this.fetcher, AbortSignal.any([this.abort.signal, AbortSignal.timeout(15_000)]), (id, reason) => this.reject(id, reason))
      if (this.abort.signal.aborted) return
      const previous = new Map([...this.saved.previous, ...this.saved.desks].map(desk => [`${desk.id}/${desk.version}`, desk]))
      for (const desk of desks) previous.delete(`${desk.id}/${desk.version}`)
      const saved = { readAt: Date.now(), desks, previous: [...previous.values()] }
      if (this.file !== undefined) writeJson(this.file, saved)
      this.saved = saved
      this.nextRead = saved.readAt + CATALOGUE_INTERVAL
      this.failed = false
      this.journal('desks.read', { count: desks.length, from: 'api' })
    } catch (error) {
      if (this.abort.signal.aborted) return
      if (error instanceof DeskRateLimit) this.nextRead = Math.max(this.nextRead, error.retryAt)
      this.failed = true
      this.journal('desks.read_failed', { reason: reasonOf(error) })
      try {
        if (this.file !== undefined) writeJson(this.file, { ...this.saved, retryAt: this.nextRead })
      } catch (writeError) {
        this.journal('desks.read_failed', { reason: reasonOf(writeError) })
      }
      this.journal('desks.read', { count: this.saved.desks.length, from: 'kept' })
    }
  }

  private schedule(): void {
    clearTimeout(this.timer)
    if (this.abort.signal.aborted) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.refresh()
    }, Math.min(2_147_483_647, Math.max(0, this.nextRead - Date.now())))
    this.timer.unref()
  }

  dispose(): void {
    this.abort.abort()
    clearTimeout(this.timer)
  }
}
