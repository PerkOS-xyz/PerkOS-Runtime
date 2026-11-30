import type { Log } from './log'
import { timed } from './perf'

type SyncCounts = {
  pulled: number; pushed: number; merged: number; refused: number; conflicts: number
  known?: number
  refusedBy?: Record<string, number>
}

/** Record the work done by an actual pass, after it gets its turn on the link. */
export async function journalSync<T>(
  log: Log | undefined,
  kind: 'oplog' | 'knowledge',
  peerNodeId: string,
  counts: () => SyncCounts,
  run: () => Promise<T>,
): Promise<T> {
  const since = performance.now()
  let failed = true
  try {
    const result = await timed(`sync.${kind}`, run)
    failed = false
    return result
  } finally {
    const result = counts()
    const warned = failed || result.refused > 0 || result.conflicts > 0
    if (warned || result.pulled > 0 || result.pushed > 0 || result.merged > 0) {
      log?.write(warned ? 'warn' : 'info', 'sync.finished', {
        data: { kind, peerNodeId, ...result, failed, durationMs: performance.now() - since },
      })
    }
  }
}
