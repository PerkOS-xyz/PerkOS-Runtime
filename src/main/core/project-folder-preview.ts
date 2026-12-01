import { accessSync, constants, lstatSync, readdirSync, realpathSync, statfsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, posix, win32 } from 'node:path'
import type { ProjectFolderPreview, ProjectFolderStatus, ProjectRepository } from '../../shared/contract'
import { projectWorktreeRoots } from './git'
import type { WorkFolder } from './work-folder'

const HEADROOM = 1024 ** 3
const invalidPath = 'Choose a full folder path inside this computer’s home folder using valid folder names.'

export function projectDestination(
  repository: ProjectRepository,
  requested?: string,
  home = homedir(),
  platform = process.platform,
): string {
  const windows = platform === 'win32'
  const path = windows ? win32 : posix
  const validName = (name: string) => name !== '' && name !== '.' && name !== '..' && name.toLowerCase() !== '.git'
    && !/[\u0000-\u001f/\\]/.test(name)
    && (!windows || (!/[<>:"|?*]|[ .]$/.test(name)
      && !/^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)/i.test(name)))
  if (requested === undefined) {
    if (![repository.owner, repository.name].every(validName)) throw new Error(invalidPath)
    return path.join(home, 'PerkOS', 'Projects', repository.owner, repository.name)
  }
  if (!path.isAbsolute(requested) || requested.split(windows ? /[\\/]+/ : '/').includes('..')) {
    throw new Error(invalidPath)
  }
  const relative = path.relative(home, requested)
  if (!relative || path.isAbsolute(relative) || !relative.split(path.sep).every(validName)) throw new Error(invalidPath)
  return path.join(home, relative)
}

/** Inspect each component without following links below the runtime home. */
export function inspectDestination(destination: string, home: string): { directory: string; exists: boolean } | undefined {
  const path = process.platform === 'win32' ? win32 : posix
  let directory = realpathSync(home)
  const relative = path.relative(home, destination)
  if (relative === '') return { directory, exists: true }
  if (path.isAbsolute(relative) || relative.split(path.sep).includes('..')) return undefined
  for (const name of relative.split(path.sep)) {
    const names = readdirSync(directory)
    const folded = name.normalize('NFC').toLowerCase()
    if (names.some(entry => entry !== name && entry.normalize('NFC').toLowerCase() === folded)) return undefined
    const next = path.join(directory, name)
    const entry = lstatSync(next, { throwIfNoEntry: false })
    if (entry === undefined) return { directory, exists: false }
    if (!entry.isDirectory() || !names.includes(name)) return undefined
    directory = next
  }
  return { directory, exists: true }
}

export function volumeSpace(directory: string, kind: 'destination' | 'worktrees' | 'shared', requiredBytes: number) {
  const stats = statfsSync(directory, { bigint: true })
  return { kind, path: directory, availableBytes: Number(stats.bavail * stats.bsize), requiredBytes }
}

export async function previewNewProjectFolder(
  scope: { projectId: string; nodeId: string; repository: ProjectRepository },
  requested: string | undefined,
  dataDir: string,
  checkoutStatus: (folder: string, repository: ProjectRepository) => Promise<ProjectFolderStatus>,
  workFolder?: WorkFolder,
): Promise<ProjectFolderPreview> {
  const home = homedir()
  const destination = projectDestination(scope.repository, requested, home)
  const occupied = { status: 'blocked', destination, reason: 'occupied' } as const
  const found = inspectDestination(destination, home)
  if (found === undefined) return occupied
  if (found.exists) {
    if (await checkoutStatus(found.directory, scope.repository) !== 'ready'
      || inspectDestination(destination, home)?.directory !== found.directory) return occupied
  } else {
    accessSync(found.directory, constants.W_OK | constants.X_OK)
  }

  workFolder?.assertAvailable()
  const [projectRoot] = projectWorktreeRoots(dataDir, scope.projectId, workFolder)
  const worktreeRoot = dirname(projectRoot)
  let worktrees = dirname(worktreeRoot)
  for (const path of [worktreeRoot, projectRoot]) {
    const entry = lstatSync(path, { throwIfNoEntry: false })
    if (entry === undefined) break
    if (!entry.isDirectory() || realpathSync(path) !== path) throw new Error('The task worktree path must be a directory without redirects.')
    worktrees = path
  }
  const clone = !found.exists
  const shared = clone && statSync(found.directory, { bigint: true }).dev === statSync(worktrees, { bigint: true }).dev
  const volumes = shared
    ? [volumeSpace(worktrees, 'shared', HEADROOM * 2)]
    : [volumeSpace(worktrees, 'worktrees', HEADROOM), ...(clone ? [volumeSpace(found.directory, 'destination', HEADROOM)] : [])]
  const low = volumes.filter(volume => volume.availableBytes < volume.requiredBytes)
  if (low.length > 0) return { status: 'blocked', destination, reason: 'space', volumes: low }
  return { status: 'confirm', proposal: { version: 1, ...scope, destination, action: clone ? 'clone' : 'reuse' }, volumes }
}
