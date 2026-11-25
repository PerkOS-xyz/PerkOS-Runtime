import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parsePluginManifest, parsePluginsLock, PLUGIN_CATALOGUE_SOURCE } from '../../../shared/plugin-api'
import type { PluginManifest, VerifiedPluginPin } from '../../../shared/plugin-api'
import { extractPluginArchive, MAX_MANIFEST_BYTES } from './archive'

const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 60_000
const ASSET_HOSTS = new Set(['https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com'])

interface CachedPlugin {
  directory: string
  manifest: PluginManifest
}

type PluginResolution =
  | ({ status: 'available'; id: string; version: string; sha256: string } & CachedPlugin)
  | { status: 'unavailable'; id: string; version: string; reason: string }

const inFlight = new Map<string, Promise<CachedPlugin>>()

async function downloadRelease(tag: string, target: string, digest: string, request: typeof fetch): Promise<void> {
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
  const url = PLUGIN_CATALOGUE_SOURCE + '/releases/download/' + tag + '/plugin.zip'
  let response = await request(url, { redirect: 'manual', signal })
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel()
    const location = response.headers.get('location')
    if (!location) throw new Error('Missing release asset redirect location')
    const redirect = new URL(location, url)
    if (!ASSET_HOSTS.has(redirect.origin) || redirect.username || redirect.password) {
      throw new Error('Unexpected release asset redirect')
    }
    response = await request(redirect, { redirect: 'manual', signal })
  }
  if (!response.ok || response.status !== 200 || !response.body) {
    await response.body?.cancel()
    if (response.status === 404) throw new Error('Release or plugin.zip asset is missing for ' + tag)
    throw new Error('Could not download plugin.zip for ' + tag + ' (HTTP ' + response.status + ')')
  }
  if (Number(response.headers.get('content-length')) > MAX_DOWNLOAD_BYTES) {
    await response.body.cancel()
    throw new Error('plugin.zip exceeds the download size limit')
  }

  const hash = createHash('sha256')
  // The fetch and Node stream declarations differ on BYOB typing for the same runtime stream.
  const body = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
  await pipeline(body, async function* (chunks) {
    let bytes = 0
    for await (const chunk of chunks) {
      bytes += chunk.length
      if (bytes > MAX_DOWNLOAD_BYTES) throw new Error('plugin.zip exceeds the download size limit')
      hash.update(chunk)
      yield chunk
    }
  }, createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal })
  if (hash.digest('hex') !== digest) throw new Error('plugin.zip SHA-256 mismatch for ' + tag)
}

async function readCachedPlugin(directory: string, id: string, version: string): Promise<CachedPlugin> {
  const path = join(directory, 'plugin.json')
  const info = await lstat(path)
  if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) throw new Error('Invalid root plugin.json')
  const manifest = parsePluginManifest(await readFile(path, 'utf8'))
  if (manifest.id !== id || manifest.version !== version) {
    throw new Error('plugin.json ID or version does not match the desk pin')
  }
  return { directory, manifest }
}

async function cacheHit(directory: string, id: string, version: string): Promise<CachedPlugin | undefined> {
  try {
    if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid plugin cache directory')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return readCachedPlugin(directory, id, version)
}

async function resolveRelease(
  directory: string, parent: string, id: string, pin: VerifiedPluginPin, request: typeof fetch,
): Promise<CachedPlugin> {
  const cached = await cacheHit(directory, id, pin.version)
  if (cached) return cached

  await mkdir(parent, { recursive: true, mode: 0o700 })
  const stage = await mkdtemp(join(parent, '.staging-'))
  try {
    const archive = join(stage, 'plugin.zip')
    const tag = id + '@' + encodeURIComponent(pin.version)
    await downloadRelease(tag, archive, pin.sha256, request)

    const extracted = join(stage, 'files')
    try {
      await extractPluginArchive(archive, extracted)
    } catch (error) {
      throw new Error('Invalid plugin.zip: ' + errorMessage(error), { cause: error })
    }
    const { manifest } = await readCachedPlugin(extracted, id, pin.version)
    try {
      await rename(extracted, directory)
    } catch (error) {
      // Another Runtime process may have published this cache entry while we staged it.
      const winner = await cacheHit(directory, id, pin.version)
      if (winner) return winner
      throw error
    }
    return { directory, manifest }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 'The plugin download timed out'
  }
  return error instanceof Error ? error.message : String(error)
}

/** Resolve a desk's lock into the shared cache beneath the Runtime data directory. */
export async function resolveDeskPlugins(
  dataDir: string, lockJson: string | undefined, request: typeof fetch = fetch,
): Promise<PluginResolution[]> {
  if (lockJson === undefined) return []
  const { plugins } = parsePluginsLock(lockJson)
  return Promise.all(Object.entries(plugins).map(async ([id, pin]): Promise<PluginResolution> => {
    if (typeof pin === 'string') {
      return { status: 'unavailable', id, version: pin, reason: 'Desk pin is missing a SHA-256 digest' }
    }

    const { version, sha256 } = pin
    const parent = resolve(dataDir, 'plugin-cache', id, version)
    const directory = join(parent, sha256)
    try {
      let pending = inFlight.get(directory)
      if (!pending) {
        pending = resolveRelease(directory, parent, id, pin, request).finally(() => inFlight.delete(directory))
        inFlight.set(directory, pending)
      }
      return { status: 'available', id, version, sha256, ...await pending }
    } catch (error) {
      return { status: 'unavailable', id, version, reason: errorMessage(error) }
    }
  }))
}
