import { basename, matchesGlob } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseDocument } from 'yaml'
import type { Project } from '../../shared/contract'
import { git } from './git'

export const DEFAULT_SENSITIVE_PATHS = ['.github/**', 'perkos.json', 'package.json', '**/*lock*', '**/go.sum']

export function sensitiveMergePath(project: Project, path: string): boolean {
  const lower = path.toLowerCase()
  return ['perkos.json', 'package.json', ...(project.mergeSensitivePaths ?? DEFAULT_SENSITIVE_PATHS)]
    .some(glob => matchesGlob(lower, glob.toLowerCase()))
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readOnlyPermissions(value: unknown): boolean {
  return value === 'read-all' || (record(value) && Object.values(value).every(scope => scope === 'read' || scope === 'none'))
}

function hasAmbiguousKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).some(key => key === '<<' || (keys.includes(key.toLowerCase()) && key !== key.toLowerCase()))
}

export function inspectSensitivePath(path: string): boolean {
  return /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)
    || ['package-lock.json', 'npm-shrinkwrap.json'].includes(basename(path))
}

export async function readSensitiveBlob(folder: string, ref: string, path: string, signal?: AbortSignal): Promise<string | undefined> {
  const entry = await git(folder, ['--literal-pathspecs', 'ls-tree', ref, '--', path], undefined, signal)
  if (entry.code !== 0 || !/^100644 blob /.test(entry.stdout)) return undefined
  const result = await git(folder, ['show', ref + ':' + path], undefined, signal)
  return result.code === 0 ? result.stdout : undefined
}

/** Check the committed blobs before applying either exception. */
export function safeSensitiveChange(path: string, before: string | undefined, after: string | undefined): boolean {
  if (after === undefined || !inspectSensitivePath(path)) return false
  try {
    if (path.startsWith('.github/workflows/')) {
      const document = parseDocument(after, { strict: true, uniqueKeys: true })
      if (document.errors.length || document.warnings.length) return false
      const workflow: unknown = document.toJS({ maxAliasCount: 0 })
      if (!record(workflow) || hasAmbiguousKeys(workflow, ['on', 'permissions', 'jobs'])
        || !readOnlyPermissions(workflow.permissions) || !record(workflow.jobs)) return false
      const events = workflow.on
      const pullRequestOnly = events === 'pull_request'
        || (Array.isArray(events) && events.length === 1 && events[0] === 'pull_request')
        || (record(events) && Object.keys(events).length === 1 && Object.hasOwn(events, 'pull_request'))
      return pullRequestOnly && Object.values(workflow.jobs).every(job =>
        record(job) && !hasAmbiguousKeys(job, ['permissions']) && (!Object.hasOwn(job, 'permissions') || readOnlyPermissions(job.permissions)))
    }
    if (before === undefined) return false
    const previous: unknown = JSON.parse(before)
    const next: unknown = JSON.parse(after)
    if (!record(previous) || !record(next) || (next.lockfileVersion !== 2 && next.lockfileVersion !== 3)
      || !record(previous.packages) || !record(next.packages)) return false
    const { packages: oldPackages, dependencies: oldLegacy, ...oldMetadata } = previous
    const { packages: newPackages, dependencies: newLegacy, ...newMetadata } = next
    if (!isDeepStrictEqual(oldMetadata, newMetadata)) return false
    const retained = (old: unknown, current: unknown) => current === undefined || (record(old) && record(current)
      && Object.entries(current).every(([name, value]) => Object.hasOwn(old, name) && isDeepStrictEqual(old[name], value)))
    return Object.hasOwn(next.packages, '') && retained(oldPackages, newPackages) && retained(oldLegacy, newLegacy)
  } catch {
    return false
  }
}
