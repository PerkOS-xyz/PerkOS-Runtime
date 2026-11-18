import { diffBudget } from '../src/shared/review'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { gitWorkDiffContext } from '../src/main/core/git'

let repo: string
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
const put = (name: string, content: string) => {
  mkdirSync(dirname(join(repo, name)), { recursive: true })
  writeFileSync(join(repo, name), content)
}
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'pr-diff-'))
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.com')
  put('base.txt', 'base\n')
  git('add', '-A'); git('commit', '-qm', 'Base')
  git('config', 'branch.main.perkos-base', git('rev-parse', 'HEAD'))
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

it.each([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'Cargo.lock', 'Gemfile.lock',
  'composer.lock', 'go.sum', 'poetry.lock', 'bun.lockb', 'other.lock', 'file.snap',
  'image.png', 'image.jpg', 'image.jpeg', 'image.gif', 'image.svg', 'image.ico',
  'font.woff', 'font.woff2', 'font.ttf', 'font.eot', 'file.pdf', 'file.zip',
  'file.gz', 'file.tar', 'file.dmg', 'file.app', 'file.exe', 'file.bin',
  'file.so', 'file.dll', 'file.dylib', '.env', '.env.production', 'nested/.env.local',
  'file.pem', 'file.key', 'file.p12', 'file.pfx', 'file.p8', 'file.der', 'file.crt', 'file.cer',
  '.npmrc', '.pypirc', '.netrc', 'secrets.yml', 'credentials.json', 'id_rsa', 'bundle.min.js',
])('skips prompt content from %s', async name => {
  put(name, 'PRIVATE_FILE_CONTENT\n')
  git('add', '-A'); git('commit', '-qm', 'Fixture')
  expect(await gitWorkDiffContext(repo)).not.toContain('PRIVATE_FILE_CONTENT')
})

it.each([['sk', 'live', 'abc123'].join('_'), ['sk', 'test', 'abc123'].join('_'), ['npm', 'abc123'].join('_'),
  'postgres://user:' + 'pass' + '@db',
  ['password', 'hunter2'].join(': '), ['secret', 'hidden'].join(' = '),
  ['token', 'hidden'].join(': '), ['api_key', 'hidden'].join(' = '),
  'OPENAI_API_KEY=' + 'sk' + '-' + 'abcdefghijklmnopqrstuvwxyz0123456789',
])('sends stat only for a whole-file secret %s', async secret => {
  put('safe.txt', 'SAFE_EXCERPT\n')
  put('src/config.ts', 'x'.repeat(2900) + secret + '\n')
  git('add', '-A'); git('commit', '-qm', 'Fixture')
  const context = await gitWorkDiffContext(repo)
  expect(context).toContain('files changed')
  expect(context).not.toContain('diff --git')
  expect(context).not.toContain('SAFE_EXCERPT')
})

it.each(['*', '[.]env.production', ':(glob)**'])('uses literal path %s beside an env file', async name => {
  put(name, 'SAFE_EXCERPT\n'); put('.env.production', 'PRIVATE_FILE_CONTENT\n')
  git('add', '-A'); git('commit', '-qm', 'Fixture')
  const context = await gitWorkDiffContext(repo)
  expect(context).toContain('+SAFE_EXCERPT')
  expect(context).not.toContain('PRIVATE_FILE_CONTENT')
})

it('includes untracked content', async () => {
  put('new.txt', 'UNTRACKED_EXCERPT\n')
  expect(await gitWorkDiffContext(repo)).toContain('+UNTRACKED_EXCERPT')
})

it('bounds stat at complete lines and preserves its summary', async () => {
  for (let i = 0; i < 50; i++) put(`long-file-name-${i}.lock`, 'private\n')
  git('add', '-A'); git('commit', '-qm', 'Fixture')
  const context = await gitWorkDiffContext(repo)
  expect(context.length).toBeLessThanOrEqual(1000)
  expect(context.split('\n').slice(0, -1).every(line => /\|\s+1 \+$/.test(line))).toBe(true)
  expect(context).toMatch(/50 files changed, 50 insertions\(\+\)$/)
})

