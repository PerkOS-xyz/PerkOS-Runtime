import { execFileSync } from 'node:child_process'
import { afterEach, expect, it, vi } from 'vitest'
import { readReleaseBuild } from '../src/main/build-version'
import { version } from '../package.json'

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))

const git = vi.mocked(execFileSync)
const build = {
  version: version.split('.').slice(0, 2).join('.') + '.1024',
  commit: '0123456789abcdef0123456789abcdef01234567',
  date: '2026-11-27T15:15:00-05:00',
}

function mockCheckout(overrides: Partial<typeof build & { shallow: string; status: string; head: string }> = {}): void {
  const { commit = build.commit, date = build.date, shallow = 'false', status = '', head = commit } = overrides
  git.mockReturnValueOnce(commit).mockReturnValueOnce(date).mockReturnValueOnce(shallow)
  if (shallow === 'false') git.mockReturnValueOnce('1024').mockReturnValueOnce(status).mockReturnValueOnce(head)
}

afterEach(() => {
  git.mockReset()
  vi.unstubAllEnvs()
  vi.resetModules()
})

it('accepts a clean full-history checkout and uses the same metadata in the Electron build', async () => {
  mockCheckout()
  expect(readReleaseBuild('/release')).toEqual(build)
  mockCheckout()
  vi.stubEnv('PERKOS_RELEASE_BUILD', JSON.stringify(build))
  const { default: config } = await import('../electron.vite.config')
  expect(config).toMatchObject({ main: { define: {
    __PERKOS_VERSION__: JSON.stringify(build.version),
    __PERKOS_COMMIT__: JSON.stringify(build.commit),
    __PERKOS_DATE__: JSON.stringify(build.date),
  } } })
})

it.each([{ shallow: 'true' }, { commit: 'unknown' }, { date: '' }, { date: '2026-99-99T15:15:00-05:00' }])(
  'rejects incomplete release metadata from %o',
  overrides => {
    mockCheckout(overrides)
    expect(() => readReleaseBuild('/release')).toThrow('requires version, commit and date')
  },
)

it('rejects a dirty checkout and detects HEAD moving during preflight', () => {
  mockCheckout({ status: '?? local-file' })
  expect(() => readReleaseBuild('/release')).toThrow('requires a clean checkout')
  git.mockReset()
  mockCheckout({ head: 'e'.repeat(40) })
  expect(() => readReleaseBuild('/release')).toThrow('checkout moved')
})

it.each([{ version: '0.0.1' }, { commit: 'e'.repeat(40) }, { date: '2026-11-27T20:16:00Z' }])(
  'fails the Electron build when the release metadata disagrees on %o',
  async change => {
    mockCheckout()
    vi.stubEnv('PERKOS_RELEASE_BUILD', JSON.stringify({ ...build, ...change }))
    await expect(import('../electron.vite.config')).rejects.toThrow('does not match the build checkout')
  },
)
