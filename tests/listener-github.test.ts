import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { ListenerCloudAdapter, type ListenerCloudTransport } from '../src/main/core/listener-cloud'
import { Listeners } from '../src/main/core/listeners'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { buildApi } from '../src/shared/client'
import type { ListenerCloudEnvelope, ListenerDraft } from '../src/shared/contract'
import { sharedData, testCheckout } from './shared-data'

// Relevant fields from octokit/webhooks payload-examples/api.github.com/{issues,pull_request}/opened.payload.json.
const repository = { id: 186853002, full_name: 'Codertocat/Hello-World', fork: false }
const fork = { id: 186853003, full_name: 'contributor/Hello-World', fork: true }
const issue = { action: 'opened', issue: { id: 444500041, number: 1 }, repository }
const pull = {
  action: 'opened', number: 2, repository,
  pull_request: { id: 279147437, number: 2, head: { repo: repository }, base: { repo: repository } },
}
const secret = 'fixture-secret'
const at = 10_000
const bind = vi.fn<NonNullable<ListenerCloudTransport['github']>['bind']>(async () => ({
  accountId: 'account', ingressId: 'github-hook', repositoryId: repository.id,
}))
let inbox: (Pick<ListenerCloudEnvelope, 'eventId' | 'github'>)[]
const acknowledge = vi.fn<ListenerCloudTransport['acknowledge']>(async () => {})
const transport: ListenerCloudTransport = {
  version: 1,
  github: { bind, signingSecret: async () => secret },
  async pull({ binding }) {
    return { state: 'online', events: inbox.map(delivery => ({
      ...delivery, version: 1, binding, receivedAt: at - 1, expiresAt: at + 60_000, fields: { number: '999' },
    })) }
  },
  acknowledge,
}

function signed(event: string, payload: unknown, deliveryId = event, eventId = deliveryId) {
  const body = Buffer.from(JSON.stringify(payload, null, 2) + '\n')
  return { eventId, github: {
    event, deliveryId, body: body.toString('base64'),
    signature: 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
  } }
}

let dir: string
let ctx: Context
let projectId: string
let folder: string
let draft: ListenerDraft

function api() {
  const { handlers } = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
  return buildApi(async <T>(name: string, ...args: unknown[]) => await handlers[name]!(...args) as T, () => () => {}).listeners
}

async function start() {
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  await ctx.plugin(Listeners, { now: () => at, cloudTransport: transport })
}

beforeEach(async () => {
  bind.mockClear()
  acknowledge.mockClear()
  inbox = []
  dir = mkdtempSync(join(tmpdir(), 'perkos-listener-github-'))
  await start()
  projectId = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Hello World' }).id
  folder = testCheckout(dir, undefined, 'git@github.com:Codertocat/Hello-World.git')
  ctx.projects.setFolder(projectId, folder)
  const agent = ctx.bots.create({ name: 'Builder', role: 'developer', runtime: 'free', model: '', instructions: '' })
  draft = { name: 'New GitHub activity', source: { kind: 'github' }, rule: 'action is "opened"',
    action: { kind: 'board-task', agentId: agent.id, prompt: 'Review activity.' } }
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(dir, { recursive: true, force: true })
})

it('binds through the desktop API and dispatches signed issue and pull request fixtures once', async () => {
  const client = api()
  const { id, source } = await client.save(projectId, draft)
  expect(source).toMatchObject({ repository: 'codertocat/hello-world', repositoryId: repository.id })
  expect(await client.list(projectId)).toMatchObject([{ id, source, enabled: false }])
  expect(bind).toHaveBeenCalledWith(expect.objectContaining({ repository: 'codertocat/hello-world', listenerId: id }), expect.any(AbortSignal))
  await client.pause(projectId, id, false)
  inbox = [signed('issues', issue), signed('pull_request', pull)]
  await ctx.listeners.replayGitHub()
  expect(await client.log(projectId, id)).toMatchObject([{ outcome: { status: 'queued' } }, { outcome: { status: 'queued' } }])
  ctx.listeners.dispatch()
  expect(ctx.projects.board(projectId)).toHaveLength(2)
  await ctx.fiber.dispose()
  await start()
  expect(await api().list(projectId)).toMatchObject([{ id, source: { repositoryId: repository.id }, enabled: true }])
  inbox = [signed('issues', issue, 'issues', 'cloud-replay')]
  await ctx.listeners.replayGitHub()
  ctx.listeners.dispatch()
  expect(acknowledge.mock.calls.map(([receipt]) => receipt.disposition)).toEqual(['accepted', 'accepted', 'duplicate'])
  expect(ctx.projects.board(projectId)).toHaveLength(2)
  await api().save(projectId, { ...draft, id, rule: 'event is "pull_request" and number is "2"' })
  expect((await api().test(projectId, id, { event: 'pull_request', payload: pull })).run.outcome.status).toBe('test-match')
  expect((await api().test(projectId, id, { event: 'issues', payload: issue })).run.outcome.status).toBe('test-no-match')
})

it('refuses unsupported actions, tampered signatures, and deliveries for another repository', async () => {
  const { id } = await api().save(projectId, draft)
  await api().pause(projectId, id, false)
  const tampered = signed('issues', issue, 'tampered')
  tampered.github.body = Buffer.from(JSON.stringify(issue)).toString('base64')
  inbox = [
    tampered,
    signed('issues', { ...issue, action: 'unsupported' }, 'unsupported'),
    signed('pull_request', { ...pull, repository: fork }, 'fork'),
    signed('issues', { ...issue, repository: { ...repository, id: 42 } }, 'wrong-id'),
  ]
  await ctx.listeners.replayGitHub()
  expect(acknowledge).not.toHaveBeenCalled()
  expect(await api().log(projectId, id)).toEqual([])
})

it('refuses queued work and further receipts after the checkout origin changes', async () => {
  const { id } = await api().save(projectId, draft)
  await api().pause(projectId, id, false)
  inbox = [signed('issues', issue)]
  await ctx.listeners.replayGitHub()
  testCheckout(dir, folder, 'https://github.com/contributor/Hello-World.git')
  inbox = [signed('pull_request', pull)]
  await ctx.listeners.replayGitHub()
  ctx.listeners.dispatch()
  expect(acknowledge).toHaveBeenCalledTimes(1)
  expect(ctx.projects.board(projectId)).toEqual([])
  expect(await api().log(projectId, id)).toMatchObject([{ outcome: { status: 'dispatch-failed' } }])
  await expect(api().pause(projectId, id, false)).rejects.toThrow('repository changed')
})

it('reports GitHub unavailable with a version-compatible generic Cloud transport', async () => {
  const { github: _github, ...genericTransport } = transport
  const adapter = new ListenerCloudAdapter({ acceptCloud: vi.fn() }, genericTransport)
  expect(adapter.availability().state).toBe('available')
  expect(adapter.githubAvailability()).toMatchObject({ state: 'unavailable' })
  await expect(adapter.bindGitHub('codertocat/hello-world', {
    projectId, listenerId: 'listener', nodeId: 'node', revision: 'revision',
  }, new AbortController().signal)).rejects.toThrow('compatible PerkOS Cloud')
  expect(bind).not.toHaveBeenCalled()
})
