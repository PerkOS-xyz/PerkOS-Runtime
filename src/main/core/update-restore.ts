import { rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { BY_ITSELF } from '../../shared/initiator'
import type { RollbackOp } from './oplog'
import { linkGrants, sharesLog } from '../link-permission'
import { pullOps } from './oplog-sync'
import { readJson, writeJson } from './store'
import { pruneUpdateBackups, restoreMarker } from './update-backup'

interface PendingRollback {
  recovery: string
  before: string
  peers: string[]
  ops: RollbackOp[]
}

export const pendingRollbackFile = (dataDir: string): string => join(dataDir, 'update-restore-pending.json')
export const UPDATE_RESTORED = 'update.database_restored'

type ReadLog = (method: string, args: unknown[]) => Promise<unknown>

async function recoverFrom(ctx: Context, peer: string, pending: ReadonlyMap<string, RollbackOp[]>, call: ReadLog, signal: AbortSignal): Promise<void> {
  for (const [scope, rows] of pending) {
    if (signal.aborted) break
    const own = new Map(rows.map(row => [row.id, row.seq]))
    await ctx.oplog.syncPass(scope, peer, () => pullOps(ctx, peer, scope, call,
      (ops, markers) => ctx.oplog.recover(scope, ops, own, { sender: peer, markers }), { signal }))
      .catch((error: unknown) => { ctx.log.error('sync.oplog', 'update-restore.ts pullOps', error, { expected: true }) })
  }
}

function recoverOnIncomingLinks(ctx: Context, pendingFile: string): void {
  // A desktop listener starts after the restored database and its services. Retry on a supported socket's
  // readiness, and serialize passes so two computers cannot replace each other's pending recovery file.
  let running = Promise.resolve()
  ctx.on('nodes/rollback-ready', peer => {
    running = running.then(async () => {
      const read = ctx.nodes.readIncomingRollback(peer)
      if (read === undefined) return
      const saved = readJson(pendingFile, []) as PendingRollback[]
      const pending = new Map<string, RollbackOp[]>()
      for (const entry of saved.filter(entry => entry.peers.includes(peer))) {
        for (const row of ctx.oplog.missingRollbackOps(entry.ops)) {
          const rows = pending.get(row.scope)
          if (rows === undefined) pending.set(row.scope, [row])
          else rows.push(row)
        }
      }
      if (pending.size === 0) return
      await recoverFrom(ctx, peer, pending, (_method, args) => read(args), AbortSignal.timeout(10_000))
      let recovered = false
      const left = saved.flatMap(entry => {
        const ops = ctx.oplog.missingRollbackOps(entry.ops)
        if (ops.length < entry.ops.length) recovered = true
        return ops.length === 0 ? [] : [{ ...entry, ops }]
      })
      if (recovered) writeJson(pendingFile, left)
    }).catch((error: unknown) => { ctx.log.error('sync.oplog', 'update-restore.ts incoming rollback', error, { expected: true }) })
  })
}

/** Reserve rollback history before services can write; incoming peers can finish it once the listener opens. */
export async function recoverUpdate(ctx: Context, dataDir: string): Promise<void> {
  const pendingFile = pendingRollbackFile(dataDir)
  const saved = readJson(pendingFile, []) as PendingRollback[]
  for (const entry of saved) ctx.oplog.deferRollback(entry.ops)
  const marker = restoreMarker(dataDir)
  const restore = readJson(marker, null) as { discarded: string; before: string } | null
  if (restore === null) {
    recoverOnIncomingLinks(ctx, pendingFile)
    return
  }
  const recovery = basename(restore.discarded)
  if (!/^rolled-back-[a-f0-9-]+\.db$/.test(recovery) || restore.discarded !== join(dataDir, 'backups', recovery)) {
    throw new Error('Invalid database rollback marker.')
  }
  const node = ctx.nodes.self().id
  const pending = new Map<string, RollbackOp[]>()
  // Read the failed version's log without running any of its schema migrations.
  const discarded = new DatabaseSync(restore.discarded, { readOnly: true })
  try {
    const hasHistory = discarded.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'op_history' AND type = 'view'").get() !== undefined
    const history = hasHistory ? 'op_history' : 'ops'
    const scopes = discarded.prepare(`SELECT DISTINCT scope FROM ${history} WHERE node = ?`).all(node) as Array<{ scope: string }>
    const newer = discarded.prepare(`SELECT id, scope, seq, lamport, at FROM ${history} WHERE scope = ? AND node = ? AND seq > ? ORDER BY seq`)
    for (const { scope } of scopes) {
      const seen = ctx.oplog.vector(scope)[node] ?? 0
      const missing = ctx.oplog.missingRollbackOps(newer.all(scope, node, seen) as RollbackOp[])
      if (missing.length > 0) pending.set(scope, missing)
    }
  } finally {
    discarded.close()
  }

  const candidates = [...pending.values()].flat()
  ctx.oplog.deferRollback(candidates)
  let peers = ctx.nodes.list()
  const linked = new Set(peers.map(peer => peer.id))
  // Computers that joined this listener are saved with devices, even while offline.
  const devices = readJson(join(dataDir, 'devices.json'), [])
  if (Array.isArray(devices)) {
    for (const device of devices as Array<{ nodeId?: string } | null>) {
      if (typeof device?.nodeId === 'string' && device.nodeId !== node) linked.add(device.nodeId)
    }
  }
  if (candidates.length > 0 && peers.length > 0) {
    const signal = AbortSignal.timeout(10_000)
    // Node links start asynchronously. Limit time spent starting reads,
    // then let any outstanding RPC finish under the link's own timeout.
    for (let attempt = 0; attempt < 15 && peers.some(peer => peer.state !== 'online'); attempt++) {
      await wait(200)
      peers = ctx.nodes.list()
    }
    await Promise.all(peers.filter(peer => peer.state === 'online').map(async peer => {
      const call = (method: string, args: unknown[]): Promise<unknown> => {
        const grant = linkGrants.get(ctx.root)?.(peer.id)
        return grant !== undefined && !sharesLog(grant, args[0]) ? Promise.resolve([]) : ctx.nodes.call(peer.id, method, args, BY_ITSELF)
      }
      await recoverFrom(ctx, peer.id, pending, call, signal)
    }))
  }
  const missing = ctx.oplog.missingRollbackOps(candidates)
  const waiting = linked.size === 0 ? [] : missing
  const previous = saved.filter(entry => entry.recovery !== recovery)
  if (waiting.length > 0 || previous.length < saved.length) {
    if (waiting.length > 0) previous.push({ recovery, before: restore.before, peers: [...linked], ops: waiting })
    writeJson(pendingFile, previous)
  }
  const lost = linked.size === 0 ? ctx.oplog.reserveLost(missing, recovery) : 0
  const count = waiting.length
  const msg = count > 0
    ? `The update rolled back and ${count} local log ${count === 1 ? 'change is' : 'changes are'} pending recovery from linked computers.`
    : lost > 0
      ? `The update rolled back and ${lost} local log ${lost === 1 ? 'change was' : 'changes were'} lost because there were no linked computers.`
      : 'The update rolled back and restored the database.'
  ctx.log.write(lost > 0 || count > 0 ? 'warn' : 'info', UPDATE_RESTORED, {
    msg, data: { lost, pending: count, recovery, before: restore.before },
  })
  try {
    pruneUpdateBackups(dataDir, join(dataDir, 'backups', restore.before + '.db'), restore.discarded)
  } catch (error) {
    ctx.log.error('io.step', 'Remove old update backups after rollback', error, { expected: true })
  }
  ctx.log.flush()
  rmSync(marker)
  recoverOnIncomingLinks(ctx, pendingFile)
}
