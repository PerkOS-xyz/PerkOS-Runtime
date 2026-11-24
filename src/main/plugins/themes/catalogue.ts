import { join } from 'node:path'
import type { ThemeCatalogueResult } from '../../../shared/contract'
import { readJson, writeJson } from '../../core/store'
import { reasonOf, record } from '../desks/catalogue-api'
import { CATALOGUE_INTERVAL, MAX_TEMPLATES, ThemeRetryAfter, readPublicCatalogue, readPublishedTheme } from './catalogue-api'
import snapshot from './public-snapshot.json'

type Event = 'themes.read' | 'themes.read_failed' | 'themes.rejected'

export class ThemeCatalogue {
  private readonly file: string | undefined
  private readonly abort = new AbortController()
  private saved = { readAt: snapshot.readAt, themes: snapshot.themes.map(readPublishedTheme) }
  private nextRead = 0
  private pending: Promise<void> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private failed = false

  constructor(dataDir: string | undefined, private readonly fetcher: typeof fetch,
    private readonly journal: (event: Event, data: Record<string, unknown>) => void) {
    this.file = dataDir === undefined ? undefined : join(dataDir, 'theme-catalogue.json')
    if (this.file === undefined) return
    try {
      const cached = record(readJson(this.file, undefined))
      if (cached === undefined) return
      const { readAt, themes, retryAt } = cached
      if (typeof readAt !== 'number' || !Number.isFinite(readAt) || !Array.isArray(themes) || themes.length > MAX_TEMPLATES) {
        throw new Error('Invalid cached theme catalogue.')
      }
      this.saved = { readAt, themes: themes.map(readPublishedTheme) }
      if (typeof retryAt === 'number' && Number.isFinite(retryAt)) {
        this.failed = true
        this.nextRead = retryAt
      }
    } catch (error) {
      this.journal('themes.read_failed', { reason: reasonOf(error) })
    }
  }

  async list(): Promise<ThemeCatalogueResult> {
    const refresh = this.refresh()
    if (!this.failed) await refresh
    return { themes: this.saved.themes, ...(this.failed ? { offlineSince: this.saved.readAt } : {}) }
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
      const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)])
      const themes = await readPublicCatalogue(this.fetcher, signal, (id, reason) => this.journal('themes.rejected', { id, reason }))
      if (this.abort.signal.aborted) return
      const saved = { readAt: Date.now(), themes }
      if (this.file !== undefined) writeJson(this.file, saved)
      this.saved = saved
      this.nextRead = saved.readAt + CATALOGUE_INTERVAL
      this.failed = false
      this.journal('themes.read', { count: themes.length })
    } catch (error) {
      if (this.abort.signal.aborted) return
      this.failed = true
      if (error instanceof ThemeRetryAfter) this.nextRead = Math.max(this.nextRead, error.retryAt)
      this.journal('themes.read_failed', { reason: reasonOf(error) })
      try {
        if (this.file !== undefined) writeJson(this.file, { ...this.saved, retryAt: this.nextRead })
      } catch (writeError) {
        this.journal('themes.read_failed', { reason: reasonOf(writeError) })
      }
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
