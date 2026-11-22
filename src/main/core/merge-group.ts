import { git } from './git'

export interface MergeChain {
  commit: string
  tree: string
  heads: string[]
}

/** Build an ordered chain of merge commits in the object store. */
export async function mergeChain(
  folder: string,
  base: string,
  heads: readonly string[],
  options?: { skipConflicts?: boolean; signal?: AbortSignal },
): Promise<MergeChain | undefined> {
  const { skipConflicts, signal } = options ?? {}
  const run = (args: readonly string[]) => git(folder, args, undefined, signal)
  if (signal?.aborted) return undefined

  let commit = base
  const baseTree = await run(['rev-parse', '--verify', '--end-of-options', base + '^{commit}^{tree}'])
  if (baseTree.code !== 0) return undefined
  let tree = baseTree.stdout.trim()
  const mergedHeads: string[] = []

  for (const head of heads) {
    const ancestor = await run(['merge-base', '--is-ancestor', '--', head, commit])
    if (signal?.aborted) return undefined
    if (ancestor.code === 0) continue
    if (ancestor.code !== 1) {
      if (skipConflicts) continue
      return undefined
    }

    const merged = await run(['merge-tree', '--write-tree', '--', commit, head])
    if (signal?.aborted) return undefined
    if (merged.code !== 0) {
      if (skipConflicts) continue
      return undefined
    }

    const nextTree = merged.stdout.trim()
    const next = await run([
      '-c', 'user.name=PerkOS', '-c', 'user.email=merge-check@perkos.invalid',
      'commit-tree', nextTree, '-p', commit, '-p', head, '-m', 'PerkOS combined check',
    ])
    if (next.code !== 0) return undefined
    commit = next.stdout.trim()
    tree = nextTree
    mergedHeads.push(head)
  }

  return signal?.aborted ? undefined : { commit, tree, heads: mergedHeads }
}
