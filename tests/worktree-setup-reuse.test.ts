import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runWorktreeSetup } from '../src/main/core/worktree-setup'
import { runShell } from '../src/main/core/shell'

vi.mock('../src/main/core/shell', () => ({ runShell: vi.fn(async () => ({ code: 0, output: 'installed' })) }))

let dir: string
let projectRoot: string
let worktreePath: string
beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'perkos-setup-reuse-'))
  projectRoot = join(dir, 'project')
  worktreePath = join(dir, 'worktree')
  mkdirSync(projectRoot)
  mkdirSync(worktreePath)
  git('init')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  writeFileSync(join(worktreePath, '.gitignore'), 'node_modules/\n.perkos/\n')
  git('add', '.gitignore')
  git('commit', '-m', 'Initial')
  mkdirSync(join(projectRoot, 'node_modules'))
  writeFileSync(join(projectRoot, 'node_modules', 'keep'), 'project dependency')
  writeFileSync(join(projectRoot, 'perkos.json'), JSON.stringify({ setup: 'npm ci --no-audit --no-fund' }))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: worktreePath, encoding: 'utf8' }).trim()
}

function locks(name = 'package-lock.json', worktree = 'same lockfile\n'): void {
  writeFileSync(join(projectRoot, name), 'same lockfile\n')
  writeFileSync(join(worktreePath, name), worktree)
  git('add', name)
  git('commit', '-m', 'Lockfile')
}
const run = () => runWorktreeSetup({ projectRoot, worktreePath })

it.each(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'])('links dependencies and skips setup for an identical %s', async name => {
  locks(name)
  await expect(run()).resolves.toBe('done')
  expect(lstatSync(join(worktreePath, 'node_modules')).isSymbolicLink()).toBe(true)
  expect(realpathSync(join(worktreePath, 'node_modules'))).toBe(realpathSync(join(projectRoot, 'node_modules')))
  expect(git('status', '--porcelain')).toBe('')
  expect(readFileSync(join(worktreePath, '.git', 'info', 'exclude'), 'utf8')).toContain('/node_modules')
  git('add', '.')
  git('commit', '--allow-empty', '-m', 'After setup')
  expect(git('ls-tree', '-r', '--name-only', 'HEAD')).not.toContain('node_modules')
  expect(runShell).not.toHaveBeenCalled()
  expect(readFileSync(join(worktreePath, '.perkos', 'setup-done'), 'utf8')).toContain("Reused the project's installed dependencies")
})

it('runs setup when the lockfile differs by even one byte', async () => {
  locks('package-lock.json', 'same lockfile')
  await run()
  expect(runShell).toHaveBeenCalledWith(expect.objectContaining({ command: 'npm ci --no-audit --no-fund', cwd: worktreePath }))
  expect(existsSync(join(worktreePath, 'node_modules'))).toBe(false)
})

it('runs setup when the project has no node_modules', async () => {
  locks()
  rmSync(join(projectRoot, 'node_modules'), { recursive: true })
  await run()
  expect(runShell).toHaveBeenCalledOnce()
})

it('keeps project dependencies when the worktree is removed', async () => {
  locks()
  await run()
  rmSync(worktreePath, { recursive: true, force: true })
  expect(readFileSync(join(projectRoot, 'node_modules', 'keep'), 'utf8')).toBe('project dependency')
})

it('reports a passed Setup proof with the reuse note in Ask first', async () => {
  locks()
  const onFinished = vi.fn()
  await runWorktreeSetup({ projectRoot, worktreePath, allow: () => false, onFinished })
  expect(onFinished).toHaveBeenCalledWith(expect.objectContaining({ label: 'Setup', status: 'passed', note: "Reused the project's installed dependencies (same lockfile)." }), expect.any(Number), expect.any(String))
})

it('runs setup as before when the project has no lockfile', async () => {
  await run()
  expect(runShell).toHaveBeenCalledOnce()
  expect(readFileSync(join(worktreePath, '.perkos', 'setup-done'), 'utf8')).toBe('installed')
})

it('runs setup when the worktree is missing the project lockfile', async () => {
  writeFileSync(join(projectRoot, 'package-lock.json'), 'lock')
  await run()
  expect(runShell).toHaveBeenCalledOnce()
})

it('preserves an existing dependency folder and runs setup', async () => {
  locks()
  mkdirSync(join(worktreePath, 'node_modules'))
  writeFileSync(join(worktreePath, 'node_modules', 'local'), 'keep')
  await run()
  expect(runShell).toHaveBeenCalledOnce()
  expect(readFileSync(join(worktreePath, 'node_modules', 'local'), 'utf8')).toBe('keep')
})

it('does not replace custom setup with dependency reuse in Ask first', async () => {
  locks()
  writeFileSync(join(projectRoot, 'perkos.json'), JSON.stringify({ setup: 'npm run prepare' }))
  await expect(runWorktreeSetup({ projectRoot, worktreePath, allow: () => false })).resolves.toBe('skipped')
  expect(existsSync(join(worktreePath, 'node_modules'))).toBe(false)
  expect(runShell).not.toHaveBeenCalled()
})
