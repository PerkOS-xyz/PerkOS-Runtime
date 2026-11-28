import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Arch, type AfterPackContext, type Configuration } from 'electron-builder'
import { afterEach, expect, it, vi } from 'vitest'
import { readReleaseBuild } from '../src/main/build-version'
import { version } from '../package.json'
// @ts-expect-error The Node CLI is a JavaScript entry point without declarations.
import { checkWindowsX64, releaseTarget } from '../scripts/package-release.mjs'

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))

const config: Configuration = createRequire(import.meta.url)('../electron-builder.config.cjs')
const git = vi.mocked(execFileSync)
const build = {
  version: version.split('.').slice(0, 2).join('.') + '.1024',
  commit: '0123456789abcdef0123456789abcdef01234567',
  date: '2026-11-27T15:15:00-05:00',
}

it('stages only an unsigned per-user Windows x64 installer and keeps user data on uninstall', () => {
  expect(releaseTarget('win', 'win32', 'x64')).toMatchObject({ os: 'win', extensions: ['exe'] })
  expect(config.publish).toBeNull()
  expect(config.win).toMatchObject({ target: [{ target: 'nsis', arch: ['x64'] }], signExecutable: false })
  expect(config.nsis).toMatchObject({ oneClick: true, perMachine: false, deleteAppDataOnUninstall: false })
})

it('requires the unpacked ripgrep executable when packaging Windows x64', async () => {
  const { afterPack } = config
  if (typeof afterPack !== 'function') throw new Error('Expected an afterPack hook')

  const appOutDir = await mkdtemp(join(tmpdir(), 'perkos Windows afterPack '))
  const unpacked = join(appOutDir, 'resources', 'app.asar.unpacked')
  const ripgrepBin = join(unpacked, 'node_modules', '@vscode', 'ripgrep-win32-x64', 'bin')
  const rg = join(ripgrepBin, 'rg.exe')
  const coordinator = join(unpacked, 'out', 'coordinator')
  const context: AfterPackContext = {
    outDir: appOutDir,
    appOutDir,
    packager: {} as AfterPackContext['packager'],
    electronPlatformName: 'win32',
    arch: Arch.x64,
    targets: [],
  }

  try {
    await mkdir(ripgrepBin, { recursive: true })
    await mkdir(coordinator, { recursive: true })
    await writeFile(rg, '')
    await writeFile(join(coordinator, 'index.cjs'), '')
    expect(() => afterPack(context)).not.toThrow()

    await rm(rg)
    expect(() => afterPack(context)).toThrow(expect.objectContaining({ code: 'ENOENT', path: rg }))
  } finally {
    await rm(appOutDir, { recursive: true, force: true })
  }
})

it.each([['win', 'darwin', 'x64'], ['win', 'linux', 'x64'], ['win', 'win32', 'arm64'], ['mac', 'win32', 'x64']])(
  'refuses package:%s on %s %s', (target, platform, arch) => {
    expect(() => releaseTarget(target, platform, arch)).toThrow('x64 Node on Windows')
  },
)

it('verifies that the packaged application is a Windows x64 executable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perkos Windows package '))
  const exe = join(dir, 'PerkOS Bot.exe')
  try {
    const header = Buffer.alloc(70)
    header.write('MZ')
    header.writeUInt32LE(64, 0x3c)
    header.write('PE\0\0', 64)
    header.writeUInt16LE(0x8664, 68)
    await writeFile(exe, header)
    await expect(checkWindowsX64(exe)).resolves.toBeUndefined()
    header.writeUInt16LE(0xaa64, 68)
    await writeFile(exe, header)
    await expect(checkWindowsX64(exe)).rejects.toThrow('Windows x64 executable')
    await writeFile(exe, header.subarray(0, 65))
    await expect(checkWindowsX64(exe)).rejects.toThrow('Windows x64 executable')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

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
