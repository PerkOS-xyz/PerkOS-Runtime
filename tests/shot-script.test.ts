import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const registry = require('../scripts/shot-views.cjs')
const { discoverViews } = registry as { discoverViews: (folder?: string) => Map<string, { name: string; component: string }> }

it('discovers independently added views without overlapping files', async () => {
  const folders: string[] = []
  try {
    for (const name of ['first-view', 'second-view']) {
      const folder = await mkdtemp(join(tmpdir(), 'shot-views-'))
      folders.push(folder)
      await writeFile(join(folder, name + '.shot.mjs'), `export default [{ name: '${name}', component: 'ShotHome' }]`)
      expect([...discoverViews(folder).keys()]).toEqual([name])
    }
    const [first, second] = folders as [string, string]
    const firstFiles = await readdir(first)
    const secondFiles = await readdir(second)
    expect(secondFiles.filter(file => firstFiles.includes(file))).toEqual([])
    for (const file of secondFiles) await writeFile(join(first, file), await readFile(join(second, file)))
    expect([...discoverViews(first).keys()]).toEqual(['first-view', 'second-view'])
  } finally {
    await Promise.all(folders.map(folder => rm(folder, { recursive: true, force: true })))
  }
})

it('refuses an unknown view and lists every discovered view', async () => {
  const error = vi.fn()
  const exit = vi.fn()
  const whenReady = vi.fn()
  runInNewContext(await readFile(new URL('../scripts/shot.cjs', import.meta.url), 'utf8'), {
    require: (name: string) => ({
      electron: { app: { exit, whenReady } },
      './shot-views.cjs': registry,
    })[name] ?? require(name),
    process: { argv: ['electron', 'shot.cjs', '--view', 'unknown-view', '--size', '1280x800', '--out', 'fixture.png'] },
    console: { error },
  })
  const views = error.mock.calls[0]?.[0].match(/--view (\S+)/)?.[1].split('|')
  expect(views).toEqual([...discoverViews().keys()])
  expect(exit).toHaveBeenCalledWith(1)
  expect(whenReady).not.toHaveBeenCalled()
})
