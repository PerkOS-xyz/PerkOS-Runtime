import type { MergeGroup } from './contract'

export const MERGE_GROUP_MAX = 10

function isObjectId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 40 && value.length <= 64 && !/[^0-9a-f]/.test(value)
}

export function readMergeGroup(value: unknown): MergeGroup | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { base, heads, tree, passed, at, nodeId } = value as Record<string, unknown>
  if (!isObjectId(base) || !isObjectId(tree) || typeof passed !== 'boolean'
    || typeof at !== 'number' || !Number.isFinite(at) || typeof nodeId !== 'string' || nodeId.length === 0
    || !Array.isArray(heads) || heads.length < 2 || heads.length > MERGE_GROUP_MAX) return undefined

  const orderedHeads: unknown[] = [...heads]
  if (!orderedHeads.every(isObjectId) || new Set(orderedHeads).size !== orderedHeads.length) return undefined
  return { base, heads: orderedHeads, tree, passed, at, nodeId }
}
