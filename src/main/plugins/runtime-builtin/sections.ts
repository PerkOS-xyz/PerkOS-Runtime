import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { field } from '../../core/json'

export const SECTION_IDS = ['heretic', 'uncensored'] as const
type SectionId = typeof SECTION_IDS[number]
type Acceptances = Partial<Record<SectionId, number>>

export class ModelSections {
  constructor(private readonly file: string) {}

  read(): Acceptances {
    const accepted: Acceptances = {}
    try {
      const stored: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
      for (const id of SECTION_IDS) {
        const time = field(stored, id)
        if (typeof time === 'number' && Number.isFinite(time)) accepted[id] = time
      }
    } catch {
      // An absent or unreadable file grants no acceptance.
    }
    return accepted
  }

  write(id: SectionId, accept: boolean): void {
    const accepted = this.read()
    if (accept) accepted[id] ??= Date.now()
    else delete accepted[id]
    mkdirSync(dirname(this.file), { recursive: true })
    const next = `${this.file}.tmp`
    writeFileSync(next, `${JSON.stringify(accepted)}\n`)
    renameSync(next, this.file)
  }
}
