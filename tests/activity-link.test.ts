import { linkComputers } from './link-fixture'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { RemoteAccess } from '../src/main/remote'
import { projectWithCheckout, sharedData } from './shared-data'
import { ActivityStore } from '../src/renderer/src/work/activity-store'
import { ActivityThrottle, cardActivity } from '../src/shared/activity'
import type { CoreEvent } from '../src/shared/contract'
import { freePort } from './free-port'

const machines: Array<{ ctx: Context; dir: string; remote?: RemoteAccess }> = []
afterEach(async () => {
  for (const m of machines.splice(0)) { await m.remote?.dispose(); await m.ctx.fiber.dispose(); rmSync(m.dir, { recursive: true, force: true }) }
})
async function machine() {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-activity-'))
  const ctx = new Context()
  const m: (typeof machines)[number] = { ctx, dir }; machines.push(m)
  await ctx.plugin(Runtimes); await ctx.plugin(Orgs, { dataDir: dir }); await ctx.plugin(Bots, { dataDir: dir }); await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir); await ctx.plugin(Projects, { dataDir: dir }); await ctx.plugin(Work, { github: async () => { throw new Error('Fake GitHub: unexpected call') }, dataDir: dir })
  return m
}
const until = async (check: () => boolean) => expect.poll(check, { timeout: 8000, interval: 20 }).toBe(true)
for (const reverse of [false, true]) it(`runs a real task across the real link ${reverse ? 'linking → serving' : 'serving → linking'}`, async () => {
  const home = await machine(); const laptop = await machine()
  home.remote = new RemoteAccess(home.ctx, { dataDir: home.dir, webRoot: join(home.dir, 'web'), port: await freePort() })
  await home.remote.enable()
  const source = reverse ? laptop : home; const target = reverse ? home : laptop
  let resume!: () => void; let prose!: () => void; let finish!: () => void
  let startTool!: () => void
  const toolGate = new Promise<void>(resolve => { startTool = resolve })
  const proseGate = new Promise<void>(resolve => { prose = resolve })
  const gate = new Promise<void>(resolve => { resume = resolve })
  const end = new Promise<void>(resolve => { finish = resolve })
  source.ctx.effect(() => source.ctx.runtimes.add({
    id: 'activity-test', worksInFolders: true,
    status: async () => ({ id: 'activity-test', label: 'Test', where: 'Test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
    async *chat() {
      await toolGate
      yield { type: 'tool', tool: { id: '1', name: 'bash', title: 'npm test', state: 'running' } }
      await proseGate
      yield { type: 'text', delta: 'Private prose that must never appear on the card.' }
      await gate
      yield { type: 'tool', tool: { id: '1', name: 'bash', title: 'npm test', state: 'done' } }
      await end
      yield { type: 'text', delta: 'Finished.' }
    },
  }))
  const ages: number[] = []
  source.ctx.on('work/activity', (_id, text, age) => { if (text !== undefined) { ages.push(age) } })
  const store = new ActivityStore(); const events: CoreEvent[] = []; const arrivals: number[] = []
  target.ctx.on('nodes/event', (nodeId, event) => { events.push(event); if (event.type === 'activity' && event.text !== undefined) arrivals.push(Date.now()); store.handle({ type: 'node/event', nodeId, event }) })
  await linkComputers(laptop.ctx.nodes, home.remote!)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  const skewedNow = Date.now() - 5 * 60_000
  source.ctx.emit('work/activity', 'clock-skew', 'Reading clock.ts', skewedNow - (skewedNow - 1000))
  await until(() => store.get('clock-skew') !== undefined)
  expect(Math.abs(store.get('clock-skew')!.at - (Date.now() - 1000))).toBeLessThan(250)
  ages.length = 0; arrivals.length = 0
  const agent = source.ctx.bots.create({ name: 'Builder', role: '', runtime: 'activity-test', model: '', instructions: '' })
  const project = projectWithCheckout(source.ctx, source.dir, { orgId: source.ctx.orgs.active(), name: 'Activity' })
  const task = source.ctx.projects.createTask({ projectId: project.id, name: 'Run', agentId: agent.id })
  source.ctx.work.start(task.id)
  try {
    await until(() => store.get(task.id)?.text === 'Thinking...')
    await new Promise(resolve => setTimeout(resolve, 30))
    startTool()
    await until(() => store.get(task.id)?.text === 'Running npm test')
    const first = source.ctx.work.states()[0]!.activityAt!
    expect(first).toBeGreaterThan(0)
    await new Promise(resolve => setTimeout(resolve, 30)); prose()
    await until(() => source.ctx.work.states()[0]!.activityAt! > first)
    expect(source.ctx.work.states()[0]!.activity).toBe('Running npm test')
    const view = () => cardActivity({ away: 'working', remote: store.get(task.id), online: store.online(source.ctx.nodes.self().id, false), now: Date.now(), agent: 'Builder', computer: 'Studio' })
    expect(view().text).toBe('Running npm test')
    resume(); await until(() => store.get(task.id)?.text === 'Thinking...')
    expect(arrivals.length).toBeGreaterThanOrEqual(3)
    // Exact sender timing is checked with fake timers below; network arrivals include scheduling jitter.
    expect(ages.some(age => age > 100 && age < 5000)).toBe(true)
    expect(arrivals.at(-1)! - arrivals[0]!).toBeGreaterThan(500)
    await new Promise(resolve => setTimeout(resolve, 250))
    const beforeReconnect = store.get(task.id)!.at
    const count = events.filter(e => e.type === 'activity').length
    await home.remote.stop()
    await until(() => !store.online(source.ctx.nodes.self().id, true))
    source.ctx.emit('work/activity', task.id, 'Thinking...', Date.now() - beforeReconnect)
    await new Promise(resolve => setTimeout(resolve, 250))
    await home.remote.enable()
    await until(() => store.online(source.ctx.nodes.self().id, false))
    await until(() => events.filter(e => e.type === 'activity').length > count)
    expect(Math.abs(store.get(task.id)!.at - beforeReconnect)).toBeLessThan(100)
    finish(); await until(() => source.ctx.work.states().length === 0)
    await until(() => store.get(task.id) === undefined)
    expect(events.filter(e => e.type === 'activity' && e.text === undefined)).toHaveLength(1)
    expect(JSON.stringify(source.ctx.projects.board(project.id))).not.toContain('Thinking...')
    await home.remote.stop()
    await until(() => !store.online(source.ctx.nodes.self().id, true))
    expect(view().text).toBe('Builder is working on Studio…')
  } finally { startTool(); prose(); resume(); finish() }
}, 15_000)

it('receives age from a sender five minutes behind and bounds untrusted packets', async () => {
  const receiver = await machine()
  const store = new ActivityStore()
  const received: CoreEvent[] = []
  receiver.ctx.on('nodes/event', (nodeId, event) => { received.push(event); store.handle({ type: 'node/event', nodeId, event }) })
  const senderNow = Date.now() - 300_000
  const movement = senderNow - 1000
  receiver.ctx.nodes.receiveActivity('sender', { type: 'activity', taskId: 't', text: 'x'.repeat(200), ageMs: senderNow - movement })
  expect(Math.abs(store.get('t')!.at - (Date.now() - 1000))).toBeLessThan(100)
  expect(store.get('t')!.text).toHaveLength(120)
  expect(received[0]).toMatchObject({ text: 'x'.repeat(120) })
  const previous = store.get('t')
  receiver.ctx.nodes.receiveActivity('sender', { type: 'activity', taskId: 't', text: 'old', ageMs: 10_000 })
  expect(store.get('t')).toEqual(previous)
  receiver.ctx.nodes.receiveActivity('sender', { type: 'activity', taskId: 't', text: 'invalid', ageMs: NaN })
  expect(store.get('t')).toEqual(previous)
})

it.each([
  'Waits for a free slot on this computer (2 of 2 slots in use) · Verify the runtime on a linked computer, Capture the full board and status layout',
  'This computer is at its builder limit (2 of 2 slots in use) · Verify the runtime on a linked computer, Capture the full board and status layout',
  'Starts in about 30 seconds: builders start one at a time',
])('keeps the linked queue line until it is cleared: %s', async text => {
  const { ctx } = await machine()
  const store = new ActivityStore()
  ctx.on('nodes/event', (nodeId, event) => store.handle({ type: 'node/event', nodeId, event }))
  const send = (line?: string) => ctx.nodes.receiveActivity('studio', { type: 'activity', taskId: 'queued', ageMs: 0, text: line })
  send(text)
  store.handle({ type: 'tasks/delta', projectId: 'project', version: 1, revision: 1, added: [], removed: [], changed: [{ id: 'queued', fields: { dispatchState: 'queued' }, unset: [] }] })
  expect(cardActivity({ away: 'queued', remote: store.get('queued'), online: true, now: Date.now(), agent: 'Builder', computer: 'Studio' }).text).toBe(text)
  expect(ctx.nodes.builderWait('studio', 'queued')).toBe(text)
  send()
  expect(ctx.nodes.builderWait('studio', 'queued')).toBeUndefined()
})

it('regression negative age is clamped to zero', async () => {
  const receiver = await machine()
  const events: CoreEvent[] = []
  receiver.ctx.on('nodes/event', (_node, event) => events.push(event))
  const before = Date.now()
  receiver.ctx.nodes.receiveActivity('sender', { type: 'activity', taskId: 't', text: 'Reading file', ageMs: -60_000 })
  expect(events[0]).toMatchObject({ type: 'activity', taskId: 't' })
  const at = (events[0] as { at: number }).at
  expect(at).toBeGreaterThanOrEqual(before)
  expect(at).toBeLessThanOrEqual(Date.now())
})

it('sender emits at most once per second per task and delivers the newest pending activity', () => {
  vi.useFakeTimers()
  vi.setSystemTime(10_000)
  const send = vi.fn()
  const throttle = new ActivityThrottle(send)
  const update = (id: string, text: string) => throttle.update(id, { text, at: Date.now() })
  try {
    update('a', 'first')
    vi.advanceTimersByTime(100)
    update('a', 'superseded')
    update('b', 'independent')
    vi.advanceTimersByTime(400)
    update('a', 'newest')
    update('b', 'pending')
    vi.advanceTimersByTime(499)
    expect(send.mock.calls).toEqual([
      ['a', { text: 'first', at: 10_000 }],
      ['b', { text: 'independent', at: 10_100 }],
    ])
    vi.advanceTimersByTime(1)
    expect(send.mock.calls).toEqual([
      ['a', { text: 'first', at: 10_000 }],
      ['b', { text: 'independent', at: 10_100 }],
      ['a', { text: 'newest', at: 10_500 }],
    ])
    update('a', 'next second')
    vi.advanceTimersByTime(99)
    expect(send).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(1)
    expect(send).toHaveBeenLastCalledWith('b', { text: 'pending', at: 10_500 })
    vi.advanceTimersByTime(899)
    expect(send).toHaveBeenCalledTimes(4)
    vi.advanceTimersByTime(1)
    expect(send).toHaveBeenCalledTimes(5)
    expect(send).toHaveBeenLastCalledWith('a', { text: 'next second', at: 11_000 })
    vi.advanceTimersByTime(2000)
    expect(send).toHaveBeenCalledTimes(5)
  } finally {
    throttle.dispose()
    vi.useRealTimers()
  }
})
