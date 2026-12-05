import { Buffer } from 'node:buffer'
import { writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { looksSecret } from '../../../shared/knowledge-scan'
import {
  lendingBlob, lendingBlobText, lendingCommitId, lendingDisplayPath, lendingGit, lendingSnapshot, lendingTree, withLendingObjects,
  type LendingTreeEntry,
} from './bundle'

export type LendingPatch = { unfinished: boolean } & (
  | { state: 'ready'; patch: Buffer }
  | { state: 'held'; localPatch: Buffer; reason: string }
)

const slashPath = (path: string) => path.replace(/\\+/g, '/')
const absolute = (path: string) => /^(?:\/|[a-z]:)/i.test(path)

function safeTreePath(path: string): boolean {
  return !/[\\:]/.test(path)
    && path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
}

function homePattern(home: string): RegExp {
  const escaped = slashPath(home).replace(/\/$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(escaped + '(?=/|[^\\p{L}\\p{N}_.-]|$)', process.platform === 'win32' ? 'iu' : 'u')
}

/** Resolve git symlinks using the committed tree, even when the link is dangling on this computer. */
async function linkStaysInside(dir: string, path: string, tree: Map<string, LendingTreeEntry>): Promise<boolean> {
  const pending = path.split('/').reverse()
  const resolved: string[] = []
  let followed = 0
  while (pending.length > 0) {
    const part = pending.pop()!
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (resolved.pop() === undefined) return false
      continue
    }
    const entry = tree.get([...resolved, part].join('/'))
    if (entry?.mode !== '120000') {
      if (!safeTreePath(part)) return false
      resolved.push(part)
      continue
    }
    // Bound cycles and link chains the checkout cannot resolve.
    if (++followed > 40) return false
    const target = slashPath((await lendingBlob(dir, entry)).toString())
    if (absolute(target) || target.includes('\0')) return false
    for (const component of target.split('/').reverse()) pending.push(component)
  }
  return true
}

async function patchFinding(dir: string, baseTree: string, resultTree: string, patch: Buffer, homes: string[]): Promise<string | undefined> {
  const homePatterns = homes.filter(path => path.length > 1).map(homePattern)
  const containsHome = (text: string) => homePatterns.some(pattern => pattern.test(slashPath(text)))
  const byPath = async (tree: string) => new Map((await lendingTree(dir, tree)).map(entry => [entry.path, entry]))
  const [before, after] = await Promise.all([byPath(baseTree), byPath(resultTree)])
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(path)
    const next = after.get(path)
    if (old?.object === next?.object && old?.mode === next?.mode) continue
    const label = lendingDisplayPath(path)
    if (!safeTreePath(path)) return `The patch includes a path outside the checkout (${label}).`
    const pathSecret = looksSecret(path)
    if (pathSecret) return `The patch filename contains ${pathSecret} (${label}).`
    for (const [entry, tree] of [[old, before], [next, after]] as const) {
      if (!entry || entry.mode === '160000') continue
      // Scan the blobs as well as the mail patch. Git compresses binary hunks and prefixes text hunks.
      const content = lendingBlobText(await lendingBlob(dir, entry))
      const secret = looksSecret(content)
      if (secret) return `The patch includes ${secret} in ${label}.`
      if (containsHome(content)) return `The patch includes a lender home path in ${label}.`
      if (entry.mode === '120000' && !await linkStaysInside(dir, path, tree)) {
        return `The patch includes a link outside the checkout in ${label}.`
      }
    }
  }
  // Git's structural SHA-256 object IDs are not private keys.
  const text = patch.toString('utf8').replace(/^From [a-f\d]{64} (?=Mon Sep 17 00:00:00 2001$)|^index [a-f\d]{64}\.\.[a-f\d]{64}(?= |$)|^[-+]Subproject commit [a-f\d]{64}$/gm, '')
  const secret = looksSecret(text)
  if (secret) return `The patch includes ${secret}.`
  if (containsHome(text)) return 'The patch includes a lender home path.'
}

type PatchOptions = { unfinished?: boolean; lenderHomes?: string[] }

async function formatLendingPatch(dir: string, base: string, resultTree: string, maxPatchBytes: number, {
  unfinished = false, lenderHomes = [],
}: PatchOptions): Promise<LendingPatch> {
  const baseTree = (await lendingGit(dir, ['rev-parse', '--verify', base + '^{tree}'])).toString().trim()
  if (baseTree === resultTree) return { state: 'ready', patch: Buffer.alloc(0), unfinished }
  const snapshot = await lendingSnapshot(dir, resultTree, unfinished ? 'Unfinished lending task' : 'Lending task changes', base)
  const patch = await lendingGit(dir, [
    'format-patch', '--stdout', '--binary', '--no-renames', '--no-ext-diff', '--no-textconv',
    '--no-stat', '--no-signature', '--no-notes', '--no-base', '--full-index', `${base}..${snapshot}`,
  ], { bytes: maxPatchBytes, artifact: 'patch' })
  const reason = await patchFinding(dir, baseTree, resultTree, patch, [homedir(), '/work/home', ...lenderHomes])
  return reason ? { state: 'held', localPatch: patch, reason, unfinished } : { state: 'ready', patch, unfinished }
}

/** Export the net committed changes from a quiescent, trusted checkout. Snapshot unfinished work before calling. */
export async function createLendingPatch(checkout: string, base: string, maxPatchBytes: number,
  options: PatchOptions = {}): Promise<LendingPatch> {
  lendingCommitId(base)
  const head = (await lendingGit(checkout, ['rev-parse', '--verify', 'HEAD^{commit}'])).toString().trim()
  return withLendingObjects(checkout, async dir => {
    await lendingGit(dir, ['merge-base', '--is-ancestor', base, head])
    const resultTree = (await lendingGit(dir, ['rev-parse', '--verify', head + '^{tree}'])).toString().trim()
    return formatLendingPatch(dir, base, resultTree, maxPatchBytes, options)
  })
}

/** Apply a proposed patch to a temporary index and scan the result before using it in a checkout. */
export async function normalizeLendingPatch(repository: string, base: string, candidate: Buffer, maxPatchBytes: number,
  options: PatchOptions = {}): Promise<LendingPatch> {
  lendingCommitId(base)
  if (candidate.length > maxPatchBytes) throw new Error('The patch exceeds the grant’s patch limit.')
  const proposed = Buffer.from(candidate)
  return withLendingObjects(repository, async dir => {
    await lendingGit(dir, ['read-tree', base + '^{commit}'])
    const file = join(dir, 'candidate.patch')
    await writeFile(file, proposed, { mode: 0o600 })
    await lendingGit(dir, ['apply', '--cached', '--binary', file])
    const resultTree = (await lendingGit(dir, ['write-tree'])).toString().trim()
    return formatLendingPatch(dir, base, resultTree, maxPatchBytes, options)
  })
}
