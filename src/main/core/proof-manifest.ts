export const SHOT_MANIFEST = '.perkos/proof/shots.json'
export const MAX_SHOTS = 8

/** Read each side independently, since conflict markers and partial hunks are not JSON. */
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
  return entries.size === 0 ? '[]\n' : `[\n  ${[...entries].sort().join(',\n  ')}\n]\n`
}
