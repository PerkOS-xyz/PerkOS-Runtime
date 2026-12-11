import { concreteModel } from '../../shared/model'
import type { Log } from './log'
import type { Usage as UsageLedger } from './usage'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { RuntimeIdentity, ToolView } from '../../shared/contract'
import type { LogFields } from '../../shared/logs'
import type { RuntimeChunk } from './runtime'

type Kind = 'build' | 'review' | 'chat' | 'coordinator' | 'repair'
type Usage = Extract<RuntimeChunk, { type: 'usage' }>

export function journalIdentity(identity: RuntimeIdentity, runtime?: string, starting = false) {
  const { model, modelSource, ...details } = identity
  const name = concreteModel(model, runtime)
  const source = modelSource ?? (starting && name === undefined ? 'default' : undefined)
  return { ...details, ...(name === undefined ? {} : { model: name }), ...(source === undefined ? {} : { modelSource: source }) }
}

export class RunJournal {
  private readonly started = performance.now()
  private readonly fields: LogFields
  private readonly log: Log | undefined
  private readonly ledger: UsageLedger | undefined
  private readonly usage: (Usage & { model?: string; at: number })[] = []
  private readonly tools = new Set<string>()
  private firstOutputMs: number | null = null
  runtime = 'unknown'
  agentProfileVersion?: number
  identity: RuntimeIdentity = { model: '' }
  private finished = false
  private unwatch?: () => void

  constructor(ctx: Context, readonly kind: Kind, fields: LogFields, private readonly chatId?: string) {
    this.log = ctx.get('log')
    this.ledger = ctx.get('usage')
    const runId = kind === 'build' || kind === 'chat' ? fields.runId ?? randomUUID() : randomUUID()
    this.fields = { ...fields, runId, attemptId: fields.attemptId ?? runId }
  }

  watch(signal: AbortSignal): void {
    const stopped = (): void => this.finish(signal)
    signal.addEventListener('abort', stopped, { once: true })
    this.unwatch = () => signal.removeEventListener('abort', stopped)
    if (signal.aborted) stopped()
  }

  text(delta: string): void {
    if (delta.trim()) this.firstOutputMs ??= Math.round(performance.now() - this.started)
  }

  tool(tool: ToolView): void {
    this.tools.add(tool.id)
    this.firstOutputMs ??= Math.round(performance.now() - this.started)
  }

  count(usage: Usage, model?: string): void {
    if (!this.finished) this.usage.push({ ...usage, model, at: Date.now() })
  }

  chunk(chunk: RuntimeChunk): void {
    if (chunk.type === 'text') this.text(chunk.delta)
    if (chunk.type === 'tool') this.tool(chunk.tool)
    if (chunk.type === 'usage') this.count(chunk)
  }

  finish(signal: AbortSignal, failed = false, timedOut = false): void {
    if (this.finished) return
    this.finished = true
    this.unwatch?.()
    const { taskId, runId, attemptId, projectId, agentId } = this.fields
    const identity = journalIdentity(this.identity, this.runtime)
    let input = 0, output = 0
    let cached: number | undefined
    let turns: number | undefined
    for (const use of this.usage) {
      input += use.prompt
      output += use.output
      if (use.cached !== undefined) cached = (cached ?? 0) + use.cached
      if (use.turns !== undefined) turns = (turns ?? 0) + use.turns
      try { this.ledger?.record({
        at: use.at, botId: agentId ?? '', runtime: this.runtime, route: use.route ?? this.runtime,
        model: concreteModel(use.model) ?? identity.model ?? 'unknown', prompt: use.prompt, output: use.output,
        taskId, runId, attemptId, projectId, chatId: this.chatId,
      }) } catch (error) { this.log?.error('io.step', 'run-journal.ts record usage', error, this.fields) }
    }
    const outcome = timedOut || signal.reason?.name === 'TimeoutError' ? 'timeout'
      : signal.aborted ? 'stopped'
      : failed ? 'failed' : this.firstOutputMs === null ? 'no-output' : 'done'
    const durationMs = Math.round(performance.now() - this.started)
    this.log?.write('info', 'run.finished', {
      ...this.fields,
      data: {
        kind: this.kind, attemptId, agentId, ...(this.chatId === undefined ? {} : { chatId: this.chatId }), runtime: this.runtime, ...identity,
        ...(this.agentProfileVersion === undefined ? {} : { agentProfileVersion: this.agentProfileVersion }),
        cliVersion: this.identity.cliVersion ?? null,
        durationMs, firstOutputMs: this.firstOutputMs, outcome,
        ...(turns === undefined ? {} : { turns }),
        ...(this.tools.size || turns !== undefined ? { toolCalls: this.tools.size } : {}),
        ...(this.usage.length ? { tokens: { input, output, ...(cached === undefined ? {} : { cached }) } } : {}),
      },
    })
    if (signal.aborted) this.log?.flush()
  }
}
