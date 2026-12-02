import { basename, matchesGlob } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Project } from '../../shared/contract'
import { git } from './git'

export const DEFAULT_SENSITIVE_PATHS = [
  '.github/**', 'perkos.json', 'package.json', '**/*lock*', '**/go.sum',
  '**/vitest.config.*', '**/vitest.workspace.*', '**/vite.config.*', '**/jest.config.*',
  '**/tsconfig.json', '**/tsconfig.*.json',
  'src/main/remote.ts', 'src/main/api.ts', 'src/main/link-permission.ts', 'src/main/bridge.ts',
  'src/main/core/oplog.ts', 'src/main/core/oplog-sync.ts', 'src/main/core/nodes.ts',
  'src/main/core/node-key.ts', 'src/main/core/node-link.ts', 'src/main/core/auto-update.ts',
] as const

function workflowPath(path: string): boolean {
  return path.toLowerCase().startsWith('.github/workflows/')
}

export function sensitiveMergePath(project: Project, path: string): boolean {
  const lower = path.toLowerCase()
  return workflowPath(path) || [...DEFAULT_SENSITIVE_PATHS, ...(project.mergeSensitivePaths ?? [])]
    .some(glob => matchesGlob(lower, glob.toLowerCase()))
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function inspectSensitivePath(path: string): boolean {
  return !workflowPath(path) && ['package-lock.json', 'npm-shrinkwrap.json'].includes(basename(path))
}

export async function readSensitiveBlob(folder: string, ref: string, path: string, signal?: AbortSignal): Promise<string | undefined> {
  const entry = await git(folder, ['--literal-pathspecs', 'ls-tree', ref, '--', path], undefined, signal)
  if (entry.code !== 0 || !/^100644 blob /.test(entry.stdout)) return undefined
  const result = await git(folder, ['show', ref + ':' + path], undefined, signal)
  return result.code === 0 ? result.stdout : undefined
}

/** Check the committed blobs before applying the lockfile exception. */
export function safeSensitiveChange(path: string, before: string | undefined, after: string | undefined): boolean {
  if (before === undefined || after === undefined || !inspectSensitivePath(path)) return false
  try {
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
