import { matchesGlob } from 'node:path'
import type { UpdateRelease } from '../../shared/contract'
import { updateCommitPattern } from '../../shared/update-release'
import { DEFAULT_SENSITIVE_PATHS } from './merge-sensitive'
import { hostGithub } from './git'

const runtimeRepository = 'perkos-xyz/perkos-runtime'
const workflow = '.github/workflows/main-full-checks.yml'
const retryMs = 15 * 60_000

function matchesRun(value: unknown, release: UpdateRelease): boolean {
  if (value === null || typeof value !== 'object') return false
  const run = value as {
    head_sha?: unknown; head_branch?: unknown; event?: unknown; status?: unknown; conclusion?: unknown; path?: unknown
    repository?: { full_name?: string }; head_repository?: { full_name?: string }
  }
  return run.head_sha === release.commit && run.head_branch === 'main' && run.event === 'schedule'
    && run.status === 'completed' && run.conclusion === 'success' && run.path === workflow
    && run.repository?.full_name?.toLowerCase() === release.repository
    && run.head_repository?.full_name?.toLowerCase() === release.repository
}

/** External merges can reuse an official full check of the installed repository's exact main commit.
 * The installed check definition and protected code still need the normal approval whenever they change.
 */
export function scheduledMainChecks(git: (args: string[]) => Promise<string>, github = hostGithub) {
  let cached: { before: string; commit: string; accepted: boolean; retryAt: number } | undefined
  return async (before: string, release: UpdateRelease): Promise<boolean> => {
    if (release.repository !== runtimeRepository || !updateCommitPattern.test(before) || !updateCommitPattern.test(release.commit)) return false
    if (cached?.before === before && cached.commit === release.commit && Date.now() < cached.retryAt) return cached.accepted
    let accepted = false
    try {
      const changed = await git(['diff', '--no-renames', '--name-only', '-z', before, release.commit, '--'])
      const protectedPath = (path: string) => DEFAULT_SENSITIVE_PATHS.some(glob => matchesGlob(path.toLowerCase(), glob.toLowerCase()))
      if (!changed.split('\0').some(protectedPath)) {
        const installedWorkflow = await git(['rev-parse', `${before}:${workflow}`])
        if (updateCommitPattern.test(installedWorkflow) && installedWorkflow === await git(['rev-parse', `${release.commit}:${workflow}`])) {
          const query = 'branch=main&event=schedule&status=success&per_page=5&head_sha=' + release.commit
          const payload = JSON.parse(await github(['api', `repos/${runtimeRepository}/actions/workflows/main-full-checks.yml/runs?${query}`])) as { workflow_runs?: unknown[] }
          accepted = Array.isArray(payload.workflow_runs) && payload.workflow_runs.some(run => matchesRun(run, release))
        }
      }
    } catch {
      // Unknown or unavailable evidence retains the ordinary human approval.
    }
    cached = { before, commit: release.commit, accepted, retryAt: Date.now() + retryMs }
    return accepted
  }
}
