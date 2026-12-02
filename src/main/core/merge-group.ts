import { measureMergePhase } from './merge-telemetry'
import type { CheckCache } from './check-cache'
import { checkLine, type CheckTurn } from './check-line'
import { git } from './git'
import { checkJournal, runChecks, type Check, type CheckFinished } from './proof'
import { makeMergeTemp, removeMergeTemp } from './run-temp'
import { isSafeSetup, runWorktreeSetup } from './worktree-setup'

export interface MergeChain {
  commit: string
  tree: string
  heads: string[]
}

export const MERGE_TRAIN_MAX = 4

export interface MergeTrainCandidate extends MergeChain {
  parent: string
}

export interface MergeTestCount {
  suite: string
  total: number
}

export interface MergeTrainCheck {
  candidate: MergeTrainCandidate
  computer: string
  result: 'passed' | 'checks-failed' | undefined
  testCount?: MergeTestCount
}

/** Build an ordered chain of merge commits in the object store. */
export async function mergeChain(
  folder: string,
  base: string,
  heads: readonly string[],
  options?: { skipConflicts?: boolean; signal?: AbortSignal; onConflict?: (head: string, files: string[]) => void;
    onMerged?: (candidate: MergeTrainCandidate) => void },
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

    const merged = await run(['merge-tree', '--write-tree', '--name-only', '-z', '--', commit, head])
    if (signal?.aborted) return undefined
    if (merged.code !== 0) {
      if (merged.code === 1) options?.onConflict?.(head, merged.stdout.split('\0\0', 1)[0]!.split('\0').slice(1).filter(Boolean))
      if (skipConflicts && merged.code === 1) continue
      return undefined
    }

    const nextTree = merged.stdout.split('\0', 1)[0]!.trim()
    const next = await run([
      '-c', 'user.name=PerkOS', '-c', 'user.email=merge-check@perkos.invalid',
      'commit-tree', nextTree, '-p', commit, '-p', head, '-m', 'PerkOS combined check',
    ])
    if (next.code !== 0) return undefined
    const parent = commit
    commit = next.stdout.trim()
    tree = nextTree
    mergedHeads.push(head)
    options?.onMerged?.({ parent, commit, tree, heads: [...mergedHeads] })
  }

  return signal?.aborted ? undefined : { commit, tree, heads: mergedHeads }
}

/** Verify that the remaining merges reproduce the checked tree in order. */
export async function groupCovers(
  folder: string,
  group: { heads: readonly string[]; tree: string },
  base: string,
  head: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const index = group.heads.indexOf(head)
  if (index === -1 || signal?.aborted) return false

  try {
    for (const earlier of group.heads.slice(0, index)) {
      const ancestor = await git(folder, ['merge-base', '--is-ancestor', '--', earlier, base], undefined, signal)
      if (ancestor.code !== 0 || signal?.aborted) return false
    }

    const chain = await mergeChain(folder, base, group.heads.slice(index), { signal })
    return !signal?.aborted && chain?.heads[0] === head && chain.tree === group.tree
  } catch {
    return false
  }
}

export async function checkGroup(input: {
  folder: string
  projectRoot: string
  base: string
  chain: MergeChain
  checks: Check[]
  full: boolean
  checkMinutes?: number
  cache?: CheckCache
  turn: CheckTurn
  onFinished?: CheckFinished
  onExecution?: Parameters<typeof runChecks>[0]['onExecution']
}): Promise<boolean> {
  const { folder, projectRoot, base, chain, checks, full, checkMinutes, cache, turn } = input
  const { signal, log, fields } = turn
  signal?.throwIfAborted()
  const candidate = { base, head: chain.heads[0], tree: chain.tree, scope: 'group' as const }
  const temporary = await makeMergeTemp('perkos-merge-group-')
  try {
    if (!await measureMergePhase(turn, 'checkout', candidate, async () => {
      const added = await git(folder, ['worktree', 'add', '--detach', temporary, chain.commit], undefined, signal)
      signal?.throwIfAborted()
      return added.code === 0
    })) return false

    return await checkLine.run({ ...turn, kind: 'merge' }, async ({ workers }) => {
      const journal = (phase: 'setup' | 'merge') => checkJournal(log, fields ?? {}, { kind: 'merge', phase, tree: chain.tree })
      const setup = await runWorktreeSetup({
        projectRoot, worktreePath: temporary, signal, implicitNpm: true, reportMode: true, allow: cmd => full || isSafeSetup(cmd), onFinished: journal('setup'),
      })
      signal?.throwIfAborted()
      if (setup === 'skipped') return false

      const results = await runChecks({
        folder: temporary, base, checks, full, workers, measureWorkers: true, signal, cache, proofProducer: 'group', fresh: input.onFinished !== undefined, expectedTree: chain.tree,
        retryUntouchedInPlace: false, checkMinutes, onExecution: input.onExecution, onFinished: (...args) => {
          journal('merge')(...args)
          input.onFinished?.(...args)
        },
      })
      signal?.throwIfAborted()
      if (results.length !== checks.length || !results.every(check => check.status === 'passed')) return false
      const indexed = await git(temporary, ['write-tree'], undefined, signal)
      if (indexed.code !== 0 || indexed.stdout.trim() !== chain.tree) return false
      return (await git(temporary, ['diff', '--quiet'], undefined, signal)).code === 0
    })
  } finally {
    await measureMergePhase(turn, 'cleanup', candidate, () =>
      removeMergeTemp(temporary, log, fields, () => git(folder, ['worktree', 'remove', '--force', temporary])))
    signal?.throwIfAborted()
  }
}
