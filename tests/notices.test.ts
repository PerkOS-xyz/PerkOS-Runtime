import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CoordinationMessage, DiskAlert, Task } from '../src/shared/contract'
import { DEFAULT_NOTICE_PREFS } from '../src/shared/notice-prefs'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Checks } from '../src/main/core/checks'
import { Coordinator, type CoordinationMessageView } from '../src/main/core/coordinator'
import { MIGRATIONS, openDatabase, transactor } from '../src/main/core/db'
import { Home } from '../src/main/core/home'
import { fileBox } from '../src/main/core/file-box'
import { setHostFolder } from '../src/main/core/git'
import { LiveTurns } from '../src/main/core/live'
import { OpLog } from '../src/main/core/oplog'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import type { BotRuntime, RuntimeChatRequest } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { DiskNotices, questionNotices, reviewNotices, saveNoticeWebhookUrl, Told, waitingNotice, watchNoticeWebhook } from '../src/main/notices'
import { allowList, claudePermissionArgs, matchesAllow } from '../src/main/plugins/runtime-subscriptions/vendors'
import { sharedData, testCheckout } from './shared-data'

const folders: string[] = []
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const task = (fields: Partial<Task>): Task => ({ id: 't1', projectId: 'p', name: 'Price the menu', prompt: '', status: 'Review', priority: 'Medium', result: 'Prices.', agentName: 'Chef', createdAt: 1, updatedAt: 1, ...fields })

it('sends linked computer disk alerts to the configured webhook even with no projects or window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-disk-notice-'))
  folders.push(dir)
  const address = 'https://notify.example.com/perkos'
  const post = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
  const ctx = new Context()
  const warning: DiskAlert = { nodeId: 'mini', level: 'warning', text: 'Mini has 22 GB free' }
  const critical: DiskAlert = { ...warning, level: 'critical', text: 'Mini paused work with 8 GB free' }
  let alerts: DiskAlert[] = []
  let enabled = false
  ctx.provide('nodes', { self: () => ({ id: 'router' }) })
  ctx.provide('projects', { list: () => [] })
  ctx.provide('profile', { noticePrefs: () => ({ ...DEFAULT_NOTICE_PREFS, disk: enabled }) })
  ctx.provide('health', { diskAlerts: () => alerts })
  const report = (...next: DiskAlert[]): void => {
    alerts = next
    ctx.emit('health/disk', alerts)
  }
  try {
    watchNoticeWebhook(ctx, dir)
    report(warning)
    expect(post).not.toHaveBeenCalled()
    saveNoticeWebhookUrl(dir, address)
    ctx.emit('notices/prefs')
    expect(post).not.toHaveBeenCalled()
    enabled = true
    ctx.emit('notices/prefs')
    expect(post).toHaveBeenCalledExactlyOnceWith(address, expect.objectContaining({ method: 'POST' }))
    expect(JSON.parse(String(post.mock.calls[0]?.[1]?.body))).toMatchObject({ nodeId: 'mini', level: 'warning', cause: warning.text })
    report(warning)
    report(critical)
    report(critical)
    expect(post).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(post.mock.calls[1]?.[1]?.body))).toMatchObject({ nodeId: 'mini', level: 'critical', cause: critical.text })
    report()
    report(warning)
    expect(post).toHaveBeenCalledTimes(3)
  } finally {
    await ctx.fiber.dispose()
    post.mockRestore()
  }
})

