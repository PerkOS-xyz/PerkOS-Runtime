import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const RUNNING = 'running.json'
const LAST = 'last-run.json'
/** How often the marker says the app still lives, so a crash shows how long it ran. */
export const BEAT_MS = 30_000

export type PreviousExit = 'clean' | 'crash' | 'unknown'
export interface RunStart { bootId: string; previousExit: PreviousExit; previousUptimeMs: number | null }

function read(file: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as unknown
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
  } catch { return undefined }
}
const whole = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null

/**
 * Note that the app runs: a marker is written at the start and removed at a clean stop. A marker found at the next
 * start means the last run did not stop cleanly.
 * @returns how the last run ended, and how long it ran when that is known.
 */
export function startRun(dataDir: string, now = Date.now(), pid = process.pid): RunStart {
  const bootId = randomUUID()
  const left = read(join(dataDir, RUNNING))
  const last = read(join(dataDir, LAST))
  let start: RunStart
  if (left !== undefined) {
    const began = whole(left['startedAt']), alive = whole(left['aliveAt'])
    start = { bootId, previousExit: 'crash', previousUptimeMs: began === null || alive === null ? null : Math.max(0, alive - began) }
  } else if (last !== undefined) start = { bootId, previousExit: 'clean', previousUptimeMs: whole(last['uptimeMs']) }
  else start = { bootId, previousExit: 'unknown', previousUptimeMs: null }
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    rmSync(join(dataDir, LAST), { force: true })
    writeFileSync(join(dataDir, RUNNING), JSON.stringify({ bootId, pid, startedAt: now, aliveAt: now }), { mode: 0o600 })
  } catch { /* Without the marker the next start reads unknown. */ }
  return start
}

/** Say again that the app lives. */
export function beatRun(dataDir: string, bootId: string, startedAt: number, now = Date.now(), pid = process.pid): void {
  try { writeFileSync(join(dataDir, RUNNING), JSON.stringify({ bootId, pid, startedAt, aliveAt: now }), { mode: 0o600 }) } catch { /* Best effort. */ }
}

/** A clean stop: the marker goes, and how long the app ran is left for the next start. */
export function endRun(dataDir: string, startedAt: number, now = Date.now()): void {
  try {
    writeFileSync(join(dataDir, LAST), JSON.stringify({ uptimeMs: Math.max(0, now - startedAt), stoppedAt: now }), { mode: 0o600 })
    rmSync(join(dataDir, RUNNING), { force: true })
  } catch { /* Best effort. */ }
}
