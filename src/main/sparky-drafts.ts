import { readJson, writeJson } from './core/store'

/** One desktop data directory keeps its drafts across renderer reloads and app restarts. */
export class SparkyDrafts {
  private readonly drafts = new Map<string, string>()

  constructor(private readonly path: string) {
    let saved: unknown
    try { saved = readJson(path, {}) }
    catch (error) { if (error instanceof SyntaxError) return; throw error }
    if (saved === null || typeof saved !== 'object') return
    for (const [key, text] of Object.entries(saved)) {
      if (typeof text === 'string' && text !== '') this.drafts.set(key, text)
    }
  }

  get hasText(): boolean { return this.drafts.size > 0 }

  read(key: string): string { return this.drafts.get(key) ?? '' }

  write(key: string, text: string): void {
    if (text === '') this.drafts.delete(key)
    else this.drafts.set(key, text)
    writeJson(this.path, Object.fromEntries(this.drafts))
  }
}
