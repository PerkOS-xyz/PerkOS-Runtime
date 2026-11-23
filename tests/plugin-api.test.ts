import { expectTypeOf, test } from 'vitest'
import { PLUGIN_API_VERSION, PLUGINS_LOCK_FORMAT } from '../src/shared/plugin-api'
import type { PluginDetection, PluginManifest, PluginsLock, PluginUse } from '../src/shared/plugin-api'

test('pins a release and declares its seat integrations', () => {
  const pin = { id: 'openscreen', version: '1.2.0', sha256: 'a'.repeat(64) }
  const lock = { format: PLUGINS_LOCK_FORMAT, plugins: [pin] } satisfies PluginsLock
  const invocation = { tool: 'openscreen', args: ['mcp'] } as const
  const manifest = {
    apiVersion: PLUGIN_API_VERSION,
    id: pin.id,
    version: pin.version,
    license: { kind: 'person-installed', termsUrl: 'https://example.com/terms', installUrl: 'https://example.com/install' },
    detect: { ...invocation, args: ['--version'], versionPattern: 'version (.+)' },
    capabilities: [{
      id: 'video.record-window',
      use: [{ kind: 'mcp', id: 'record', invocation, runtimes: ['claude-code', 'codex'] }]
    }],
    settings: [{ kind: 'env', name: 'OPENSCREEN_TELEMETRY', value: 'off' }]
  } satisfies PluginManifest

  expectTypeOf<typeof lock>().toExtend<PluginsLock>()
  expectTypeOf<typeof manifest>().toExtend<PluginManifest>()
  expectTypeOf<{ kind: 'mcp'; id: 'record'; invocation: typeof invocation; runtimes: ['unknown'] }>()
    .not.toExtend<PluginUse>()
})

test('disallowed tools cannot expose a probe or capabilities', () => {
  const blocked = {
    apiVersion: PLUGIN_API_VERSION,
    id: 'blocked',
    version: '1.0.0',
    license: { kind: 'not-allowed', reason: 'Distribution and use are prohibited' },
    capabilities: [],
    settings: []
  } satisfies PluginManifest

  expectTypeOf<typeof blocked>().toExtend<PluginManifest>()
  expectTypeOf<typeof blocked & { detect: { tool: string; args: []; versionPattern: string } }>()
    .not.toExtend<PluginManifest>()
  expectTypeOf<{ status: 'installed' }>().not.toExtend<PluginDetection>()
})
