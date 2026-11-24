import { setTimeout as delay } from 'node:timers/promises'
import type { NodeLoad, Task } from '../../shared/contract'
import { DEFAULT_CHECK_MINUTES } from '../../shared/review'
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
}

export interface MergeCheckInput {
  base: string
  head: string
  heads?: string[]
  tree: string
  full: boolean
  reuseLocalProof?: boolean
  mergeAttemptId?: string | undefined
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
    return { id, name, cpuBusy, ...(typeof typicalMs === 'number' && Number.isFinite(typicalMs) && typicalMs > 0 ? { typicalMs } : {}) }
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
