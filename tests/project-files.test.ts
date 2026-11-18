import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { VIEW_CALLS, WINDOW_ONLY } from '../src/main/api'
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

// A Mac app may save an accented name decomposed, while git on a Mac reads and prints it composed.
it.skipIf(process.platform !== 'darwin')('never reads out an ignored file whose accented name was saved decomposed', async () => {
  execFileSync('git', ['init', '-q', folder], { stdio: 'pipe' })
  write('.gitignore', 'café-secret.txt\n')
  write('café-secret.txt', 'secret')
  write('café-menu.txt', 'shared')

  const listing = await projectFolder(folder, '')
  expect(listing.find(entry => entry.name.normalize('NFC') === 'café-secret.txt')?.reason).toBe('Protected')
  expect(listing.find(entry => entry.name.normalize('NFC') === 'café-menu.txt')?.reason).toBeUndefined()
  for (const path of ['café-secret.txt', 'café-secret.txt']) expect(await projectFile(folder, path)).toEqual({ path, reason: 'protected' })
  for (const path of ['café-menu.txt', 'café-menu.txt']) expect(await projectFile(folder, path)).toEqual({ path, text: 'shared' })
})

it('never reads out an ignored file whose name reads as a pattern that matches a tracked file', async () => {
  execFileSync('git', ['init', '-q', folder], { stdio: 'pipe' })
  write('.gitignore', '*.csv\n')
  write('data1.csv', 'tracked')
  for (const name of ['data[1].csv', 'data?.csv', 'data*.csv']) write(name, 'secret')
  execFileSync('git', ['-C', folder, 'add', '-f', 'data1.csv'], { stdio: 'pipe' })

  const listing = await projectFolder(folder, '')
  for (const name of ['data[1].csv', 'data?.csv', 'data*.csv']) {
    expect(listing.find(entry => entry.name === name)?.reason, name).toBe('Protected')
    expect(await projectFile(folder, name)).toEqual({ path: name, reason: 'protected' })
  }
  expect(listing.find(entry => entry.name === 'data1.csv')?.reason).toBeUndefined()
  expect(await projectFile(folder, 'data1.csv')).toEqual({ path: 'data1.csv', text: 'tracked' })
})

it('never reads out a file inside an ignored folder, even one a pattern tries to take back', async () => {
  execFileSync('git', ['init', '-q', folder], { stdio: 'pipe' })
  // Git never takes back a file whose folder it ignores.
  write('.gitignore', 'private/\n!private/deep/notes.txt\n')
  mkdirSync(join(folder, 'private', 'deep'), { recursive: true })
  write('private/deep/notes.txt', 'secret')
  mkdirSync(join(folder, 'docs'))
  write('docs/guide.md', '# Guide\n')

  const listing = await projectFolder(folder, '')
  expect(listing.find(entry => entry.name === 'private')?.reason).toBe('Protected')
  expect(listing.find(entry => entry.name === 'docs')?.reason).toBeUndefined()
  for (const path of ['private', 'private/deep']) await expect(projectFolder(folder, path)).rejects.toThrow('This folder is protected.')
  expect(await projectFile(folder, 'private/deep/notes.txt')).toEqual({ path: 'private/deep/notes.txt', reason: 'protected' })
  expect(await projectFile(folder, 'docs/guide.md')).toEqual({ path: 'docs/guide.md', text: '# Guide\n' })
})

it('reads a repository inside the project repository by its own rules, and nothing in one the project ignores', async () => {
  execFileSync('git', ['init', '-q', folder], { stdio: 'pipe' })
  write('.gitignore', 'vendor/\n')
  execFileSync('git', ['init', '-q', join(folder, 'app')], { stdio: 'pipe' })
  write('app/.gitignore', 'local-notes.txt\n')
  write('app/local-notes.txt', 'private')
  write('app/README.md', '# App\n')
  execFileSync('git', ['init', '-q', join(folder, 'vendor', 'lib')], { stdio: 'pipe' })
  write('vendor/lib/index.js', 'secret')
  execFileSync('git', ['-C', join(folder, 'vendor', 'lib'), 'add', 'index.js'], { stdio: 'pipe' })

  const listing = await projectFolder(folder, '')
  expect(listing.find(entry => entry.name === 'app')?.reason).toBeUndefined()
  expect(listing.find(entry => entry.name === 'vendor')?.reason).toBe('Protected')
  expect((await projectFolder(folder, 'app')).find(entry => entry.name === 'local-notes.txt')?.reason).toBe('Protected')
  expect(await projectFile(folder, 'app/local-notes.txt')).toEqual({ path: 'app/local-notes.txt', reason: 'protected' })
  expect(await projectFile(folder, 'app/README.md')).toEqual({ path: 'app/README.md', text: '# App\n' })
  await expect(projectFolder(folder, 'vendor/lib')).rejects.toThrow('This folder is protected.')
  expect(await projectFile(folder, 'vendor/lib/index.js')).toEqual({ path: 'vendor/lib/index.js', reason: 'protected' })
})