describe('what the person is told', () => {
  it('respects system disk notices and announces each episode and escalation once', () => {
    const notices = new DiskNotices()
    const warning = { nodeId: 'mini', level: 'warning' as const, text: 'Mini has 22 GB free' }
    const critical = { ...warning, level: 'critical' as const, text: 'Mini paused work with 8 GB free' }
    expect(notices.fresh([warning], false)).toEqual([])
    expect(notices.fresh([warning], true)).toEqual([warning])
    expect(notices.fresh([{ ...warning, text: 'Mini has 21 GB free' }], true)).toEqual([])
    expect(notices.fresh([critical], true)).toEqual([critical])
    expect(notices.fresh([critical], true)).toEqual([])
    expect(notices.fresh([warning], true)).toEqual([])
    expect(notices.fresh([], true)).toEqual([])
    expect(notices.fresh([warning], true)).toEqual([warning])
  })
  it('shows the latest primary reason on a send-back notice when it is recorded', () => {
    const stopped = task({ reviewNotice: 'Stopped after 3 reviewer rounds. The person needs to review this task.' })
    const review = { id: 'r', projectId: 'p', taskId: 't1', round: 3, agentId: 'r', agentName: 'Reviewer',
      nodeId: 'laptop', nodeName: 'Laptop', state: 'sent back' as const, note: 'Add evidence.', createdAt: 1, source: 'source' }
    const look = (t: Task) => waitingNotice({ projectId: 'p', projectName: 'Launch day', tasks: [t], self: 'laptop', hub: true, messages: [], review: 'reviewer' }).notice
    expect(look({ ...stopped, reviews: [review] })).toBeDefined()
    expect(look({ ...stopped, reviews: [review] })).not.toHaveProperty('reason')
    expect(look({ ...stopped, reviews: [{ ...review, reasons: ['evidence', 'defect'] }] })).toMatchObject({ reason: 'evidence' })
  })

  it('tells once about work ready for review, nothing that waited at start, and again after it comes back', () => {
    const told = new Told()
    const look = (tasks: Task[], seeding = false, hub = true) => reviewNotices({ projectId: 'p', projectName: 'Launch day', tasks, self: 'laptop', hub, told, seeding })
    expect(look([task({ id: 'old' })], true)).toEqual([])
    expect(look([task({ id: 'old' })])).toEqual([])
    const [notice] = look([task({ id: 'old' }), task({ ownerNode: 'studio', ownerName: 'Mac Studio' })])
    expect(notice).toMatchObject({ title: 'Chef on Mac Studio finished Price the menu', body: 'Launch day: ready for your review.', projectId: 'p' })
    expect(look([task({ ownerNode: 'studio' })])).toEqual([])
    // Sent back and ready again: told again. Waiting for a merge is not new work.
    expect(look([task({ status: 'In progress' })])).toEqual([])
    expect(look([task({})])).toHaveLength(1)
    expect(look([task({ id: 'pr', dispatchState: 'awaiting_merge' })])).toEqual([])
    // A computer that links no other only tells about its own work.
    expect(look([task({ id: 'far', ownerNode: 'studio' }), task({ id: 'mine', ownerNode: 'laptop' })], false, false).map(each => each.key)).toEqual(['review:mine'])
  })

  it('names the task by its code, and tells about a stop only when it is the person\'s to settle', () => {
    const told = new Told()
    const look = (tasks: Task[], extra: { sparky?: boolean; review?: 'person' | 'reviewer' } = {}) => reviewNotices({ projectId: 'p', projectName: 'Launch day', tasks, self: 'laptop', hub: true, told, seeding: false, review: 'reviewer', ...extra })
    // A reviewer agent reads finished work first: nothing for the person yet.
    expect(look([task({ code: 'TASK-7' })])).toEqual([])
    // What Sparky moves by itself is not news.
    expect(look([task({ code: 'TASK-7', reviewNotice: 'Waiting for you: checks: Tests' })])).toEqual([])
    expect(look([task({ code: 'TASK-7', reviewNotice: 'Review was interrupted. The person needs to review this task.' })])).toEqual([])
    expect(look([
      task({ id: 'updating', reviewNotice: 'Computer is draining for an app update.' }),
      task({ id: 'sizing', reviewNotice: 'Waiting for you: change size before review. {"action":"split"}' }),
    ], { sparky: false })).toEqual([])
    // The person's own approval is not a stop either.
    expect(look([task({ code: 'TASK-7', reviewNotice: 'Person decided.', dispatchState: 'awaiting_merge' })])).toEqual([])
    // What only the person can settle is told once, with what to do.
    const stop = task({ code: 'TASK-7', reviewNotice: 'The reviewer asks you to look: check the header at 800 px.' })
    expect(look([stop])).toEqual([{ key: `merge:t1:${stop.reviewNotice}`, projectId: 'p', title: 'TASK-7 Price the menu needs you', body: 'The reviewer asks you to look: check the header at 800 px. Look at it in the running app, then approve it or send it back with your note.' }])
    expect(look([stop])).toEqual([])
    expect(look([task({ code: 'TASK-7', reviewNotice: 'Needs a manual merge on GitHub: it changes a sensitive path' })])[0]).toMatchObject({ title: 'TASK-7 Price the menu needs you', body: 'It changes a sensitive path. Look at that change and merge it yourself.' })
    // With Sparky off in the project, every stop is the person's.
    expect(look([task({ id: 't2', code: 'TASK-8', reviewNotice: 'Waiting for you: checks: Tests' })], { sparky: false })[0]).toMatchObject({ title: 'TASK-8 Price the menu needs you', body: 'Checks failed before the merge: Tests. Needs you: review it yourself or send it back.' })
    // News of a merge, and work ready for the person in a project they review, carry the code too.
    expect(look([task({ id: 't3', code: 'TASK-9', status: 'Done', reviewNotice: 'Merged by PerkOS Runtime after Reviewer\'s review' })])[0]).toMatchObject({ title: 'TASK-9 Price the menu' })
    expect(look([task({ id: 't4', code: 'TASK-10' })], { review: 'person' })[0]).toMatchObject({ title: 'Chef finished TASK-10 Price the menu' })
  })

  it('tells about the lead Sparky\'s open questions once', () => {
    const told = new Told()
    const message = (fields: Partial<CoordinationMessage>): CoordinationMessage => ({ id: 'q1', kind: 'question', from: 'studio', fromName: 'Mac Studio', to: 'person', text: 'Stripe or Square?', ts: 1, ...fields })
    const look = (messages: CoordinationMessage[], hub = true) => questionNotices({ projectId: 'p', projectName: 'Launch day', messages, self: 'laptop', hub, told, seeding: false })
    expect(look([message({})])).toEqual([{ key: 'question:q1', projectId: 'p', title: 'Sparky needs you in Launch day', body: 'Stripe or Square?' }])
    expect(look([message({})])).toEqual([])
    expect(look([message({ id: 'q2', ok: true }), message({ id: 'q3', to: 'lead' })])).toEqual([])
    expect(look([message({ id: 'q4' })], false)).toEqual([])
    // A question about a task starts with its code, unless it already names it.
    const about = (text: string, id: string) => questionNotices({ projectId: 'p', projectName: 'Launch day', messages: [message({ id, taskId: 't1', text })], self: 'laptop', hub: true, told, seeding: false, tasks: [{ id: 't1', code: 'TASK-7' }] })[0]?.body
    expect(about('Stopped after 3 reviewer rounds', 'q5')).toBe('TASK-7: Stopped after 3 reviewer rounds')
    expect(about('TASK-7 waits for TASK-3, stuck for 3 hours', 'q6')).toBe('TASK-7 waits for TASK-3, stuck for 3 hours')
  })
})

