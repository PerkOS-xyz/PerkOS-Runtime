import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { backtickedScopeFiles, MOST_SCOPE_FILES, missingAllowedFile, missingAllowedFiles, readMissingFileRequest, scopeWithAdditions } from '../src/main/core/task-scope'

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

it('reads a notice with an extra reason key', () => {
  const answer = JSON.stringify({ action: 'missing_allowed_file', file: 'tests/caller.test.ts', reason: 'It covers shared.ts.' })
  expect(readMissingFileRequest(answer, folder, [])).toEqual({ added: ['tests/caller.test.ts'] })
})

it('checks all paths when a notice includes both file and files', () => {
  const request = (file: string, files: unknown) => readMissingFileRequest(
    JSON.stringify({ action: 'missing_allowed_file', file, files }), folder, [],
  )
  expect(request('src/work.ts', ['tests/caller.test.ts', 'src/work.ts']))
    .toEqual({ added: ['src/work.ts', 'tests/caller.test.ts'] })
  expect(request('../outside.ts', ['tests/caller.test.ts']))
    .toEqual({ error: expect.stringContaining('invalid file path') })
  expect(request('src/work.ts', 'tests/caller.test.ts'))
    .toEqual({ error: expect.stringContaining('(invalid path)') })
  const files = Array.from({ length: MOST_SCOPE_FILES }, (_, index) => `src/file-${index}.ts`)
  expect(request('src/work.ts', files)).toEqual({ error: expect.stringContaining(`more than ${MOST_SCOPE_FILES} files`) })
})

it.each([
  JSON.stringify({ action: 'missing_allowed_file', file: '.perkos/proof/shots.json' }),
  JSON.stringify({ action: 'missing_allowed_file', files: ['.perkos/proof/shots/01-TASK-1.json', '.perkos/proof/shots/inherited/group.json'] }),
  'I need to add `.perkos/proof/shots/01-TASK-1.json` to the allowed files.',
])('ignores scope requests that only name proof captures (%s)', answer => {
  expect(readMissingFileRequest(answer, folder, [])).toBeUndefined()
})

it('counts only non-proof paths in a mixed request', () => {
  const files = Array.from({ length: MOST_SCOPE_FILES }, (_, index) => `src/file-${index}.ts`)
  const answer = JSON.stringify({ action: 'missing_allowed_file', files: ['.perkos/proof/shots.json', ...files, '.perkos/proof/shots/01-TASK-1.json'] })
  expect(readMissingFileRequest(answer, folder, [])).toEqual({ added: files })
})

it.each([
  '.perkos/proof/shots',
  '.perkos/proof/shots-other/01-TASK-1.json',
  '.perkos/proof/shots/../../config.json',
  '.perkos/proof/shots/group\\..\\file.json',
])('still rejects a scope request for protected path %s', file => {
  const answer = JSON.stringify({ action: 'missing_allowed_file', files: ['.perkos/proof/shots.json', file] })
  expect(readMissingFileRequest(answer, folder, [])).toEqual({ error: expect.stringContaining(`protected path (${JSON.stringify(file)})`) })
})

it.each([0, 2])('requires approval above the explicit limit with %i paths already allowed', alreadyAllowed => {
  const files = Array.from({ length: MOST_SCOPE_FILES + 1 }, (_, index) => `src/file-${index}.ts`)
  const long = JSON.stringify({ action: 'missing_allowed_file', files })
  const allowed = files.slice(0, alreadyAllowed)
  expect(readMissingFileRequest(long, folder, allowed)).toEqual({
    error: `Adding more than ${MOST_SCOPE_FILES} files needs your decision. Requested paths are ${files.map(path => JSON.stringify(path)).join(', ')}.`,
  })
  expect(missingAllowedFiles(long, folder, allowed)).toBeUndefined()
})

it('does not add paths from unsafe or empty scope requests', () => {
  expect(missingAllowedFiles(JSON.stringify({ action: 'missing_allowed_file', files: ['src/ok.ts', '../outside.ts'] }), folder, [])).toBeUndefined()
  expect(missingAllowedFiles(JSON.stringify({ action: 'missing_allowed_file', files: [] }), folder, [])).toBeUndefined()
  expect(missingAllowedFile(JSON.stringify({ action: 'missing_allowed_file', files: ['a.ts', 'b.ts'] }), folder, [])).toBeUndefined()
})

