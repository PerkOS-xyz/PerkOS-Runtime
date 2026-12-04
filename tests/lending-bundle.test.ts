import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { devNull, homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createLendingBundle, unpackLendingBundle } from '../src/main/plugins/lending/bundle'
import { createLendingPatch } from '../src/main/plugins/lending/patch'

const token = 'ghp_' + 'SyntheticTestToken0123456789'.repeat(2)
const cap = 64 * 1024
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, encoding: 'utf8',
  env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' },
}).trim()

let root: string
let borrower: string
let lender: string
let base: string

function init(repo: string, format = 'sha1') {
  git(repo, 'init', '--quiet', '--template=', '--object-format=' + format)
  git(repo, 'config', 'user.name', 'Lending Fixture')
  git(repo, 'config', 'user.email', 'lending@example.test')
  git(repo, 'config', 'commit.gpgsign', 'false')
}

function commit(repo: string, name = 'Fixture snapshot') {
  git(repo, 'add', '-A')
  git(repo, 'commit', '--quiet', '-m', name)
  return git(repo, 'rev-parse', 'HEAD')
}

async function lend() {
  const bundle = await createLendingBundle(borrower, base, cap)
  const lenderBase = await unpackLendingBundle(bundle.bytes, bundle, cap, lender)
  git(lender, 'config', 'user.name', 'Guest Fixture')
  git(lender, 'config', 'user.email', 'guest@example.test')
  return lenderBase
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lending-artifacts-test-'))
  borrower = join(root, 'borrower')
  lender = join(root, 'lender')
  mkdirSync(borrower)
  init(borrower)
  writeFileSync(join(borrower, 'readme.txt'), 'base\n')
  base = commit(borrower)
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

it('reconstructs the exact base tree as one commit, excluding local files, later commits and history', async () => {
  // Old commit contents, metadata and local Git config must stay on the borrower's node.
  writeFileSync(join(borrower, 'previous.txt'), token)
  commit(borrower, token)
  rmSync(join(borrower, 'previous.txt'))
  writeFileSync(join(borrower, '.gitattributes'), 'readme.txt export-ignore\n')
  writeFileSync(join(borrower, 'executable file'), '#!/bin/sh\n', { mode: 0o755 })
  base = commit(borrower, token)
  writeFileSync(join(borrower, 'later.txt'), token)
  const tip = commit(borrower)
  writeFileSync(join(borrower, 'readme.txt'), token)
  writeFileSync(join(borrower, 'untracked.txt'), token)
  git(borrower, 'remote', 'add', 'origin', 'https://github.example.test/owner/repo')
  git(borrower, 'config', '--local', 'fixture.local-only', token)
  const status = git(borrower, 'status', '--porcelain')
  const refs = git(borrower, 'for-each-ref')

  const lenderBase = await lend()
  expect(lenderBase).toBe(git(lender, 'rev-parse', 'HEAD'))
  expect(git(lender, 'rev-parse', 'HEAD^{tree}')).toBe(git(borrower, 'rev-parse', base + '^{tree}'))
  expect(git(lender, 'rev-list', '--count', 'HEAD')).toBe('1')
  expect(git(lender, 'log', '-1', '--format=%B')).toBe('Lending task base')
  expect(git(lender, 'remote')).toBe('')
  expect(git(lender, 'config', '--local', '--list')).not.toContain(token)
  expect(readFileSync(join(lender, 'readme.txt'), 'utf8')).toBe('base\n')
  for (const name of ['previous.txt', 'later.txt', 'untracked.txt']) expect(existsSync(join(lender, name))).toBe(false)
  expect(git(borrower, 'status', '--porcelain')).toBe(status)
  expect(git(borrower, 'rev-parse', 'HEAD')).toBe(tip)
  expect(git(borrower, 'for-each-ref')).toBe(refs)
})

it('refuses a tracked GitHub token and reports the file', async () => {
  writeFileSync(join(borrower, 'tracked.env'), 'export GH_TOKEN=' + token + '\n')
  base = commit(borrower)
  await expect(createLendingBundle(borrower, base, cap)).rejects.toThrow('"tracked.env" contains a GitHub token')
})

it('checks bundle byte caps, the submitted hash and the submitted size before checkout', async () => {
  const bundle = await createLendingBundle(borrower, base, cap)
  expect(bundle.bundleHash).toBe(createHash('sha256').update(bundle.bytes).digest('hex'))
  expect(bundle.bundleBytes).toBe(bundle.bytes.length)
  await expect(createLendingBundle(borrower, base, bundle.bundleBytes - 1)).rejects.toThrow('bundle limit')
  await expect(unpackLendingBundle(bundle.bytes, bundle, bundle.bundleBytes - 1, lender)).rejects.toThrow('bundle limit')
  const changed = Buffer.from(bundle.bytes)
  changed[changed.length - 1] = changed[changed.length - 1]! ^ 1
  await expect(unpackLendingBundle(changed, bundle, cap, lender)).rejects.toThrow('submitted hash and size')
  await expect(unpackLendingBundle(bundle.bytes, { ...bundle, bundleBytes: bundle.bundleBytes + 1 }, cap, lender))
    .rejects.toThrow('submitted hash and size')
  expect(existsSync(lender)).toBe(false)
  await expect(unpackLendingBundle(bundle.bytes, bundle, bundle.bundleBytes, lender)).resolves.toMatch(/^[a-f\d]{40}$/)
})

it('rejects a matching bundle carrying history and removes the incomplete checkout', async () => {
  writeFileSync(join(borrower, 'readme.txt'), 'later\n')
  const tip = commit(borrower)
  git(borrower, 'update-ref', 'refs/heads/lending-base', tip)
  const file = join(root, 'history.bundle')
  git(borrower, 'bundle', 'create', file, 'refs/heads/lending-base')
  const bytes = readFileSync(file)
  const submitted = { bundleHash: createHash('sha256').update(bytes).digest('hex'), bundleBytes: bytes.length }
  await expect(unpackLendingBundle(bytes, submitted, cap, lender)).rejects.toThrow('single root commit')
  expect(existsSync(lender)).toBe(false)
})

it.each([
  { kind: 'GitHub token', reason: 'a GitHub token', content: token },
  { kind: 'assignment', reason: 'a secret in a .env assignment', content: 'FIXTURE_PASSWORD=sample-value\n' },
  { kind: 'host home path', reason: 'a lender home path', content: join(homedir(), 'private', 'fixture.txt') },
  { kind: 'sandbox home path', reason: 'a lender home path', content: '/work/home/private/fixture.txt' },
  { kind: 'binary GitHub token', reason: 'a GitHub token', content: Buffer.from('\0' + token + '\0') },
  { kind: 'UTF-16 GitHub token', reason: 'a GitHub token', content: Buffer.from('\uFEFF' + token, 'utf16le') },
])('holds a patch containing a $kind', async ({ reason, content }) => {
  const lenderBase = await lend()
  writeFileSync(join(lender, 'fixture.txt'), content)
  commit(lender)
  const result = await createLendingPatch(lender, lenderBase, cap)
  expect(result).toMatchObject({ state: 'held', unfinished: false, reason: expect.stringContaining(reason) })
  expect(result).not.toHaveProperty('patch')
  if (result.state === 'held') expect(result.localPatch.toString()).toContain('diff --git a/fixture.txt b/fixture.txt')
})

it.skipIf(process.platform === 'win32')('holds a patch with a symlink escaping via another symlink', async () => {
  symlinkSync('../fixture-private', join(borrower, 'outside'))
  base = commit(borrower)
  const lenderBase = await lend()
  symlinkSync('outside/fixture.txt', join(lender, 'output-link'))
  commit(lender)
  await expect(createLendingPatch(lender, lenderBase, cap)).resolves.toMatchObject({
    state: 'held', reason: expect.stringContaining('link outside the checkout in "output-link"'),
  })
})

it('exports an applicable unfinished patch and enforces the exact byte cap', async () => {
  const lenderBase = await lend()
  writeFileSync(join(lender, 'readme.txt'), 'partial café\n')
  commit(lender)
  writeFileSync(join(lender, 'untracked.txt'), token)
  const result = await createLendingPatch(lender, lenderBase, cap, { unfinished: true })
  expect(result).toMatchObject({ state: 'ready', unfinished: true })
  if (result.state !== 'ready') throw new Error(result.reason)
  expect(result.patch.toString()).toContain('Subject: [PATCH] Unfinished lending task')
  await expect(createLendingPatch(lender, lenderBase, result.patch.length - 1, { unfinished: true })).rejects.toThrow('patch limit')
  await expect(createLendingPatch(lender, lenderBase, result.patch.length, { unfinished: true })).resolves.toEqual(result)
  const file = join(root, 'task.patch')
  writeFileSync(file, result.patch)
  git(borrower, 'am', file)
  expect(readFileSync(join(borrower, 'readme.txt'), 'utf8')).toBe('partial café\n')
  expect(git(borrower, 'rev-parse', 'HEAD^{tree}')).toBe(git(lender, 'rev-parse', 'HEAD^{tree}'))
})

it('round-trips a SHA-256 tree and returns a clean patch with Git object IDs', async () => {
  rmSync(join(borrower, '.git'), { recursive: true, force: true })
  init(borrower, 'sha256')
  base = commit(borrower)
  const lenderBase = await lend()
  expect(lenderBase).toMatch(/^[a-f\d]{64}$/)
  writeFileSync(join(lender, 'readme.txt'), 'fresh\n')
  commit(lender)
  await expect(createLendingPatch(lender, lenderBase, cap)).resolves.toMatchObject({ state: 'ready', unfinished: false })
})
