import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { generateKeyPairSync } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { MIGRATIONS, openDatabase, transactor } from '../src/main/core/db'
import { OpLog, Oplog } from '../src/main/core/oplog'
import { NodeKey } from '../src/main/core/node-key'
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

/** Each side takes what the other has, as a sync does. */
function swap(a: OpLog, b: OpLog, scope = 'global'): void {
  b.apply(scope, a.since(scope, b.vector(scope)))
  a.apply(scope, b.since(scope, a.vector(scope)))
}

afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('the database', () => {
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
