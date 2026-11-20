import { rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { BY_ITSELF } from '../../shared/initiator'
import type { Op } from './oplog'
import { linkGrants, sharesLog } from '../link-permission'
import { pullOps } from './oplog-sync'
import { readJson } from './store'
import { restoreMarker } from './update-backup'

type LostOp = Pick<Op, 'id' | 'scope' | 'seq' | 'lamport' | 'at'>
export const UPDATE_RESTORED = 'update.database_restored'

/** Finish rollback before any service can write into the restored log. */
export async function recoverUpdate(ctx: Context, dataDir: string): Promise<void> {
  const marker = restoreMarker(dataDir)
  const restore = readJson(marker, null) as { discarded: string; before: string } | null
  if (restore === null) return
  const recovery = basename(restore.discarded)
  if (!/^rolled-back-[a-f0-9-]+\.db$/.test(recovery) || restore.discarded !== join(dataDir, 'backups', recovery)) {
    throw new Error('Invalid database rollback marker.')
  }
  const node = ctx.nodes.self().id
  const pending = new Map<string, LostOp[]>()
  // Read the failed version's log without running any of its schema migrations.
  const discarded = new DatabaseSync(restore.discarded, { readOnly: true })
  try {
    const scopes = discarded.prepare('SELECT scope, seq FROM versions WHERE node = ?').all(node) as Array<{ scope: string; seq: number }>
    const newer = discarded.prepare('SELECT id, scope, seq, lamport, at FROM ops WHERE scope = ? AND node = ? AND seq > ? ORDER BY seq')
    for (const { scope, seq } of scopes) {
      const seen = ctx.oplog.vector(scope)[node] ?? 0
      if (seq > seen) pending.set(scope, newer.all(scope, node, seen) as LostOp[])
    }
  } finally {
    discarded.close()
  }

  if (pending.size > 0 && ctx.nodes.list().length > 0) {
    const signal = AbortSignal.timeout(10_000)
    // Node links start asynchronously. Limit time spent starting reads,
    // then let any outstanding RPC finish under the link's own timeout.
    let peers = ctx.nodes.list()
    for (let attempt = 0; attempt < 15 && peers.some(peer => peer.state !== 'online'); attempt++) {
      await wait(200)
      peers = ctx.nodes.list()
    }
    await Promise.all(peers.filter(peer => peer.state === 'online').map(async peer => {
      const call = (method: string, args: unknown[]): Promise<unknown> => {
        const grant = linkGrants.get(ctx.root)?.(peer.id)
        return grant !== undefined && !sharesLog(grant, args[0]) ? Promise.resolve([]) : ctx.nodes.call(peer.id, method, args, BY_ITSELF)
      }
      for (const [scope, rows] of pending) {
        if (signal.aborted) break
        const own = new Map(rows.map(row => [row.id, row.seq]))
        await pullOps(scope, call, () => ctx.oplog.vector(scope), ops => ctx.oplog.recover(scope, ops, own), signal)
          .catch((error: unknown) => { ctx.log.error('sync.oplog', 'update-restore.ts pullOps', error, { expected: true }) })
      }
    }))
  }
  const lost = ctx.oplog.reserveLost([...pending.values()].flat(), recovery)
  const msg = lost === 0 ? 'The update rolled back and restored the database.'
    : `The update rolled back and ${lost} local log ${lost === 1 ? 'change was' : 'changes were'} lost because linked computers did not return them.`
  ctx.log.write(lost === 0 ? 'info' : 'warn', UPDATE_RESTORED, { msg, data: { lost, recovery, before: restore.before } })
  ctx.log.flush()
  rmSync(marker)
}
