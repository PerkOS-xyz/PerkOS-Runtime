import { expect, it } from 'vitest'
import { safeSensitiveChange } from '../src/main/core/merge-sensitive'

const lock = (packages: Record<string, unknown>) => JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'app' }, ...packages } })
const existing = { 'node_modules/example': { version: '1.2.0', integrity: 'sha512-example' } }

it('allows a lockfile that only drops previously accepted entries', () => {
  expect(safeSensitiveChange('package-lock.json', lock(existing), lock({}))).toBe(true)
  expect(safeSensitiveChange('package-lock.json', lock({}), lock(existing))).toBe(false)
  expect(safeSensitiveChange('package-lock.json', lock(existing), lock({
    'node_modules/example': { version: '1.2.0', integrity: 'sha512-modified' },
  }))).toBe(false)
  expect(safeSensitiveChange('package-lock.json', undefined, lock(existing))).toBe(false)
})

it.each([
  ['on: pull_request', 'permissions: read-all', '', true],
  ['on: [pull_request]', 'permissions: { contents: read }', '    permissions: { issues: none }', true],
  ['on: { pull_request: { branches: [main] } }', 'permissions: {}', '', true],
  ['on: [pull_request, push]', 'permissions: read-all', '', false],
  ['on: pull_request_target', 'permissions: read-all', '', false],
  ['on: pull_request', 'permissions: write-all', '', false],
  ['on: pull_request', '', '', false],
  ['on: pull_request', 'permissions: read-all', '    permissions: { contents: write }', false],
  ['on: pull_request', 'permissions: write-all\\npermissions: read-all', '', false],
  ['on: pull_request', 'permissions: read-all', '    Permissions: write-all', false],
  ['on: pull_request', 'permissions: read-all', '    <<: { permissions: write-all }', false],
  ['on: pull_request', 'permissions: &permissions read-all', '    permissions: *permissions', false],
])('checks workflow declarations %s / %s / %s', (trigger, permissions, job, allowed) => {
  const workflow = [trigger, permissions, 'jobs:', '  test:', '    runs-on: ubuntu-latest', job].join('\\n').replaceAll('\\n', '\n')
  expect(safeSensitiveChange('.github/workflows/check.yaml', undefined, workflow)).toBe(allowed)
})
