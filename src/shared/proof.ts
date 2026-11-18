/**
 * A task's proof holds two kinds of lines: the checks run on its work, and
 * what shipping it did (its pull request, the commit, the merge). Shipping
 * lines are written again on each approval.
 */
import type { TaskProof } from './contract'

const SHIPPING = /^(Pull request|Committed|Merged|Work kept)\b/

/** @returns whether a proof line is about shipping the work, not a check of it. */
export const isShipping = (line: Pick<TaskProof, 'label'>): boolean => SHIPPING.test(line.label)

/** @returns the proof lines that are checks of the work. */
export const checksOf = (proof: readonly TaskProof[] | undefined): TaskProof[] => (proof ?? []).filter(line => !isShipping(line))

/** @returns the passing screenshots the app took of the work, each with its image. */
export const screenshotsOf = (proof: readonly TaskProof[] | undefined): (TaskProof & { image: NonNullable<TaskProof['image']> })[] =>
  (proof ?? []).filter((line): line is TaskProof & { image: NonNullable<TaskProof['image']> } => line.status === 'passed' && /^Screenshot \d+$/.test(line.label) && line.image !== undefined)

/** @returns a pull request's number from its address, such as `12` from `…/pull/12`. */
export const pullNumber = (url: string): string => /\/pull\/(\d+)/.exec(url)?.[1] ?? ''

/** Validate image metadata from shared records. */
export function validProofImage(value: unknown): value is import('./contract').ProofImage {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return typeof v.name === 'string' && v.name.length < 1024 && typeof v.id === 'string' && /^[a-f0-9]{64}$/.test(v.id) && [v.width, v.height].every(n => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 8192)
}
