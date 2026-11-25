import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { openDatabase, transactor } from '../src/main/core/db'
import {
  LISTENER_CLOUD_LIMITS, ListenerCloudAdapter, type ListenerCloudConfiguration, type ListenerCloudTransport,
} from '../src/main/core/listener-cloud'
import { LISTENER_LIMITS, ListenerStore } from '../src/main/core/listener-store'
import type { ListenerCloudBinding, ListenerCloudEnvelope } from '../src/shared/contract'

class FakeService implements ListenerCloudTransport {
  readonly version = 1
  online = true
  events: ListenerCloudEnvelope[] = []
  receipts: Parameters<ListenerCloudTransport['acknowledge']>[0][] = []
  beforeAck = () => {}
  duringPull = () => {}
  pulls = 0

  async pull({ limit }: Parameters<ListenerCloudTransport['pull']>[0], signal: AbortSignal) {
    this.pulls++
    this.duringPull()
    signal.throwIfAborted()
    return this.online
      ? { state: 'online' as const, events: this.events.slice(0, limit) }
      : { state: 'offline' as const }
  }

  async acknowledge(receipt: Parameters<ListenerCloudTransport['acknowledge']>[0], signal: AbortSignal) {
    signal.throwIfAborted()
    this.beforeAck()
    this.receipts.push(receipt)
    this.events = this.events.filter(event => event.eventId !== receipt.eventId ||
      event.binding.revision !== receipt.binding.revision || event.binding.ingressId !== receipt.binding.ingressId)
  }
}

const directories: string[] = []
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(database: ReturnType<typeof openDatabase>) {
  const clock = { at: 100 }
  const now = () => clock.at
  const store = new ListenerStore({ database, transaction: transactor(database) }, 'owner', now)
  const { id } = store.save('project', {
    name: 'Invoices', source: { kind: 'local-webhook' }, rule: 'When event is "invoice.paid"',
    action: { kind: 'board-task', agentId: 'agent', prompt: 'Review.' },
  })
  store.setEnabled('project', id, true)
  const binding: ListenerCloudBinding = {
    accountId: 'account', projectId: 'project', nodeId: 'owner', listenerId: id, revision: 'r1', ingressId: 'first',
  }
  const config: { current: ListenerCloudConfiguration | undefined } = { current: { state: 'active', binding } }
  const event = (eventId: string, patch: Partial<ListenerCloudEnvelope> = {}): ListenerCloudEnvelope => ({
    version: 1, binding, eventId, receivedAt: 90, expiresAt: 110, fields: { event: 'invoice.paid' }, ...patch,
  })
  const controller = new AbortController()
  const service = new FakeService()
  const adapter = new ListenerCloudAdapter(store, service, now)
  const replay = () => adapter.replay(() => config.current, controller.signal)
  return { store, now, clock, binding, config, event, controller, service, replay }
}

it('is unavailable without a compatible authenticated transport', async () => {
  using db = openDatabase(':memory:')
  const { store } = setup(db)
  const adapter = new ListenerCloudAdapter(store)
  expect(adapter.availability()).toEqual({ state: 'unavailable', reason: expect.stringContaining('ingress and queue') })
  expect(await adapter.replay(() => { throw new Error('configuration read') }, new AbortController().signal))
    .toEqual({ state: 'unavailable' })
  const incompatible = { ...new FakeService(), version: 2 } as unknown as ListenerCloudTransport
  expect(new ListenerCloudAdapter(store, incompatible).availability()).toEqual(adapter.availability())
})

it('refuses each binding mismatch and invalid envelope metadata without acknowledging', async () => {
  using db = openDatabase(':memory:')
  const { store, binding, service, event, replay } = setup(db)
  service.events = Object.keys(binding).map(key => event(key, { binding: { ...binding, [key]: 'different' } }))
  service.events.push(
    { ...event('version'), version: 2 } as unknown as ListenerCloudEnvelope,
    event('x'.repeat(257)), event('future', { receivedAt: 101 }),
    event('expired', { expiresAt: 100 }), event('too-long', { expiresAt: 91 + LISTENER_CLOUD_LIMITS.replayMs }),
  )
  expect(await replay()).toEqual({ state: 'online', acknowledged: 0, refused: 11, deferred: 0 })
  expect(service.receipts).toEqual([])
  expect(store.log(binding.projectId, binding.listenerId)).toEqual([])
})

it('commits before acknowledgements and deduplicates replay after an ack failure and restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'perkos-cloud-listener-'))
  directories.push(directory)
  const file = join(directory, 'runtime.db')
  using db = openDatabase(file)
  const { binding, now, config, service, store, event, controller, replay } = setup(db)
  const incoming = event('stable')
  service.events = [incoming]
  expect(store.accept(binding.projectId, binding.listenerId, 'local', {})).toBe('queued')
  const local = store.nextPending(binding.projectId, binding.listenerId)!
  store.complete(binding.projectId, binding.listenerId, local.run.id, { status: 'no-match' })
  service.beforeAck = () => {
    using observer = openDatabase(file)
    expect(observer.prepare("SELECT status, fields FROM listener_runs WHERE status = 'cloud-received'").get()).toEqual({
      status: 'cloud-received', fields: JSON.stringify({ fields: incoming.fields, expiresAt: incoming.expiresAt }),
    })
    throw new Error('ack lost')
  }
  await expect(replay()).rejects.toThrow('ack lost')
  expect(service.receipts).toEqual([])
  expect(store.nextPending(binding.projectId, binding.listenerId)).toBeUndefined()
  expect(store.pendingListeners()).toEqual([])
  db.close()

  using reopened = openDatabase(file)
  const resumed = new ListenerStore({ database: reopened, transaction: transactor(reopened) }, 'owner', now)
  service.beforeAck = () => {}
  await new ListenerCloudAdapter(resumed, service, now).replay(() => config.current, controller.signal)
  expect(service.receipts).toEqual([{ binding, eventId: 'stable', disposition: 'duplicate' }])
  expect(resumed.log(binding.projectId, binding.listenerId).filter(run => run.outcome.status === 'cloud-received')).toHaveLength(1)
})

