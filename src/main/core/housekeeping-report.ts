import { join } from 'node:path'
import type { HealthHousekeeping } from '../../shared/contract'
import { readJson } from './store'

/** The last housekeeping sweep as Health shows it. Kept apart from the sweep so Health loads no git code. */
export function readHousekeepingReport(dataDir: string): HealthHousekeeping | undefined {
  let saved: { last?: Partial<HealthHousekeeping> }
  try { saved = readJson(join(dataDir, 'housekeeping.json'), {}) as typeof saved } catch { return undefined } // Silent: an unreadable file means no report to show.
  const last = saved.last
  if (typeof last?.at !== 'number' || typeof last.dryRun !== 'boolean') return undefined
  const count = (value: unknown): number => typeof value === 'number' ? value : 0
  return { at: last.at, dryRun: last.dryRun, tasks: count(last.tasks), worktrees: count(last.worktrees), branches: count(last.branches), tempFolders: count(last.tempFolders), proofImages: count(last.proofImages) }
}
