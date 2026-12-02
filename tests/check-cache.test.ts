import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CheckCache, checkIdentity } from '../src/main/core/check-cache'
import { reuseChecks, runChecks } from '../src/main/core/proof'
import * as shell from '../src/main/core/shell'

let dir: string
let folder: string
const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, stdio: 'pipe' })
const check = { label: 'Typecheck', command: 'node check.cjs' }
const pass = { code: 0, signal: null, timedOut: false, output: '' } as const

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-check-cache-'))
  folder = join(dir, 'repo')
  mkdirSync(folder)
  git('init', '-q')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.com')
  writeFileSync(join(folder, 'check.cjs'), 'process.exit(0)\n')
  writeFileSync(join(folder, '.gitignore'), '/package-lock.json\n')
  git('add', '-A')
  git('commit', '-qm', 'Test fixture')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const run = async (fresh = false, computer = 'local', command = check.command) => {
  const cache = new CheckCache(dir, computer)
  const [proof] = await runChecks({ folder, full: true, checks: [{ ...check, command }], cache, fresh })
  return proof!
}

it('reuses across commits of the same tree and rejects a one-character edit, even when unstaged', async () => {
  const command = vi.spyOn(shell, 'runShell').mockResolvedValue(pass)
  const first = await run()
  expect(first.status).toBe('passed')
  git('commit', '--allow-empty', '-qm', 'Same contents')
  const reused = await run()
  expect(reused).toMatchObject({ status: 'passed', tree: first.tree, reusedFrom: first.at })
  const time = new Date(first.at).toTimeString().slice(0, 5)
  expect(reused.note).toBe(`Reused the passing run from ${time} (same code)`)
  expect(command).toHaveBeenCalledOnce()
  writeFileSync(join(folder, 'check.cjs'), 'process.exit(1)\n')
  expect((await run()).reusedFrom).toBeUndefined()
  expect(command).toHaveBeenCalledTimes(2)
})

it('keys the result by the lockfile hash, Node version, and command', async () => {
  const command = vi.spyOn(shell, 'runShell').mockResolvedValue(pass)
  writeFileSync(join(folder, 'package-lock.json'), '{"lockfileVersion":2}')
  const first = await run()
  writeFileSync(join(folder, 'package-lock.json'), '{"lockfileVersion":3}')
  const changed = await run()
  // The ignored lockfile isolates the version component of the key.
  expect(changed.tree).toBe(first.tree)
  expect(changed.reusedFrom).toBeUndefined()
  expect((await run()).reusedFrom).toBe(changed.at)
  if (process.platform !== 'win32') {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'node'), '#!/bin/sh\necho v99.0.0\n', { mode: 0o755 })
    vi.stubEnv('PATH', bin + delimiter + process.env.PATH)
    expect((await run()).reusedFrom).toBeUndefined()
    expect((await run()).reusedFrom).toBeDefined()
  }
  expect((await run(false, 'local', 'node ./check.cjs')).reusedFrom).toBeUndefined()
  expect(command).toHaveBeenCalledTimes(process.platform === 'win32' ? 3 : 4)
})

it('bypasses old, remote, and failing results, and runs on demand', async () => {
  const command = vi.spyOn(shell, 'runShell').mockResolvedValue(pass)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
  await run()
  const copied = join(dir, 'copied')
  mkdirSync(copied)
  copyFileSync(join(dir, 'passing-checks.json'), join(copied, 'passing-checks.json'))
  const remote = await runChecks({ folder, full: true, checks: [check], cache: new CheckCache(copied, 'another-computer') })
  expect(remote[0]?.reusedFrom).toBeUndefined()
  clock.mockReturnValue(100_000 + 24 * 60 * 60_000)
  expect((await run()).reusedFrom).toBeUndefined()
  command.mockResolvedValueOnce({ ...pass, code: 1 }).mockResolvedValueOnce({ ...pass, code: 1 })
  expect(await run(true)).toMatchObject({ status: 'failed' })
  expect(await run()).toMatchObject({ status: 'failed' })
  expect(await run()).toMatchObject({ status: 'passed' })
  expect(command).toHaveBeenCalledTimes(6)
  expect((await run()).reusedFrom).toBeDefined()
})

it('does not record a pass when the check changes the code', async () => {
  const command = vi.spyOn(shell, 'runShell').mockImplementationOnce(async () => {
    writeFileSync(join(folder, 'check.cjs'), 'process.exit(1)\n')
    return pass
  }).mockResolvedValue(pass)
  await run()
  expect((await run()).reusedFrom).toBeUndefined()
  expect(command).toHaveBeenCalledTimes(2)
})

