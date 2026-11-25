import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ProjectFolderPreview, ProjectFolderProposal } from '../src/shared/contract'
import { cloneProjectFolder, FolderCloneError } from '../src/main/core/project-folder-clone'
import { ProjectFolderJobs } from '../src/main/core/project-folder-jobs'
import { writeJson } from '../src/main/core/store'

const spawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), spawn }))

let root: string
let destination: string
let proposal: ProjectFolderProposal
const confirm = (): Extract<ProjectFolderPreview, { status: 'confirm' }> => ({ status: 'confirm', proposal })
const populate = (staging: string) => {
  const checkout = join(staging, 'checkout')
  mkdirSync(checkout)
  writeFileSync(join(checkout, 'README.md'), 'checkout')
}
const verified = (folder: string) => existsSync(join(folder, 'README.md'))

function fixture() {
  const clone = vi.fn(async (_proposal: ProjectFolderProposal, path: string, _signal: AbortSignal, _progress: (phase: string, percent?: number) => void) => {
    populate(path)
  })
  const save = vi.fn()
  const current = vi.fn(() => true)
  const preview = vi.fn(async (): Promise<ProjectFolderPreview> => confirm())
  const host = { current, preview, save, verify: async (path: string) => verified(path), computer: () => 'Studio' }
  const jobs = new ProjectFolderJobs(root, host, clone)
  const start = (id = proposal.projectId) => jobs.start(id, jobs.offer(confirm(), 'window', undefined).consent!, 'window')
  return { clone, current, jobs, host, preview, save, start }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-folder-job-')))
  vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', root)
  destination = join(root, 'Projects', 'owner', 'repo')
  proposal = { version: 1, projectId: 'project', nodeId: 'target', repository: { owner: 'owner', name: 'repo', revision: 1 }, destination, action: 'clone' }
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

it('binds consent to the desktop caller and current repository and rejects duplicate project and destination jobs', async () => {
  const { clone, current, jobs, save, start } = fixture()
  const token = jobs.offer(confirm(), 'window', '/previous').consent!
  expect(() => jobs.start('project', token, 'peer:other')).toThrow('Preview')
  current.mockReturnValueOnce(false)
  expect(() => jobs.start('project', token, 'window')).toThrow('changed')
  const first = jobs.start('project', token, 'window')
  expect(() => jobs.start('project', token, 'window')).toThrow('Preview')
  expect(() => start()).toThrow('already running')
  const other = { ...proposal, projectId: 'second' }
  const otherToken = jobs.offer({ status: 'confirm', proposal: other }, 'window', undefined).consent!
  expect(() => jobs.start(other.projectId, otherToken, 'window')).toThrow('already running')
  await vi.waitFor(() => expect(jobs.status('project')).toMatchObject({ id: first.id, state: 'ready' }))
  expect(clone).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledExactlyOnceWith('project', destination)
  expect(readFileSync(join(destination, 'README.md'), 'utf8')).toBe('checkout')
})

it('reports failed sign-in as a target action, removes staging and lets fresh consent retry', async () => {
  const { clone, jobs, save, start } = fixture()
  spawn.mockClear().mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() })
    queueMicrotask(() => {
      child.stderr.write('fatal: Authentication failed (credential-fixture-secret)\n')
      child.emit('close', 128)
    })
    return child
  })
  clone.mockImplementationOnce(cloneProjectFolder)
  const { id } = start()
  await vi.waitFor(() => expect(jobs.status('project')).toMatchObject({ state: 'failed', error: expect.stringContaining('Sign in to GitHub on Studio') }))
  expect(jobs.status('project')?.error).not.toContain('credential-fixture-secret')
  expect(spawn).toHaveBeenCalledTimes(2)
  expect(spawn.mock.calls.map(([, args]) => args.slice(-2))).toEqual([
    ['https://github.com/owner/repo.git', 'checkout'], ['git@github.com:owner/repo.git', 'checkout'],
  ])
  expect(spawn.mock.calls[0]?.[2].env).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' })
  expect(existsSync(join(dirname(destination), '.perkos-clone-' + id))).toBe(false)
  expect(existsSync(destination)).toBe(false)
  expect(save).not.toHaveBeenCalled()
  start()
  await vi.waitFor(() => expect(jobs.status('project')?.state).toBe('ready'))
})

