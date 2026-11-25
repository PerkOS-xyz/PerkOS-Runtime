import { cpus, loadavg } from 'node:os'
import type { CheckTurn } from './check-line'

export interface Candidate {
  base?: string | undefined
  head?: string | undefined
  tree?: string | undefined
  approvalAt?: number | undefined
  scope?: 'solo' | 'group' | 'peer' | 'comparison' | 'base-recheck' | 'approved-head'
  worktreeReused?: boolean
  worktreeRetained?: boolean
  proofSource?: 'group' | 'local-group' | 'peer'
}

export function mergePhase(turn: Pick<CheckTurn, 'log' | 'fields'> | undefined, phase: string, candidate: Candidate = {}) {
  const started = performance.now()
  return (status: 'passed' | 'failed' | 'stopped' = 'passed') => turn?.log?.write('info', 'merge.phase', {
    ...turn.fields,
    data: { ...candidate, phase, status, durationMs: Math.round(performance.now() - started), processors: cpus().length, loadavg: loadavg() },
  })
}

export async function measureMergePhase<T>(turn: Pick<CheckTurn, 'log' | 'fields'> | undefined, phase: string, candidate: Candidate, run: () => Promise<T>): Promise<T> {
  const finish = mergePhase(turn, phase, candidate)
  try {
    const result = await run()
    finish(result === false ? 'failed' : 'passed')
    return result
  } catch (error) {
    finish('failed')
    throw error
  }
}
