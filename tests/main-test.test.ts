import type { Context } from '@deepseek-ai/cordis'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { checkTestOnMain } from '../src/main/core/main-test'

const repo = 'https://github.com/PerkOS-xyz/PerkOS-Runtime.git'
const file = 'tests/example.test.js'

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  loadavg: () => [0, 0, 0],
}))

vi.mock('../src/main/core/git', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/main/core/git')>()
  return {
    ...actual,
    git: async (...args: Parameters<typeof actual.git>) => args[1][0] === 'remote'
      ? { code: 0, stdout: repo } : actual.git(...args),
  }
})

vi.mock('../src/main/core/worktree-setup', async importOriginal => ({
  ...await importOriginal<typeof import('../src/main/core/worktree-setup')>(),
  runWorktreeSetup: async ({ worktreePath }: { worktreePath: string }) => {
    symlinkSync(resolve('node_modules'), join(worktreePath, 'node_modules'), 'junction')
    return 'done'
  },
}))

it.each(['busy', 'updating'])('declines the check when this computer is %s', async state => {
  const computerBusy = vi.fn(() => state === 'busy')
  const ctx = {
    projects: { project: () => ({ folder: process.cwd() }) },
    nodes: { updateOrigin: repo, updater: { updating: state === 'updating' } },
    get: (service: string) => service === 'work' ? { computerBusy } : undefined,
  } as unknown as Context
  await expect(checkTestOnMain(ctx, 'project', file)).resolves.toBeUndefined()
  expect(computerBusy).toHaveBeenCalledTimes(state === 'busy' ? 1 : 0)
})

it.each(['passed', 'failed', 'skipped'] as const)('reads a %s test from a fresh main checkout', async status => {
  const folder = mkdtempSync(join(tmpdir(), 'perkos-main-test-repo-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  try {
    git('init', '-b', 'main')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    mkdirSync(join(folder, 'tests'))
    writeFileSync(join(folder, 'vitest.config.mjs'), 'export default {}\n')
    const method = status === 'skipped' ? 'it.skip' : 'it'
    writeFileSync(join(folder, file), `import { it, expect } from 'vitest'\n${method}('runs on main', () => expect(${status !== 'failed'}).toBe(true))\n`)
    writeFileSync(join(folder, 'tests', 'unrelated.test.js'), "throw new Error('Only run the requested file')\n")
    git('add', '.')
    git('commit', '-m', 'Main')
    const commit = git('rev-parse', 'HEAD')
    git('remote', 'add', 'origin', folder)
    git('checkout', '-b', 'task')
    writeFileSync(join(folder, file), "throw new Error('Do not run the task checkout')\n")
    const ctx = {
      projects: { project: () => ({ folder }) },
      nodes: { updateOrigin: repo },
      get: () => undefined,
    } as unknown as Context

    const result = await checkTestOnMain(ctx, 'project', file)
    if (status === 'skipped') expect(result).toBeUndefined()
    else {
      expect(result).toMatchObject({ status, commit, load: [0, 0, 0] })
      expect(result?.output).toContain(status === 'failed' ? 'runs on main' : '1 passed')
    }
    expect(git('branch', '--show-current')).toBe('task')
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}, 20_000)
