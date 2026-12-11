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
import type { LinkedInferenceGrant } from '../src/shared/linked-inference'
import support from '../docs/desks/support-triage.json'
import { sharedData } from './shared-data'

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
  const grant = { id: 'reservation-id', model: 'provider-model', expiresAt: Date.now() + 60_000, requestsLeft: 8 }
  const open = vi.spyOn(ctx.nodes, 'requestLinkedInference').mockResolvedValue(grant)
  const models = vi.spyOn(ctx.nodes, 'linkedInferenceModels').mockResolvedValue({
    model: grant.model, contextWindow: 32_768, requestsLeft: 8,
    maxBodyBytes: LOCAL_INFERENCE_RESERVATION.maxBodyBytes, maxOutputTokens: LOCAL_INFERENCE_RESERVATION.maxOutputTokens,
  })
  const release = vi.spyOn(ctx.nodes, 'releaseLinkedInference').mockResolvedValue(true)
  const client = new LinkedInferenceClient(ctx)
  return { ctx, project, bot, provider, grant, open, models, release, client, dispose: async () => {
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
    expect(open).toHaveBeenCalledExactlyOnceWith(provider.id, binding)
    expect(models).toHaveBeenCalledExactlyOnceWith(provider.id, grant.id, binding)
    expect(view.reservation).toEqual({ seatId: 'triage', nodeId: provider.id, model: grant.model,
      expiresAt: grant.expiresAt, requestsLeft: 8, contextWindow: 32_768 })
    expect(JSON.stringify(view)).not.toContain(grant.id)
    await expect(client.check(project.id)).resolves.toEqual(view)
    await expect(client.release(project.id)).resolves.not.toHaveProperty('reservation')
    expect(release).toHaveBeenCalledExactlyOnceWith(provider.id, grant.id, binding)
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
    expect(release).toHaveBeenCalledExactlyOnceWith(provider.id, grant.id, open.mock.calls[0]![1])
    expect(models).not.toHaveBeenCalled()
    expect(client.view(project.id).enabled).toBe(false)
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
