import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const instanceLockPath = (dataDir: string): string => join(dataDir, 'runtime.pid')

export function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** Exclusive creation arbitrates concurrent launches. Only a dead owner can be replaced. */
export function acquireInstanceLock(dataDir: string): (() => void) | undefined {
  mkdirSync(dataDir, { recursive: true })
  const file = instanceLockPath(dataDir)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(file, 'wx')
      try { writeFileSync(fd, String(process.pid)) } finally { closeSync(fd) }
      return () => {
        try { if (readFileSync(file, 'utf8') === String(process.pid)) unlinkSync(file) } catch { /* Already removed. */ }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      try {
        const value = readFileSync(file, 'utf8')
        // An empty file may belong to a launcher still writing its PID. Fail closed.
        if (!/^\d+$/.test(value) || pidAlive(Number(value))) return undefined
        unlinkSync(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
  return undefined
}
