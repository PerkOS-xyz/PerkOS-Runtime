import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { LinkedInferenceClient } from '../src/main/core/linked-inference-client'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { LOCAL_INFERENCE_RESERVATION, type NodeView } from '../src/shared/contract'
import { readDesk } from '../src/shared/desks'
import { canMoveBeforeBuild, readyToRoute } from '../src/shared/routing'
import type { LinkedInferenceGrant } from '../src/shared/linked-inference'
import support from '../docs/desks/support-triage.json'
import { sharedData } from './shared-data'

const approvedIdentity = 'fixture-approved-thumbprint'

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-linked-inference-client-'))
  const ctx = new Context()
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  const orgId = ctx.orgs.active()
  const project = ctx.projects.create({ orgId, name: 'Linked Desk' })
  const bot = ctx.bots.create({ orgId, name: 'Local builder', model: '', runtime: 'builtin', role: 'builder', instructions: '' })
  const desk = readDesk(support)
  ctx.projects.setDesk(project.id, { id: desk.id, version: desk.version, name: desk.name, descriptor: desk },
    [{ seat: 'triage', agentId: bot.id, agentName: bot.name, nodeId: ctx.nodes.self().id, role: 'builder' }])
  const provider: NodeView = {
    id: 'inference-computer', name: 'Provider', url: 'https://127.0.0.1:1', state: 'online', encrypted: true,
    linkedAt: 1, fingerprint: 'test-fingerprint', queued: [],
  }
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([provider, { ...provider, id: 'plain', encrypted: false }])
  const identity = vi.spyOn(ctx.nodes, 'linkedInferenceIdentity').mockImplementation(id => id === provider.id ? approvedIdentity : undefined)
  const grant = { id: 'reservation-id', model: 'provider-model', expiresAt: Date.now() + 60_000, requestsLeft: 8 }
  const open = vi.spyOn(ctx.nodes, 'requestLinkedInference').mockResolvedValue(grant)
  const models = vi.spyOn(ctx.nodes, 'linkedInferenceModels').mockResolvedValue({
    model: grant.model, contextWindow: 32_768, requestsLeft: 8,
    maxBodyBytes: LOCAL_INFERENCE_RESERVATION.maxBodyBytes, maxOutputTokens: LOCAL_INFERENCE_RESERVATION.maxOutputTokens,
  })
  const active = vi.spyOn(ctx.nodes, 'linkedInferenceActive').mockResolvedValue(true)
  const release = vi.spyOn(ctx.nodes, 'releaseLinkedInference').mockResolvedValue(true)
  const client = new LinkedInferenceClient(ctx)
  return { ctx, project, bot, provider, identity, grant, open, models, active, release, client, dispose: async () => {
    client.dispose()
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  } }
}

it('requests the exact local Desk builder seat and exposes only the confirmed model metadata', async () => {
  const { client, project, bot, provider, grant, open, models, release, dispose } = await fixture()
  try {
    expect(client.view(project.id)).toEqual({
      enabled: true, seats: [{ id: 'triage', name: 'Support triage agent', agentName: bot.name }],
      providers: [{ id: provider.id, name: provider.name }],
    })
    await expect(client.request(project.id, 'triage', 'plain')).rejects.toThrow('connected encrypted computer')
    await expect(client.request(project.id, 'foreign-seat', provider.id)).rejects.toThrow('builder seat')
    expect(open).not.toHaveBeenCalled()
    const view = await client.request(project.id, 'triage', provider.id)
    const binding = { projectId: project.id, seatId: 'triage', agentId: bot.id, revision: expect.stringMatching(/^[a-f0-9]{64}$/) }
    expect(open).toHaveBeenCalledExactlyOnceWith(provider.id, binding, approvedIdentity)
    expect(models).toHaveBeenCalledExactlyOnceWith(provider.id, grant.id, binding, approvedIdentity)
    expect(view.reservation).toEqual({ seatId: 'triage', nodeId: provider.id, model: grant.model,
      expiresAt: grant.expiresAt, requestsLeft: 8, contextWindow: 32_768 })
    expect(JSON.stringify(view)).not.toContain(grant.id)
    await expect(client.check(project.id)).resolves.toEqual(view)
    await expect(client.release(project.id)).resolves.not.toHaveProperty('reservation')
    expect(release).toHaveBeenCalledExactlyOnceWith(provider.id, grant.id, binding, approvedIdentity)
  } finally { await dispose() }
})

