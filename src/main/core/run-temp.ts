import { rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import type { LogFields } from '../../shared/logs'
import { journalTempNotRemoved } from './perf'

const removal = { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }

/** Return whether cleanup succeeded, without changing the result of the run. */
export async function removeRunTemp(path: string, fields: LogFields = {}): Promise<boolean> {
  try {
    await rm(path, removal)
    return true
  } catch (error) {
    journalTempNotRemoved(path, error, fields)
    return false
  }
}

export function removeRunTempSync(path: string): void {
  try { rmSync(path, removal) }
  catch (error) { journalTempNotRemoved(path, error, {}) }
}
