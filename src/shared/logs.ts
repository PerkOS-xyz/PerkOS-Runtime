import type { Initiator } from './initiator'

export const logLevels = ['debug', 'info', 'warn', 'error'] as const
export type LogLevel = typeof logLevels[number]
export const logIds = ['projectId', 'taskId', 'taskCode', 'attemptId', 'runId', 'reviewId', 'pr', 'agentId', 'mergeAttemptId'] as const
export type LogFields = Partial<Record<typeof logIds[number], string | null>> & { msg?: string; data?: unknown; by?: Initiator | undefined }
export interface LogEntry extends Omit<LogFields, 'by'> {
  ts: string
  level: LogLevel
  event: string
  nodeId: string
  computer: string
  by: string | null
}
export interface LogQuery {
  from?: string
  to?: string
  level?: LogLevel
  eventPrefix?: string
  eventPrefixes?: string[]
  projectId?: string
  taskId?: string
  taskCode?: string
  task?: string
  attemptId?: string
  agentId?: string
  text?: string
  limit?: number
  positions?: boolean
  manifest?: boolean
  cursor?: string | null
}
export interface JournalFile { file: string; firstTime: string | null; lastTime: string | null }
export interface LogComputer { id: string; name: string; answered: boolean; truncated: boolean; error?: string }
export interface LogResults { entries: LogEntry[]; computers: LogComputer[]; cursor: string | null; files?: Array<JournalFile & { computer: string }> }
export interface LogPage { entries: LogEntry[]; truncated: boolean; cursor: string | null; positions?: string[]; start?: string | null; files?: JournalFile[] }

export const NODE_LOAD_CPU_UNIT = 'percentOfOneCore'

/** Bring older node.load entries into the same units as current entries. */
export function normalizeNodeLoadCpu(entry: LogEntry): LogEntry {
  if (entry.event !== 'node.load' || !entry.data || typeof entry.data !== 'object') return entry
  const data = entry.data as Record<string, unknown>
  const { cores } = data
  if (data.processCpuUnit !== undefined || typeof cores !== 'number' || !Number.isInteger(cores) || cores < 1) return entry

  const normalized: Record<string, unknown> = { ...data }
  for (const name of ['window', 'gpu'] as const) {
    const metric = data[name] as { cpuPct?: unknown } | null | undefined
    if (typeof metric?.cpuPct === 'number') normalized[name] = { ...metric, cpuPct: metric.cpuPct * cores }
  }
  if (normalized.window === data.window && normalized.gpu === data.gpu) return entry
  return { ...entry, data: { ...normalized, processCpuUnit: NODE_LOAD_CPU_UNIT } }
}

const isoTime = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/

export function logTimeBounds(filter: Pick<LogQuery, 'from' | 'to'>) {
  const from = filter.from === undefined ? -Infinity : isoTime.test(filter.from) ? Date.parse(filter.from) : NaN
  const to = filter.to === undefined ? Infinity : isoTime.test(filter.to)
    ? Date.parse(filter.to.length === 10 ? filter.to + 'T23:59:59.999Z' : filter.to) : NaN
  if (Number.isNaN(from) || Number.isNaN(to) || from > to) throw new Error('Choose a valid journal time range.')
  return { from, to }
}