it('reports low space during the preflight and during a clone without replacing the prior folder', async () => {
  const { clone, jobs, preview, save, start } = fixture()
  preview.mockResolvedValueOnce({ status: 'blocked', reason: 'space', destination,
    volumes: [{ kind: 'worktrees', path: root, availableBytes: 0, requiredBytes: 1024 ** 3 }] })
  start()
  await vi.waitFor(() => expect(jobs.status('project')).toMatchObject({ state: 'failed', error: expect.stringContaining('0.0 GiB available') }))
  expect(clone).not.toHaveBeenCalled()
  clone.mockRejectedValueOnce(new FolderCloneError('space'))
  start()
  await vi.waitFor(() => expect(jobs.status('project')).toMatchObject({ state: 'failed', error: expect.stringContaining(dirname(destination)) }))
  expect(save).not.toHaveBeenCalled()
  expect(existsSync(destination)).toBe(false)
})

it('reports clone progress and cancels only the matching job', async () => {
  const { clone, jobs, save, start } = fixture()
  clone.mockImplementationOnce(async (_proposal, staging, signal, progress) => {
    populate(staging)
    progress('Receiving objects', 42)
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
  })
  const { id } = start()
  await vi.waitFor(() => expect(jobs.status('project')).toMatchObject({ state: 'cloning', phase: 'Receiving objects', percent: 42 }))
  jobs.cancel('project', 'another-job')
  expect(jobs.status('project')?.state).toBe('cloning')
  jobs.cancel('project', id)
  await vi.waitFor(() => expect(jobs.status('project')?.state).toBe('canceled'))
  expect(save).not.toHaveBeenCalled()
  expect(existsSync(destination)).toBe(false)
  expect(existsSync(join(dirname(destination), '.perkos-clone-' + id))).toBe(false)
})

it.each(['file', 'empty directory', 'populated directory'])('preserves a racing %s even after the last preview', async kind => {
  const { jobs, preview, save, start } = fixture()
  preview.mockResolvedValueOnce(confirm()).mockImplementationOnce(async () => {
    if (kind === 'file') writeFileSync(destination, 'existing')
    else {
      mkdirSync(destination)
      if (kind === 'populated directory') writeFileSync(join(destination, 'own.txt'), 'existing')
    }
    return confirm()
  })
  start()
  await vi.waitFor(() => expect(jobs.status('project')).toMatchObject({ state: 'failed', error: expect.stringContaining('occupied') }))
  expect(save).not.toHaveBeenCalled()
  if (kind === 'file') expect(readFileSync(destination, 'utf8')).toBe('existing')
  else {
    expect(lstatSync(destination).isDirectory()).toBe(true)
    expect(verified(destination)).toBe(false)
    if (kind === 'populated directory') expect(readFileSync(join(destination, 'own.txt'), 'utf8')).toBe('existing')
  }
})

it('marks a restarted job interrupted, cleans its staging and reattaches a published checkout with fresh consent', async () => {
  const { clone, jobs, save } = fixture()
  const staging = join(dirname(destination), '.perkos-clone-interrupted')
  mkdirSync(staging, { recursive: true })
  mkdirSync(destination)
  writeFileSync(join(destination, 'README.md'), 'already published')
  const { dev, ino } = lstatSync(staging, { bigint: true })
  const oldConsent = jobs.offer(confirm(), 'window', undefined).consent!
  writeJson(join(root, 'project-folder-jobs', 'project.json'), {
    job: { id: 'interrupted', destination, state: 'checking' }, staging: { path: staging, identity: { dev: String(dev), ino: String(ino) } },
  })
  const fixtureHost = fixture().host
  const restarted = new ProjectFolderJobs(root, { ...fixtureHost, save }, clone)
  expect(restarted.status('project')).toMatchObject({ state: 'interrupted' })
  expect(existsSync(staging)).toBe(false)
  expect(() => restarted.start('project', oldConsent, 'window')).toThrow('Preview')
  proposal = { ...proposal, action: 'reuse' }
  restarted.start('project', restarted.offer(confirm(), 'window', undefined).consent!, 'window')
  await vi.waitFor(() => expect(restarted.status('project')?.state).toBe('ready'))
  expect(clone).not.toHaveBeenCalled()
  expect(readFileSync(join(destination, 'README.md'), 'utf8')).toBe('already published')
  expect(save).toHaveBeenCalledExactlyOnceWith('project', destination)
})
