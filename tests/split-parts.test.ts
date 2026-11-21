import { expect, it } from 'vitest'
import { keepSplitRequirements, originalSplitRequirements, partBuilds } from '../src/shared/split-parts'

it.each([
  ['src/new.ts', true],
  ['missing/new.ts', false],
  ['src/readme.md', false],
  ['tests/new.ts', false],
])('checks whether %s builds', (file, builds) => {
  expect(partBuilds({ files: [file] }, path => path === 'src')).toBe(builds)
})

it('requires a file list and accepts an existing file', () => {
  expect(partBuilds({}, () => true)).toBe(false)
  expect(partBuilds({ files: ['app.ts'] }, path => path === 'app.ts')).toBe(true)
})

it('rejects a fragment that drops a condition from an original requirement', () => {
  const original = originalSplitRequirements({
    prompt: 'Show the screenshot list only when proof is available.',
    acceptance: 'Tests pass.',
  })
  const removals: string[] = []
  expect(keepSplitRequirements({
    name: 'Proof', prompt: 'Show the screenshot list', acceptance: 'Tests pass.',
  }, original, removals)).toEqual({ name: 'Proof', prompt: '', acceptance: 'Tests pass.' })
  expect(removals).toEqual([expect.stringContaining('removed “Show the screenshot list”')])
})
