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
