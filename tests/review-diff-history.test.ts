import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { gitReviewPatch } from '../src/main/core/git-review-feedback'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { reviewedTree } from '../src/main/core/reviewer-merge'
import { RemoteAccess } from '../src/main/remote'
import type { Task } from '../src/shared/contract'
import { reviewDeliveryRevision } from '../src/shared/review'
import { LINK_REVIEW_CRITERION_EVIDENCE, REVIEW_CRITERION_DIFF } from '../src/shared/review-criterion-evidence'
import { freePort } from './free-port'
import { linkComputers } from './link-fixture'
import { sharedData, testCheckout } from './shared-data'

const folders: string[] = []

async function profile() {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-review-diff-history-'))
  folders.push(dataDir)
  const ctx = new Context()
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  return { ctx, dataDir }
}

afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('opens only the exact retained criterion diff over TLS after the checkout is replaced', async () => {
  const owner = await profile()
  const reader = await profile()
  const remote = new RemoteAccess(owner.ctx, { dataDir: owner.dataDir, webRoot: owner.dataDir, port: await freePort() })
  const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
  const ownerWindow = createApi(owner.ctx, { ...host, local: true })
  const readerWindow = createApi(reader.ctx, { ...host, local: true })
  const paired = createApi(reader.ctx, { ...host, local: false, scope: 'view' })
  try {
    const project = owner.ctx.projects.create({ orgId: owner.ctx.orgs.active(), name: 'Synthetic review project' })
    const elsewhere = owner.ctx.projects.create({ orgId: owner.ctx.orgs.active(), name: 'Separate review project' })
    const agentId = owner.ctx.bots.create({ name: 'Synthetic builder', role: 'builder', runtime: 'fake', model: '', instructions: '' }).id
    const criterion = { kind: 'criterion', line: 1, text: 'Board shows an example.' }
    const criterionHash = createHash('sha256').update(criterion.text).digest('hex')
    const task = owner.ctx.projects.createTask({
      projectId: project.id, name: 'Check the shape', acceptance: criterion.text, ownerNode: owner.ctx.nodes.self().id, agentId,
    })
    const worktree = testCheckout(owner.dataDir)
    execFileSync('git', ['config', 'diff.noprefix', 'true'], { cwd: worktree })
    execFileSync('git', ['config', 'color.diff', 'always'], { cwd: worktree })
    writeFileSync(join(worktree, '.env'), 'SYNTHETIC_PRIVATE=redacted\n')

    const linkDelivery = async (runNumber: number, content: string) => {
      const path = 'example.md'
      writeFileSync(join(worktree, path), content + '\n')
      const attempt = { attemptId: task.id + ':' + runNumber, runId: randomUUID(), runNumber, agentId }
      const current = owner.ctx.projects.recordBuild(task.id, {
        status: 'Review', attempt, worktree, reviewTree: await reviewedTree(worktree),
      })
      const patch = await gitReviewPatch(current)
      const aggregate = patch!.reviewPatch!.id
      const expected = patch!.files.find(file => file.path === path)!.diff
      expect(expected).toContain('diff --git a/example.md b/example.md')
      expect(expected).toContain('+' + content)
      expect(patch!.files.map(file => file.path)).not.toContain('.env')
      const revision = reviewDeliveryRevision(current)
      const artifact = { kind: 'diff', path, sha256: aggregate }
      const link = () => ownerWindow.handlers[LINK_REVIEW_CRITERION_EVIDENCE]!(task.id, revision, criterion, artifact) as Promise<Task>
      const linked = await link()
      const evidence = linked.reviewCriterionEvidence!.find(group => group.runId === attempt.runId)!.links[0]!
      const saved = evidence.savedDiff!
      expect(saved.computer).toBe(owner.ctx.nodes.self().id)
      expect(saved.sha256).toBe(createHash('sha256').update(expected).digest('hex'))
      expect(saved.sha256).not.toBe(aggregate)
      expect(JSON.stringify(linked.reviewCriterionEvidence)).not.toContain(content)
      expect((await link()).reviewCriterionEvidence).toEqual(linked.reviewCriterionEvidence)
      return {
        expected, link,
        ref: { runId: attempt.runId, revision, line: criterion.line, criterionHash, path, sha256: aggregate,
          contentSha256: saved.sha256, size: saved.size },
      }
    }

    const original = await linkDelivery(1, 'The first delivery')
    const fullHistory = owner.ctx.projects.task(task.id)!.reviewCriterionEvidence!
    const legacy = fullHistory.map(entry => ({ ...entry, links: entry.links.map(({ savedDiff: _, ...link }) => link) }))
    owner.ctx.projects.record(task.id, { reviewCriterionEvidence: legacy })
    const localRead = (ref = original.ref) => ownerWindow.handlers[REVIEW_CRITERION_DIFF]!(task.id, project.id, ref)
    await expect(localRead()).rejects.toThrow('unavailable')
    const relinked = await original.link()
    expect(relinked.reviewCriterionEvidence).toEqual(fullHistory)

    const replacement = await linkDelivery(2, 'The replacement delivery')
    expect(replacement.ref.contentSha256).not.toBe(original.ref.contentSha256)
    rmSync(worktree, { recursive: true, force: true })

    await remote.setReach('local')
    await remote.enable()
    const peer = await linkComputers(reader.ctx.nodes, remote)
    await vi.waitFor(() => expect(reader.ctx.nodes.list().find(each => each.id === peer.id)?.state).toBe('online'))
    const device = remote.status().devices.find(item => item.computer)!
    await vi.waitFor(() => expect(remote.status().devices.find(item => item.id === device.id)?.encrypted).toBe(true))
    const limited = { agents: [agentId], projects: [project.id], may: ['see state'] }
    remote.setLinkPermission(device.id, limited)
    const read = (ref = original.ref, projectId = project.id) =>
      readerWindow.handlers['nodes.call']!(peer.id, REVIEW_CRITERION_DIFF, [task.id, projectId, ref])

    await expect(localRead()).resolves.toBe(original.expected)
    await vi.waitFor(async () => { await expect(read()).resolves.toBe(original.expected) })
    await expect(read(replacement.ref)).resolves.toBe(replacement.expected)
    await expect(read({ ...original.ref, runId: replacement.ref.runId })).rejects.toThrow('unavailable')
    await expect(read({ ...original.ref, revision: replacement.ref.revision })).rejects.toThrow('unavailable')
    await expect(read({ ...original.ref, criterionHash: '0'.repeat(64) })).rejects.toThrow('unavailable')
    await expect(read({ ...original.ref, contentSha256: replacement.ref.contentSha256 })).rejects.toThrow('unavailable')
    expect(() => read({ ...original.ref, path: '.env' })).toThrow('unavailable')
    await expect(read(original.ref, elsewhere.id)).rejects.toThrow('unavailable')
    await expect(paired.handlers[REVIEW_CRITERION_DIFF]!(task.id, project.id, original.ref)).rejects.toThrow('unavailable')
    expect(() => paired.handlers['nodes.call']!(peer.id, REVIEW_CRITERION_DIFF, [task.id, project.id, original.ref])).toThrow()

    remote.setLinkPermission(device.id, { ...limited, projects: [elsewhere.id] })
    await expect(read()).rejects.toThrow()
    await expect(localRead()).resolves.toBe(original.expected)
  } finally {
    paired.dispose()
    readerWindow.dispose()
    ownerWindow.dispose()
    await remote.dispose()
    await reader.ctx.fiber.dispose()
    await owner.ctx.fiber.dispose()
  }
})