it('leaves events unacknowledged if persistence fails or the ledger is full', async () => {
  using db = openDatabase(':memory:')
  const { binding, service, event, replay } = setup(db)
  service.events = [event('pending')]
  db.exec("CREATE TRIGGER refuse_cloud_insert BEFORE INSERT ON listener_runs BEGIN SELECT RAISE(ABORT, 'write failed'); END")
  await expect(replay()).rejects.toThrow('write failed')
  expect(service.receipts).toEqual([])
  db.exec('DROP TRIGGER refuse_cloud_insert')
  db.prepare(
    "INSERT INTO listener_runs (project_id, listener_id, id, received_at, status) WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?) SELECT ?, ?, n, 100, 'test-match' FROM seq",
  ).run(LISTENER_LIMITS.ledgerRows, binding.projectId, binding.listenerId)
  expect(await replay()).toEqual({ state: 'online', acknowledged: 0, refused: 0, deferred: 1 })
  expect(service.receipts).toEqual([])
})

it('replays after an offline interval only within the expiry window', async () => {
  using db = openDatabase(':memory:')
  const { clock, store, service, event, replay } = setup(db)
  service.online = false
  service.events = [event('expires', { expiresAt: 105 }), event('still-live')]
  expect(await replay()).toEqual({ state: 'offline' })
  clock.at = 105
  service.online = true
  expect(await replay()).toEqual({ state: 'online', acknowledged: 1, refused: 1, deferred: 0 })
  expect(service.receipts.map(({ eventId, disposition }) => ({ eventId, disposition })))
    .toEqual([{ eventId: 'still-live', disposition: 'accepted' }])
  expect(db.prepare('SELECT fields FROM listener_runs').get()?.fields).toContain('invoice.paid')
  store.prune(110)
  expect(db.prepare('SELECT fields FROM listener_runs').get()?.fields).toBeNull()
})

it('rejects held events across pause and resume, rotation and revocation', async () => {
  using db = openDatabase(':memory:')
  const { binding, config, store, service, event, replay } = setup(db)
  service.events = [event('before-pause')]
  const paused = { ...binding, revision: 'pause' }
  config.current = { state: 'paused', binding: paused }
  expect(await replay()).toEqual({ state: 'inactive' })
  expect(service.pulls).toBe(0)
  const resumed = { ...binding, revision: 'resume' }
  config.current = { state: 'active', binding: resumed }
  service.events.push(event('during-pause', { binding: paused }), event('after-resume', { binding: resumed }))
  expect(await replay()).toEqual({ state: 'online', acknowledged: 1, refused: 2, deferred: 0 })
  const rotated = { ...resumed, revision: 'rotate', ingressId: 'second' }
  config.current = { state: 'active', binding: rotated }
  service.events = [
    event('old-ingress', { binding: { ...rotated, ingressId: 'first' } }),
    event('after-resume', { binding: rotated }),
    event('new-ingress', { binding: rotated }),
  ]
  expect(await replay()).toEqual({ state: 'online', acknowledged: 2, refused: 1, deferred: 0 })
  expect(service.receipts.map(receipt => [receipt.eventId, receipt.disposition]))
    .toEqual([['after-resume', 'accepted'], ['after-resume', 'duplicate'], ['new-ingress', 'accepted']])
  service.events.push(event('revoked', { binding: rotated }))
  service.duringPull = () => { config.current = { state: 'revoked', binding: rotated } }
  expect(await replay()).toEqual({ state: 'inactive' })
  expect(await replay()).toEqual({ state: 'inactive' })
  expect(service.receipts).toHaveLength(3)
  expect(store.pendingListeners()).toEqual([])
})

it('rejects a transport batch above the negotiated limit before writing receipts', async () => {
  using db = openDatabase(':memory:')
  const { binding, config, controller, store, event, service } = setup(db)
  const transport: ListenerCloudTransport = {
    version: 1,
    pull: async ({ limit }) => ({ state: 'online', events: Array.from({ length: limit + 1 }, (_, i) => event(String(i))) }),
    acknowledge: service.acknowledge.bind(service),
  }
  await expect(new ListenerCloudAdapter(store, transport).replay(() => config.current, controller.signal))
    .rejects.toThrow('replay batch limit')
  expect(store.log(binding.projectId, binding.listenerId)).toEqual([])
  expect(service.receipts).toEqual([])
})

it('cancels an in-flight pull and refuses an envelope when the local listener is paused', async () => {
  using db = openDatabase(':memory:')
  const { binding, config, controller, store, service, event, replay } = setup(db)
  service.events = [event('pending')]
  store.setEnabled(binding.projectId, binding.listenerId, false)
  expect(await replay()).toEqual({ state: 'online', acknowledged: 0, refused: 1, deferred: 0 })
  store.setEnabled(binding.projectId, binding.listenerId, true)
  service.duringPull = () => controller.abort()
  expect(await new ListenerCloudAdapter(store, service).replay(() => config.current, controller.signal))
    .toEqual({ state: 'cancelled' })
  expect(service.receipts).toEqual([])
  expect(store.log(binding.projectId, binding.listenerId)).toEqual([])
})
