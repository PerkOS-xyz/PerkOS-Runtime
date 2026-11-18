import { expect, it } from 'vitest'
import { partBuilds } from '../src/shared/split-parts'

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
