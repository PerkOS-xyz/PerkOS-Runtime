import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { MOST_SCOPE_FILES, missingAllowedFile, missingAllowedFiles } from '../src/main/core/task-scope'

let folder: string
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'perkos-scope-')) })
afterEach(() => { rmSync(folder, { recursive: true, force: true }) })

const notice = JSON.stringify({ action: 'missing_allowed_file', file: 'tests/caller.test.ts' })

it('reads a notice that is the whole answer', () => {
  expect(missingAllowedFile(notice, folder, ['shared.ts'])).toBe('tests/caller.test.ts')
  expect(missingAllowedFile(JSON.stringify(JSON.parse(notice), null, 2), folder, ['shared.ts'])).toBe('tests/caller.test.ts')
})

it('reads a notice on the last line, after what the builder said first', () => {
  const answer = `I will check the update code, then run the typecheck and the tests.\n\n${notice}\n`
  expect(missingAllowedFile(answer, folder, ['shared.ts'])).toBe('tests/caller.test.ts')
})

it('leaves an answer alone when the notice is not its last line', () => {
  expect(missingAllowedFile(`${notice}\nI went on and changed shared.ts instead.`, folder, ['shared.ts'])).toBeUndefined()
  expect(missingAllowedFile(`The reply would be ${notice} if a file were missing.`, folder, ['shared.ts'])).toBeUndefined()
})

it('leaves a file alone when the task already names it', () => {
  expect(missingAllowedFile(`Looking first.\n${notice}`, folder, ['tests/caller.test.ts'])).toBeUndefined()
})

it('reads several missing files asked for at once', () => {
  const several = JSON.stringify({ action: 'missing_allowed_file', files: ['src/work.ts', 'src/projects.ts', 'tests/caller.test.ts'] })
  expect(missingAllowedFiles(`I traced the change first.\n${several}`, folder, ['shared.ts'])).toEqual(['src/work.ts', 'src/projects.ts', 'tests/caller.test.ts'])
  // Files the task already allows are left out; repeats count once.
  const repeated = JSON.stringify({ action: 'missing_allowed_file', files: ['shared.ts', 'src/work.ts', 'src/work.ts'] })
  expect(missingAllowedFiles(repeated, folder, ['shared.ts'])).toEqual(['src/work.ts'])
})

it('sends a long or unsafe list to the person', () => {
  const long = JSON.stringify({ action: 'missing_allowed_file', files: Array.from({ length: MOST_SCOPE_FILES + 1 }, (_, index) => `src/file-${index}.ts`) })
  expect(missingAllowedFiles(long, folder, [])).toBeUndefined()
  expect(missingAllowedFiles(JSON.stringify({ action: 'missing_allowed_file', files: ['src/ok.ts', '../outside.ts'] }), folder, [])).toBeUndefined()
  expect(missingAllowedFiles(JSON.stringify({ action: 'missing_allowed_file', files: [] }), folder, [])).toBeUndefined()
  expect(missingAllowedFile(JSON.stringify({ action: 'missing_allowed_file', files: ['a.ts', 'b.ts'] }), folder, [])).toBeUndefined()
})
