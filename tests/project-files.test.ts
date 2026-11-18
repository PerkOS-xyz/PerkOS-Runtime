import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { VIEW_CALLS } from '../src/main/api'
import { PROJECT_FOLDER_LIMIT, projectFile, projectFolder } from '../src/main/core/task-files'

let dir: string
let folder: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-project-files-'))
  folder = join(dir, 'shop')
  mkdirSync(folder)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const write = (path: string, text: string): void => writeFileSync(join(folder, path), text)

it("reads a project's folder like a task's: read only, inside it, nothing protected, git or not", async () => {
  mkdirSync(join(folder, 'src'))
  write('src/app.ts', 'export const shop = true\n')
  write('README.md', '# Shop\n')
  write('.env', 'SECRET=1')
  write('server.key', 'secret')
  write('large.txt', 'x'.repeat(200_001))
  write('logo.bin', 'a\0b')
  writeFileSync(join(dir, 'outside.txt'), 'not the project')
  symlinkSync(join(dir, 'outside.txt'), join(folder, 'away'))

  const listing = await projectFolder(folder, '')
  expect(listing.map(entry => entry.name)).toEqual(['src', '.env', 'away', 'large.txt', 'logo.bin', 'README.md', 'server.key'])
  expect(listing).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'src', kind: 'folder' }),
    expect.objectContaining({ name: '.env', reason: 'Protected' }),
    expect.objectContaining({ name: 'server.key', reason: 'Protected' }),
    expect.objectContaining({ name: 'away', reason: 'Outside project folder or unavailable' }),
  ]))
  expect(await projectFolder(folder, 'src')).toEqual([expect.objectContaining({ name: 'app.ts', path: 'src/app.ts', kind: 'file', size: 25 })])
  expect(await projectFile(folder, 'src/app.ts')).toEqual({ path: 'src/app.ts', text: 'export const shop = true\n' })

  for (const path of ['../outside.txt', join(folder, 'README.md'), 'away']) {
    await expect(projectFolder(folder, path)).rejects.toThrow('Path must stay inside the project folder.')
    await expect(projectFile(folder, path)).rejects.toThrow('Path must stay inside the project folder.')
  }
  expect(await projectFile(folder, '.env')).toEqual({ path: '.env', reason: 'protected' })
  expect(await projectFile(folder, 'large.txt')).toMatchObject({ reason: 'size-limit' })
  expect(await projectFile(folder, 'logo.bin')).toMatchObject({ reason: 'binary' })
  await expect(projectFile(folder, 'missing')).rejects.toThrow('That path does not exist.')
  // An error never names a path of the computer.
  try { await projectFile(folder, 'missing') } catch (error) { expect(String(error)).not.toContain(dir) }
})

it('never reads out what git ignores in the project folder, such as local secrets, but does read a tracked file', async () => {
  execFileSync('git', ['init', '-q', folder], { stdio: 'pipe' })
  write('.gitignore', '.secrets/\nservice-account.json\n*.log\n')
  mkdirSync(join(folder, '.secrets'))
  write('.secrets/github-token', 'token')
  write('service-account.json', '{"private_key":"x"}')
  write('kept.log', 'tracked on purpose')
  write('README.md', '# Shop\n')
  execFileSync('git', ['-C', folder, 'add', '-f', 'kept.log'], { stdio: 'pipe' })
  symlinkSync(join(folder, '.secrets'), join(folder, 'keys'))

  const listing = await projectFolder(folder, '')
  expect(listing).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: '.secrets', reason: 'Protected' }),
    expect.objectContaining({ name: 'service-account.json', reason: 'Protected' }),
    expect.objectContaining({ name: 'keys', reason: 'Protected' }),
  ]))
  expect(listing.find(entry => entry.name === 'README.md')?.reason).toBeUndefined()
  expect(listing.find(entry => entry.name === 'kept.log')?.reason).toBeUndefined()
  for (const path of ['.secrets', 'keys']) await expect(projectFolder(folder, path)).rejects.toThrow('This folder is protected.')
  for (const path of ['.secrets/github-token', 'keys/github-token', 'service-account.json']) expect(await projectFile(folder, path)).toEqual({ path, reason: 'protected' })
  expect(await projectFile(folder, 'kept.log')).toEqual({ path: 'kept.log', text: 'tracked on purpose' })
  expect(await projectFile(folder, 'README.md')).toEqual({ path: 'README.md', text: '# Shop\n' })
})

