import { expect, it } from 'vitest'
import { safeSensitiveChange } from '../src/main/core/merge-sensitive'
import { blockedSensitivePath } from '../src/main/core/reviewer-merge'
import type { Project } from '../src/shared/contract'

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

const hostedJob = { 'runs-on': 'ubuntu-latest', steps: [{ run: 'echo check' }] }

it('keeps the built-in sensitive paths when project settings add their own', async () => {
  const project: Project = {
    id: 'project', orgId: 'org', name: 'Project', goal: '', createdAt: 1, updatedAt: 1,
    mergeSensitivePaths: ['docs/release/**'],
  }
  const blocked = (path: string) => blockedSensitivePath(project, [path], async () => undefined, 'base', 'head')
  for (const path of [
    '.github/dependabot.yml', 'perkos.json', 'package.json', 'web/yarn.lock', 'service/go.sum', 'docs/release/notes.md',
    'vitest.config.ts', 'packages/ui/vitest.workspace.mts', 'vite.config.ts', 'jest.config.cjs',
    'tsconfig.json', 'tsconfig.node.json', 'packages/ui/tsconfig.web.json',
    'src/main/remote.ts', 'src/main/api.ts', 'src/main/link-permission.ts', 'src/main/bridge.ts',
    'src/main/core/oplog.ts', 'src/main/core/oplog-sync.ts', 'src/main/core/nodes.ts',
    'src/main/core/node-key.ts', 'src/main/core/node-link.ts', 'src/main/core/auto-update.ts',
  ]) {
    await expect(blocked(path)).resolves.toBe(path)
  }
  await expect(blocked('docs/readme.md')).resolves.toBeUndefined()
})

it.each([
  ['read-only pull request', hostedJob],
  ['secret expression in env', { ...hostedJob, env: { TOKEN: '${{ secrets.BUILD_TOKEN }}' } }],
  ['self-hosted runner', { ...hostedJob, 'runs-on': 'self-hosted' }],
  ['reusable workflow', { uses: 'example/ci/.github/workflows/check.yml@v1' }],
  ['inherited secrets', { uses: 'example/ci/.github/workflows/check.yml@v1', secrets: 'inherit' }],
  ['explicit secrets', { uses: 'example/ci/.github/workflows/check.yml@v1', secrets: { token: '${{ secrets.BUILD_TOKEN }}' } }],
])('requires review for a workflow with %s', async (_description, job) => {
  const project: Project = {
    id: 'project', orgId: 'org', name: 'Project', goal: '', createdAt: 1, updatedAt: 1,
    mergeSensitivePaths: ['docs/**'],
  }
  const path = '.github/workflows/check.yaml'
  const workflow = JSON.stringify({ on: 'pull_request', permissions: { contents: 'read' }, jobs: { check: job } })
  const read = async (ref: string, file: string) => ref === 'head' && file === path ? workflow : undefined
  await expect(blockedSensitivePath(project, [path], read, 'base', 'head')).resolves.toBe(path)
})
