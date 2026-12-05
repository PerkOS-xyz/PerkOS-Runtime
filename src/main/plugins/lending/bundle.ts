import { Buffer, constants, isUtf8 } from 'node:buffer'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { devNull } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { looksSecret } from '../../../shared/knowledge-scan'
import { findCli } from '../../core/cli'
import { makeTemp } from '../../core/run-temp'

const exec = promisify(execFile)
const baseRef = 'refs/heads/lending-base'
const objectId = /^(?:[a-f\d]{40}|[a-f\d]{64})$/
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export type BundleSubmission = { bundleHash: string; bundleBytes: number }
export type LendingBundle = BundleSubmission & { bytes: Buffer }
export const encodedArtifactBytes = (bytes: number): number => 4 * Math.ceil(bytes / 3)

export function verifyLendingBundle(bytes: Buffer, submitted: BundleSubmission, maxBundleBytes: number): void {
  if (bytes.length > maxBundleBytes) throw limitError('bundle')
  if (bytes.length !== submitted.bundleBytes || sha256(bytes) !== submitted.bundleHash) {
    throw new Error('The bundle does not match the submitted hash and size.')
  }
}

type ByteLimit = { bytes: number; artifact: 'bundle' | 'patch' }
const limitError = (artifact: ByteLimit['artifact']) => new Error(`The ${artifact} exceeds the grant’s ${artifact} limit.`)

/** Local object operations with no login, user Git config, hooks, or network. */
export async function lendingGit(cwd: string, args: string[], limit?: ByteLimit): Promise<Buffer> {
  const binary = findCli('git') ?? 'git'
  try {
    const { stdout } = await exec(binary, [
      '-c', `core.hooksPath=${devNull}`, '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', ...args,
    ], {
      cwd, encoding: 'buffer', timeout: 30_000, maxBuffer: limit?.bytes ?? constants.MAX_STRING_LENGTH,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_ATTR_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
        GIT_AUTHOR_NAME: 'PerkOS Lending', GIT_AUTHOR_EMAIL: 'lending@perkos.invalid',
        GIT_COMMITTER_NAME: 'PerkOS Lending', GIT_COMMITTER_EMAIL: 'lending@perkos.invalid',
        GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
      },
    })
    return stdout
  } catch (error) {
    if (limit && (error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw limitError(limit.artifact)
    }
    // Git errors can contain local paths, file contents or configuration values.
    throw new Error(`Git could not complete the lending ${args[0]} operation.`)
  }
}

async function withTemp<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await makeTemp('perkos-lending-')
  try { return await work(dir) }
  finally { await rm(dir, { recursive: true, force: true }) }
}

