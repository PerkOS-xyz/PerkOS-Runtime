import { expect, it } from 'vitest'
import { safeSensitiveChange } from '../src/main/core/merge-sensitive'

const lock = (packages: Record<string, unknown>) => JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'app' }, ...packages } })
const existing = { 'node_modules/example': { version: '1.2.0', integrity: 'sha512-example' } }

it('allows a lockfile that only drops previously accepted entries', () => {
  expect(safeSensitiveChange('package-lock.json', lock(existing), lock({}))).toBe(true)
  expect(safeSensitiveChange('.github/workflows/package-lock.json', lock(existing), lock({}))).toBe(false)
  expect(safeSensitiveChange('package-lock.json', lock({}), lock(existing))).toBe(false)
  expect(safeSensitiveChange('package-lock.json', lock(existing), lock({
    'node_modules/example': { version: '1.2.0', integrity: 'sha512-modified' },
  }))).toBe(false)
  expect(safeSensitiveChange('package-lock.json', undefined, lock(existing))).toBe(false)
})

it.each([
  ['read-only pull request', { 'runs-on': 'ubuntu-latest' }],
  ['secret expression in env', { 'runs-on': 'ubuntu-latest', env: { TOKEN: '${{ secrets.BUILD_TOKEN }}' } }],
  ['self-hosted runner', { 'runs-on': 'self-hosted' }],
  ['reusable workflow', { uses: 'example/ci/.github/workflows/check.yml@v1' }],
  ['inherited secrets', { uses: 'example/ci/.github/workflows/check.yml@v1', secrets: 'inherit' }],
  ['explicit secrets', { uses: 'example/ci/.github/workflows/check.yml@v1', secrets: { token: '${{ secrets.BUILD_TOKEN }}' } }],
])('requires review for a workflow with %s', (_description, job) => {
  const workflow = JSON.stringify({ on: 'pull_request', permissions: { contents: 'read' }, jobs: { check: job } })
  expect(safeSensitiveChange('.github/workflows/check.yaml', undefined, workflow)).toBe(false)
})