it.each([1, 2, 10, 12])('bounds excerpts for %i files', async count => {
  for (let i = 0; i < count; i++) put(`file-${String(i).padStart(2, '0')}.txt`, 'a'.repeat(4000) + '\n')
  git('add', '-A'); git('commit', '-qm', 'Fixture')
  const context = await gitWorkDiffContext(repo)
  const excerpts = context.slice(context.indexOf('diff --git')).split('\ndiff --git')
  expect(excerpts).toHaveLength(Math.min(count, 10))
  expect(context.length).toBeLessThanOrEqual(3000)
  excerpts.forEach((excerpt, i) => expect(excerpt.length + (i ? 10 : 0)).toBeLessThanOrEqual(Math.floor(3000 / count)))
})

it('checks a secret straddling the excerpt cut', async () => {
  put('config.ts', 'MARKER\n')
  git('add', '-A'); git('commit', '-qm', 'Fixture')
  const raw = git('diff', git('config', 'branch.main.perkos-base'), '--', 'config.ts')
  const prefix = raw.indexOf('+MARKER') + 1
  put('config.ts', 'x'.repeat(2995 - prefix) + ' sk' + '-' + 'a'.repeat(20) + '\n')
  expect(await gitWorkDiffContext(repo)).not.toContain('diff --git')
})

it('checks secrets in files beyond the ten excerpt limit', async () => {
  for (let i = 0; i < 10; i++) put(`file-${i}.txt`, 'SAFE_EXCERPT\n')
  put('zz-config.ts', ['password', 'hidden'].join(': ') + '\n')
  git('add', '-A'); git('commit', '-qm', 'Fixture')
  expect(await gitWorkDiffContext(repo)).not.toContain('SAFE_EXCERPT')
})

it('reads a newline in a file name as one literal path', async () => {
  put('line\nbreak.txt', 'NEWLINE_PATH_CONTENT\n')
  git('add', '-A'); git('commit', '-qm', 'Fixture')
  expect(await gitWorkDiffContext(repo)).toContain('+NEWLINE_PATH_CONTENT')
})

 it('sends stat only when a diff read errors', async () => {
  put('safe.txt', 'SAFE_EXCERPT\n' + 'x'.repeat(9 * 1024 * 1024) + '\n')
  git('add', '-A'); git('commit', '-qm', 'Fixture')
  // maxBuffer returns partial output with an error: none of it may be sent.
  const context = await gitWorkDiffContext(repo)
  expect(context).toContain('file')
  expect(context).not.toContain('SAFE_EXCERPT')
})

it('sends stat only beyond fifty text files', async () => {
  for (let i = 0; i < 51; i++) put(`file-${i}.txt`, 'SAFE_EXCERPT\n')
  git('add', '-A'); git('commit', '-qm', 'Fixture')
  expect(await gitWorkDiffContext(repo)).not.toContain('SAFE_EXCERPT')
})

it('stops between diff steps after expiry', async () => {
  put('safe.txt', 'SAFE_EXCERPT\n')
  git('add', '-A'); git('commit', '-qm', 'Fixture')
  let steps = 0
  const context = await gitWorkDiffContext(repo, () => ++steps >= 4)
  expect(context).not.toContain('SAFE_EXCERPT')
  expect(steps).toBe(4)
})

it('bounds PR excerpts using the reading model budget', async () => {
  put('large.txt', 'a'.repeat(8000) + '\n')
  git('add', '-A'); git('commit', '-qm', 'Fixture')
  const small = await gitWorkDiffContext(repo, () => false, diffBudget(2048))
  const large = await gitWorkDiffContext(repo, () => false, diffBudget(131072))
  expect(small.length).toBeLessThanOrEqual(diffBudget(2048))
  expect(large.length).toBeLessThanOrEqual(3000)
})

it('bounds a small model stat at complete lines', async () => {
  for (let i = 0; i < 20; i++) put(`long-file-name-${i}.lock`, 'private\n')
  git('add', '-A'); git('commit', '-qm', 'Fixture')
  const context = await gitWorkDiffContext(repo, () => false, 150)
  expect(context.length).toBeLessThanOrEqual(150)
  expect(context.split('\n').slice(0, -1).every(line => /\|\s+1 \+$/.test(line))).toBe(true)
  expect(context).toMatch(/20 files changed, 20 insertions\(\+\)$/)
})
