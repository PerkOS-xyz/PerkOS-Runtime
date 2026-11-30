export const SHOT_MANIFEST = '.perkos/proof/shots.json'
export const SHOT_MANIFEST_DIR = '.perkos/proof/shots'
export const MAX_SHOTS = 8

export function isShotManifestPath(path: unknown): boolean {
  return typeof path === 'string' && (path === SHOT_MANIFEST || (
    path.startsWith(SHOT_MANIFEST_DIR + '/') && !/[:\\\x00-\x1f\x7f]/.test(path)
    && !path.split('/').some(part => !part || part === '.' || part === '..')
  ))
}

/** Read each side independently and keep the first occurrence of each shot in input order. */
export function unionShotManifests(sides: string[]): string | undefined {
  const entries = new Set<string>()
  for (const side of sides) {
    let list: unknown
    try { list = JSON.parse(side) } catch { return undefined }
    if (!Array.isArray(list)) return undefined
    for (const entry of list) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined
      entries.add(JSON.stringify(entry, (_key, value) =>
        value !== null && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
          : value))
    }
  }
  return entries.size === 0 ? '[]\n' : `[\n  ${[...entries].join(',\n  ')}\n]\n`
}
