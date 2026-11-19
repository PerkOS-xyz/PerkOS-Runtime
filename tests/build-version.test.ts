import { expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { version as packageVersion } from '../package.json'
import { readBuildVersion } from '../src/main/build-version'
import { buildNumber, buildStatus, latestKnownBuild } from '../src/shared/build-version'

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(() => { throw new Error('git unavailable') }),
}))

it('loads build configuration with an unknown version when git is unavailable', async () => {
  const { default: config } = await import('../electron.vite.config')
  expect(config).toMatchObject({ main: { define: { __PERKOS_VERSION__: '"unknown"' } } })
})

it('counts first-parent history at the built commit in both main and a detached update checkout', async () => {
  const real = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  const mock = vi.mocked(execFileSync)
  mock.mockImplementation(real.execFileSync)
  const directory = mkdtempSync(join(tmpdir(), 'perkos-build-version-'))
  const checkout = join(directory, 'checkout')
  const git = (...args: string[]): string => real.execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  try {
    git('init', '-b', 'main')
    git('config', 'user.name', 'Test')
    git('config', 'user.email', 'test@example.com')
    git('commit', '--allow-empty', '-m', 'Base')
    expect(buildNumber(readBuildVersion(directory).version)).toBe(1)
    git('switch', '-c', 'feature')
    git('commit', '--allow-empty', '-m', 'Feature work')
    git('switch', 'main')
    git('merge', '--no-ff', '-m', 'Merge feature', 'feature')
    git('worktree', 'add', '--detach', checkout, 'HEAD')

    const main = readBuildVersion(directory)
    expect(main.version).toBe(packageVersion.split('.').slice(0, 2).join('.') + '.2')
    expect(main.commit).toBe(git('rev-parse', 'HEAD'))
    expect(readBuildVersion(checkout)).toEqual(main)
  } finally {
    mock.mockReset()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('keeps the commit detail and withholds the build number for truncated history', () => {
  const git = vi.mocked(execFileSync)
  git.mockReturnValueOnce('abcdef0123456789').mockReturnValueOnce('2026-11-19T10:00:00Z').mockReturnValueOnce('true')
  expect(readBuildVersion('/shallow')).toEqual({ version: 'unknown', commit: 'abcdef0123456789', date: '2026-11-19T10:00:00Z' })
})

it('compares global build numbers numerically across manual version bumps', () => {
  const computers = [{ version: '0.1.999' }, { version: '0.2.1000', latestBuild: 1002 }, { version: 'eeba127' }]
  expect(latestKnownBuild(computers)).toBe(1002)
  expect(latestKnownBuild(computers.map(({ version }) => ({ version })))).toBe(1000)
  expect(buildStatus('0.1.999', 1000)).toBe('1 build behind')
  expect(buildStatus('0.2.1000', 1002)).toBe('2 builds behind')
  expect(buildStatus('0.2.1002', 1002)).toBe('Up to date')
  expect(buildStatus('eeba127', 1002)).toBe('Build status unknown')
  expect(buildNumber('0.1.9007199254740992')).toBeUndefined()
})
