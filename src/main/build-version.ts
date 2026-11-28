import { execFileSync } from 'node:child_process'
import { version as packageVersion } from '../../package.json'
import { buildNumber, parseBuildNumber } from '../shared/build-version'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
}

/** Use the same history for main, detached builds and source-based servers. */
export function readBuildVersion(cwd: string): { version: string; commit: string; date: string } {
  let commit = 'unknown'
  let date = ''
  let version = 'unknown'
  try {
    commit = git(cwd, 'rev-parse', 'HEAD')
    date = git(cwd, 'show', '-s', '--format=%cI', commit)
    if (git(cwd, 'rev-parse', '--is-shallow-repository') === 'false') {
      const build = parseBuildNumber(git(cwd, 'rev-list', '--first-parent', '--count', commit))
      if (build !== undefined) version = packageVersion.split('.').slice(0, 2).join('.') + '.' + build
    }
  } catch {
    // Source archives and machines without Git can still build.
  }
  return { version, commit, date }
}

export function readReleaseBuild(cwd: string, expected?: string): ReturnType<typeof readBuildVersion> {
  const build = readBuildVersion(cwd)
  if (buildNumber(build.version) === undefined || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(build.commit)
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(build.date) || !Number.isFinite(Date.parse(build.date))) {
    throw new Error('Release packaging requires version, commit and date from a checkout with full history.')
  }
  if (expected !== undefined && JSON.stringify(build) !== expected) {
    throw new Error('Release metadata does not match the build checkout.')
  }
  if (git(cwd, '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none')) {
    throw new Error('Release packaging requires a clean checkout so the commit identifies the packaged source.')
  }
  if (git(cwd, 'rev-parse', 'HEAD') !== build.commit) {
    throw new Error('The build checkout moved while verifying release metadata.')
  }
  return build
}