it('keeps a file protected when git cannot answer for its repository', async () => {
  // A workspace that is no repository, holding one whose git folder is gone.
  mkdirSync(join(folder, 'broken'))
  write('broken/.git', `gitdir: ${join(dir, 'missing')}\n`)
  write('broken/notes.txt', 'private')
  write('README.md', '# Shop\n')

  expect(await projectFile(folder, 'broken/notes.txt')).toEqual({ path: 'broken/notes.txt', reason: 'protected' })
  expect((await projectFolder(folder, 'broken')).find(entry => entry.name === 'notes.txt')?.reason).toBe('Protected')
  expect(await projectFile(folder, 'README.md')).toEqual({ path: 'README.md', text: '# Shop\n' })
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

it("never reads out a file git ignores through settings the app's environment names", async () => {
  execFileSync('git', ['init', '-q', folder], { stdio: 'pipe' })
  write('README.md', '# Shop\n')
  /** An ignore list naming one file, and a config file that names that list. */
  const ignoring = (name: string): { list: string; config: string } => {
    const list = join(dir, `${name}.ignore`)
    const config = join(dir, `${name}.config`)
    writeFileSync(list, `${name}\n`)
    writeFileSync(config, `[core]\n\texcludesFile = ${list}\n`)
    return { list, config }
  }
  const cases: Array<{ file: string; env: Record<string, string> }> = [
    { file: 'gcg-excluded.txt', env: { GIT_CONFIG_GLOBAL: ignoring('gcg-excluded.txt').config } },
    { file: 'sys-excluded.txt', env: { GIT_CONFIG_SYSTEM: ignoring('sys-excluded.txt').config } },
    { file: 'count-excluded.txt', env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: ignoring('count-excluded.txt').list } },
  ]
  for (const { file, env } of cases) {
    write(file, 'SECRET')
    const before = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]))
    Object.assign(process.env, env)
    try {
      expect(await projectFile(folder, file)).toEqual({ path: file, reason: 'protected' })
      const listing = await projectFolder(folder, '')
      expect(listing.find(entry => entry.name === file)?.reason, file).toBe('Protected')
      expect(listing.find(entry => entry.name === 'README.md')?.reason).toBeUndefined()
      expect(await projectFile(folder, 'README.md')).toEqual({ path: 'README.md', text: '# Shop\n' })
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  }
})

it('marks an ignored file protected by its own name when a backslash makes it read like a tracked one', async () => {
  execFileSync('git', ['init', '-q', folder], { stdio: 'pipe' })
  write('.gitignore', '*\n!.gitignore\n')
  mkdirSync(join(folder, 'x'))
  write('x/y', 'tracked')
  execFileSync('git', ['-C', folder, 'add', '-f', 'x/y'], { stdio: 'pipe' })
  const ignored = ['x\\y', '\\*', '\\"quoted\\".txt']
  for (const name of ignored) write(name, 'secret')

  const listing = await projectFolder(folder, '')
  for (const name of ignored) expect(listing.find(entry => entry.name === name)?.reason, name).toBe('Protected')
  expect(listing.find(entry => entry.name === 'x')?.reason).toBeUndefined()
  expect(await projectFile(folder, 'x/y')).toEqual({ path: 'x/y', text: 'tracked' })
})

it('marks an ignored link protected by its own name, whatever it leads to', async () => {
  execFileSync('git', ['init', '-q', folder], { stdio: 'pipe' })
  write('.gitignore', 'alias.txt\nsrc-alias\ndangling\nout\n')
  write('README.md', '# Shop\n')
  mkdirSync(join(folder, 'src'))
  write('src/app.ts', 'export {}\n')
  writeFileSync(join(dir, 'outside.txt'), 'not the project')
  symlinkSync('README.md', join(folder, 'alias.txt'))
  symlinkSync('src', join(folder, 'src-alias'))
  symlinkSync('missing', join(folder, 'dangling'))
  symlinkSync(join(dir, 'outside.txt'), join(folder, 'out'))
  symlinkSync('README.md', join(folder, 'link.txt'))

  const listing = await projectFolder(folder, '')
  for (const name of ['alias.txt', 'src-alias', 'dangling', 'out']) expect(listing.find(entry => entry.name === name)?.reason, name).toBe('Protected')
  expect(listing.find(entry => entry.name === 'link.txt')?.reason).toBe('Symbolic link')
  for (const name of ['README.md', 'src']) expect(listing.find(entry => entry.name === name)?.reason, name).toBeUndefined()
})

/** Whether the temporary folder's disk takes two names that differ only in case for one, as a Mac's does by default. */
const caseInsensitive = ((): boolean => {
  const probe = mkdtempSync(join(tmpdir(), 'perkos-project-files-case-'))
  try {
    writeFileSync(join(probe, 'a'), '')
    return existsSync(join(probe, 'A'))
  } finally { rmSync(probe, { recursive: true, force: true }) }
})()

