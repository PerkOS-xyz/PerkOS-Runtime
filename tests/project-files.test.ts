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

it('lists at most a bounded number of entries in one folder', async () => {
  for (let index = 0; index < PROJECT_FOLDER_LIMIT + 5; index++) write(`file-${String(index).padStart(4, '0')}.txt`, '')
  expect(await projectFolder(folder, '')).toHaveLength(PROJECT_FOLDER_LIMIT)
})

it('is a look, as a task folder is, for a device that may only look', () => {
  for (const name of ['projects.folder', 'projects.file', 'projects.sparky.history', 'projects.sparky.unread']) expect(VIEW_CALLS.has(name), name).toBe(VIEW_CALLS.has('tasks.folder'))
  // Asking Sparky, and every button of his chat, are actions.
  for (const name of ['projects.sparky.send', 'projects.sparky.status', 'projects.sparky.did', 'projects.sparky.clear', 'projects.sparky.stop']) expect(VIEW_CALLS.has(name), name).toBe(false)
})