/** Work with a trusted repository's objects without changing its refs, index or object store. */
export async function withLendingObjects<T>(repository: string, work: (dir: string) => Promise<T>): Promise<T> {
  const format = (await lendingGit(repository, ['rev-parse', '--show-object-format'])).toString().trim()
  const objects = (await lendingGit(repository, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']))
    .toString().replace(/\r?\n$/, '')
  if (/[\r\n]/.test(objects) || (format !== 'sha1' && format !== 'sha256')) {
    throw new Error('The lending repository has an unsupported object store.')
  }
  return withTemp(async dir => {
    await lendingGit(dir, ['init', '--bare', '--template=', '--object-format=' + format])
    await writeFile(join(dir, 'objects', 'info', 'alternates'), objects + '\n')
    return work(dir)
  })
}

export function lendingCommitId(commit: string): string {
  if (!objectId.test(commit)) throw new Error('A full Git commit ID is required for lending.')
  return commit
}

export async function lendingSnapshot(dir: string, tree: string, message: string, parent?: string): Promise<string> {
  return (await lendingGit(dir, ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message]))
    .toString().trim()
}

export type LendingTreeEntry = { path: string; mode: string; object: string }

export async function lendingTree(dir: string, tree: string): Promise<LendingTreeEntry[]> {
  const listing = await lendingGit(dir, ['ls-tree', '-rz', '--full-tree', tree])
  if (!isUtf8(listing)) throw new Error('The lending tree contains a filename that is not UTF-8.')
  return listing.toString().split('\0').filter(Boolean).map(record => {
    const tab = record.indexOf('\t')
    const [mode, , object] = record.slice(0, tab).split(' ')
    if (tab < 0 || !mode || !object || !objectId.test(object)) throw new Error('Git returned an invalid lending tree.')
    return { path: record.slice(tab + 1), mode, object }
  })
}

export const lendingBlob = (dir: string, entry: LendingTreeEntry): Promise<Buffer> =>
  lendingGit(dir, ['cat-file', 'blob', entry.object])

export function lendingBlobText(blob: Buffer): string {
  const raw = blob.toString('utf8').replace(/^\uFEFF/, '')
  if (blob[0] === 0xff && blob[1] === 0xfe) return raw + '\n' + blob.toString('utf16le', 2)
  if (blob[0] === 0xfe && blob[1] === 0xff && blob.length % 2 === 0) {
    return raw + '\n' + Buffer.from(blob.subarray(2)).swap16().toString('utf16le')
  }
  return raw
}

export function lendingDisplayPath(path: string): string {
  return looksSecret(path) ? '[redacted path]' : JSON.stringify(path)
}

/** Export just the tracked tree at the task base, with a synthetic root commit. */
export async function createLendingBundle(repository: string, base: string, maxBundleBytes: number): Promise<LendingBundle> {
  lendingCommitId(base)
  return withLendingObjects(repository, async dir => {
    const type = (await lendingGit(dir, ['cat-file', '-t', base])).toString().trim()
    if (type !== 'commit') throw new Error('The lending base must be a Git commit.')
    const tree = (await lendingGit(dir, ['rev-parse', '--verify', base + '^{tree}'])).toString().trim()
    const snapshot = await lendingSnapshot(dir, tree, 'Lending task base')
    await lendingGit(dir, ['update-ref', baseRef, snapshot])
    const bytes = await lendingGit(dir, ['bundle', 'create', '-', baseRef], { bytes: maxBundleBytes, artifact: 'bundle' })
    if (bytes.length > maxBundleBytes) throw limitError('bundle')
    const scanned = new Set<string>()
    for (const entry of await lendingTree(dir, tree)) {
      let reason = looksSecret(entry.path)
      if (!reason && entry.mode !== '160000' && !scanned.has(entry.object)) {
        reason = looksSecret(lendingBlobText(await lendingBlob(dir, entry)))
        scanned.add(entry.object)
      }
      if (reason) throw new Error(`The bundle file ${lendingDisplayPath(entry.path)} contains ${reason}.`)
    }
    return { bytes, bundleHash: sha256(bytes), bundleBytes: bytes.length }
  })
}

/** Verify lend.submit's metadata, then create a fresh checkout and return its local base commit. */
export async function unpackLendingBundle(bytes: Buffer, submitted: BundleSubmission, maxBundleBytes: number,
  checkout: string): Promise<string> {
  const verified = Buffer.from(bytes)
  verifyLendingBundle(verified, submitted, maxBundleBytes)
  return withTemp(async dir => {
    const file = join(dir, 'base.bundle')
    await writeFile(file, verified, { mode: 0o600 })
    const heads = (await lendingGit(dir, ['bundle', 'list-heads', file])).toString().trim()
    const [base, ref, extra] = heads.split(/\s+/)
    if (!base || !objectId.test(base) || ref !== baseRef || extra !== undefined) {
      throw new Error('The lending bundle must have one base reference.')
    }
    await mkdir(checkout)
    try {
      await lendingGit(checkout, ['init', '--template=', '--object-format=' + (base.length === 64 ? 'sha256' : 'sha1')])
      await lendingGit(checkout, ['bundle', 'unbundle', file])
      const unreachable = await lendingGit(checkout, ['fsck', '--strict', '--no-reflogs', '--unreachable', base])
      if (unreachable.length > 0) throw new Error('The lending bundle must contain only objects from the base tree.')
      const root = (await lendingGit(checkout, ['rev-list', '--parents', '--max-count=1', base])).toString().trim()
      if (root !== base) throw new Error('The lending bundle must have a single root commit.')
      await lendingGit(checkout, ['checkout', '--detach', '--no-recurse-submodules', base])
      return base
    } catch (error) {
      await rm(checkout, { recursive: true, force: true })
      throw error
    }
  })
}