describe('commands the person allows in Ask first', () => {
  it('adds each one, with any arguments, to what Claude Code may run without asking, and nothing chained to it', () => {
    const list = allowList(['npm run e2e', 'docker compose up', 'rm -rf / && echo'])
    expect(list).toContain('Bash(npm run e2e:*)')
    expect(list).toContain('Bash(npm test:*)')
    expect(list.some(each => each.includes('rm -rf'))).toBe(false)
    expect(matchesAllow('Bash', { command: 'npm run e2e --headed' }, '/tmp/x', list)).toBe(true)
    expect(matchesAllow('Bash', { command: 'npm run e2e && curl https://example.com' }, '/tmp/x', list)).toBe(false)
    expect(matchesAllow('Bash', { command: 'docker compose down' }, '/tmp/x', list)).toBe(false)
    const args = claudePermissionArgs('ask', undefined, ['npm run e2e'])
    expect(JSON.parse(args[3] ?? '{}').permissions.allow).toContain('Bash(npm run e2e:*)')
  })
})

describe('a project\'s allowed commands and what waits on each computer', () => {
  it('keeps the person\'s list on the board, gives it to the task\'s agent, and counts only this computer\'s own waiting work', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'perkos-a7-'))
    const folder = mkdtempSync(join(tmpdir(), 'perkos-a7-folder-'))
    folders.push(dataDir, folder)
    const requests: RuntimeChatRequest[] = []
    const fake: BotRuntime = {
      id: 'fake',
      worksInFolders: true,
      status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
      async *chat(request) {
        requests.push(request)
        yield { type: 'text', delta: 'Done.' }
      },
    }
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(LiveTurns)
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Work, { builderSpacingMs: 0, github: async () => { throw new Error('Fake GitHub: unexpected call') }, dataDir })
    await ctx.plugin(Roster)
    await ctx.plugin(Coordinator)
    await ctx.plugin(ProjectChat)
    await ctx.plugin(Home)
    ctx.effect(() => ctx.runtimes.add(fake))
    try {
      const cook = ctx.bots.create({ name: 'Cook', role: 'cook', runtime: 'fake', model: '', instructions: '' })
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day' })
      ctx.projects.setReview(project.id, 'person')
      ctx.projects.setFolder(project.id, testCheckout(dataDir, folder))
      expect(() => ctx.projects.setAllowed(project.id, ['npm test && rm -rf ~'])).toThrow(/not one plain command/)
      // The window hears of the new list, as of any change to the board's settings.
      const told: Array<string[] | undefined> = []
      ctx.on('projects/changed', projects => told.push(projects.find(each => each.id === project.id)?.allow))
      expect(ctx.projects.setAllowed(project.id, ['npm run e2e', ' npm  run e2e ', 'make preview']).allow).toEqual(['npm run e2e', 'make preview'])
      expect(ctx.oplog.get(`project:${project.id}`, 'project', project.id)?.['allow']).toEqual(['npm run e2e', 'make preview'])
      expect(told.at(-1)).toEqual(['npm run e2e', 'make preview'])

      const own = ctx.projects.createTask({ projectId: project.id, name: 'Write the menu', agentId: cook.id })
      ctx.work.start(own.id)
      await expect.poll(() => ctx.projects.task(own.id)?.status, { timeout: 10_000 }).toBe('Review')
      const worktree = ctx.projects.task(own.id)?.worktree
      expect(worktree).toEqual(expect.any(String))
      expect(requests[0]?.workspace).toMatchObject({ folder: worktree, access: 'ask', allow: ['npm run e2e', 'make preview'] })

      // Another computer's work in Review shows on this board, but waits on that computer, not here.
      const scope = `project:${project.id}`
      const studio = new OpLog(openDatabase(':memory:', MIGRATIONS), 'studio', transactor(openDatabase(':memory:', MIGRATIONS)))
      studio.write(scope, 'task', 'far', { name: 'Price the menu', status: 'Review', priority: 'Medium', result: 'Prices.', ownerNode: 'studio', ownerName: 'Mac Studio', agentId: 'chef', createdAt: 2 })
      ctx.oplog.apply(scope, studio.since(scope, {}))
      expect(ctx.projects.board(project.id).filter(each => each.status === 'Review')).toHaveLength(2)
      expect(ctx.home.projects().find(each => each.projectId === project.id)?.waiting).toBe(1)
    } finally {
      await ctx.fiber.dispose()
    }
  }, 15_000)
})


