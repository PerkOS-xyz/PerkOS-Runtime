import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MIGRATIONS, openDatabase, transactor } from '../src/main/core/db'
import { Log } from '../src/main/core/log'
import { type ApplyReport, type MarkerSource, MAX_BATCH, type Op, OpLog, Oplog, sqliteTempFolder } from '../src/main/core/oplog'
import { NodeKey, thumbprintOf } from '../src/main/core/node-key'
import { sharedData } from './shared-data'

const folders: string[] = []
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-oplog-'))
  folders.push(dir)
  return dir
}

function log(node: string, identity?: ConstructorParameters<typeof OpLog>[3]): OpLog {
  const database = openDatabase(':memory:')
  return new OpLog(database, node, transactor(database), identity)
}

const key = () => new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)

const scope = 'global'
const DAY = 24 * 60 * 60_000

/** Run `write` as if it were `days` days before `now`. */
function daysAgo<T>(days: number, now: number, write: () => T): T {
  vi.setSystemTime(now - days * DAY)
  try { return write() } finally { vi.useRealTimers() }
}

/** Logs that sign their changes and know each other's keys. */
function signedLogs<const Name extends string>(names: readonly Name[]): Record<Name, OpLog> {
  const keys = new Map(names.map(name => [name, key()]))
  const links = () => new Map([...keys].map(([name, each]) => [name, { key: each.jwk }]))
  return Object.fromEntries(names.map(name => [name, log(name, { localKey: () => keys.get(name), links })])) as Record<Name, OpLog>
}

/** Changes as a build from before ownership claims writes them: plain ids, after every clock in `lamport`. */
function oldComputer(node: string, scope: string, lamport: number) {
  let seq = 0
  return (entity: string, entityId: string, field: string, value: unknown, base: string | null = null) => {
    seq += 1
    return { id: randomUUID(), scope, node, seq, lamport: lamport + seq, entity, entityId, field, value, base, at: new Date().toISOString() }
  }
}

/** One read with checkpoints, as a sync does: `to` takes a page of what `from` has. */
function pull(from: OpLog, to: OpLog, markers: MarkerSource = 'own', limit = MAX_BATCH): ApplyReport {
  const batch = from.syncBatch(scope, to.vector(scope), limit)
  return Array.isArray(batch)
    ? to.apply(scope, batch, undefined, undefined, from.node)
    : to.apply(scope, batch.checkpoint, undefined, undefined, from.node, markers)
}

/** Each side takes what the other has, as a sync does. */
function swap(a: OpLog, b: OpLog, scope = 'global'): void {
  b.apply(scope, a.since(scope, b.vector(scope)))
  a.apply(scope, b.since(scope, a.vector(scope)))
}

afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('the database', () => {
  it('moves only the old changes acknowledged by every link into the checkpoint', async () => {
    using database = openDatabase(':memory:')
    const writer = new OpLog(database, 'writer', transactor(database))
    const scope = 'global'
    const now = Date.now()
    const day = 24 * 60 * 60_000
    const peers = () => ['laptop', 'studio']
    vi.setSystemTime(now - 31 * day)
    const first = writer.write(scope, 'setting', 'theme', { value: 'old' })[0]!
    const current = writer.write(scope, 'setting', 'theme', { value: 'current' })[0]!
    const pending = writer.write(scope, 'setting', 'theme', { size: 1 })[0]!
    vi.setSystemTime(now - 30 * day)
    const recent = writer.write(scope, 'setting', 'other', { value: 2 })[0]!
    vi.useRealTimers()

    writer.acknowledge(scope, 'studio', writer.vector(scope))
    expect(await writer.compact(now, peers)).toBe(0)
    writer.acknowledge(scope, 'laptop', { writer: current.seq })
    expect(await writer.compact(now, peers, true)).toBe(2)
    const liveIds = () => writer.since(scope, {}).map(op => op.id)
    expect(liveIds()).toEqual([first.id, current.id, pending.id, recent.id])
    expect(await writer.compact(now, peers)).toBe(2)
    expect(liveIds()).toEqual([pending.id, recent.id])
    expect(writer.get(scope, 'setting', 'theme')).toEqual({ value: 'current', size: 1 })
    expect(writer.changedAt(scope, 'setting', 'value').get('theme')).toBe(current.at)
    expect(writer.vector(scope)).toEqual({ writer: recent.seq })
    expect(await writer.compact(now, peers)).toBe(0)

    const peer = log('laptop')
    const firstPage = writer.syncBatch(scope, {}, 1)
    expect(firstPage).toMatchObject({ checkpoint: [{ id: first.id, compacted: true }] })
    if (Array.isArray(firstPage)) throw new Error('Expected a checkpoint.')
    const [marker] = firstPage.checkpoint
    expect(marker).not.toHaveProperty('value')
    expect(peer.apply(scope, [marker])).toMatchObject({ applied: 0, refusedBy: { malformed: 1 } })
    expect(peer.apply(scope, [{ ...marker, seq: 2 }], undefined, undefined, 'writer', 'author')).toMatchObject({ applied: 0, waiting: 1 })
    // Only this person's own computers and the project's lender may vouch for another author's numbers.
    expect(peer.apply(scope, [marker], undefined, undefined, 'studio', 'author')).toMatchObject({ applied: 0, refusedBy: { untrustedMarker: 1 } })
    expect(peer.vector(scope)).toEqual({})
    const borrower = log('borrower')
    expect(borrower.apply(scope, [marker], undefined, undefined, 'studio', 'lender')).toMatchObject({ applied: 1, refused: 0 })
    expect(borrower.vector(scope)).toEqual({ writer: first.seq })
    const catchUp = (limit: number) => {
      const batch = writer.syncBatch(scope, peer.vector(scope), limit)
      return Array.isArray(batch) ? peer.apply(scope, batch) : peer.apply(scope, batch.checkpoint, undefined, undefined, 'writer', 'author')
    }
    expect(catchUp(1)).toMatchObject({ applied: 1 })
    expect(peer.get(scope, 'setting', 'theme')).toBeUndefined()
    expect(catchUp(10)).toMatchObject({ applied: 3, refused: 0, conflicts: 0 })
    expect(peer.list(scope, 'setting')).toEqual(writer.list(scope, 'setting'))
    const edit = peer.write(scope, 'setting', 'theme', { value: 'after catch-up' })
    expect(edit[0]).toMatchObject({ base: current.id, lamport: recent.lamport + 1 })
    expect(writer.apply(scope, edit)).toMatchObject({ applied: 1, conflicts: 0 })
  })

  it('keeps the unsigned-author notice and filters unproved relay payloads after compaction', async () => {
    const writer = log('legacy')
    const relay = log('relay')
    const scope = 'global'
    writer.write(scope, 'setting', 'legacy', { value: 'from the author' })
    relay.apply(scope, writer.since(scope, {}), undefined, undefined, 'legacy')
    expect(relay.lastChangeUnsigned('legacy')).toBe(true)
    const later = Date.now() + 31 * 24 * 60 * 60_000
    expect(await relay.compact(later, () => [])).toBe(1)
    expect(relay.lastChangeUnsigned('legacy')).toBe(true)
    expect(relay.syncBatch(scope, {}, 1, true)).toEqual([])
    expect(relay.syncBatch(scope, {}, 1, false)).toMatchObject({
      checkpoint: [{ node: 'legacy', value: 'from the author' }],
    })
  })

  it('keeps one conflict on every computer when the same field changed on both sides while one was away', async () => {
    const { home, laptop, fresh } = signedLogs(['home', 'laptop', 'fresh'])
    const now = Date.now()
    const first = daysAgo(41, now, () => home.write(scope, 'note', 'shared', { text: 'First' })[0]!)
    daysAgo(41, now, () => pull(home, laptop))
    home.acknowledge(scope, 'laptop', laptop.vector(scope))
    const homeEdit = daysAgo(39, now, () => home.write(scope, 'note', 'shared', { text: 'Home edit' })[0]!)
    const laptopEdit = daysAgo(38, now, () => laptop.write(scope, 'note', 'shared', { text: 'Laptop edit' })[0]!)
    expect(laptopEdit.base).toBe(first.id)
    // The laptop is away: only the change it already has can move.
    expect(await home.compact(now, () => ['laptop'])).toBe(1)
    expect(home.since(scope, {}).map(op => op.id)).toEqual([homeEdit.id])

    expect(pull(home, laptop)).toMatchObject({ applied: 1, refused: 0, conflicts: 1 })
    expect(pull(laptop, home)).toMatchObject({ applied: 1, refused: 0, conflicts: 1 })
    const view = (each: OpLog) => each.conflicts(scope).map(({ id, kept, other }) => ({ id, kept, other }))
    expect(view(home)).toEqual([expect.objectContaining({ kept: { op: laptopEdit.id, value: 'Laptop edit' } })])
    expect(view(laptop)).toEqual(view(home))
    expect(laptop.get(scope, 'note', 'shared')).toEqual(home.get(scope, 'note', 'shared'))

    // Both values of the conflict outlive the next compaction, and a new computer gets the same conflict.
    home.acknowledge(scope, 'laptop', laptop.vector(scope))
    expect(await home.compact(now + 31 * DAY, () => ['laptop'])).toBe(2)
    expect(home.since(scope, {})).toEqual([])
    expect(view(home)).toHaveLength(1)
    for (let page = 0; page < 5 && pull(home, fresh, 'own', 1).applied > 0; page++);
    expect(fresh.vector(scope)).toEqual(home.vector(scope))
    expect(fresh.get(scope, 'note', 'shared')).toEqual(home.get(scope, 'note', 'shared'))
    expect(view(fresh)).toEqual(view(home))
  })

  it('catches up a returning computer on a third computer’s compacted changes, and a full copy fills a marker', async () => {
    const { author, hub, returning, fresh } = signedLogs(['author', 'hub', 'returning', 'fresh'])
    const now = Date.now()
    const [one, two, three] = daysAgo(40, now, () => ['One', 'Two', 'Three'].map(text => author.write(scope, 'note', 'shared', { text })[0]!)) as [Op, Op, Op]
    daysAgo(40, now, () => {
      pull(author, hub)
      pull(hub, returning, 'own', 1)
    })
    expect(returning.get(scope, 'note', 'shared')).toEqual({ text: 'One' })
    // While the returning computer was unlinked, the hub compacted the author's changes.
    hub.acknowledge(scope, 'author', hub.vector(scope))
    expect(await hub.compact(now, () => ['author'])).toBe(3)
    expect(hub.syncBatch(scope, returning.vector(scope))).toEqual({ checkpoint: [
      { ...two, value: undefined, signature: undefined, compacted: true },
      three,
    ].map(op => JSON.parse(JSON.stringify(op))) })
    // A computer that is neither this person's own nor the project's lender may not vouch for another author.
    const guest = log('guest')
    expect(pull(hub, guest, 'author')).toMatchObject({ applied: 0, refusedBy: { untrustedMarker: 2 } })
    expect(guest.vector(scope)).toEqual({})

    expect(pull(hub, returning)).toMatchObject({ applied: 2, refused: 0, conflicts: 0 })
    expect(returning.vector(scope)).toEqual(hub.vector(scope))
    expect(returning.get(scope, 'note', 'shared')).toEqual({ text: 'Three' })
    // The author still has the full change: its value comes back without showing over the newer one.
    expect(returning.apply(scope, author.since(scope, {}), undefined, undefined, 'author')).toMatchObject({ applied: 1, known: 2, conflicts: 0 })
    expect(returning.get(scope, 'note', 'shared')).toEqual({ text: 'Three' })
    expect(returning.history(scope, 'note', 'text').map(each => each.value)).toEqual(['One', 'Two', 'Three'])

    // A full change that arrives before the one replacing it shows until that one arrives.
    expect(pull(hub, fresh, 'own', 2)).toMatchObject({ applied: 2 })
    expect(fresh.get(scope, 'note', 'shared')).toBeUndefined()
    expect(fresh.apply(scope, author.since(scope, { author: one.seq }, 1), undefined, undefined, 'author')).toMatchObject({ applied: 1, known: 0 })
    expect(fresh.get(scope, 'note', 'shared')).toEqual({ text: 'Two' })
    expect(pull(hub, fresh)).toMatchObject({ applied: 1, conflicts: 0 })
    expect(fresh.get(scope, 'note', 'shared')).toEqual({ text: 'Three' })
    expect(fresh.conflicts(scope)).toEqual([])
  })

  it('catches up a lent project from its lender’s markers about the lender’s other computer, and refuses them from a guest', async () => {
    const hostKey = key()
    const otherKey = key()
    const borrowerKey = key()
    const guestKey = key()
    // Node ids are key thumbprints, as on real computers: a signed change proves its author without a link.
    const linked = (own: NodeKey, links: readonly NodeKey[]) =>
      log(own.thumbprint, { localKey: () => own, links: () => new Map(links.map(each => [each.thumbprint, { key: each.jwk }])) })
    const host = linked(hostKey, [otherKey, borrowerKey])
    const other = linked(otherKey, [hostKey])
    const now = Date.now()
    const fromOther = daysAgo(40, now, () => {
      const written = ['One', 'Two', 'Three'].map(text => other.write(scope, 'note', 'from-other', { text })[0]!)
      pull(other, host)
      for (const text of ['A', 'B']) host.write(scope, 'note', 'from-host', { text })
      return written
    })
    host.acknowledge(scope, other.node, host.vector(scope))
    expect(await host.compact(now, () => [other.node])).toBe(5)
    expect(host.since(scope, {})).toEqual([])
    const batch = host.syncBatch(scope, {})
    if (Array.isArray(batch)) throw new Error('Expected a checkpoint.')
    const markers = batch.checkpoint.filter(op => 'compacted' in op)
    expect(markers.map(op => op.node)).toEqual([other.node, other.node, host.node])

    // The host lent the project to the borrower, which saved it as the project's lender when it adopted it.
    const borrower = linked(borrowerKey, [hostKey])
    for (let page = 0; page < 10 && pull(host, borrower, 'lender', 2).applied > 0; page++);
    expect(borrower.vector(scope)).toEqual(host.vector(scope))
    expect(borrower.list(scope, 'note')).toEqual(host.list(scope, 'note'))
    // Its next write continues the host's history and lands there without a conflict.
    const edit = borrower.write(scope, 'note', 'from-other', { text: 'Borrower edit' })
    expect(host.apply(scope, edit, undefined, undefined, borrower.node)).toMatchObject({ applied: 1, conflicts: 0 })

    // A guest of a computer, or a link that did not lend it the project, vouches for no other author.
    const reader = linked(key(), [hostKey, guestKey])
    // It takes the host's own changes; the other computer's three markers are refused.
    expect(pull(host, reader, 'author')).toMatchObject({ applied: 2, refusedBy: { untrustedMarker: 3 } })
    expect(reader.vector(scope)[other.node]).toBeUndefined()
    // Nor can it forge one: at the author's next number, or with a real id and other details.
    const [one, two] = fromOther as [Op, Op]
    const forge = (op: Op, fields: Partial<Op>) => {
      const { value: _, signature: __, ...rest } = { ...op, ...fields }
      return { ...rest, compacted: true }
    }
    const forged = [forge(one, { id: 'forged' }), forge(one, { at: new Date(0).toISOString() }), forge(two, { lamport: two.lamport + 100 })]
    expect(reader.apply(scope, forged, undefined, undefined, guestKey.thumbprint, 'author')).toMatchObject({ applied: 0, refusedBy: { untrustedMarker: 3 } })
    expect(reader.vector(scope)[other.node]).toBeUndefined()
    // The author's real changes still land afterwards.
    expect(reader.apply(scope, other.since(scope, {}), undefined, undefined, other.node)).toMatchObject({ applied: 3, refused: 0 })
    expect(reader.get(scope, 'note', 'from-other')).toEqual({ text: 'Three' })
  })

  it('compacts in chunks, and a stop between chunks loses nothing', async () => {
    const writer = log('writer')
    const now = Date.now()
    const ops = daysAgo(40, now, () => [1, 2, 3, 4, 5].map(size => writer.write(scope, 'setting', 'theme', { size })[0]!))
    const shown = writer.get(scope, 'setting', 'theme')
    const everything = () => {
      const batch = writer.syncBatch(scope, {})
      return Array.isArray(batch) ? batch : batch.checkpoint
    }
    const crash = vi.fn(async () => { throw new Error('The app quit between chunks.') })
    await expect(writer.compact(now, () => [], false, { chunk: 2, rest: crash })).rejects.toThrow('quit')
    expect(crash).toHaveBeenCalledTimes(1)
    expect(writer.since(scope, {})).toHaveLength(3)
    expect(everything().map(op => op.seq)).toEqual([1, 2, 3, 4, 5])
    expect(writer.get(scope, 'setting', 'theme')).toEqual(shown)

    expect(await writer.compact(now, () => [], false, { chunk: 2 })).toBe(3)
    expect(writer.since(scope, {})).toEqual([])
    expect(everything().map(op => op.seq)).toEqual([1, 2, 3, 4, 5])
    expect(everything().at(-1)).toMatchObject({ id: ops[4]!.id, value: 5 })
    const peer = log('peer')
    expect(peer.apply(scope, everything(), undefined, undefined, 'writer', 'author')).toMatchObject({ applied: 5, refused: 0 })
    expect(peer.get(scope, 'setting', 'theme')).toEqual(shown)
    expect(peer.vector(scope)).toEqual(writer.vector(scope))
  })

  it('switches an existing database to incremental vacuum once, then frees pages in steps', async () => {
    const file = join(tempDir(), 'perkos.db')
    const seed = new DatabaseSync(file)
    seed.exec('CREATE TABLE seed (x)')
    seed.close()
    using database = openDatabase(file)
    const writer = new OpLog(database, 'writer', transactor(database))
    const pragma = (name: string) => Number(Object.values(database.prepare(`PRAGMA ${name}`).get()!)[0])
    expect(pragma('auto_vacuum')).toBe(0)
    const fill = (round: number) => daysAgo(40, Date.now(), () => {
      for (let index = 0; index < 100; index++) writer.write(scope, 'setting', 'theme', { notes: `${round}-${index}-${'x'.repeat(4000)}` })
    })
    fill(1)
    // Nothing moves, and the file is not rewritten, while the computer is busy.
    expect(await writer.compact(Date.now(), () => [], false, { idle: () => false })).toBe(0)
    let chunks = 0
    expect(await writer.compact(Date.now(), () => [], false, { chunk: 30, idle: () => chunks++ < 1 })).toBe(30)
    expect(await writer.compact(Date.now(), () => [])).toBe(70)
    expect(pragma('freelist_count')).toBeGreaterThan(0)
    expect(await writer.reclaim({ idle: () => false })).toEqual({ stopped: true })
    expect(pragma('auto_vacuum')).toBe(0)
    // A file above the limit is not rewritten: it keeps reusing its free pages.
    const size = pragma('page_count') * pragma('page_size')
    expect(await writer.reclaim({ maxBytes: size - 1 })).toEqual({ skippedBytes: size, limitBytes: size - 1 })
    expect(pragma('auto_vacuum')).toBe(0)
    // Nor is one whose disk lacks room for twice its size plus 256 MB or 5% of the disk, whichever is more.
    const MB = 1024 * 1024
    const GB = 1024 * MB
    const tempFolder = join(tempDir(), 'sqlite-temp')
    const roomy = { freeBytes: 100 * GB, totalBytes: 200 * GB }
    const room = (disk: { freeBytes: number; totalBytes: number } | undefined, temp: { freeBytes: number; totalBytes: number } | undefined) =>
      ({ tempFolder, diskSpace: (folder: string) => folder === tempFolder ? temp : disk })
    expect(await writer.reclaim(room({ freeBytes: 2 * size + 256 * MB - 1, totalBytes: GB }, roomy)))
      .toEqual({ skippedBytes: size, freeBytes: 2 * size + 256 * MB - 1, neededBytes: 2 * size + 256 * MB })
    const margin = Math.ceil(10 * GB * 0.05)
    expect(await writer.reclaim(room({ freeBytes: 2 * size + margin - 1, totalBytes: 10 * GB }, roomy)))
      .toEqual({ skippedBytes: size, freeBytes: 2 * size + margin - 1, neededBytes: 2 * size + margin })
    expect(await writer.reclaim(room(undefined, roomy))).toEqual({ skippedBytes: size, freeBytes: 0, neededBytes: 2 * size + 256 * MB })
    // Nor one whose size is not free in SQLite's temporary folder, which can be another disk or memory.
    expect(await writer.reclaim(room(roomy, { freeBytes: size - 1, totalBytes: GB })))
      .toEqual({ skippedBytes: size, freeBytes: size - 1, neededBytes: size, tempFolder })
    expect(await writer.reclaim(room(roomy, undefined))).toEqual({ skippedBytes: size, freeBytes: 0, neededBytes: size, tempFolder })
    expect(pragma('auto_vacuum')).toBe(0)
    // Nor when the computer got busy during those checks: the rewrite would hold the app up.
    let checks = 0
    expect(await writer.reclaim({ idle: () => checks++ < 1 })).toEqual({ stopped: true })
    expect(pragma('auto_vacuum')).toBe(0)
    // The one-time rewrite leaves the live connection's temporary storage in memory.
    expect(pragma('temp_store')).toBe(2)
    // The rewrite goes through the write-ahead log; a checkpoint then shrinks the file and empties the log.
    const rewritten = await writer.reclaim()
    expect(rewritten).toEqual({ vacuumMs: expect.any(Number), freedBytes: expect.any(Number) })
    expect(rewritten.freedBytes).toBeGreaterThan(0)
    expect(statSync(`${file}-wal`).size).toBe(0)
    expect(pragma('temp_store')).toBe(2)
    expect(pragma('auto_vacuum')).toBe(2)
    expect(pragma('freelist_count')).toBe(0)
    fill(2)
    expect(await writer.compact(Date.now(), () => [])).toBe(100)
    expect(pragma('freelist_count')).toBeGreaterThan(0)
    // A pass the computer interrupts makes no checkpoint, so the main thread never waits on one while busy.
    database.exec(`CREATE TABLE filler (x); INSERT INTO filler
      WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM rows WHERE n < 3000) SELECT randomblob(4000) FROM rows; DROP TABLE filler`)
    const walBefore = statSync(`${file}-wal`).size
    expect(walBefore).toBeGreaterThan(0)
    let steps = 0
    expect(await writer.reclaim({ idle: () => steps++ < 1 })).toEqual({ stopped: true })
    expect(pragma('freelist_count')).toBeGreaterThan(0)
    expect(statSync(`${file}-wal`).size).toBeGreaterThanOrEqual(walBefore)
    // Giving pages back in steps rewrites nothing, so it needs no free space; the checkpoint shrinks the file.
    const stepped = await writer.reclaim({ diskSpace: () => undefined })
    expect(stepped).toEqual({ freedBytes: expect.any(Number) })
    expect(stepped.freedBytes).toBeGreaterThan(0)
    expect(statSync(`${file}-wal`).size).toBe(0)
    expect(pragma('freelist_count')).toBe(0)
    expect(writer.get(scope, 'setting', 'theme')).toEqual({ notes: expect.stringMatching(/^2-99-/) })
  })

  it.skipIf(process.platform === 'win32')('finds the temporary folder SQLite writes a rewrite to, as SQLite does', () => {
    const own = tempDir()
    const other = tempDir()
    const missing = join(own, 'missing')
    expect(sqliteTempFolder({ SQLITE_TMPDIR: own, TMPDIR: other })).toBe(own)
    expect(sqliteTempFolder({ SQLITE_TMPDIR: missing, TMPDIR: other })).toBe(other)
    expect(sqliteTempFolder({ TMPDIR: missing })).toBe('/var/tmp')
  })

  it.each([false, true])('reads without a data directory in the statistics worker (signature table: %s)', hasSignatures => {
    const file = join(tempDir(), 'perkos.db')
    const writable = openDatabase(file)
    if (hasSignatures) new OpLog(writable, 'node-a', transactor(writable))
    writable.close()

    using database = new DatabaseSync(file, { readOnly: true })
    const ctx = new Context()
    ctx.provide('db', { database, transaction: () => { throw new Error('The statistics database is read-only.') } })
    ctx.provide('nodes', { self: () => ({ id: 'node-a' }) })
    const oplog = new Oplog(ctx)
    expect(oplog.unsignedComputers()).toEqual([])
    expect(oplog.since('global', {})).toEqual([])
  })

  it('keeps its data across opens, is readable only by its owner, and refuses a newer schema', () => {
    const file = join(tempDir(), 'perkos.db')
    const first = openDatabase(file)
    new OpLog(first, 'node-a', transactor(first)).write('global', 'setting', 'theme', { value: 'dark' })
    first.close()
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const again = openDatabase(file)
    expect(new OpLog(again, 'node-a', transactor(again)).get('global', 'setting', 'theme')).toEqual({ value: 'dark' })
    again.exec(`PRAGMA user_version = ${MIGRATIONS.length + 10}`)
    again.close()
    expect(() => openDatabase(file)).toThrow(/newer PerkOS Runtime/)
  })

  it('upgrades a database made with steps 1-2 to step 3 and keeps its data', () => {
    const file = join(tempDir(), 'perkos.db')
    const old = openDatabase(file, MIGRATIONS.slice(0, 2))
    new OpLog(old, 'node-a', transactor(old)).write('global', 'setting', 'theme', { value: 'dark' })
    expect((old.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2)
    old.close()
    const upgraded = openDatabase(file, MIGRATIONS)
    expect((upgraded.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(MIGRATIONS.at(-1)!.version)
    expect(upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'ops_entity'").all()).toHaveLength(1)
    expect(new OpLog(upgraded, 'node-a', transactor(upgraded)).get('global', 'setting', 'theme')).toEqual({ value: 'dark' })
    upgraded.close()
  })

  it("reads one node's fields of an entity through ops_entity, later writes winning", () => {
    const database = openDatabase(':memory:')
    const oplog = new OpLog(database, 'node-a', transactor(database))
    const other = new OpLog(database, 'node-b', transactor(database))
    const plan = database.prepare('EXPLAIN QUERY PLAN SELECT * FROM ops WHERE scope = ? AND entity = ? AND entity_id = ? AND node = ? ORDER BY seq')
      .all('p', 'review', 'r1', 'node-a').map(row => String((row as { detail: string }).detail)).join('\n')
    expect(plan).toContain('ops_entity')
    oplog.write('p', 'review', 'r1', { state: 'open', note: 'first' })
    for (let i = 0; i < 2000; i++) oplog.write('p', 'task', `t${i}`, { name: `n${i}` })
    other.write('p', 'review', 'r1', { state: 'other', extra: 'x' })
    oplog.write('p', 'review', 'r1', { state: 'done' })
    expect(oplog.authored('p', 'review', 'r1', 'node-a')).toEqual({ state: 'done', note: 'first' })
    expect(oplog.authored('p', 'review', 'r1', 'node-b')).toEqual({ state: 'other', extra: 'x' })
  })

  it('keeps nothing from a transaction that fails, also inside another one', () => {
    const database = openDatabase(':memory:')
    const transaction = transactor(database)
    const oplog = new OpLog(database, 'node-a', transaction)
    expect(() => transaction(() => {
      oplog.write('global', 'task', 't1', { name: 'Draft the menu' })
      throw new Error('stop')
    })).toThrow('stop')
    expect(oplog.get('global', 'task', 't1')).toBeUndefined()
    transaction(() => {
      oplog.write('global', 'task', 't1', { name: 'Draft the menu' })
      expect(() => transaction(() => {
        oplog.write('global', 'task', 't2', { name: 'Price the menu' })
        throw new Error('inner')
      })).toThrow('inner')
    })
    expect(oplog.list('global', 'task').map(each => each.id)).toEqual(['t1'])
  })
})

describe('the log of one node', () => {
  it('refuses and journals a signed proof from a computer other than the task owner', async () => {
    const ctx = new Context()
    const dataDir = tempDir()
    await sharedData(ctx, dataDir)
    await ctx.plugin(Log, { dataDir })
    try {
      const scope = 'project:shared'
      const signer = key()
      const author = thumbprintOf(signer.jwk)
      const peer = log(author, { localKey: () => signer, links: () => new Map() })
      const proof = [{ status: 'passed', label: 'Typecheck', at: 1 }]
      const owner = ctx.nodes.self().id
      ctx.oplog.write(scope, 'task', 'task', { ownerNode: owner, proof })
      swapChangesToPeer()
      const [forged] = peer.write(scope, 'task', 'task', { proof: [] })
      const [title] = peer.write(scope, 'task', 'task', { name: 'A shared edit' })
      expect(ctx.oplog.apply(scope, [forged, title], author))
        .toMatchObject({ applied: 1, refused: 1, refusedBy: { unauthorizedField: 1 } })
      expect(ctx.oplog.get(scope, 'task', 'task')).toMatchObject({ proof, name: 'A shared edit' })
      expect(ctx.oplog.history(scope, 'task', 'proof').map(entry => entry.value)).toEqual([proof])
      expect(ctx.oplog.taskHistory(scope, ['proof']).map(op => op.value)).toEqual([proof])
      expect(ctx.oplog.replaced(forged!.id)).toBeUndefined()
      // The sync pass journals its totals; the log names each refused author and field once.
      expect((await ctx.log.query({ eventPrefix: 'sync.finished' })).entries).toEqual([])
      expect((await ctx.log.query({ eventPrefix: 'sync.refused_change' })).entries).toEqual([
        expect.objectContaining({ level: 'warn', projectId: 'shared', data: {
          entity: 'task', field: 'proof', author, count: 1, entityIds: ['task'], peerNodeId: author,
        } }),
      ])
      // One sync pass of several pages journals one line per author and field, with the count.
      ctx.oplog.write(scope, 'task', 'second', { ownerNode: owner })
      swapChangesToPeer()
      const pages = [
        peer.write(scope, 'task', 'task', { proof: [{ status: 'failed', label: 'Not mine', at: 3 }], result: 'Not mine' }),
        peer.write(scope, 'task', 'second', { proof: [] }),
      ]
      await ctx.oplog.syncPass(scope, author, async () => {
        for (const page of pages) expect(ctx.oplog.apply(scope, page, author)).toMatchObject({ refusedBy: { unauthorizedField: page.length } })
      })
      const lines = (await ctx.log.query({ eventPrefix: 'sync.refused_change' })).entries.map(entry => entry.data)
      expect(lines).toHaveLength(3)
      expect(lines).toEqual(expect.arrayContaining([
        { entity: 'task', field: 'proof', author, count: 2, entityIds: ['task', 'second'], peerNodeId: author },
        { entity: 'task', field: 'result', author, count: 1, entityIds: ['task'], peerNodeId: author },
      ]))
      ctx.oplog.write(scope, 'task', 'task', { ownerNode: author })
      swapChangesToPeer()
      const [latest] = peer.write(scope, 'task', 'task', { proof: [{ status: 'passed', label: 'Tests', at: 2 }] })
      expect(ctx.oplog.apply(scope, [latest], author)).toMatchObject({ applied: 1, refused: 0, conflicts: 0 })

      function swapChangesToPeer() {
        peer.apply(scope, ctx.oplog.since(scope, peer.vector(scope)), undefined, undefined, owner)
      }
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['reviewer', 'other'] as const)('checks a signed verdict from the %s computer against the review request', author => {
    const { owner, reviewer, other, receiver } = signedLogs(['owner', 'reviewer', 'other', 'receiver'])
    const scope = 'project:shared'
    owner.write(scope, 'task', 'task', { ownerNode: owner.node })
    owner.write(scope, 'review', 'request', { nodeId: reviewer.node, taskId: 'task' })
    for (const log of [reviewer, other]) {
      log.apply(scope, owner.since(scope, {}), undefined, undefined, owner.node)
    }
    const writer = { reviewer, other }[author]
    if (writer === other) writer.write(scope, 'review', 'request', { nodeId: other.node })
    writer.write(scope, 'review', 'request', { state: 'approved', note: 'Checks passed' })
    const verdict = writer.since(scope, owner.vector(scope))
    if (writer === reviewer) {
      expect(receiver.apply(scope, verdict, undefined, undefined, owner.node))
        .toMatchObject({ waiting: 2, applied: 0, refused: 0 })
    }
    receiver.apply(scope, owner.since(scope, {}), undefined, undefined, owner.node)
    const report = receiver.apply(scope, verdict, undefined, undefined, owner.node)
    if (writer === reviewer) {
      expect(report).toMatchObject({ applied: 2, refused: 0 })
      expect(receiver.get(scope, 'review', 'request')).toMatchObject({ nodeId: reviewer.node, state: 'approved', note: 'Checks passed' })
    } else {
      expect(report).toMatchObject({ applied: 0, refused: 3, refusedBy: { unauthorizedField: 3 } })
      expect(receiver.get(scope, 'review', 'request')).toEqual({ taskId: 'task', nodeId: reviewer.node })
      expect(receiver.authored(scope, 'review', 'request', other.node)).toEqual({})
    }
  })

  it('refuses a verdict on a review request refused here, and takes the reviewer’s later changes', () => {
    const [owner, router, reviewer, receiver] = [log('owner'), log('router'), log('reviewer'), log('receiver')] as const
    const scope = 'project:shared'
    owner.write(scope, 'task', 'task', { createdAt: 1, ownerNode: owner.node })
    for (const each of [router, reviewer, receiver]) each.apply(scope, owner.since(scope, {}))
    // The router moves the task while its owner asks for a review.
    router.write(scope, 'task', 'task', { ownerNode: 'builder' })
    owner.write(scope, 'review', 'request', { taskId: 'task', nodeId: reviewer.node })
    reviewer.apply(scope, owner.since(scope, reviewer.vector(scope)))
    reviewer.write(scope, 'review', 'request', { state: 'approved' })
    reviewer.write(scope, 'task', 'other', { name: 'An unrelated edit' })

    receiver.apply(scope, router.since(scope, receiver.vector(scope)))
    expect(receiver.apply(scope, owner.since(scope, receiver.vector(scope))))
      .toMatchObject({ applied: 0, refused: 2, refusedBy: { unauthorizedField: 2 } })
    expect(receiver.apply(scope, reviewer.since(scope, receiver.vector(scope))))
      .toMatchObject({ applied: 1, waiting: 0, refused: 1, refusedBy: { unauthorizedField: 1 } })
    expect(receiver.get(scope, 'review', 'request')).toBeUndefined()
    expect(receiver.get(scope, 'task', 'other')).toEqual({ name: 'An unrelated edit' })
    expect(receiver.vector(scope)[reviewer.node]).toBe(2)
  })

  it('takes the values a router clears when it assigns or moves a task to another computer', () => {
    const [router, builder, receiver] = [log('router'), log('builder'), log('receiver')] as const
    const scope = 'project:shared'
    router.write(scope, 'task', 'task', { createdAt: 1, name: 'Unassigned' })
    // The first assignment of a task nobody owned yet.
    router.write(scope, 'task', 'task', { ownerNode: builder.node, error: null, worktree: null })
    expect(receiver.apply(scope, router.since(scope, {}))).toMatchObject({ refused: 0, applied: 6 })
    builder.apply(scope, router.since(scope, {}))
    builder.write(scope, 'task', 'task', { worktree: '/work/task', error: 'Checks failed' })
    expect(receiver.apply(scope, builder.since(scope, receiver.vector(scope)))).toMatchObject({ refused: 0, applied: 2 })
    // A move to a third computer clears what the builder left.
    router.apply(scope, builder.since(scope, router.vector(scope)))
    router.write(scope, 'task', 'task', { ownerNode: 'third', error: null, worktree: null, pr: null })
    expect(receiver.apply(scope, router.since(scope, receiver.vector(scope)))).toMatchObject({ refused: 0, applied: 5 })
    expect(receiver.get(scope, 'task', 'task')).toMatchObject({ ownerNode: 'third', error: null, worktree: null, pr: null })
  })

  it('ends with the same task on both computers when the router gives it to another agent on the same computer', () => {
    const [router, builder] = [log('router'), log('builder')] as const
    const scope = 'project:shared'
    router.write(scope, 'task', 'task', { createdAt: 1, name: 'Same computer' })
    builder.apply(scope, router.since(scope, {}))
    // The builder claims the task and leaves values from its run.
    builder.write(scope, 'task', 'task', { ownerNode: builder.node, agentId: 'first' })
    builder.write(scope, 'task', 'task', { worktree: '/work/task', error: 'Checks failed', attempt: { runId: 'run-1' } })
    router.apply(scope, builder.since(scope, router.vector(scope)))
    // The owner stays, so no new claim: the router clears the run under the builder's claim.
    router.write(scope, 'task', 'task', { agentId: 'second', agentName: 'Second', error: null, worktree: null, attempt: null })
    expect(builder.apply(scope, router.since(scope, builder.vector(scope)))).toMatchObject({ refused: 0, applied: 5 })
    expect(builder.get(scope, 'task', 'task')).toEqual(router.get(scope, 'task', 'task'))
    expect(builder.get(scope, 'task', 'task')).toMatchObject({ ownerNode: builder.node, agentId: 'second', error: null, worktree: null, attempt: null })
    // A clear that comes with no new assignment stays the owner's to write.
    builder.write(scope, 'task', 'task', { worktree: '/work/again' })
    router.apply(scope, builder.since(scope, router.vector(scope)))
    router.write(scope, 'task', 'task', { name: 'Renamed', worktree: null })
    expect(builder.apply(scope, router.since(scope, builder.vector(scope)))).toMatchObject({ applied: 1, refused: 1, refusedBy: { unauthorizedField: 1 } })
  })

  it('refuses work written without a claim by a computer the claimed task does not name', () => {
    const [owner, receiver] = [log('owner'), log('receiver')] as const
    const scope = 'project:shared'
    const proof = [{ status: 'passed', label: 'Typecheck', at: 1 }]
    const written = owner.write(scope, 'task', 'task', { createdAt: 1, ownerNode: owner.node, proof })
    receiver.apply(scope, owner.since(scope, {}))
    const forged = oldComputer('forger', scope, 100)
    expect(receiver.apply(scope, [
      forged('task', 'task', 'proof', [], written.find(op => op.field === 'proof')!.id),
      forged('review', 'request', 'taskId', 'task'),
      forged('review', 'request', 'nodeId', 'forger'),
      forged('task', 'other', 'name', 'A shared edit'),
    ])).toMatchObject({ applied: 1, refused: 3, refusedBy: { unauthorizedField: 3 } })
    expect(receiver.get(scope, 'task', 'task')).toMatchObject({ proof })
    expect(receiver.get(scope, 'review', 'request')).toBeUndefined()
    expect(receiver.get(scope, 'task', 'other')).toEqual({ name: 'A shared edit' })
    const later = [{ status: 'passed', label: 'Tests', at: 2 }]
    owner.write(scope, 'task', 'task', { proof: later })
    expect(receiver.apply(scope, owner.since(scope, receiver.vector(scope)))).toMatchObject({ applied: 1, refused: 0 })
    expect(receiver.get(scope, 'task', 'task')).toMatchObject({ proof: later })
  })

  it('takes the work of a computer from before claims on a task an updated router assigned to it', () => {
    const [router, receiver] = [log('router'), log('receiver')] as const
    const scope = 'project:shared'
    router.write(scope, 'task', 'task', { createdAt: 1, name: 'Mixed versions' })
    router.write(scope, 'task', 'task', { ownerNode: 'old-mac', agentId: 'builder' })
    receiver.apply(scope, router.since(scope, {}))
    const old = oldComputer('old-mac', scope, 100)
    const proof = [{ status: 'passed', label: 'Typecheck', at: 1 }]
    expect(receiver.apply(scope, [old('task', 'task', 'worktree', '/work/task'), old('task', 'task', 'proof', proof)]))
      .toMatchObject({ applied: 2, refused: 0 })
    expect(receiver.get(scope, 'task', 'task')).toMatchObject({ ownerNode: 'old-mac', worktree: '/work/task', proof })
  })

  it('takes a move by a router from before claims, with the values it clears and the new owner’s work', () => {
    const [builder, receiver] = [log('builder'), log('receiver')] as const
    const scope = 'project:shared'
    const written = [
      ...builder.write(scope, 'task', 'task', { createdAt: 1, ownerNode: builder.node }),
      ...builder.write(scope, 'task', 'task', { worktree: '/work/task', pr: 'https://example.test/pull/1' }),
    ]
    receiver.apply(scope, builder.since(scope, {}))
    const base = (field: string) => written.find(op => op.field === field)!.id
    const router = oldComputer('old-router', scope, 100)
    expect(receiver.apply(scope, [
      router('task', 'task', 'ownerNode', 'old-mac', base('ownerNode')),
      router('task', 'task', 'worktree', null, base('worktree')),
      router('task', 'task', 'pr', null, base('pr')),
    ])).toMatchObject({ applied: 3, refused: 0 })
    expect(receiver.get(scope, 'task', 'task')).toMatchObject({ ownerNode: 'old-mac', worktree: null, pr: null })
    const owner = oldComputer('old-mac', scope, 200)
    expect(receiver.apply(scope, [owner('task', 'task', 'result', 'Built on the old computer')])).toMatchObject({ applied: 1, refused: 0 })
  })

  it('takes the review request of an owner from before claims and its reviewer’s verdict', () => {
    const [creator, reviewer, receiver] = [log('creator'), log('reviewer'), log('receiver')] as const
    const scope = 'project:shared'
    const written = creator.write(scope, 'task', 'task', { createdAt: 1, ownerNode: creator.node })
    // A router from before claims moves the task to another computer of that version, which asks for a review.
    const router = oldComputer('old-router', scope, 100)
    const owner = oldComputer('old-owner', scope, 200)
    const old = [
      router('task', 'task', 'ownerNode', 'old-owner', written.find(op => op.field === 'ownerNode')!.id),
      owner('review', 'request', 'taskId', 'task'),
      owner('review', 'request', 'nodeId', reviewer.node),
    ]
    reviewer.apply(scope, [...creator.since(scope, {}), ...old])
    reviewer.write(scope, 'review', 'request', { state: 'approved', note: 'Checks passed' })
    receiver.apply(scope, creator.since(scope, {}))
    expect(receiver.apply(scope, old)).toMatchObject({ applied: 3, refused: 0 })
    expect(receiver.apply(scope, reviewer.since(scope, receiver.vector(scope)))).toMatchObject({ applied: 2, refused: 0 })
    expect(receiver.get(scope, 'review', 'request')).toEqual({ taskId: 'task', nodeId: reviewer.node, state: 'approved', note: 'Checks passed' })
  })

  it('takes work on a task that was never claimed only from the computer that created it', () => {
    const [creator, other, receiver] = [log('creator'), log('other'), log('receiver')] as const
    const scope = 'project:shared'
    creator.write(scope, 'task', 'task', { createdAt: 1, name: 'Before ownership claims' })
    for (const each of [other, receiver]) each.apply(scope, creator.since(scope, {}))
    // Rewriting the creation time does not make another computer the creator.
    other.write(scope, 'task', 'task', { createdAt: 2 })
    other.write(scope, 'task', 'task', { proof: [] })
    expect(receiver.apply(scope, other.since(scope, receiver.vector(scope))))
      .toMatchObject({ applied: 1, refused: 1, refusedBy: { unauthorizedField: 1 } })
    const proof = [{ status: 'passed', label: 'Typecheck', at: 1 }]
    creator.write(scope, 'task', 'task', { proof })
    expect(receiver.apply(scope, creator.since(scope, receiver.vector(scope)))).toMatchObject({ applied: 1, refused: 0 })
    expect(receiver.get(scope, 'task', 'task')).toMatchObject({ createdAt: 2, proof })
  })

  it('applies a change signed by its named computer and preserves the proof across opens', () => {
    const author = key()
    const writer = log('node-a', { localKey: () => author, links: () => new Map() })
    const identity = { localKey: () => undefined, links: () => new Map([['node-a', { key: author.jwk }]]) }
    const file = join(tempDir(), 'perkos.db')
    const database = openDatabase(file)
    const receiver = new OpLog(database, 'node-b', transactor(database), identity)
    const value = 'x'.repeat(100_000)
    const [op] = writer.write('global', 'review', 'r1', { diff: value })
    expect(op?.signature).toEqual(expect.any(String))
    expect(receiver.apply('global', [op])).toMatchObject({ applied: 1, refused: 0 })
    expect(receiver.get('global', 'review', 'r1')).toEqual({ diff: value })
    database.close()
    using reopened = openDatabase(file)
    expect(new OpLog(reopened, 'node-b', transactor(reopened), identity).since('global', {})).toEqual([op])
  })

  it('refuses another key and edits to a signed change before they take its sequence number', () => {
    const author = key()
    const attacker = key()
    const writer = log('node-a', { localKey: () => author, links: () => new Map() })
    const impostor = log('node-a', { localKey: () => attacker, links: () => new Map() })
    const receiver = log('node-b', { localKey: () => undefined, links: () => new Map([['node-a', { key: author.jwk }]]) })
    const [op] = writer.write('global', 'setting', 'theme', { value: 'dark' })
    const [wrongKey] = impostor.write('global', 'setting', 'theme', { value: 'light' })
    expect(receiver.apply('global', [wrongKey, { ...op, value: 'light' }, { ...op, seq: 2 }]))
      .toMatchObject({ applied: 0, refused: 3, refusedBy: { badSignature: 3 } })
    expect(receiver.vector('global')).toEqual({})
    expect(receiver.apply('global', [op])).toMatchObject({ applied: 1, refused: 0 })
    expect(receiver.apply('global', [{ ...op, signature: wrongKey!.signature }]))
      .toMatchObject({ applied: 0, known: 1, refused: 0 })
  })

  it('accepts and marks an unsigned change from the computer on the legacy link', () => {
    const old = log('node-a')
    const receiver = log('node-b', { localKey: () => undefined, links: () => new Map() })
    const ops = old.write('global', 'setting', 'theme', { value: 'dark' })
    expect(receiver.apply('global', ops, undefined, undefined, 'other'))
      .toMatchObject({ applied: 0, refused: 1, refusedBy: { unsigned: 1 } })
    expect(receiver.apply('global', ops, undefined, undefined, 'node-a')).toMatchObject({ applied: 1, refused: 0 })
    expect(receiver.lastChangeUnsigned('node-a')).toBe(true)
    expect(receiver.since('global', {})[0]?.signature).toBeUndefined()
    expect(receiver.apply('global', ops, undefined, undefined, 'other')).toMatchObject({ known: 1, refused: 0 })
    expect(old.apply('global', ops, undefined, undefined, 'other')).toMatchObject({ known: 1, refused: 0 })
  })

  it('writes each field as a change on the one before it, and skips values already there', () => {
    const a = log('node-a')
    const [name, status] = a.write('global', 'task', 't1', { name: 'Draft the menu', status: 'Backlog', skipped: undefined })
    expect(name).toMatchObject({ node: 'node-a', seq: 1, lamport: 1, field: 'name', base: null })
    expect(a.write('global', 'task', 't1', { name: 'Draft the menu', status: 'Backlog' })).toEqual([])
    const [moved] = a.write('global', 'task', 't1', { status: 'In progress' })
    expect(moved).toMatchObject({ seq: 3, lamport: 3, base: status?.id })
    expect(a.get('global', 'task', 't1')).toEqual({ name: 'Draft the menu', status: 'In progress' })
    expect(a.vector('global')).toEqual({ 'node-a': 3 })
    expect(() => a.write('global', 'task', 't1', { status: () => 'x' })).toThrow(/JSON value/)
    expect(() => a.write('global', 'task', 't1', { notes: 'x'.repeat(70_000) })).toThrow(/larger than/)
  })

  it('brings changes both ways, and a change sent again lands only once', () => {
    const a = log('node-a')
    const b = log('node-b')
    a.write('global', 'task', 't1', { name: 'Draft the menu' })
    b.write('global', 'task', 't2', { name: 'Call the bakery' })
    swap(a, b)
    for (const each of [a, b]) expect(each.list('global', 'task')).toEqual([{ id: 't1', fields: { name: 'Draft the menu' } }, { id: 't2', fields: { name: 'Call the bakery' } }])
    expect(b.apply('global', a.since('global', {}))).toMatchObject({ applied: 0, known: 2 })
    expect(a.vector('global')).toEqual(b.vector('global'))
    // A later change on b counts after what it saw from a.
    const [later] = b.write('global', 'task', 't1', { status: 'Done' })
    expect(later?.lamport).toBe(2)
  })

  it('preserves new writes while the earlier sequence is pending rollback recovery', () => {
    const before = log('node-a')
    const restored = log('node-a')
    const [missing] = before.write('global', 'task', 't1', { name: 'Written before rollback' })
    restored.deferRollback([missing!])
    const later = restored.write('global', 'task', 't2', { name: 'Written after rollback', status: 'Review' })
    expect(later.map(op => [op.seq, op.lamport])).toEqual([[2, 2], [3, 3]])
    expect(restored.vector('global')).toEqual({})
    expect(restored.apply('global', [missing], undefined, new Map([[missing!.id, missing!.seq]]))).toMatchObject({ applied: 1 })
    expect(restored.vector('global')).toEqual({ 'node-a': 3 })
    expect(restored.since('global', {})).toEqual([missing, ...later])
  })

  it('keeps both values when two nodes change one field apart, and every node shows the same one', () => {
    const a = log('node-a')
    const b = log('node-b')
    a.write('global', 'task', 't1', { status: 'Backlog' })
    swap(a, b)
    a.write('global', 'task', 't1', { status: 'In progress' })
    b.write('global', 'task', 't1', { status: 'Review' })
    swap(a, b)
    // Same clock on both: the larger node id is shown everywhere.
    for (const each of [a, b]) expect(each.get('global', 'task', 't1')).toEqual({ status: 'Review' })
    const [conflict] = a.conflicts('global')
    expect(conflict).toMatchObject({ entity: 'task', entityId: 't1', field: 'status', kept: { value: 'Review' }, other: { value: 'In progress' } })
    expect(b.conflicts('global').map(each => each.id)).toEqual([conflict?.id])
    // A third node that gets everything from a sees the same.
    const c = log('node-c')
    c.apply('global', a.since('global', {}))
    expect(c.get('global', 'task', 't1')).toEqual({ status: 'Review' })
    expect(c.conflicts('global').map(each => each.id)).toEqual([conflict?.id])

    // Settling it on a, with the value that lost, settles it everywhere.
    a.resolve('global', conflict?.id ?? '', 'other')
    swap(a, b)
    c.apply('global', a.since('global', c.vector('global')))
    for (const each of [a, b, c]) {
      expect(each.get('global', 'task', 't1')).toEqual({ status: 'In progress' })
      expect(each.conflicts('global')).toEqual([])
    }
    expect(() => a.resolve('global', conflict?.id ?? '', 'kept')).toThrow(/already settled/)
  })

  it('keeps no conflict when two nodes write the same value apart, and both show the same change', () => {
    const a = log('node-a')
    const b = log('node-b')
    a.write('global', 'task', 't1', { name: 'Draft the menu', status: 'Backlog' })
    b.write('global', 'task', 't1', { name: 'Draft the menu', status: 'In progress' })
    swap(a, b)
    expect(a.conflicts('global').map(each => each.field)).toEqual(['status'])
    expect(b.conflicts('global').map(each => each.field)).toEqual(['status'])
    // A later write on either side builds on the change both show.
    const [renamed] = a.write('global', 'task', 't1', { name: 'Write the menu' })
    b.apply('global', [renamed])
    expect(b.get('global', 'task', 't1')?.['name']).toBe('Write the menu')
    expect(b.conflicts('global').map(each => each.field)).toEqual(['status'])
  })

  it('lists a routing computer conflict in the same format as a task conflict', async () => {
    const ctx = new Context()
    try {
      await sharedData(ctx, tempDir())
      const a = log('node-a')
      const b = log('node-b')
      const scope = 'project:p1'
      const laptop = { nodeId: 'node-a', name: 'Laptop', moves: true }
      const studio = { nodeId: 'node-b', name: 'Studio', moves: true }
      a.write(scope, 'project', 'p1', { router: laptop })
      b.write(scope, 'project', 'p1', { router: studio })
      a.write(scope, 'task', 't1', { name: 'First draft' })
      b.write(scope, 'task', 't1', { name: 'Second draft' })
      ctx.oplog.apply(scope, a.since(scope, {}))
      ctx.oplog.apply(scope, b.since(scope, {}))
      expect(ctx.oplog.conflicts(scope, 'task')).toHaveLength(1)
      expect(ctx.oplog.projectConflicts('p1')).toEqual([
        { id: expect.any(String), field: 'router', kept: studio, other: laptop },
      ])
      const [conflict] = ctx.oplog.projectConflicts('p1')
      ctx.oplog.resolve(scope, conflict!.id, 'other')
      expect(ctx.oplog.projectConflicts('p1')).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('settles a conflict when someone writes the field after seeing it, and keeps the value it was chosen over', () => {
    const a = log('node-a')
    const b = log('node-b')
    a.write('global', 'task', 't1', { owner: 'Claude' })
    b.write('global', 'task', 't1', { owner: 'Codex' })
    swap(a, b)
    expect(a.conflicts('global')[0]?.other.value).toBe('Claude')
    // Keeping the value shown is a change too, so the other node settles it.
    a.resolve('global', a.conflicts('global')[0]?.id ?? '', 'kept')
    swap(a, b)
    expect([a.conflicts('global').length, b.conflicts('global').length]).toEqual([0, 0])
    b.write('global', 'task', 't1', { owner: 'Cursor' })
    a.write('global', 'task', 't1', { owner: 'Sparky' })
    swap(a, b)
    expect(b.conflicts('global')).toHaveLength(1)
    b.write('global', 'task', 't1', { owner: 'Claude' })
    swap(a, b)
    for (const each of [a, b]) {
      expect(each.conflicts('global')).toEqual([])
      expect(each.get('global', 'task', 't1')).toEqual({ owner: 'Claude' })
    }
  })

  it('waits for missing changes, and refuses changes claiming to be its own or reusing a number', () => {
    const a = log('node-a')
    const b = log('node-b')
    a.write('global', 'task', 't1', { name: 'One' })
    a.write('global', 'task', 't1', { name: 'Two' })
    a.write('global', 'task', 't2', { name: 'Three' })
    const ops = a.since('global', {})
    expect(b.apply('global', [ops[2], ops[1]])).toMatchObject({ applied: 0, waiting: 2 })
    expect(b.apply('global', ops)).toMatchObject({ applied: 3, waiting: 0 })
    expect(b.get('global', 'task', 't1')).toEqual({ name: 'Two' })

    const forged = { ...ops[0], id: 'other-id', node: 'node-b', seq: 9 }
    const reused = { ...ops[0], id: 'another-id' }
    const wrongScope = { ...ops[0], id: 'third-id', seq: 4, scope: 'project:x' }
    const report = b.apply('global', [forged, reused, wrongScope, { id: 'x' }, null, 'text'])
    expect(report).toEqual({ applied: 0, known: 0, waiting: 0, refused: 6, conflicts: 0,
      refusedBy: { ownChange: 1, sequenceUsed: 1, malformed: 4 } })
    expect(b.since('global', {})).toHaveLength(3)
  })

  it('catches up after a long time apart, in batches', () => {
    const a = log('node-a')
    const b = log('node-b')
    for (let i = 0; i < 2500; i++) a.write('project:p1', 'task', `t${i}`, { name: `Task ${i}` })
    let rounds = 0
    for (;;) {
      const batch = a.since('project:p1', b.vector('project:p1'), 1000)
      if (batch.length === 0) break
      b.apply('project:p1', batch)
      rounds += 1
    }
    expect(rounds).toBe(3)
    expect(b.list('project:p1', 'task')).toHaveLength(2500)
    expect(b.vector('project:p1')).toEqual({ 'node-a': 2500 })
    expect(b.scopes()).toEqual(['project:p1'])
  })
})

it('syncs large review prompts and alternate prompts while retaining the limit for other entities and fields', () => {
  const a = log('node-a'), b = log('node-b')
  const prompt = 'x'.repeat(90 * 1024)
  const alternate = { agentId: 'retry', agentName: 'Retry', nodeId: 'node-b', nodeName: 'Peer', prompt }
  a.write('project:p', 'review', 'r', { prompt, alternate })
  swap(a, b, 'project:p')
  expect(b.get('project:p', 'review', 'r')?.prompt).toBe(prompt)
  expect(b.get('project:p', 'review', 'r')?.alternate).toEqual(alternate)
  expect(() => a.write('project:p', 'task', 't', { prompt })).toThrow('64 KB')
  expect(() => a.write('project:p', 'review', 'r', { note: prompt })).toThrow('64 KB')
  expect(() => a.write('project:p', 'review', 'r', { prompt: 'x'.repeat(2 * 1024 * 1024) })).toThrow('2048 KB')
  expect(() => a.write('project:p', 'review', 'r', { alternate: { ...alternate, prompt: 'x'.repeat(2 * 1024 * 1024) } })).toThrow('2048 KB')
})

it('writes and applies a 300 KB review diff', () => {
  const owner = log('owner')
  const reviewer = log('reviewer')
  const diff = 'x'.repeat(300 * 1024)
  owner.write('global', 'review', 'r1', { diff })
  swap(owner, reviewer)
  expect(reviewer.get('global', 'review', 'r1')?.diff).toBe(diff)
})

it('refuses a task field over 64 KB and a review diff over 2 MB', () => {
  const owner = log('owner')
  expect(() => owner.write('global', 'task', 't1', { diff: 'x'.repeat(70 * 1024) })).toThrow('diff is larger than 64 KB.')
  expect(() => owner.write('global', 'review', 'r1', { diff: 'x'.repeat(2 * 1024 * 1024 + 1) })).toThrow('diff is larger than 2048 KB.')
})

it('refuses a task change based on a field from another project scope', () => {
  const sender = log('sender')
  const receiver = log('receiver')
  const [otherPrompt] = sender.write('project:other', 'task', 'other-task', { prompt: 'Other prompt' })
  receiver.apply('project:other', [otherPrompt])
  const [prompt] = sender.write('project:mine', 'task', 'my-task', { prompt: 'My prompt' })
  receiver.apply('project:mine', [prompt])
  const [edit] = sender.write('project:mine', 'task', 'my-task', { prompt: 'Other prompt' })
  expect(receiver.apply('project:mine', [{ ...edit, base: otherPrompt!.id }]))
    .toMatchObject({ applied: 0, refused: 1, refusedBy: { baseScope: 1 } })
  expect(receiver.get('project:mine', 'task', 'my-task')?.prompt).toBe('My prompt')
})

it('requires a scope when an entity id exists in more than one project', () => {
  const oplog = log('node')
  oplog.write('project:mine', 'task', 'shared-id', { prompt: 'My prompt' })
  expect(oplog.find('task', 'shared-id')?.scope).toBe('project:mine')
  oplog.write('project:other', 'task', 'shared-id', { prompt: 'Other prompt', deleted: true })
  expect(oplog.find('task', 'shared-id')).toBeUndefined()
  expect(oplog.get('project:mine', 'task', 'shared-id')?.prompt).toBe('My prompt')
})
