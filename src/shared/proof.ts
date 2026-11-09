/**
 * A task's proof holds two kinds of lines: the checks run on its work, and
 * what shipping it did (its pull request, the commit, the merge). Shipping
 * lines are written again on each approval.
 */
import type { TaskProof } from './contract'

const SHIPPING = /^(Pull request|Committed|Merged)\b/

/** @returns whether a proof line is about shipping the work, not a check of it. */
export const isShipping = (line: Pick<TaskProof, 'label'>): boolean => SHIPPING.test(line.label)

/** @returns the proof lines that are checks of the work. */
export const checksOf = (proof: readonly TaskProof[] | undefined): TaskProof[] => (proof ?? []).filter(line => !isShipping(line))

/** @returns a pull request's number from its address, such as `12` from `…/pull/12`. */
export const pullNumber = (url: string): string => /\/pull\/(\d+)/.exec(url)?.[1] ?? ''