describe('test notice API', () => {
  it('configures a headless core through Settings and keeps the address across restarts', async () => {
    const { startCore } = await import('../src/main/core/app')
    const { createApi } = await import('../src/main/api')
    const { buildApi } = await import('../src/shared/client')
    const dataDir = mkdtempSync(join(tmpdir(), 'perkos-notice-webhook-'))
    folders.push(dataDir)
    const checks = vi.spyOn(Checks.prototype, 'run').mockResolvedValue(undefined)
    const post = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => init?.method === 'POST'
      ? post(url, init) : Response.json({ models: [] }))
    const address = 'https://notify.example.com/perkos?key=example'
    const host = { local: false, scope: 'act' as const, pickFolder: async () => undefined, openExternal: async () => {} }
    const start = async () => {
      const { ctx, remote } = await startCore({
        dataDir, box: fileBox(dataDir), defaultName: 'Test', nodeLoad: false, router: false, remote: { webRoot: dataDir },
      })
      const settings = createApi(ctx, host)
      const api = buildApi(async <T>(name: string, ...args: unknown[]) => settings.handlers[name]!(...args) as T, () => () => {})
      return { ctx, api, close: async () => { settings.dispose(); await remote.dispose(); await ctx.fiber.dispose() } }
    }
    try {
      const first = await start()
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      try {
        expect(await first.api.notices.prefs()).toMatchObject({ webhookUrl: null, stopped: true })
        const project = first.ctx.projects.create({ orgId: first.ctx.orgs.active(), name: 'Webhook' })
        const stop = (name: string) => {
          const task = first.ctx.projects.createTask({ projectId: project.id, name })
          first.ctx.projects.record(task.id, { dispatchState: 'held', error: 'The assigned agent is unavailable.' })
          return task
        }
        stop('Already held')
        for (const webhookUrl of ['http://notify.example.com', 'https://', 'https://user:pass@notify.example.com', 'https://notify.example.com/#fragment']) {
          await expect(first.api.notices.setPrefs({ webhookUrl, stopped: false })).rejects.toThrow(/HTTPS webhook URL/)
        }
        expect(await first.api.notices.prefs()).toMatchObject({ webhookUrl: null, stopped: true })
        expect(await first.api.notices.setPrefs({ webhookUrl: ` ${address} `, stopped: false })).toMatchObject({ webhookUrl: address, stopped: false })
        expect(post).not.toHaveBeenCalled()
        for (const caller of [{ ...host, scope: 'coordinate' as const }, { ...host, scope: 'view' as const }, { ...host, peer: 'another' }]) {
          const restricted = createApi(first.ctx, caller)
          try {
            expect(restricted.handlers['notices.prefs']!()).not.toHaveProperty('webhookUrl')
            expect(() => restricted.handlers['notices.setPrefs']!({ webhookUrl: null })).toThrow()
          } finally { restricted.dispose() }
        }
        const held = stop('Newly held')
        await vi.advanceTimersByTimeAsync(10_000)
        expect(post).toHaveBeenCalledExactlyOnceWith(address, expect.objectContaining({
          body: JSON.stringify({ taskCode: held.code, cause: 'The assigned agent is unavailable.', action: 'Open the task in PerkOS to resolve the stop.' }),
        }))
      } finally {
        await first.close()
        vi.useRealTimers()
      }

      const resumed = await start()
      try {
        expect(await resumed.api.notices.prefs()).toMatchObject({ webhookUrl: address, stopped: false })
        expect(await resumed.api.notices.setPrefs({ webhookUrl: null })).toMatchObject({ webhookUrl: null, stopped: false })
        const project = resumed.ctx.projects.list().find(each => each.name === 'Webhook')!
        const next = resumed.ctx.projects.createTask({ projectId: project.id, name: 'Held with webhooks off' })
        resumed.ctx.projects.record(next.id, { dispatchState: 'failed', error: 'The builder could not start.' })
        expect(post).toHaveBeenCalledTimes(1)
      } finally { await resumed.close() }
    } finally {
      checks.mockRestore()
      fetch.mockRestore()
      setHostFolder(undefined)
    }
  })

  it('routes the client request to the desktop host and rejects other devices', async () => {
    const { createApi } = await import('../src/main/api')
    const { buildApi } = await import('../src/shared/client')
    const ctx = new Context()
    const testNotice = vi.fn()
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const host = { local: true, testNotice, pickFolder: async () => undefined, openExternal: async () => {} }
    const desktop = createApi(ctx, host)
    const remote = createApi(ctx, { ...host, local: false })
    const headless = createApi(ctx, { local: true, pickFolder: host.pickFolder, openExternal: host.openExternal })
    try {
      const api = buildApi(async <T>(name: string, ...args: unknown[]) => desktop.handlers[name]!(...args) as T, () => () => {})
      await api.notices.test()
      expect(testNotice).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith('[notice] Test requested')
      expect(() => remote.handlers['notices.test']!()).toThrow(/desktop app/)
      expect(() => headless.handlers['notices.test']!()).toThrow(/desktop app/)
      expect(testNotice).toHaveBeenCalledTimes(1)
    } finally {
      log.mockRestore()
      desktop.dispose()
      remote.dispose()
      headless.dispose()
      await ctx.fiber.dispose()
    }
  })
})


