import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApi, NOT_FROM_A_DEVICE, type ApiHost } from '../src/main/api'
import { WorkFolder, WorkFolderUnavailable } from '../src/main/core/work-folder'

let root: string
let data: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-work-folder-')))
  data = join(root, 'data')
  mkdirSync(data)
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

it('lists mounted disks with their free space and persists the local choice', async () => {
  const storage = new WorkFolder(data)
  expect(storage.workFolder()).toBe(root)
  expect(storage.workTmp()).toBe(join(root, 'tmp'))
  expect(existsSync(join(root, 'tmp'))).toBe(true)

  const { disks } = await storage.status()
  const internal = disks.find(disk => disk.internal)
  expect(internal?.totalBytes).toBeGreaterThan(0)
  expect(internal?.freeBytes).toBeGreaterThanOrEqual(0)

  const chosen = join(root, 'other disk')
  mkdirSync(chosen)
  storage.select(chosen)
  const restarted = new WorkFolder(data)
  expect(restarted.workFolder()).toBe(chosen)
  expect(restarted.workTmp()).toBe(join(chosen, 'tmp'))
  restarted.select(null)
  expect(new WorkFolder(data).workFolder()).toBe(root)
})

it('creates temp folders only on the chosen disk and recognizes it when it returns', () => {
  const storage = new WorkFolder(data)
  const chosen = join(root, 'other disk')
  const disconnected = join(root, 'disconnected')
  mkdirSync(chosen)
  storage.select(chosen)
  renameSync(chosen, disconnected)
  mkdirSync(chosen)

  expect(() => storage.workTmp()).toThrow(WorkFolderUnavailable)
  expect(existsSync(join(chosen, 'tmp'))).toBe(false)
  expect(existsSync(join(root, 'tmp'))).toBe(false)

  rmSync(chosen, { recursive: true })
  renameSync(disconnected, chosen)
  rmSync(join(chosen, 'tmp'), { recursive: true })
  expect(storage.workTmp()).toBe(join(chosen, 'tmp'))
  expect(existsSync(join(chosen, 'tmp'))).toBe(true)
})

it('refuses work folder changes from a linked computer, phone, or coordinator', () => {
  const ctx = new Context()
  const pickFolder = vi.fn(async () => root)
  const host: ApiHost = { local: false, pickFolder, openExternal: async () => {} }
  for (const caller of [
    { ...host, peer: 'linked' },
    { ...host, scope: 'act', device: 'Phone' },
    { ...host, scope: 'coordinate', device: 'Coordinator' },
  ] satisfies ApiHost[]) {
    const { handlers } = createApi(ctx, caller)
    expect(() => handlers['nodes.chooseWorkFolder']!(root)).toThrow(NOT_FROM_A_DEVICE)
    expect(() => handlers['nodes.chooseWorkFolder']!(null)).toThrow(NOT_FROM_A_DEVICE)
  }
  expect(pickFolder).not.toHaveBeenCalled()
})
