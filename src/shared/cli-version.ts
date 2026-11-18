import { compare, valid } from "semver"
import type { RuntimeStatus } from "./contract"

/** Compare only versions the installed CLIs successfully reported. */
export function olderCliNotice(runtime: RuntimeStatus, computer: string, peers: Array<{ name: string; runtimes: RuntimeStatus[] }>): string | undefined {
  const version = runtime.cliVersion
  if (!version || !valid(version)) return undefined
  const candidates = peers.flatMap(peer => peer.runtimes
    .filter(other => other.id === runtime.id && other.cliVersion && valid(other.cliVersion) && compare(other.cliVersion, version) > 0)
    .map(other => ({ name: peer.name, version: other.cliVersion! })))
  const newer = candidates.sort((a, b) => compare(b.version, a.version))[0]
  return newer ? `${runtime.label} ${version} on ${computer} is older than ${newer.version} on ${newer.name}. Update it to get the newest models.` : undefined
}