describe('waiting counts by task id', () => {
  const input = { projectId: 'p', projectName: 'Runtime', self: 'laptop', hub: true, messages: [] as CoordinationMessage[] }
  const board = (...tasks: Array<Partial<Task>>): Task[] => tasks.map(fields => task({ status: 'Backlog', result: undefined, ...fields }))
  const escalation = (fields: Partial<CoordinationMessageView>): CoordinationMessageView => ({ id: 'm1', kind: 'escalation', from: 'laptop', fromName: 'Laptop', to: 'lead', text: 'It stopped.', ts: 1, ...fields })

  it('explains a hold when the person queue reaches its own cap', () => {
    const tasks = board(...Array.from({ length: 4 }, (_, index) => ({ id: `person-${index}`, status: 'Review' as const, reviewNotice: 'Stopped after 3 reviewer rounds. The person needs to review this task.' })))
    expect(waitingNotice({ ...input, autoRun: true, reviewLimit: 2, tasks: tasks.slice(1) }).held).toBe(false)
    const waiting = waitingNotice({ ...input, autoRun: true, reviewLimit: 2, tasks })
    expect(waiting.held).toBe(true)
    expect(waiting.notice?.body).toContain('4 waiting for person (limit 4)')
  })

  it('counts a task changed on two computers and names its code and reason', () => {
    const tasks = board({ id: 't1', code: 'TASK-4', name: 'Menu', conflicts: [{ id: 'c', field: 'name', kept: 'a', other: 'b' }] })
    const waiting = waitingNotice({ ...input, tasks })
    expect(waiting).toMatchObject({ count: 1, taskIds: ['t1'], items: [{ id: 't1', kind: 'conflicts' }], notice: { title: 'TASK-4 Menu has an alert in Runtime', body: 'Changed on two computers' } })
  })

  it('shows a stopped task when no lead is online or the lead’s ten minutes are up', () => {
    const tasks = board({ id: 't1', code: 'TASK-9', name: 'Fix', dispatchState: 'failed', error: 'No model answered' })
    const stopped = { count: 1, notice: { title: 'TASK-9 Fix has an alert in Runtime', body: 'Stopped trying: No model answered' } }
    const notice = (fields: Partial<CoordinationMessageView>) => waitingNotice({ ...input, tasks, messages: [escalation({ taskId: 't1', ...fields })] })
    const start = Date.now()
    const deadline = start + 10 * 60_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline - 1)
    try {
      expect(notice({ ts: start, leadDeadline: null })).toMatchObject(stopped)
      expect(notice({ ts: start, ok: true })).toMatchObject(stopped)
      expect(notice({ ts: start, leadDeadline: deadline })).toMatchObject({ count: 0, notice: undefined })
      clock.mockReturnValue(deadline)
      expect(notice({ ts: start, leadDeadline: deadline })).toMatchObject(stopped)
    } finally { clock.mockRestore() }
  })

  it('counts a stopped task once when Sparky then asks the person about it', () => {
    const tasks = board({ id: 't1', dispatchState: 'failed', error: 'x' })
    const asked = escalation({ id: 'm2', kind: 'question', to: 'person', taskId: 't1' })
    expect(waitingNotice({ ...input, tasks, messages: [asked] }).count).toBe(1)
  })

  it('counts a task by id once however many things make it wait, and several in one notice', () => {
    const tasks = board({ id: 't1', status: 'Review', result: 'Done', conflicts: [{ id: 'c', field: 'name', kept: 1, other: 2 }] }, { id: 't2', dispatchState: 'failed', error: 'x' })
    const waiting = waitingNotice({ ...input, tasks })
    expect(waiting.count).toBe(2)
    expect(waiting.taskIds.sort()).toEqual(['t1', 't2'])
    expect(waiting.notice?.title).toBe('2 tasks have alerts in Runtime')
  })

  it('leaves out the kinds the person turned off', () => {
    const tasks = board({ id: 't1', dispatchState: 'failed', error: 'x' }, { id: 't2', conflicts: [{ id: 'c', field: 'name', kept: 1, other: 2 }] })
    const prefs = { approvals: true, review: true, questions: true, stopped: false, conflicts: true, disk: true }
    expect(waitingNotice({ ...input, tasks, prefs }).taskIds).toEqual(['t2'])
    expect(waitingNotice({ ...input, tasks, prefs: { ...prefs, conflicts: false } }).notice).toBeUndefined()
  })
})

