import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { reviewPrompt } from '../src/main/core/work'
import { AT_THE_WINDOW } from '../src/shared/initiator'
import { REVIEW_CRITERION_CAPTURE } from '../src/shared/review-criterion-evidence'
import { threeShotTask } from './fixtures/three-shot-task'

it('validates ids and task membership, fetches from the owner, verifies and caches bytes', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'proof-api-'))
  const png = Buffer.from('89504e470d0a1a0a0000000049484452', 'hex')
  const id = createHash('sha256').update(png).digest('hex')
  const task = { id: 'task', ownerNode: 'owner', proof: [{ image: { id, name: 'shot.png', width: 1280, height: 800 } }] }
  const call = vi.fn(async () => png.toString('base64'))
  const ctx = { db: { dataDir }, projects: { task: () => task, owns: () => false }, nodes: { call } } as unknown as Context
  const host = { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }
  const image = createApi(ctx, host).handlers['proof.image']!
  try {
    for (const bad of ['../secret', 'a'.repeat(63), 'g'.repeat(64)]) await expect(image('task', bad)).rejects.toThrow('64 hex')
    await expect(image('task', 'b'.repeat(64))).rejects.toThrow('not proof')
    call.mockResolvedValueOnce(Buffer.from('wrong bytes').toString('base64'))
    await expect(image('task', id)).rejects.toThrow('Invalid proof image')
    expect(await image('task', id)).toBe(png.toString('base64'))
    // The owner is told the person at this computer's window asks.
    expect(call).toHaveBeenLastCalledWith('owner', 'proof.image', ['task', id], AT_THE_WINDOW)
    expect(await readFile(join(dataDir, 'proof-images', `${id}.png`))).toEqual(png)
    call.mockClear()
    expect(await image('task', id)).toBe(png.toString('base64'))
    expect(call).not.toHaveBeenCalled()
    await rm(join(dataDir, 'proof-images'), { recursive: true })
    const peer = createApi(ctx, { ...host, peer: 'linked' }).handlers['proof.image']!
    await expect(peer('task', id)).rejects.toThrow('unavailable')
    expect(call).not.toHaveBeenCalled()
  } finally { await rm(dataDir, { recursive: true, force: true }) }
})

it('carries a project-scoped coordinator read to the capture computer after reassignment', async () => {
  const root = await mkdtemp(join(tmpdir(), 'proof-remote-'))
  try {
    const png = Buffer.from('89504e470d0a1a0a0000000049484452', 'hex')
    const id = createHash('sha256').update(png).digest('hex')
    const task = {
      id: 'task', projectId: 'project', ownerNode: 'laptop',
      proof: [{
        image: { id, name: `${id}.png`, width: 1280, height: 800 },
        capture: { computer: 'studio' },
      }],
    }
    const host = { local: false, pickFolder: async () => undefined, openExternal: async () => undefined }
    const projects = { task: () => task }
    const studioDir = join(root, 'studio')
    await mkdir(join(studioDir, 'proof-images'), { recursive: true })
    await writeFile(join(studioDir, 'proof-images', `${id}.png`), png)
    const studio = { db: { dataDir: studioDir }, projects } as unknown as Context
    const asking = { for: { kind: 'coordinator', name: 'agent' }, scope: 'coordinate' } as const
    const remote = createApi(studio, { ...host, peer: 'laptop', asking }).handlers['proof.image']!
    const call = vi.fn(async (_node, _method, args: unknown[]) => remote(...args))
    const laptop = { db: { dataDir: join(root, 'laptop') }, projects, nodes: { self: () => ({ id: 'laptop' }), call } } as unknown as Context
    const image = createApi(laptop, { ...host, scope: 'coordinate', device: 'agent' }).handlers['proof.image']!
    await expect(image(task.id, id, 'other')).rejects.toThrow('not found in this project')
    expect(call).not.toHaveBeenCalled()
    await expect(image(task.id, id, task.projectId)).resolves.toBe(png.toString('base64'))
    expect(call).toHaveBeenCalledExactlyOnceWith('studio', 'proof.image', [task.id, id, task.projectId], asking)
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('lists all three dialog shots with pixel dimensions and no image payloads in review evidence', () => {
  const prompt = reviewPrompt(threeShotTask, 'diff')
  for (const { image } of threeShotTask.proof!) {
    expect(prompt).toContain(JSON.stringify({ name: image!.name, width: image!.width, height: image!.height }))
    expect(prompt).not.toContain(image!.id)
  }
  expect(prompt).not.toContain('SECRET_IMAGE_DATA')
  expect(prompt).not.toContain('data:image')
})

it('opens old origin-less criterion links only from a desktop with retained, valid bytes', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'criterion-capture-'))
  try {
    const folder = join(dataDir, 'proof-images')
    await mkdir(folder)
    const png = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex')
    const invalid = Buffer.alloc(png.length)
    const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
    const ref = { runId: 'old-run', revision: 'old-review', line: 1, criterionHash: 'a'.repeat(64), sha256: sha(png) }
    const task = {
      id: 'task', projectId: 'project', ownerNode: 'new-owner', proof: [],
      reviewCriterionEvidence: [{ runId: ref.runId, revision: ref.revision, links: [png, invalid].map(data =>
        ({ line: ref.line, criterionHash: ref.criterionHash, artifact: { kind: 'capture', sha256: sha(data) } })) }],
    }
    await writeFile(join(folder, ref.sha256 + '.png'), png)
    await writeFile(join(folder, sha(invalid) + '.png'), invalid)
    const call = vi.fn(async () => png.toString('base64'))
    const ctx = { db: { dataDir }, projects: { task: () => task }, nodes: { call } } as unknown as Context
    const host = { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }
    const handlers = createApi(ctx, host).handlers
    expect(await handlers[REVIEW_CRITERION_CAPTURE]!(task.id, task.projectId, ref)).toBe(png.toString('base64'))
    await expect(handlers[REVIEW_CRITERION_CAPTURE]!(task.id, task.projectId, { ...ref, sha256: sha(invalid) })).rejects.toThrow('unavailable')
    await expect(handlers['proof.image']!(task.id, ref.sha256, task.projectId)).rejects.toThrow('not proof')
    for (const device of [{ scope: 'act', device: 'phone' }, { scope: 'coordinate', mcp: true, device: 'agent' }] as const) {
      const deviceApi = createApi(ctx, { ...host, ...device, local: false }).handlers
      await expect(deviceApi[REVIEW_CRITERION_CAPTURE]!(task.id, task.projectId, ref)).rejects.toThrow('unavailable')
      expect(() => deviceApi['nodes.call']!('new-owner', REVIEW_CRITERION_CAPTURE, [task.id, task.projectId, ref])).toThrow()
    }
    expect(call).not.toHaveBeenCalled()
  } finally { await rm(dataDir, { recursive: true, force: true }) }
})
