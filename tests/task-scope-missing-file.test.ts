import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { missingAllowedFile } from '../src/main/core/task-scope'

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
