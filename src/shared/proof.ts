/**
 * A task's proof holds two kinds of lines: the checks run on its work, and
 * what shipping it did (its pull request, the commit, the merge). Shipping
 * lines are written again on each approval.
 */
import type { ProofShot, TaskProof } from './contract'

const SHIPPING = /^(Pull request|Committed|Merged|Work kept)\b/

/** @returns whether a proof line is about shipping the work, not a check of it. */
export const isShipping = (line: Pick<TaskProof, 'label'>): boolean => SHIPPING.test(line.label)

/** @returns the proof lines that are checks of the work. */
export const checksOf = (proof: readonly TaskProof[] | undefined): TaskProof[] => (proof ?? []).filter(line => !isShipping(line))

export function missingCaptureSummary(proof: readonly TaskProof[] | undefined): string | undefined {
  const count = proof?.filter(line => line.captureToolFailure).length ?? 0
  if (count) return `${count} ${count === 1 ? 'capture' : 'captures'} could not be taken`
}

/** The images shown under the task's proof checks. */
export const proofImagesOf = (proof: readonly TaskProof[] | undefined): (TaskProof & { image: NonNullable<TaskProof['image']> })[] =>
  (proof ?? []).filter((line): line is TaskProof & { image: NonNullable<TaskProof['image']> } => line.image !== undefined)

/** @returns the passing screenshots the app took of the work, each with its image. */
export const screenshotsOf = (proof: readonly TaskProof[] | undefined) =>
  proofImagesOf(proof).filter(line => line.status === 'passed' && /^Screenshot \d+$/.test(line.label))

export function readProofShot(value: unknown): ProofShot | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { size, view, chat, team, density } = value as Record<string, unknown>
  if (typeof size !== 'string' || !/^\d{1,4}x\d{1,4}$/.test(size) || size.split('x').some(n => +n < 1 || +n > 8192)
    || typeof view !== 'string' || !/^[\w-]{1,60}$/.test(view)
    || (chat !== undefined && chat !== 'open' && chat !== 'closed')
    || (team !== undefined && team !== 'open' && team !== 'closed' && team !== 'minimized')
    || (density !== undefined && density !== 'full' && density !== 'compact')) return undefined
  return { size, view, ...(chat === undefined ? {} : { chat }), ...(team === undefined ? {} : { team }), ...(density === undefined ? {} : { density }) }
}

/** Older captures kept their requested options in the command. */
export function recordedShot(command?: string): ProofShot | undefined {
  const match = /^npm run shot -- --size (?<size>\d{1,4}x\d{1,4}) --view (?<view>[\w-]+)(?: --chat (?<chat>open|closed))?(?: --team (?<team>open|closed|minimized))?(?: --density (?<density>full|compact))? --out /.exec(command ?? '')
  return readProofShot(match?.groups)
}

/** @returns a pull request's number from its address, such as `12` from `…/pull/12`. */
export const pullNumber = (url: string): string => /\/pull\/(\d+)/.exec(url)?.[1] ?? ''

/** Validate image metadata from shared records. */
export function validProofImage(value: unknown): value is import('./contract').ProofImage {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return typeof v.name === 'string' && v.name.length < 1024 && typeof v.id === 'string' && /^[a-f0-9]{64}$/.test(v.id) && [v.width, v.height].every(n => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 8192)
}
