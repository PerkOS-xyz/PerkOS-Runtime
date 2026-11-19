/**
 * The `usage` service: the tokens every turn takes, per agent, route and
 * model, kept in `<dataDir>/usage/<YYYY-MM>.jsonl`, and each agent's daily
 * limit. A turn checks the limit before it starts: at 80 % the person is
 * told, at 100 % the agent stops until midnight or until the limit is raised.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Bot, UsageReport, UsageRow } from '../../shared/contract'

declare module '@deepseek-ai/cordis' {
  interface Context {
    usage: Usage
  }
}

export interface UsageConfig {
  dataDir: string
}

/** One turn's tokens. */
export interface UsageEntry {
  at: number
  taskId?: string | null
  runId?: string | null
  attemptId?: string | null
  projectId?: string | null
  chatId?: string
  botId: string
  runtime: string
  /** The provider route that answered, such as `free-groq`, or the runtime itself. */
  route: string
  model: string
  prompt: number
  output: number
}

const DAY_MS = 86_400_000

function month(at: number): string {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

function dayOf(at: number): string {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** @returns local midnight today. */
function midnight(now = Date.now()): number {
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function isEntry(value: unknown): value is UsageEntry {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return typeof entry['at'] === 'number' && typeof entry['botId'] === 'string' && typeof entry['prompt'] === 'number' && typeof entry['output'] === 'number'
}

/** Thousands as "12.4K", millions as "1.2M". */
export function tokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 100_000 ? 0 : 1)}K`
  return String(count)
}

export class Usage extends Service {
  private readonly dir: string

  constructor(ctx: Context, config: UsageConfig) {
    super(ctx, 'usage')
    this.dir = join(config.dataDir, 'usage')
  }

  /** @param entry - one turn's tokens; turns that took none are not kept. */
  record(entry: UsageEntry): void {
    if (entry.prompt + entry.output <= 0) return
    mkdirSync(this.dir, { recursive: true })
    appendFileSync(join(this.dir, `${month(entry.at)}.jsonl`), `${JSON.stringify(entry)}\n`, { mode: 0o600 })
  }

  /** @returns every entry since a time, oldest first. */
  private since(from: number): UsageEntry[] {
    const months = new Set([month(from), month(Date.now())])
    const entries: UsageEntry[] = []
    for (const name of months) {
      let text = ''
      try {
        text = readFileSync(join(this.dir, `${name}.jsonl`), 'utf8')
      } catch {
        // No turns that month.
        continue
      }
      for (const line of text.split('\n')) {
        if (line.trim() === '') continue
        try {
          const value: unknown = JSON.parse(line)
          if (isEntry(value) && value.at >= from) entries.push(value)
        } catch {
          // A line cut short by a crash: skip it.
        }
      }
    }
    return entries.sort((a, b) => a.at - b.at)
  }

  /** @returns the tokens an agent used since midnight. */
  today(botId: string): number {
    return this.since(midnight()).filter(entry => entry.botId === botId).reduce((sum, entry) => sum + entry.prompt + entry.output, 0)
  }

  /**
   * Check an agent's daily limit before a turn.
   * @param bot - the agent.
   * @returns a sentence that stops the turn, a warning to show, or nothing.
   */
  check(bot: Bot): { stop?: string; warn?: string } {
    const limit = bot.dailyTokens
    if (limit === undefined || limit <= 0) return {}
    const used = this.today(bot.id)
    if (used >= limit) {
      return { stop: `${bot.name} used its ${tokens(limit)} tokens for today. Raise its daily limit in Edit, or wait until midnight.` }
    }
    if (used >= limit * 0.8) return { warn: `${bot.name} has used ${Math.floor((used / limit) * 100)}% of today's ${tokens(limit)} tokens.` }
    return {}
  }

  /**
   * @param bots - the agents, for names and limits.
   * @param cooling - providers resting now, from the runtimes.
   * @returns today per agent and the last seven days.
   */
  report(bots: Bot[], cooling: UsageReport['cooling']): UsageReport {
    const start = midnight() - 6 * DAY_MS
    const entries = this.since(start)
    const today = midnight()
    const nameOf = (botId: string): string => bots.find(bot => bot.id === botId)?.name ?? 'A removed agent'
    const group = (keyOf: (entry: UsageEntry) => string, labelOf: (entry: UsageEntry) => string): UsageRow[] => {
      const rows = new Map<string, UsageRow>()
      for (const entry of entries) {
        const key = keyOf(entry)
        const row = rows.get(key) ?? { key, label: labelOf(entry), prompt: 0, output: 0, turns: 0 }
        row.prompt += entry.prompt
        row.output += entry.output
        row.turns += 1
        rows.set(key, row)
      }
      return [...rows.values()].sort((a, b) => b.prompt + b.output - (a.prompt + a.output))
    }
    const days = Array.from({ length: 7 }, (_, index) => {
      const from = start + index * DAY_MS
      return { day: dayOf(from), tokens: entries.filter(entry => entry.at >= from && entry.at < from + DAY_MS).reduce((sum, entry) => sum + entry.prompt + entry.output, 0) }
    })
    const todayRows = new Map<string, { botId: string; tokens: number; turns: number; limit?: number }>()
    for (const bot of bots) {
      if (bot.dailyTokens !== undefined) todayRows.set(bot.id, { botId: bot.id, tokens: 0, turns: 0, limit: bot.dailyTokens })
    }
    for (const entry of entries.filter(item => item.at >= today)) {
      const row = todayRows.get(entry.botId) ?? { botId: entry.botId, tokens: 0, turns: 0, ...(bots.find(bot => bot.id === entry.botId)?.dailyTokens === undefined ? {} : { limit: bots.find(bot => bot.id === entry.botId)?.dailyTokens ?? 0 }) }
      row.tokens += entry.prompt + entry.output
      row.turns += 1
      todayRows.set(entry.botId, row)
    }
    return {
      today: [...todayRows.values()].sort((a, b) => b.tokens - a.tokens),
      week: {
        agents: group(entry => entry.botId, entry => nameOf(entry.botId)),
        models: group(entry => `${entry.route}|${entry.model}`, entry => `${entry.route} · ${entry.model}`),
        days,
      },
      cooling,
    }
  }
}
