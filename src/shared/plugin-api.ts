/** Wire contract shared with plugin-api/ in PerkOS-Runtime-Plugins. */
export const PLUGIN_API_VERSION = 1
export const PLUGINS_LOCK_FORMAT = 1

export interface PluginPin {
  readonly id: string
  /** Exact SemVer used in the release tag `<id>@<version>`. */
  readonly version: string
  /** Lowercase SHA-256 hex digest of the release archive. */
  readonly sha256: string
}

export interface PluginsLock {
  readonly format: typeof PLUGINS_LOCK_FORMAT
  readonly plugins: readonly PluginPin[]
}

export type PluginLicense =
  | { readonly kind: 'bundled'; readonly termsUrl: string; readonly executable: string }
  | { readonly kind: 'person-installed'; readonly termsUrl: string; readonly installUrl: string }
  | { readonly kind: 'not-allowed'; readonly reason: string }

export interface PluginInvocation {
  /** Logical name of the executable resolved by detection. */
  readonly tool: string
  readonly args: readonly string[]
}

export interface PluginProbe extends PluginInvocation {
  /** The first capture group yields the installed version from stdout. */
  readonly versionPattern: string
}

export type PluginDetection =
  | { readonly status: 'installed'; readonly version: string }
  | { readonly status: 'missing'; readonly install: Extract<PluginLicense, { kind: 'bundled' | 'person-installed' }> }
  | { readonly status: 'unavailable'; readonly reason: string }

export type PluginSeatRuntime = 'claude-code' | 'codex'

export type PluginUse =
  | { readonly kind: 'command'; readonly id: string; readonly invocation: PluginInvocation }
  | { readonly kind: 'mcp'; readonly id: string; readonly invocation: PluginInvocation; readonly runtimes: readonly PluginSeatRuntime[] }
  | { readonly kind: 'skill'; readonly path: string; readonly runtimes: readonly PluginSeatRuntime[] }

export interface PluginCapability {
  readonly id: string
  readonly use: readonly PluginUse[]
}

export type PluginSetting =
  | { readonly kind: 'env'; readonly name: string; readonly value: string }
  | { readonly kind: 'config'; readonly key: string; readonly value: string | number | boolean }

interface PluginManifestBase {
  readonly apiVersion: typeof PLUGIN_API_VERSION
  readonly id: string
  readonly version: string
}

export type PluginManifest = PluginManifestBase & (
  | {
      readonly license: Extract<PluginLicense, { kind: 'bundled' | 'person-installed' }>
      readonly detect: PluginProbe
      readonly capabilities: readonly PluginCapability[]
      readonly settings: readonly PluginSetting[]
    }
  | {
      readonly license: Extract<PluginLicense, { kind: 'not-allowed' }>
      readonly detect?: never
      readonly capabilities: readonly []
      readonly settings: readonly []
    }
)