it('keeps exhausted capacity visible and allows the client to release it explicitly', async () => {
  const { ctx, bot, client, project, provider, models, release, dispose } = await fixture()
  try {
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Waiting work', agentId: bot.id })
    const view = await client.request(project.id, 'triage', provider.id)
    expect(view.tasks).toMatchObject([{ id: task.id }])
    models.mockResolvedValueOnce({ model: 'provider-model', contextWindow: 32_768,
      requestsLeft: 0, maxBodyBytes: LOCAL_INFERENCE_RESERVATION.maxBodyBytes, maxOutputTokens: LOCAL_INFERENCE_RESERVATION.maxOutputTokens })
    expect(await client.check(project.id)).toMatchObject({ reservation: { requestsLeft: 0 }, tasks: [] })
    expect(() => client.selectTask(task, view.tasks![0]!.selection)).toThrow('approving a linked inference reservation')
    expect(release).not.toHaveBeenCalled()
    expect((await client.release(project.id)).reservation).toBeUndefined()
    expect(release).toHaveBeenCalledOnce()
  } finally { await dispose() }
})

it('returns the approved capacity when the project changes before consent finishes', async () => {
  const { ctx, client, project, provider, open, grant, models, release, dispose } = await fixture()
  let approve!: (grant: LinkedInferenceGrant) => void
  const approval = new Promise<LinkedInferenceGrant>(resolve => { approve = resolve })
  try {
    open.mockReturnValueOnce(approval)
    const request = client.request(project.id, 'triage', provider.id)
    await expect(client.request(project.id, 'triage', provider.id)).rejects.toThrow('already has')
    ctx.projects.setAccess(project.id, 'full')
    approve(grant)
    await expect(request).rejects.toThrow('seat changed')
    expect(release).toHaveBeenCalledExactlyOnceWith(provider.id, grant.id, open.mock.calls[0]![1], approvedIdentity)
    expect(models).not.toHaveBeenCalled()
    expect(client.view(project.id).enabled).toBe(false)
  } finally { await dispose() }
})

it('returns capacity when the provider cannot confirm an active reservation', async () => {
  const { ctx, client, project, bot, provider, grant, active, release, dispose } = await fixture()
  try {
    ctx.projects.createTask({ projectId: project.id, name: 'Available work', agentId: bot.id })
    const generate = vi.spyOn(ctx.nodes, 'linkedInferenceChat')
    active.mockRejectedValueOnce(new Error('Unknown linked inference call'))
    await expect(client.request(project.id, 'triage', provider.id)).rejects.toThrow('confirm that this reservation is active')
    expect(active).toHaveBeenCalledExactlyOnceWith(provider.id, grant.id, expect.anything(), approvedIdentity)
    expect(release).toHaveBeenCalledExactlyOnceWith(provider.id, grant.id, expect.anything(), approvedIdentity)
    expect(client.view(project.id)).not.toHaveProperty('reservation')
    expect(client.view(project.id)).not.toHaveProperty('tasks')
    expect(generate).not.toHaveBeenCalled()
  } finally { await dispose() }
})

it('keeps an unconfirmed release visible and blocks another request until retry succeeds', async () => {
  const { client, project, provider, models, release, dispose } = await fixture()
  try {
    await client.request(project.id, 'triage', provider.id)
    release.mockRejectedValueOnce(new Error('No reply')).mockResolvedValueOnce(false)
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(client.release(project.id)).resolves.toMatchObject({ reservation: { releasePending: true } })
      await expect(client.request(project.id, 'triage', provider.id)).rejects.toThrow('already has')
    }
    await expect(client.check(project.id)).resolves.toMatchObject({ reservation: { releasePending: true } })
    expect(models).toHaveBeenCalledTimes(1)
    await expect(client.release(project.id)).resolves.not.toHaveProperty('reservation')
    expect(release).toHaveBeenCalledTimes(3)
  } finally { await dispose() }
})