it('reads needed paths in prose and leaves out incidental references', () => {
  const answer = 'I inspected src/existing.ts but would need to edit `src/work.ts`, "src/path with spaces.ts", and tests/caller.test.ts. No changes made.'
  expect(missingAllowedFiles(answer, folder, ['src/work.ts'])).toEqual(['src/path with spaces.ts', 'tests/caller.test.ts'])
  expect(missingAllowedFiles('Completing the change requires adding src/main/api.ts to the allowed files.', folder, [])).toEqual(['src/main/api.ts'])
})

it('reads a list after a request for more files', () => {
  const answer = 'I stopped before editing. I need the following files in scope:\n\n1. src/work.ts\n2. `src/projects.ts`\n3. tests/caller.test.ts'
  expect(missingAllowedFiles(answer, folder, [])).toEqual(['src/work.ts', 'src/projects.ts', 'tests/caller.test.ts'])
  expect(missingAllowedFiles('These files are outside the scope:\nsrc/work.ts\n“src/path with spaces.ts”', folder, [])).toEqual(['src/work.ts', 'src/path with spaces.ts'])
  expect(missingAllowedFiles('Files I need:\n"src/path with spaces.ts"', folder, [])).toEqual(['src/path with spaces.ts'])
  expect(missingAllowedFiles('Missing allowed files: src/work.ts and src/projects.ts.', folder, [])).toEqual(['src/work.ts', 'src/projects.ts'])
})

it.each([
  'No changes were needed in src/work.ts. All required checks passed (tests/caller.test.ts).',
  'I did not need to edit src/work.ts.',
  'I inspected src/work.ts and ran tests/caller.test.ts.',
  'I still need to run tests/caller.test.ts to verify the result.',
])('leaves ordinary file references alone in %s', answer => {
  expect(missingAllowedFiles(answer, folder, [])).toBeUndefined()
})

it.each(['../outside.ts', '“../outside.ts”', '/tmp/outside.ts', 'C:\\temp\\outside.ts', '.git/config', '.env.local', 'linked/sub.ts'])('rejects the whole prose request containing %s', path => {
  symlinkSync(tmpdir(), join(folder, 'linked'), 'dir')
  expect(missingAllowedFiles(`I need src/work.ts and ${path}.`, folder, [])).toBeUndefined()
})

it('counts all requested files before adding any from prose', () => {
  const paths = Array.from({ length: MOST_SCOPE_FILES + 1 }, (_, index) => `src/file-${index}.ts`)
  expect(missingAllowedFiles(`I need to edit ${paths.slice(1).join(', ')}.`, folder, [])).toHaveLength(MOST_SCOPE_FILES)
  expect(missingAllowedFiles(`I need to edit these files:\n- ${paths.join('\n- ')}`, folder, [])).toBeUndefined()
})

it('adds approved paths to the board scope or seeds an unscoped task from its brief', () => {
  const project = { id: 'project', orgId: 'org', name: 'Project', goal: '', createdAt: 0, updatedAt: 0 }
  mkdirSync(join(folder, 'src'))
  mkdirSync(join(folder, 'node'))
  writeFileSync(join(folder, 'src/helper'), '')
  const prompt = 'Files: src/shared.ts, src/helper, shared-root.ts, node/event, missing/file.ts, ../outside.ts, .env.local'
  const added = ['src/caller.ts', 'src/caller.ts']
  expect(scopeWithAdditions({ prompt }, added, folder, project)).toEqual(['src/shared.ts', 'src/helper', 'shared-root.ts', 'src/caller.ts'])
  expect(scopeWithAdditions({ prompt, files: ['src/board.ts', 'src/caller.ts'] }, added, folder, project))
    .toEqual(['src/board.ts', 'src/caller.ts'])
})

it('reads existing inline paths throughout the brief and skips protected or missing ones', () => {
  mkdirSync(join(folder, 'src'))
  for (const path of ['src/listed.ts', 'src/use settings.ts', 'Makefile', '.env.local', 'package.json']) {
    writeFileSync(join(folder, path), '')
  }
  symlinkSync(join(folder, 'src/listed.ts'), join(folder, 'linked.ts'))
  const project = { id: 'project', orgId: 'org', name: 'Project', goal: '', createdAt: 0, updatedAt: 0 }
  const prompt = [
    'Update `src/use settings.ts` and `Makefile`.',
    'Files: src/listed.ts, src/new.ts',
    'See `src/use settings.ts`, `.env.local`, `package.json`, `linked.ts`, `src`, and `missing.ts`.',
  ].join('\n')
  expect(backtickedScopeFiles(prompt, folder, project)).toEqual(['src/use settings.ts', 'Makefile'])
  expect(scopeWithAdditions({ prompt }, ['src/approved.ts'], folder, project))
    .toEqual(['src/listed.ts', 'src/new.ts', 'src/approved.ts'])
})
