/** The build number is global across manual major and minor bumps. */
export function parseBuildNumber(value: string): number | undefined {
  if (!/^[1-9]\d*$/.test(value)) return undefined
  const build = Number(value)
  return Number.isSafeInteger(build) ? build : undefined
}

export function buildNumber(version: string | undefined): number | undefined {
  const build = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.([1-9]\d*)$/.exec(version ?? '')?.[1]
  return build === undefined ? undefined : parseBuildNumber(build)
}

export function formatBuildVersion(version: string | undefined): string {
  return buildNumber(version) === undefined ? 'Version unknown' : 'v' + version
}

export function latestKnownBuild(computers: readonly { version?: string | undefined; latestBuild?: number }[]): number {
  let latest = 0
  for (const computer of computers) {
    const fetched = computer.latestBuild
    latest = Math.max(latest, buildNumber(computer.version) ?? 0)
    if (fetched !== undefined && Number.isSafeInteger(fetched)) latest = Math.max(latest, fetched)
  }
  return latest
}

export function buildStatus(version: string | undefined, latest: number): string {
  const build = buildNumber(version)
  if (build === undefined || latest < build) return 'Build status unknown'
  const behind = latest - build
  return behind === 0 ? 'Up to date' : behind + (behind === 1 ? ' build behind' : ' builds behind')
}