it('binds the reservation to one selected task and keeps Workspace checks from interrupting its build', async () => {
  const { ctx, client, project, bot, provider, models, release, dispose } = await fixture()
  try {
    const first = ctx.projects.createTask({ projectId: project.id, name: 'Chosen work', prompt: 'Review the first draft.', agentId: bot.id })
    const second = ctx.projects.createTask({ projectId: project.id, name: 'Different work', agentId: bot.id })
    const unassigned = ctx.projects.createTask({ projectId: project.id, name: 'Needs a builder' })
    const offered = await client.request(project.id, 'triage', provider.id)
    expect(offered.tasks?.map(task => task.id).sort()).toEqual([first.id, second.id].sort())
    const firstSelection = offered.tasks!.find(task => task.id === first.id)!.selection
    const secondSelection = offered.tasks!.find(task => task.id === second.id)!.selection
    expect(() => client.selectTask(unassigned, firstSelection)).toThrow('approving a linked inference reservation')
    client.selectTask(first, firstSelection)
    expect(() => client.selectTask(second, secondSelection)).toThrow('approving a linked inference reservation')
    expect(client.canRun(first)).toBe(true)
    expect(client.canRun(second)).toBe(false)
    const armed = ctx.projects.record(first.id, { linkedInference: true })
    expect(canMoveBeforeBuild(armed)).toBe(false)
    expect(readyToRoute([armed, second]).map(task => task.id)).toEqual([second.id])
    ctx.projects.recordBuild(first.id, { status: 'In progress', dispatchState: 'working' })
    expect((await client.check(project.id)).reservation?.inUse).toBe(true)
    expect(models).toHaveBeenCalledOnce()
    expect(release).not.toHaveBeenCalled()
    const revised = ctx.projects.updateTask(first.id, { prompt: 'A different request.' })
    expect(client.canRun(revised)).toBe(false)
    client.revalidate()
    await expect.poll(() => client.view(project.id).reservation).toBeUndefined()
    expect(release).toHaveBeenCalledOnce()
  } finally { await dispose() }
})

it.each(['files', 'feedback'] as const)('revokes the reservation if the selected task changes its %s in progress', async field => {
  const { ctx, client, project, bot, provider, release, dispose } = await fixture()
  try {
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Selected work', agentId: bot.id, files: ['draft.md'] })
    const selection = (await client.request(project.id, 'triage', provider.id)).tasks![0]!.selection
    client.selectTask(task, selection)
    ctx.projects.recordBuild(task.id, { status: 'In progress', dispatchState: 'working' })
    expect(client.canRun(ctx.projects.task(task.id)!)).toBe(true)
    const changed = field === 'files' ? ctx.projects.updateTask(task.id, { files: ['another-draft.md'] })
      : ctx.projects.record(task.id, { feedback: 'Use the revised instructions.' })
    expect(client.canRun(changed)).toBe(false)
    await expect(client.openForTask(changed, bot.id, new AbortController().signal)).rejects.toThrow('approving a linked inference reservation')
    await expect.poll(() => client.view(project.id).reservation).toBeUndefined()
    expect(release).toHaveBeenCalledOnce()
  } finally { await dispose() }
})

it('refuses a preview of a replaced reservation or an earlier brief before the task is selected', async () => {
  const { ctx, client, project, bot, provider, dispose } = await fixture()
  try {
    const task = ctx.projects.createTask({ projectId: project.id, name: 'A task', prompt: 'Initial brief', agentId: bot.id })
    const prior = (await client.request(project.id, 'triage', provider.id)).tasks![0]!.selection
    await client.release(project.id)
    const current = (await client.request(project.id, 'triage', provider.id)).tasks![0]!.selection
    expect(() => client.selectTask(task, prior)).toThrow('approving a linked inference reservation')
    const revised = ctx.projects.updateTask(task.id, { prompt: 'Revised brief' })
    expect(() => client.selectTask(revised, current)).toThrow('approving a linked inference reservation')
    expect(client.canRun(revised)).toBe(false)
    client.selectTask(revised, client.view(project.id).tasks![0]!.selection)
    expect(client.canRun(revised)).toBe(true)
  } finally { await dispose() }
})

it('does not use the replacement key for a previously approved node id', async () => {
  const { ctx, client, project, bot, provider, identity, grant, models, release, dispose } = await fixture()
  try {
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Protected task', agentId: bot.id })
    const selection = (await client.request(project.id, 'triage', provider.id)).tasks![0]!.selection
    client.selectTask(task, selection)
    identity.mockReturnValue('different-key')
    const send = vi.spyOn(ctx.nodes, 'linkedInferenceChat')
    await expect(client.openForTask(task, bot.id, new AbortController().signal)).rejects.toThrow('approving a linked inference reservation')
    expect(send).not.toHaveBeenCalled()
    expect(models).toHaveBeenCalledOnce()
    client.revalidate()
    await expect.poll(() => client.view(project.id).reservation).toBeUndefined()
    expect(release).toHaveBeenCalledExactlyOnceWith(provider.id, grant.id, expect.anything(), approvedIdentity)
  } finally { await dispose() }
})

it('finishes an in-flight release after the desktop disposes its services', async () => {
  const { client, project, provider, release, dispose } = await fixture()
  await client.request(project.id, 'triage', provider.id)
  let finish!: (released: boolean) => void
  release.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve }))
  const pending = client.release(project.id)
  await dispose()
  finish(true)
  await expect(pending).resolves.toEqual({ enabled: false, seats: [], providers: [] })
})