it('never reads out an ignored file whose name starts with a colon', async () => {
  execFileSync('git', ['init', '-q', folder], { stdio: 'pipe' })
  write('.gitignore', ':private-notes.txt\n')
  write(':private-notes.txt', 'secret')
  write('notes.txt', 'shared')

  const listing = await projectFolder(folder, '')
  expect(listing.find(entry => entry.name === ':private-notes.txt')?.reason).toBe('Protected')
  expect(listing.find(entry => entry.name === 'notes.txt')?.reason).toBeUndefined()
  expect(await projectFile(folder, ':private-notes.txt')).toEqual({ path: ':private-notes.txt', reason: 'protected' })
  expect(await projectFile(folder, 'notes.txt')).toEqual({ path: 'notes.txt', text: 'shared' })
})

it('never reads out what a repository inside the project folder ignores, when the folder itself is in none', async () => {
  // A workspace of several repositories: the folder is no repository, one inside it is.
  execFileSync('git', ['init', '-q', join(folder, 'app')], { stdio: 'pipe' })
  write('app/.gitignore', '.secrets/\nlocal-notes.txt\n')
  mkdirSync(join(folder, 'app', '.secrets'))
  write('app/.secrets/token', 'token')
  write('app/local-notes.txt', 'private')
  write('app/README.md', '# App\n')

  expect((await projectFolder(folder, '')).find(entry => entry.name === 'app')?.reason).toBeUndefined()
  const listing = await projectFolder(folder, 'app')
  expect(listing).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: '.secrets', reason: 'Protected' }),
    expect.objectContaining({ name: 'local-notes.txt', reason: 'Protected' }),
  ]))
  expect(listing.find(entry => entry.name === 'README.md')?.reason).toBeUndefined()
  await expect(projectFolder(folder, 'app/.secrets')).rejects.toThrow('This folder is protected.')
  for (const path of ['app/.secrets/token', 'app/local-notes.txt']) expect(await projectFile(folder, path)).toEqual({ path, reason: 'protected' })
  expect(await projectFile(folder, 'app/README.md')).toEqual({ path: 'app/README.md', text: '# App\n' })
})

it("reads a submodule's files by the submodule's own rules", async () => {
  const plain = (cwd: string, ...args: string[]): void => {
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'pipe' })
  }
  const source = join(dir, 'source')
  execFileSync('git', ['init', '-q', source], { stdio: 'pipe' })
  writeFileSync(join(source, 'a.txt'), 'shared')
  writeFileSync(join(source, '.gitignore'), 'private.txt\n')
  plain(source, 'add', '.')
  plain(source, 'commit', '-qm', 'first')
  execFileSync('git', ['init', '-q', folder], { stdio: 'pipe' })
  plain(folder, 'submodule', 'add', '-q', source, 'sub')
  write('sub/private.txt', 'private')

  const listing = await projectFolder(folder, 'sub')
  expect(listing.find(entry => entry.name === 'a.txt')?.reason).toBeUndefined()
  expect(listing.find(entry => entry.name === 'private.txt')?.reason).toBe('Protected')
  expect(await projectFile(folder, 'sub/a.txt')).toEqual({ path: 'sub/a.txt', text: 'shared' })
  expect(await projectFile(folder, 'sub/private.txt')).toEqual({ path: 'sub/private.txt', reason: 'protected' })
})

it('lists at most a bounded number of entries in one folder', async () => {
  for (let index = 0; index < PROJECT_FOLDER_LIMIT + 5; index++) write(`file-${String(index).padStart(4, '0')}.txt`, '')
  expect(await projectFolder(folder, '')).toHaveLength(PROJECT_FOLDER_LIMIT)
})

it('is a look, as a task folder is, for a device that may only look', () => {
  for (const name of ['projects.folder', 'projects.file', 'projects.sparky.history', 'projects.sparky.unread']) expect(VIEW_CALLS.has(name), name).toBe(VIEW_CALLS.has('tasks.folder'))
  // Asking Sparky, and every button of his chat, are actions.
  for (const name of ['projects.sparky.send', 'projects.sparky.status', 'projects.sparky.did', 'projects.sparky.clear', 'projects.sparky.stop']) expect(VIEW_CALLS.has(name), name).toBe(false)
})