it.skipIf(!caseInsensitive)('reads a tracked file and folder whose case changed on disk in a rename git did not see', async () => {
  execFileSync('git', ['init', '-q', folder], { stdio: 'pipe' })
  mkdirSync(join(folder, 'components'))
  write('readme.md', '# Shop\n')
  write('components/button.tsx', 'export {}\n')
  execFileSync('git', ['-C', folder, 'add', 'readme.md', 'components/button.tsx'], { stdio: 'pipe' })
  for (const [from, to] of [['readme.md', 'README.md'], ['components', 'Components']] as const) {
    renameSync(join(folder, from), join(folder, 'renaming'))
    renameSync(join(folder, 'renaming'), join(folder, to))
  }

  const listing = await projectFolder(folder, '')
  for (const name of ['README.md', 'Components']) expect(listing.find(entry => entry.name === name)?.reason, name).toBeUndefined()
  expect(await projectFile(folder, 'README.md')).toEqual({ path: 'README.md', text: '# Shop\n' })
  const inside = await projectFolder(folder, 'Components')
  expect(inside.map(entry => [entry.name, entry.reason])).toEqual([['button.tsx', undefined]])
  expect(await projectFile(folder, 'Components/button.tsx')).toEqual({ path: 'Components/button.tsx', text: 'export {}\n' })
})

it('opens an empty folder, and one that holds only empty folders, as an empty one', async () => {
  execFileSync('git', ['init', '-q', folder], { stdio: 'pipe' })
  write('.gitignore', 'private/\n')
  mkdirSync(join(folder, 'empty'))
  mkdirSync(join(folder, 'nested', 'deeper', 'deepest'), { recursive: true })
  mkdirSync(join(folder, 'private', 'empty'), { recursive: true })
  mkdirSync(join(folder, 'src', 'empty'), { recursive: true })
  write('src/app.ts', 'export {}\n')
  execFileSync('git', ['-C', folder, 'add', 'src/app.ts'], { stdio: 'pipe' })
  const shown = async (path: string): Promise<Array<[string, string | undefined]>> =>
    (await projectFolder(folder, path)).map(entry => [entry.name, entry.reason])

  const listing = await shown('')
  for (const name of ['empty', 'nested', 'src']) expect(listing).toContainEqual([name, undefined])
  expect(listing).toContainEqual(['private', 'Protected'])
  expect(await shown('empty')).toEqual([])
  expect(await shown('nested')).toEqual([['deeper', undefined]])
  expect(await shown('nested/deeper')).toEqual([['deepest', undefined]])
  expect(await shown('nested/deeper/deepest')).toEqual([])
  expect(await shown('src')).toEqual([['empty', undefined], ['app.ts', undefined]])
  for (const path of ['private', 'private/empty']) await expect(projectFolder(folder, path)).rejects.toThrow('This folder is protected.')
})

it('reads a repository holding a folder of more files than one listing of them would hold', async () => {
  execFileSync('git', ['init', '-q', folder], { stdio: 'pipe' })
  write('README.md', '# Shop\n')
  // Long names, so that a listing of every file is more than 8 MB without writing tens of thousands of files.
  const deep = join('deps', 'a'.repeat(200), 'b'.repeat(200), 'c'.repeat(200))
  mkdirSync(join(folder, deep), { recursive: true })
  for (let index = 0; index < 12_000; index++) writeFileSync(join(folder, deep, `${index}-${'f'.repeat(180)}`), '')
  write(join(deep, 'notes.txt'), 'shared')

  const listing = await projectFolder(folder, '')
  for (const name of ['deps', 'README.md']) expect(listing.find(entry => entry.name === name)?.reason, name).toBeUndefined()
  expect(await projectFile(folder, 'README.md')).toEqual({ path: 'README.md', text: '# Shop\n' })
  const path = join(deep, 'notes.txt').split('\\').join('/')
  expect(await projectFile(folder, path)).toEqual({ path, text: 'shared' })
}, 30_000)

it('lists at most a bounded number of entries in one folder', async () => {
  for (let index = 0; index < PROJECT_FOLDER_LIMIT + 5; index++) write(`file-${String(index).padStart(4, '0')}.txt`, '')
  expect(await projectFolder(folder, '')).toHaveLength(PROJECT_FOLDER_LIMIT)
})

it("is read by the computer's own window only, while Sparky's chat is a look for a device that may only look", () => {
  // The folder holds what git ignores too: the window-only rule, not the viewer's list, keeps it on the computer.
  for (const name of ['projects.folder', 'projects.file']) {
    expect(WINDOW_ONLY.has(name), name).toBe(true)
    expect(VIEW_CALLS.has(name), name).toBe(false)
  }
  for (const name of ['projects.sparky.history', 'projects.sparky.unread']) expect(VIEW_CALLS.has(name), name).toBe(VIEW_CALLS.has('tasks.folder'))
  // Asking Sparky, and every button of his chat, are actions.
  for (const name of ['projects.sparky.send', 'projects.sparky.status', 'projects.sparky.did', 'projects.sparky.clear', 'projects.sparky.stop']) expect(VIEW_CALLS.has(name), name).toBe(false)
})
