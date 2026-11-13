/**
 * Which local model this computer runs.
 *
 * The app offers a model for the computer (catalog.ts) and the person accepts
 * it or picks another. What they picked is written in one small file beside
 * the models, and nothing else decides: the app never moves a computer to
 * another model by itself, not even to a better one.
 *
 * ## The rule, in order
 *
 * 1. The model the person picked, while the catalog still has it.
 * 2. With nothing picked, the small model when it is already on disk. An
 *    installation from before there was a choice keeps running what it has;
 *    a bigger model is offered to it, never switched to.
 * 3. Otherwise the model offered for this computer, if there is one.
 *
 * A pick is written only once its model is on disk whole. Until a download
 * ends, the computer keeps running what it had.
 *
 * This is apart from the engine and from the chat on purpose. Which model,
 * how it is started and who asks it are three questions, and each can change
 * without the other two.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { SMALLEST_MODEL, type LocalModel, type Offer } from './catalog'

/** The file that remembers the pick. */
export class ModelChoice {
  constructor(private readonly file: string) {}

  /** @returns the id of the model the person picked, or undefined when nothing readable is written. */
  read(): string | undefined {
    try {
      const stored: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
      const id = typeof stored === 'object' && stored !== null ? (stored as { model?: unknown }).model : undefined
      return typeof id === 'string' && id !== '' ? id : undefined
    } catch {
      return undefined
    }
  }

  /** Write the pick down. The file is replaced whole, so a crash leaves the old pick or the new one. */
  write(id: string): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const next = `${this.file}.tmp`
    writeFileSync(next, `${JSON.stringify({ model: id })}\n`)
    renameSync(next, this.file)
  }
}

/**
 * The model this computer runs, by the rule above.
 * @param picked - the id written down, if any.
 * @param known - every model the app knows.
 * @param onDisk - the ones whose file is on this computer.
 * @param offer - what this computer is offered.
 * @returns the model, or undefined when nothing was picked, nothing is here and nothing fits.
 */
export function currentModel(picked: string | undefined, known: readonly LocalModel[], onDisk: readonly LocalModel[], offer: Offer): LocalModel | undefined {
  const chosen = picked === undefined ? undefined : known.find(model => model.id === picked)
  if (chosen !== undefined) return chosen
  return onDisk.find(model => model.id === SMALLEST_MODEL.id) ?? offer.model
}
