import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runWorktreeSetup } from '../src/main/core/worktree-setup'
import { runShell } from '../src/main/core/shell'

vi.mock('../src/main/core/shell', () => ({ runShell: vi.fn(async ({ cwd }) => {
  mkdirSync(join(cwd, 'node_modules'), { recursive: true })
  writeFileSync(join(cwd, 'node_modules', 'dependency'), cwd)
  return { code: 0, output: 'installed' }
}) }))

let dir: string
let projectRoot: string
let first: string
let second: string
const lockfile = 'package-lock.json'
const cloneTest = it.skipIf(process.platform !== 'darwin')

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'perkos-setup-reuse-'))
  projectRoot = join(dir, 'project')
  first = join(dir, 'first')
  second = join(dir, 'second')
  mkdirSync(projectRoot)
  git(projectRoot, 'init')
  git(projectRoot, 'config', 'user.email', 'test@example.com')
  git(projectRoot, 'config', 'user.name', 'Test')
  writeFileSync(join(projectRoot, 'perkos.json'), JSON.stringify({ setup: 'npm ci --no-audit --no-fund' }))
  writeFileSync(join(projectRoot, lockfile), 'same lockfile\n')
  git(projectRoot, 'add', '.')
  git(projectRoot, 'commit', '-m', 'Initial')
  git(projectRoot, 'worktree', 'add', '--detach', first)
  git(projectRoot, 'worktree', 'add', '--detach', second)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const run = (worktreePath: string) => runWorktreeSetup({ projectRoot, worktreePath })
const dependency = (worktreePath: string) => join(worktreePath, 'node_modules', 'dependency')
const cache = () => join(projectRoot, '.git', 'perkos-dependencies')

cloneTest('installs once across concurrent task copies and keeps their writes isolated', async () => {
  await expect(Promise.all([run(first), run(second)])).resolves.toEqual(['done', 'done'])
  expect(runShell).toHaveBeenCalledOnce()
  expect(readdirSync(cache())).toHaveLength(1)
  const output = readFileSync(dependency(first), 'utf8')
  expect(readFileSync(dependency(second), 'utf8')).toBe(output)
  expect(lstatSync(join(second, 'node_modules')).isDirectory()).toBe(true)
  writeFileSync(dependency(first), 'task edit')
  expect(readFileSync(dependency(second), 'utf8')).toBe(output)
  expect(git(second, 'status', '--porcelain', '--', 'node_modules')).toBe('')
})

cloneTest('reuses shared modules with setup permission denied and records reuse in proof', async () => {
  await run(first)
  const onFinished = vi.fn()
  await expect(runWorktreeSetup({ projectRoot, worktreePath: second, allow: () => false, onFinished })).resolves.toBe('done')
  expect(runShell).toHaveBeenCalledOnce()
  expect(onFinished).toHaveBeenCalledWith(expect.objectContaining({ label: 'Setup', status: 'passed', note: 'Reused shared dependencies (same lockfile).' }), expect.any(Number), expect.any(String), undefined, expect.any(Array))
})

it('runs a private install when the worktree lockfile differs by one byte', async () => {
  writeFileSync(join(first, lockfile), 'same lockfile')
  await run(first)
  expect(runShell).toHaveBeenCalledWith(expect.objectContaining({ command: 'npm ci --no-audit --no-fund', cwd: first }))
  expect(readFileSync(dependency(first), 'utf8')).toBe(first)
  expect(existsSync(cache())).toBe(false)
})

cloneTest('installs privately after a task lockfile changes and leaves the shared copy intact', async () => {
  await run(first)
  await run(second)
  writeFileSync(join(second, lockfile), 'changed')
  await run(second)
  await run(second)
  expect(runShell).toHaveBeenCalledTimes(2)
  expect(readFileSync(dependency(second), 'utf8')).toBe(second)
  const [entry] = readdirSync(cache())
  expect(readFileSync(dependency(join(cache(), entry!)), 'utf8')).toBe(first)
})

cloneTest('rebuilds a missing shared install in the next task copy', async () => {
  await run(first)
  const [oldEntry] = readdirSync(cache())
  rmSync(join(cache(), oldEntry!, 'node_modules'), { recursive: true })
  await run(second)
  expect(runShell).toHaveBeenCalledTimes(2)
  const [entry] = readdirSync(cache())
  expect(readFileSync(dependency(join(cache(), entry!)), 'utf8')).toBe(second)
})

it('preserves an existing dependency folder and runs setup', async () => {
  mkdirSync(join(first, 'node_modules'))
  writeFileSync(join(first, 'node_modules', 'local'), 'keep')
  await run(first)
  expect(runShell).toHaveBeenCalledOnce()
  expect(readFileSync(join(first, 'node_modules', 'local'), 'utf8')).toBe('keep')
  expect(existsSync(cache())).toBe(false)
})

it('runs configured setup when there is no supported lockfile', async () => {
  rmSync(join(first, lockfile))
  await run(first)
  expect(runShell).toHaveBeenCalledOnce()
  expect(existsSync(cache())).toBe(false)
})

it('does not replace custom setup with dependency reuse in Ask first', async () => {
  writeFileSync(join(first, 'perkos.json'), JSON.stringify({ setup: 'npm run prepare' }))
  await expect(runWorktreeSetup({ projectRoot, worktreePath: first, allow: () => false })).resolves.toBe('skipped')
  expect(existsSync(join(first, 'node_modules'))).toBe(false)
  expect(runShell).not.toHaveBeenCalled()
})
