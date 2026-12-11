import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { taskJournal } from '../src/main/core/attempt-journal'
import { Bots } from '../src/main/core/bots'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { checkJournal } from '../src/main/core/proof'
import { Projects } from '../src/main/core/projects'
import { RemoteAccess } from '../src/main/remote'
import type { Task, TaskProof } from '../src/shared/contract'
import { reviewDeliveryRevision } from '../src/shared/review'
import { LINK_REVIEW_CRITERION_EVIDENCE, REVIEW_CRITERION_CHECK } from '../src/shared/review-criterion-evidence'
import { freePort } from './free-port'
import { linkComputers } from './link-fixture'
import { sharedData } from './shared-data'

const folders: string[] = []
async function profile() {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-linked-review-check-'))
  folders.push(dataDir)
  const ctx = new Context()
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Log, { dataDir })
  return { ctx, dataDir }
}

afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('reads only the historical check linked to the selected delivery over TLS and enforces revocation', async () => {
  const owner = await profile()
  const reader = await profile()
  const remote = new RemoteAccess(owner.ctx, { dataDir: owner.dataDir, webRoot: owner.dataDir, port: await freePort() })
  const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
  const ownerWindow = createApi(owner.ctx, { ...host, local: true })
  const readerWindow = createApi(reader.ctx, { ...host, local: true })
  const paired = createApi(reader.ctx, { ...host, local: false, scope: 'view' })
  try {
    const project = owner.ctx.projects.create({ orgId: owner.ctx.orgs.active(), name: 'Synthetic review project' })
    const separate = owner.ctx.projects.create({ orgId: owner.ctx.orgs.active(), name: 'Separate review project' })
    const agentId = owner.ctx.bots.create({ name: 'Synthetic builder', role: 'builder', runtime: 'fake', model: '', instructions: '' }).id
    const task = owner.ctx.projects.createTask({
      projectId: project.id, name: 'Check the shape', acceptance: 'Board shows an example.', ownerNode: owner.ctx.nodes.self().id, agentId,
    })
    const check = (runNumber: number, proof: TaskProof, durationMs: number) => {
      const attempt = { attemptId: task.id + ':' + runNumber, runId: randomUUID(), runNumber, agentId }
      const current = owner.ctx.projects.recordBuild(task.id, { status: 'Review', attempt, proof: [proof] })
      checkJournal(owner.ctx.log, taskJournal(current))(proof, durationMs, 'FAIL private-suite.ts')
      return current
    }
    const original: TaskProof = {
      executionReceipt: randomUUID(), status: 'failed', label: 'Synthetic check', at: Date.now(), command: 'npm run fixture',
      note: 'Private fixture output',
    }
    const initial = check(1, original, 241)
    const criterion = { kind: 'criterion', line: 1, text: 'Board shows an example.' }
    const ref = {
      runId: initial.attempt!.runId, revision: reviewDeliveryRevision(initial),
      line: criterion.line, criterionHash: createHash('sha256').update(criterion.text).digest('hex'), receipt: original.executionReceipt!,
    }
    const saved = await ownerWindow.handlers[LINK_REVIEW_CRITERION_EVIDENCE]!(
      task.id, ref.revision, criterion, { kind: 'check', receipt: ref.receipt },
    ) as Task
    expect(saved.reviewCriterionEvidence?.[0]?.links[0]?.checkComputer).toBe(owner.ctx.nodes.self().id)
    const replacement = check(2, { ...original, executionReceipt: randomUUID(), status: 'passed' }, 991)
    expect(replacement.proof?.[0]?.executionReceipt).not.toBe(ref.receipt)

    await remote.setReach('local')
    await remote.enable()
    const peer = await linkComputers(reader.ctx.nodes, remote)
    await vi.waitFor(() => expect(reader.ctx.nodes.list().find(each => each.id === peer.id)?.state).toBe('online'))
    const device = remote.status().devices.find(item => item.computer)!
    await vi.waitFor(() => expect(remote.status().devices.find(item => item.id === device.id)?.encrypted).toBe(true))
    const limited = { agents: [agentId], projects: [project.id], may: ['see state'] }
    remote.setLinkPermission(device.id, limited)

    const remoteRead = (request = ref, projectId = project.id) =>
      readerWindow.handlers['nodes.call']!(peer.id, REVIEW_CRITERION_CHECK, [task.id, projectId, request])
    const expected = { status: 'failed', finishedAt: expect.any(Number), durationMs: 241 }
    expect(replacement.reviewCriterionEvidence).toEqual(saved.reviewCriterionEvidence)
    await expect(ownerWindow.handlers[REVIEW_CRITERION_CHECK]!(task.id, project.id, ref)).resolves.toEqual(expected)
    await vi.waitFor(async () => { await expect(remoteRead()).resolves.toEqual(expected) })
    await expect(remoteRead({ ...ref, runId: replacement.attempt!.runId })).rejects.toThrow('unavailable')
    await expect(remoteRead({ ...ref, revision: reviewDeliveryRevision(replacement) })).rejects.toThrow('unavailable')
    await expect(remoteRead({ ...ref, receipt: replacement.proof![0]!.executionReceipt! })).rejects.toThrow('unavailable')
    await expect(remoteRead({ ...ref, line: 2 })).rejects.toThrow('unavailable')
    await expect(remoteRead(ref, separate.id)).rejects.toThrow('unavailable')
    await expect(paired.handlers[REVIEW_CRITERION_CHECK]!(task.id, project.id, ref)).rejects.toThrow('unavailable')
    expect(() => paired.handlers['nodes.call']!(peer.id, REVIEW_CRITERION_CHECK, [task.id, project.id, ref])).toThrow()

    const history = saved.reviewCriterionEvidence!
    const legacy = history.map(entry => ({ ...entry, links: entry.links.map(({ checkComputer: _, ...link }) => link) }))
    owner.ctx.projects.record(task.id, { reviewCriterionEvidence: legacy })
    await expect(remoteRead()).resolves.toEqual(expected)
    owner.ctx.projects.record(task.id, { reviewCriterionEvidence: legacy.map(entry => ({ ...entry, attempt: 2 })) })
    await expect(remoteRead()).rejects.toThrow('unavailable')
    owner.ctx.projects.record(task.id, { reviewCriterionEvidence: history })

    const query = owner.ctx.log.query.bind(owner.ctx.log)
    const waiting = vi.fn()
    let finish: (() => void) | undefined
    const latch = new Promise<void>(resolve => { finish = resolve })
    vi.spyOn(owner.ctx.log, 'query').mockImplementationOnce(async filter => {
      const results = await query(filter)
      waiting()
      await latch
      return results
    })
    const denied = expect(remoteRead()).rejects.toThrow()
    try {
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce())
      remote.setLinkPermission(device.id, { ...limited, projects: [separate.id] })
    } finally { finish?.() }
    await denied
    await expect(remoteRead()).rejects.toThrow()
    await expect(ownerWindow.handlers[REVIEW_CRITERION_CHECK]!(task.id, project.id, ref)).resolves.toEqual(expected)
  } finally {
    paired.dispose()
    readerWindow.dispose()
    ownerWindow.dispose()
    await remote.dispose()
    await reader.ctx.fiber.dispose()
    await owner.ctx.fiber.dispose()
  }
})
