import type { ComputerVersion } from './contract'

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

const updateWaitLabels: Record<NonNullable<ComputerVersion['updateWaitReason']>, string> = {
  settling: 'Waiting for merges to settle',
  'merge gap': 'Updating after this merge check',
  'merge check': 'Waiting for a running merge check',
  'current work': 'Waiting for current work to finish',
  sparky: 'Waiting for Sparky’s chat',
  retry: 'Waiting to retry',
  installing: 'Installing update',
  preparing: 'Preparing update in the background',
  ready: 'Ready to restart',
  approval: 'Waiting for commit approval',
}

function builderUpdateHold(computer: ComputerVersion): string | undefined {
  if (!computer.updateDraining && computer.updateWaitReason !== 'installing') return undefined
  return `Builders held for update · ${updateWaitLabels[computer.updateWaitReason ?? 'current work']}`
}

export function computerUpdateLine(computer: ComputerVersion): string | undefined {
  if (!computer.updatingTo) return undefined
  if (computer.updatePlannedAt !== undefined) {
    const time = new Date(computer.updatePlannedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    return `Next update planned for ${time}`
  }
  return builderUpdateHold(computer)
    ?? (computer.updateWaitReason && ['preparing', 'ready', 'approval'].includes(computer.updateWaitReason) ? 'Update waiting · ' + updateWaitLabels[computer.updateWaitReason] : undefined)
    ?? (computer.updatePending ? 'Update waits for merges to settle' : 'Updating after the current runs')
}

export function forcedStartLine(until: number | undefined, now = Date.now()): string | undefined {
  if (until === undefined) return undefined
  const minutes = Math.max(1, Math.ceil((until - now) / 60_000))
  return `Starts after this computer updates (forced, about ${minutes} min)`
}

export function updateWaitLine(computer: ComputerVersion, now: number): string | undefined {
  if (!computer.updatingTo) return undefined
  const reason = computer.updateWaitReason
  const planned = computer.updatePlannedAt === undefined ? undefined : computerUpdateLine(computer)
  const progress = builderUpdateHold(computer)
    ?? (planned ? (reason === 'sparky' ? `${planned} · ${updateWaitLabels.sparky}` : planned)
      : reason ? updateWaitLabels[reason] : computerUpdateLine(computer))
  const waiting = computer.updateBlocked ? `Update blocked (${computer.updateBlocked})`
    : forcedStartLine(computer.updateForcedUntil, now) ?? progress
  if (computer.updatePendingSince === undefined) return waiting
  const minutes = Math.max(0, Math.floor((now - computer.updatePendingSince) / 60_000))
  return `Update waiting ${minutes < 1 ? 'less than 1 min' : `${minutes} min`} · ${waiting}`
}

export function waitingBuildLine(computer: ComputerVersion, latest: number, now: number): string | undefined {
  const build = buildNumber(computer.version)
  if (build === undefined || build >= latest) return undefined
  const wait = updateWaitLine(computer, now)
  return wait === undefined ? undefined : `This computer is ${buildStatus(computer.version, latest)} · ${wait}`
}
