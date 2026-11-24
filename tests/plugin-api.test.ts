import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { classifyToolVersion, parsePluginManifest, parsePluginsLock, readPluginManifest } from '../src/shared/plugin-api'
import sdk from './fixtures/tool-plugins/sdk-required-tools.json'

function fixture(name: string): string {
  return readFileSync(new URL('./fixtures/tool-plugins/' + name, import.meta.url), 'utf8')
}

const manifest = parsePluginManifest(fixture('plugin.json'))
const cases: { blockedLicense: unknown; invalidSkillPaths: string[] } =
  JSON.parse(fixture('manifest-cases.json'))

test('reads a catalogue manifest and the Social Video desk lock', () => {
  expect(manifest.use.map(entry => entry.kind)).toEqual(['skills', 'shell'])
  expect(parsePluginsLock(fixture('plugins.lock')).plugins[manifest.id]).toBe(manifest.version)
})

test('rejects repeated pins, including escaped spellings of the same ID', () => {
  expect(() => parsePluginsLock(fixture('repeated.plugins.lock'))).toThrow(/repeated key "ffmpeg"/)
})

test('reads digest pins and requires a full lowercase SHA-256', () => {
  const source = parsePluginsLock(fixture('plugins.lock')).source
  const version = '0.1.0'
  const parse = (sha256: string | undefined) =>
    parsePluginsLock(JSON.stringify({ source, plugins: { ffmpeg: { version, sha256 } } }))
  expect(parse('a'.repeat(64)).plugins.ffmpeg).toEqual({ version, sha256: 'a'.repeat(64) })
  for (const invalid of [undefined, 'a'.repeat(63), 'G'.repeat(64), 'A'.repeat(64)]) {
    expect(() => parse(invalid)).toThrow(/lock\.plugins\.ffmpeg\.sha256/)
  }
})

test.each(cases.invalidSkillPaths)('rejects an invalid archive path %s', (file) => {
  expect(() => readPluginManifest({ ...manifest, use: [{ kind: 'skills', files: [file] }] }))
    .toThrow(/use\[0\]\.files\[0\]/)
})

test('preserves the disallowed license policy as data', () => {
  const blocked = { ...manifest, license: cases.blockedLicense }
  expect(parsePluginManifest(JSON.stringify(blocked))).toEqual(blocked)
})

test('validates use kinds, license policies, and MCP seats', () => {
  expect(() => readPluginManifest({ ...manifest, use: [{ kind: 'command' }] })).toThrow(/use\[0\]\.kind/)
  expect(() => readPluginManifest({ ...manifest, license: { policy: 'unknown', name: 'Unknown' } }))
    .toThrow(/license\.policy/)

  const server = { kind: 'mcp', id: 'server', command: manifest.detect!.probe, seats: ['codex'] }
  expect(readPluginManifest({ ...manifest, use: [server] }).use).toEqual([server])
  expect(() => readPluginManifest({ ...manifest, use: [{ ...server, seats: ['unknown'] }] }))
    .toThrow(/seats\[0\]/)
})

test('validates version ranges and probe capture groups', () => {
  expect(() => readPluginManifest({ ...manifest, runtimeApi: 'latest' })).toThrow(/runtimeApi/)
  expect(() => readPluginManifest({ ...manifest, detect: { ...manifest.detect, versionPattern: '^version' } }))
    .toThrow(/capture group/)
})

test('validates lock source, IDs, and exact release versions', () => {
  const lock = parsePluginsLock(fixture('plugins.lock'))
  expect(() => readPluginManifest({ ...manifest, id: '../ffmpeg' })).toThrow(/id/)
  expect(() => parsePluginsLock(JSON.stringify({ ...lock, plugins: { '../ffmpeg': '0.1.0' } })))
    .toThrow(/lock\.plugins key/)
  for (const version of ['latest', 'v1.2.3', '^1.2.3', '1.2', '1.2.3-01']) {
    expect(() => readPluginManifest({ ...manifest, version })).toThrow(/version/)
    expect(() => parsePluginsLock(JSON.stringify({ ...lock, plugins: { ffmpeg: version } })))
      .toThrow(/lock\.plugins\.ffmpeg/)
  }
  expect(readPluginManifest({ ...manifest, version: '1.2.3-rc.1+build.2' }).version)
    .toBe('1.2.3-rc.1+build.2')

  expect(() => parsePluginsLock(JSON.stringify({ ...lock, source: 'https://example.org/plugins' })))
    .toThrow(/lock\.source/)
  expect(() => parsePluginsLock(JSON.stringify({ ...lock, plugins: [] }))).toThrow(/lock\.plugins/)
})

test.each(sdk.cases)('matches the prerequisite SDK manifest fixture $name', ({ manifest: input, expected }) => {
  expect(expected.catalogue).toBe('accept')
  expect(parsePluginManifest(JSON.stringify(input))).toEqual(input)
})

test.each(sdk.observedVersions)('matches the prerequisite SDK version outcome for $version', ({ version, status }) => {
  const plugin = readPluginManifest(sdk.cases[0]!.manifest)
  expect(classifyToolVersion(plugin.prerequisites![0]!, version)).toMatchObject({ status })
})

test('rejects invalid and unsupported SDK prerequisite declarations before probing', () => {
  const plugin = sdk.cases[0]!.manifest
  const tool = plugin.prerequisites[0]!
  for (const [patch, field] of [
    [{ kind: 'service' }, 'kind'],
    [{ versions: { minimum: '2.0.0', before: '2.0.0' } }, 'versions.before'],
    [{ detect: { ...tool.detect, executable: './example-tool' } }, 'detect.executable'],
    [{ detect: { ...tool.detect, versionFlag: 'install' } }, 'detect.versionFlag'],
    [{ installInstructions: { android: 'Install' } }, 'installInstructions.android'],
  ] as const) {
    expect(() => readPluginManifest({ ...plugin, prerequisites: [{ ...tool, ...patch }] }))
      .toThrow('prerequisites[0].' + field)
  }
  expect(() => readPluginManifest({ ...plugin, prerequisites: [tool, tool] })).toThrow('prerequisites[1].id')
  expect(() => readPluginManifest({ ...plugin, runtimeApi: '^2.0.0' })).toThrow('runtimeApi')
  expect(() => readPluginManifest({ ...plugin, detect: manifest.detect })).toThrow('detect')
})
