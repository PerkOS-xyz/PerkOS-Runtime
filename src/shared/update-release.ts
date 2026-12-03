import type { UpdateRelease } from './contract'

export const updateCommitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const repositoryPattern = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/[a-z0-9_.-]+$/

export function readUpdateRelease(value: unknown): UpdateRelease | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return
  const { repository, commit } = value as Partial<UpdateRelease>
  if (typeof repository !== 'string' || repository.length > 150 || !repositoryPattern.test(repository)
    || ['.', '..'].includes(repository.split('/')[1]!)
    || typeof commit !== 'string' || !updateCommitPattern.test(commit)) return
  return { repository, commit }
}

export function matchesUpdateRelease(current: UpdateRelease | undefined, release: UpdateRelease): boolean {
  return current?.repository === release.repository && current.commit === release.commit
}

export function updateReleaseId(release: UpdateRelease): string {
  return `update:${release.repository}:${release.commit}`
}
