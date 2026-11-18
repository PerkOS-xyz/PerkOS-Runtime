export const ROUTING_VERSION = 1

export interface RouterStatus {
  version: typeof ROUTING_VERSION
  at: number
  nodeId: string
  name: string
  stopped: boolean
  updating: boolean
  updatePending: boolean
  takes: boolean
  limit: number
  working: number
  queued: number
  load?: { cpuBusy: number; at: number }
  builders: Array<{ id: string; name: string; runtime: string; free: boolean; idleSince?: number }>
  projects: Record<string, { folder: boolean; held: boolean; builders: string[] }>
}

type Builder = Omit<RouterStatus['builders'][number], 'name'>
type BuilderRule = 'wanted' | 'runtime' | 'free' | 'idle' | 'id'

export function pickBuilder<T extends Builder>(
  builders: readonly T[],
  want: { agentId?: string; runtime?: string } = {},
): { builder: T; rule: BuilderRule } | undefined {
  const wanted = builders.find(builder => builder.free && builder.id === want.agentId)
  if (wanted !== undefined) return { builder: wanted, rule: 'wanted' }

  let candidates = builders
  const runtime = candidates.filter(builder => builder.free && builder.runtime === want.runtime)
  if (runtime.length === 1) return { builder: runtime[0]!, rule: 'runtime' }
  if (runtime.length > 1) candidates = runtime

  const free = candidates.filter(builder => builder.free)
  if (free.length === 1 && candidates.length > 1) return { builder: free[0]!, rule: 'free' }
  if (free.length > 0) candidates = free

  const idleSince = (builder: Builder): number => builder.idleSince ?? -Infinity
  const oldest = candidates.reduce((earliest, builder) => Math.min(earliest, idleSince(builder)), Infinity)
  const idle = candidates.filter(builder => idleSince(builder) === oldest)
  if (idle.length === 1 && candidates.length > 1) return { builder: idle[0]!, rule: 'idle' }

  const builder = idle.reduce<T | undefined>((lowest, candidate) =>
    lowest === undefined || candidate.id < lowest.id ? candidate : lowest, undefined)
  return builder === undefined ? undefined : { builder, rule: 'id' }
}
