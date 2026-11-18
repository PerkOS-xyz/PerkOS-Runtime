import { reviewTimeout } from '../../shared/review'
import type { TaskReview } from '../../shared/contract'
import { journalSummary } from './log'

export const reasonKinds = {
  'missing-commit-or-pr': /(?:no|missing|without) (?:a |the )?(?:git )?(?:commit|pull request|pr\b)|(?:commit|pull request|pr) (?:is |was )?missing|not (?:been )?committed/i,
  'tests-failing': /(?:fail.{0,24}tests?|tests?.{0,24}fail|typecheck.{0,24}fail)/i,
  'acceptance-not-met': /acceptance|requirement.{0,32}(?:missing|not met)|incomplete/i,
  'out-of-scope': /out of scope|unrelated changes/i,
  'diff-too-large': /diff.{0,32}(?:too large|was cut)/i,
  timeout: /timed out|timeout|deadline exceeded/i,
  'runtime-unavailable': /signed out|(?:runtime|reviewer|model|cli).{0,32}(?:unavailable|not available|not installed|not connected)/i,
  other: /(?:)/,
}
export type ReasonKind = keyof typeof reasonKinds
export interface VerdictMetadata { reasonKind?: ReasonKind; failedChecks?: string[]; summary?: string }

export function verdictMetadata(value: unknown): VerdictMetadata {
  if (!value || typeof value !== 'object') return {}
  const { reasonKind, failedChecks } = value as Partial<VerdictMetadata>
  return {
    ...(typeof reasonKind === 'string' && Object.hasOwn(reasonKinds, reasonKind) ? { reasonKind } : {}),
    ...(Array.isArray(failedChecks) ? { failedChecks: failedChecks.filter(name => typeof name === 'string').slice(0, 20).map(journalSummary) } : {}),
  }
}

export function reviewResult(note: string, maxRounds: number, metadata?: VerdictMetadata) {
  const reasonKind = metadata?.reasonKind ?? (Object.keys(reasonKinds) as ReasonKind[]).find(kind => reasonKinds[kind].test(note)) ?? 'other'
  return { reasonKind, failedChecks: metadata?.failedChecks ?? [], maxRounds, summary: metadata?.summary ?? journalSummary(note) }
}

export function reviewTiming(record: TaskReview, startedAt: number | undefined, firstOutputMs: unknown, finishedAt: number) {
  return {
    durationMs: Math.max(0, finishedAt - (startedAt ?? finishedAt)),
    queuedMs: Math.max(0, (startedAt ?? finishedAt) - record.createdAt),
    deadlineMs: record.deadlineMs ?? (record.runtime ? reviewTimeout(record.runtime, record.changedLines) : null),
    changedLines: record.changedLines ?? null,
    round: record.round,
    firstOutputMs: typeof firstOutputMs === 'number' ? firstOutputMs : null,
  }
}
