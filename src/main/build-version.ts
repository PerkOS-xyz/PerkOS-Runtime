import { execFileSync } from 'node:child_process'
import { version as packageVersion } from '../../package.json'
import { parseBuildNumber } from '../shared/build-version'

/** Use the same history for main, detached builds and source-based servers. */
export function readBuildVersion(cwd: string): { version: string; commit: string; date: string } {
  const git = (...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  let commit = 'unknown'
  let date = ''
  let version = 'unknown'
  try {
    commit = git('rev-parse', 'HEAD')
    date = git('show', '-s', '--format=%cI', commit)
    if (git('rev-parse', '--is-shallow-repository') === 'false') {
      const build = parseBuildNumber(git('rev-list', '--first-parent', '--count', commit))
      if (build !== undefined) version = packageVersion.split('.').slice(0, 2).join('.') + '.' + build
    }
  } catch {
    // Source archives and machines without Git can still build.
  }
  return { version, commit, date }
}
