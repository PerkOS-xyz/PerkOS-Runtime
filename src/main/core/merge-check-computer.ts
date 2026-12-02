import { setTimeout as delay } from 'node:timers/promises'
import type { NodeLoad, Task, TaskProof } from '../../shared/contract'
import { DEFAULT_CHECK_MINUTES, MAX_CHECK_MINUTES } from '../../shared/review'
import { field } from './json'
import type { Log } from './log'

const COLD_CHECK_MS = 5 * 60_000
const MIN_MARGIN_MS = 30_000
const MAX_TURN_MS = 59 * 60_000

export interface MergeCheckComputer {
  id: string
  name: string
  typicalMs?: number
  cpuBusy: number
  /** The computer reserves a check slot before the caller takes the project turn. Earlier versions do not. */
  reserve?: boolean
  /** Free merge slots on a computer that supports checked train prefixes. */
  trainSlots?: number
}

export interface MergeCheckInput {
  base: string
  head: string
  heads?: string[]
  train?: true
  tree: string
  full: boolean
  reuseLocalProof?: boolean
  executionProof?: true
  mergeAttemptId?: string | undefined
  buildSuite?: { patch: string; command: string; runId: string }
}

export const MAX_PROOF_PATCH_BYTES = 220_000
/**
 * `checks-failed`: the checks ran on the peer and did not pass, unlike a peer that could not run them.
 * `pressure`: a reserved check gave way to heat or memory pressure on the peer before it started.
 */
export type PeerCheckResult = 'running' | 'passed' | 'failed' | 'checks-failed' | 'pressure' | TaskProof

export function buildSuiteMinutes(measuredMs: number | undefined, baseline = DEFAULT_CHECK_MINUTES): number {
  return Math.max(baseline, Math.min(MAX_CHECK_MINUTES, Math.ceil((measuredMs ?? 0) * 1.5 / 60_000)))
}

export async function recentSuiteTimes(log: Log | undefined, projectId: string, command?: string): Promise<{ typicalMs: number | undefined; stoppedMs: number | undefined }> {
  const page = await log?.query({
    projectId, eventPrefix: 'check.finished', limit: 200,
    from: new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString(),
  }).catch(() => undefined) // Silent: unavailable timing history falls back to the configured suite limit.
  const passed: number[] = []
  let stoppedMs: number | undefined
  let latestBuild = true
  for (const { data } of page?.entries ?? []) {
    const kind = field(data, 'kind')
    if ((kind !== 'build' && kind !== 'merge') || field(data, 'phase') === 'setup' ||
      field(data, 'scope') === 'comparison' || field(data, 'label') !== 'Tests' ||
      (command !== undefined && field(data, 'command') !== command) || field(data, 'reused') === true ||
      field(data, 'ownFailedFiles') !== undefined || field(data, 'setupError') !== undefined) continue
    const ms = field(data, 'durationMs')
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) continue
    if (field(data, 'status') === 'passed') passed.push(ms)
    if (kind === 'build') {
      if (latestBuild && field(data, 'timedOut') === true) stoppedMs = ms
      latestBuild = false
    }
    if (passed.length >= 9 && !latestBuild) break
  }
  const sorted = passed.slice(0, 9).sort((a, b) => a - b)
  return { typicalMs: sorted[Math.floor(sorted.length / 2)], stoppedMs }
}

export function checkBudget(typicalMs: number | undefined, checkMinutes = DEFAULT_CHECK_MINUTES): number {
  const expected = typicalMs ?? COLD_CHECK_MS
  // Past check times carry fractions of a millisecond; timers and the stored turn take whole ones.
  return Math.ceil(Math.min(checkMinutes * 60_000, MAX_TURN_MS, expected + Math.max(MIN_MARGIN_MS, expected / 2)))
}

export function checkLoad(load: NodeLoad | undefined): number | undefined {
  if (load?.memoryPressure) return undefined
  const sample = load?.latest
  if (!sample || Date.now() - sample.at > 60_000) return 0
  if (sample.cpuBusy >= 85 || sample.loadAverage[0] > sample.cores
    || sample.work.agents || sample.work.reviews || sample.work.checks) return undefined
  return sample.cpuBusy
}

export function fastestCheckComputer(computers: MergeCheckComputer[]): MergeCheckComputer | undefined {
  const score = (node: MergeCheckComputer) => (node.typicalMs ?? COLD_CHECK_MS) / (1 - node.cpuBusy / 100)
  return computers.sort((a, b) => score(a) - score(b) || a.id.localeCompare(b.id))[0]
}

/** Use recent successful merge suites that ran in full on this computer, including those it ran for peers. */
export async function typicalCheckTime(log: Log | undefined, projectId: string): Promise<number | undefined> {
  const page = await log?.query({
    projectId, eventPrefix: 'check.finished', limit: 200,
    from: new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString(),
  }).catch(() => undefined) // Silent: the default estimate still bounds the turn when journal history is unavailable.
  const suites = new Map<string, { ms: number; excluded: boolean }>()
  for (const entry of page?.entries ?? []) {
    const tree = field(entry.data, 'tree')
    if (field(entry.data, 'kind') !== 'merge' || typeof tree !== 'string' || field(entry.data, 'scope') === 'comparison') continue
    const key = JSON.stringify([entry.taskId, tree])
    const suite = suites.get(key) ?? { ms: 0, excluded: false }
    const ms = field(entry.data, 'durationMs')
    if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) suite.ms += ms
    if (field(entry.data, 'status') !== 'passed' || field(entry.data, 'reused') === true) suite.excluded = true
    suites.set(key, suite)
  }
  const recent = [...suites.values()].filter(suite => !suite.excluded && suite.ms > 0).slice(0, 9)
    .map(suite => suite.ms).sort((a, b) => a - b)
  return recent[Math.floor(recent.length / 2)]
}

/** A peer on an older version does not answer the capability probe. */
export async function findCheckComputer(
  local: Promise<MergeCheckComputer | undefined>,
  peers: string[],
  probe: (id: string) => Promise<unknown>,
): Promise<MergeCheckComputer | undefined> {
  const answers = await Promise.allSettled([local, ...peers.map(async id => {
    const value = await probe(id)
    const name = field(value, 'name')
    const cpuBusy = field(value, 'cpuBusy')
    const typicalMs = field(value, 'typicalMs')
    if (typeof name !== 'string' || typeof cpuBusy !== 'number' || !(cpuBusy >= 0 && cpuBusy < 85)) return undefined
    return { id, name, cpuBusy, ...(typeof typicalMs === 'number' && Number.isFinite(typicalMs) && typicalMs > 0 ? { typicalMs } : {}),
      ...(field(value, 'reserve') === true ? { reserve: true } : {}) }
  })])
  return fastestCheckComputer(answers.flatMap(answer => answer.status === 'fulfilled' && answer.value ? [answer.value] : []))
}

export function peerMayCheck(task: Task, peer: string, merger?: string): boolean {
  return task.status === 'Review' && task.dispatchState === 'awaiting_merge' && task.approvedHead !== undefined
    && (peer === merger || (peer === task.ownerNode && task.approvalBy === 'reviewer'))
}

/** Stop waiting for an RPC when the turn ends, even if the link has its own longer timeout. */
export async function untilStopped<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const stop = new AbortController()
  try {
    return await Promise.race([promise, delay(2 ** 31 - 1, undefined, {
      signal: AbortSignal.any([signal, stop.signal]), ref: false,
    }).then(() => { throw new Error('Merge check request expired.') })])
  } finally {
    stop.abort()
  }
}
