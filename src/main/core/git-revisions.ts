import { timed } from './perf'

const TTL_MS = 10_000
type Result = { code: number | null; stdout: string; stderr: string }
type Options = { signal?: AbortSignal; timeoutMs?: number; maxBuffer?: number }
type Read = Options & { result: Promise<Result>; expires: number; settled?: Result }
type Repository = { mutable: Map<string, Read[]>; fixed: Map<string, Read[]>; writes: number }
const repositories = new Map<string, Repository>()
let unknownWrites = 0

function repository(path: string): Repository {
  const entry = repositories.get(path) ?? { mutable: new Map(), fixed: new Map(), writes: 0 }
  repositories.delete(path)
  repositories.set(path, entry)
  if (repositories.size > 256) {
    for (const [key, value] of repositories) {
      if (value.writes || key === path) continue
      repositories.delete(key)
      break
    }
  }
  return entry
}

const writers = new Set([
  'am', 'branch', 'checkout', 'cherry-pick', 'clone', 'commit', 'fetch', 'init', 'merge', 'pack-refs', 'pull',
  'push', 'rebase', 'replace', 'reset', 'revert', 'stash', 'switch', 'symbolic-ref', 'tag', 'update-ref', 'worktree',
])

export async function withRefMutation<T>(repositoryPath: () => string | undefined, args: readonly string[], run: () => Promise<T>): Promise<T> {
  if (!writers.has(args[0] ?? '') || args[0] === 'branch' && args[1] === '--show-current'
    || args[0] === 'worktree' && args[1] === 'list'
    || args[0] === 'symbolic-ref' && !args.includes('--delete') && args.slice(1).filter(arg => !arg.startsWith('-')).length === 1) return run()
  const path = repositoryPath()
  if (path === undefined) unknownWrites += 1
  const entries = path ? [repository(path)] : [...repositories.values()]
  for (const entry of entries) {
    entry.mutable = new Map()
    entry.writes += 1
  }
  try { return await run() }
  finally {
    for (const entry of entries) {
      entry.mutable = new Map()
      entry.writes -= 1
    }
    if (path === undefined) {
      unknownWrites -= 1
      for (const entry of repositories.values()) entry.mutable = new Map()
    }
  }
}

const fullId = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i
const revision = /^(?:HEAD(?:\^\{commit\})?|refs\/(?:heads|remotes)\/[\w./@+-]+(?:\^\{commit\})?|(?:[a-f\d]{40}|[a-f\d]{64})(?:\^\{(?:tree|commit)\}|\^[12])?)$/i
const metadata = new Set(['--is-inside-work-tree', '--show-toplevel', '--git-common-dir', '--absolute-git-dir'])

export async function readRevision(path: string, scope: string, args: readonly string[], options: Options, run: () => Promise<Result>): Promise<Result> {
  const ref = args.at(-1) ?? ''
  if (!(args.length === 2 && metadata.has(ref))
    && !(revision.test(ref) && args.slice(1, -1).every(arg => ['--verify', '--quiet', '-q'].includes(arg)))) return run()
  const fixed = fullId.test(ref)
  const key = JSON.stringify([scope, args])
  for (;;) {
    if (options.signal?.aborted) return run()
    const repo = repository(path)
    const cache = fixed ? repo.fixed : repo.mutable
    if (!fixed && (repo.writes || unknownWrites)) {
      const result = await run()
      if (cache === repo.mutable || options.signal?.aborted) return result
      continue
    }
    const existing = (cache.get(key) ?? []).filter(read => !read.settled || read.expires > performance.now())
    const answer = existing.find(read => read.settled)?.settled
    if (answer) return timed('git.rev-parse.cache-hit', () => ({ ...answer }))
    let pending = existing.find(read => read.signal === options.signal && read.timeoutMs === options.timeoutMs && read.maxBuffer === options.maxBuffer)
    if (!pending) {
      const expires = fixed ? Infinity : performance.now() + TTL_MS
      const read: Read = { ...options, expires, result: run() }
      read.result = read.result.then(result => {
        if (result.stderr === '' && (result.code === 0 || result.code === 1 && args.includes('--quiet'))) {
          if (!fixed || result.code === 0 && result.stdout.trim().toLowerCase() === ref.toLowerCase()) read.settled = { ...result }
        }
        return result
      }).finally(() => {
        const remaining = cache.get(key)?.filter(item => item !== read && (!read.settled || !item.settled)) ?? []
        if (read.settled) remaining.push(read)
        if (remaining.length) cache.set(key, remaining)
        else cache.delete(key)
      })
      pending = read
      cache.set(key, [...existing, read])
      if (cache.size > 512) {
        for (const [oldKey, oldReads] of cache) {
          if (oldReads.every(item => item.settled)) {
            cache.delete(oldKey)
            break
          }
        }
      }
    }
    const result = await pending.result
    // A writer that raced this command may have changed its answer before it returned.
    if (fixed || cache === repositories.get(path)?.mutable || options.signal?.aborted) return { ...result }
  }
}