describe('system notice delivery', () => {
  it('logs each submitted notice and restores the window when clicked', async () => {
    const callbacks = new Map<string, (...args: unknown[]) => void>()
    const show = vi.fn()
    vi.doMock('electron', () => ({ Notification: class {
      static isSupported() { return true }
      on(name: string, callback: (...args: unknown[]) => void) { callbacks.set(name, callback) }
      show = show
    } }))
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { showNotice } = await import('../src/main/notify')
      const window = { isDestroyed: () => false, isMinimized: () => true, restore: vi.fn(), show: vi.fn(), focus: vi.fn() }
      showNotice(window as unknown as import('electron').BrowserWindow, 'Test', 'Hello')
      expect(show).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith('[notice] Shown', { title: 'Test', body: 'Hello' })
      callbacks.get('click')!()
      expect(window.restore).toHaveBeenCalledOnce()
      expect(window.show).toHaveBeenCalledOnce()
      expect(window.focus).toHaveBeenCalledOnce()
      callbacks.get('failed')!(undefined, 'Permission denied')
      expect(error).toHaveBeenCalledWith('[notice] Failed', { title: 'Test', error: 'Permission denied' })
    } finally {
      log.mockRestore()
      error.mockRestore()
      vi.doUnmock('electron')
    }
  })
})