it('does not cache a suite that failed and then passed an isolated retry', async () => {
  const tests = { label: 'Tests', command: 'npm test' }
  writeFileSync(join(folder, 'package.json'), '{"scripts":{"test":"vitest run"}}')
  git('add', 'package.json')
  git('commit', '-qm', 'Configure tests')
  const base = git('rev-parse', 'HEAD').toString().trim()
  const command = vi.spyOn(shell, 'runShell')
    .mockResolvedValueOnce({ ...pass, code: 1, output: 'FAIL tests/example.test.ts > failure\n Test Files  1 failed' })
    .mockResolvedValue(pass)
  const options = { folder, full: true, checks: [tests], cache: new CheckCache(dir, 'local'), base }
  const [first] = await runChecks(options)
  expect(first).toMatchObject({ status: 'failed', untouchedFailedFiles: ['tests/example.test.ts'] })
  const [second] = await runChecks(options)
  expect(second?.reusedFrom).toBeUndefined()
  expect(command).toHaveBeenCalledTimes(3)
})

it.each(['build', 'manual', undefined, 'merge', 'group'] as const)('filters a cached %s pass at the merge gate', async producer => {
  const identity = (await checkIdentity(folder))!
  const cache = new CheckCache(dir, 'local')
  const pass = { at: Date.now(), durationMs: 25, ...(producer && { producer }) }
  await cache.record(identity, check.command, pass)
  const reloaded = new CheckCache(dir, 'local')
  expect(await reloaded.find(identity, check.command)).toEqual(pass)
  expect(await reloaded.find(identity, check.command, true)).toEqual(producer === 'merge' || producer === 'group' ? pass : undefined)
})

it('requires a complete set of exact merge and group passes before setup', async () => {
  const command = vi.spyOn(shell, 'runShell').mockResolvedValue(pass)
  const cache = new CheckCache(dir, 'local')
  const tree = git('rev-parse', 'HEAD^{tree}').toString().trim()
  const checks = [check, { label: 'Tests', command: 'node check.cjs suite' }]
  const options = { folder, full: true, checks, cache, expectedTree: tree, proofProducer: 'merge' as const }
  await runChecks({ ...options, proofProducer: 'build' })
  expect(await reuseChecks(folder, tree, checks, true, cache)).toBeUndefined()
  await cache.record((await checkIdentity(folder))!, check.command, { at: Date.now(), durationMs: 1, producer: 'merge' })
  expect(await reuseChecks(folder, tree, [check], true, cache)).toBeUndefined()
  await runChecks({ ...options, checks: [check] })
  expect(await reuseChecks(folder, tree, checks, true, cache)).toBeUndefined()
  command.mockResolvedValueOnce(pass).mockResolvedValueOnce({ ...pass, code: 1 })
  await runChecks(options)
  expect(await reuseChecks(folder, tree, checks, true, cache)).toBeUndefined()
  await runChecks({ ...options, proofProducer: 'group' })
  const finished = vi.fn()
  const reused = await reuseChecks(folder, tree, checks, true, cache, { onFinished: finished })
  expect(reused).toHaveLength(2)
  expect(finished).toHaveBeenNthCalledWith(1, expect.objectContaining({ tree, status: 'passed' }), 0, undefined, undefined, expect.any(Array), undefined, { proofProducer: 'merge' })
  expect(finished).toHaveBeenNthCalledWith(2, expect.objectContaining({ tree, status: 'passed' }), 0, undefined, undefined, expect.any(Array), undefined, { proofProducer: 'group' })
  expect(command).toHaveBeenCalledTimes(6)
  expect(await reuseChecks(folder, tree, checks, false, cache)).toBeUndefined()
  expect(await reuseChecks(folder, tree, [...checks].reverse(), true, cache)).toBeUndefined()
  expect(await reuseChecks(folder, tree, [checks[1]!], true, cache)).toBeUndefined()
  expect(await reuseChecks(folder, tree, checks, true, cache, { checkMinutes: 20 })).toBeUndefined()
  writeFileSync(join(folder, 'package-lock.json'), '{}')
  expect(await reuseChecks(folder, tree, checks, true, cache)).toBeUndefined()
  rmSync(join(folder, 'package-lock.json'))
  writeFileSync(join(folder, 'untracked.txt'), 'drift')
  expect(await reuseChecks(folder, tree, checks, true, cache)).toBeUndefined()
  rmSync(join(folder, 'untracked.txt'))
  command.mockResolvedValueOnce({ ...pass, code: 1 })
  await runChecks({ ...options, proofProducer: 'manual', fresh: true })
  expect(await reuseChecks(folder, tree, checks, true, cache)).toBeUndefined()
  await runChecks(options)
  expect(await reuseChecks(folder, tree, checks, true, cache)).toHaveLength(2)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 60 * 60_000)
  expect(await reuseChecks(folder, tree, checks, true, cache)).toBeUndefined()
})
