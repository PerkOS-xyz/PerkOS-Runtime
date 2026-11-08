/**
 * The built-in local model: the first model a person gets, with no Ollama,
 * no account and no key. Sparky runs on it to help set everything else up.
 * The server starts the first time a bot talks and stops with the app.
 */
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { RuntimeStatus } from '../../../shared/contract'
import { field, usageOf } from '../../core/json'
import type { BotRuntime, EngineRoute, RuntimeChatRequest, RuntimeChunk } from '../../core/runtime'
import { BUILTIN_MODEL, BuiltinEngine, unsupportedReason } from './engine'
import { sse } from '../../core/sse'

export const name = 'runtime-builtin'
export const inject = ['runtimes']

export interface Config {
  /** The app's data folder; the engine and model go to `<dataDir>/local`. */
  dataDir: string
}

class BuiltinRuntime implements BotRuntime {
  readonly id = 'builtin'
  private install: { controller: AbortController; label: string; percent?: number; error?: string } | undefined
  private lastError: string | undefined
  private shown = 0

  constructor(private readonly engine: BuiltinEngine, private readonly onChange: () => void) {}

  async status(): Promise<RuntimeStatus> {
    const base = { id: this.id, label: 'Built-in model', where: 'On this computer', local: true, models: [] as string[], defaultModel: '' }
    const reason = unsupportedReason()
    if (reason !== undefined) return { ...base, state: 'unavailable', detail: reason, actions: [] }
    if (this.install !== undefined) {
      return {
        ...base,
        state: 'busy',
        detail: `Getting ${BUILTIN_MODEL.label} ready on this computer…`,
        actions: [{ id: 'cancel', label: 'Cancel' }],
        progress: { label: this.install.label, ...(this.install.percent === undefined ? {} : { percent: this.install.percent }) },
      }
    }
    if (!this.engine.installed()) {
      return {
        ...base,
        state: 'needs-setup',
        detail: this.lastError ?? `Run ${BUILTIN_MODEL.label} on this computer with no Ollama, no account and no key. Sparky uses it to help you set up.`,
        actions: [{ id: 'install', label: `Download ${BUILTIN_MODEL.label} (${BUILTIN_MODEL.size})`, primary: true }],
      }
    }
    const running = this.engine.running()
    return {
      ...base,
      models: [BUILTIN_MODEL.id],
      defaultModel: BUILTIN_MODEL.id,
      state: 'ready',
      detail: running === undefined ? `${BUILTIN_MODEL.label} is ready. It starts when an agent talks.` : `${BUILTIN_MODEL.label} is running with a ${running.context.toLocaleString('en-US')}-token context.`,
      actions: running === undefined ? [] : [{ id: 'stop', label: 'Stop' }],
    }
  }

  async act(actionId: string): Promise<void> {
    if (actionId === 'install') return this.download()
    if (actionId === 'cancel') {
      this.install?.controller.abort()
      return
    }
    if (actionId === 'stop') {
      this.engine.stop()
      this.onChange()
      return
    }
    throw new Error(`Unknown action "${actionId}".`)
  }

  private async download(): Promise<void> {
    if (this.install !== undefined) return
    const controller = new AbortController()
    this.install = { controller, label: 'Starting download' }
    this.lastError = undefined
    this.onChange()
    try {
      await this.engine.install((label, percent) => {
        if (this.install === undefined) return
        this.install = { ...this.install, label, ...(percent === undefined ? {} : { percent }) }
        if (Date.now() - this.shown > 400) {
          this.shown = Date.now()
          this.onChange()
        }
      }, controller.signal)
    } catch (error) {
      this.lastError = controller.signal.aborted ? 'Download paused. Download again to resume where it stopped.' : (error instanceof Error ? error.message : String(error))
    } finally {
      this.install = undefined
      this.onChange()
    }
  }

  async route(): Promise<EngineRoute> {
    if (!this.engine.installed()) throw new Error(`Download ${BUILTIN_MODEL.label} in Settings, under Models, first.`)
    const server = await this.engine.start()
    this.onChange()
    return { id: 'builtin', label: BUILTIN_MODEL.label, baseURL: server.baseURL, apiKey: server.apiKey, model: BUILTIN_MODEL.id, contextWindow: server.context, maxTokens: 8192 }
  }

  async *chat(request: RuntimeChatRequest): AsyncGenerator<RuntimeChunk> {
    if (!this.engine.installed()) throw new Error(`Download ${BUILTIN_MODEL.label} in Settings, under Models, first.`)
    if (this.engine.running() === undefined) yield { type: 'status', text: `Starting ${BUILTIN_MODEL.label} on this computer…` }
    const server = await this.engine.start()
    this.onChange()
    const messages = [
      ...(request.bot.instructions === '' ? [] : [{ role: 'system', content: request.bot.instructions }]),
      ...request.messages.map(message => ({ role: message.role, content: message.content })),
    ]
    const response = await fetch(`${server.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${server.apiKey}` },
      body: JSON.stringify({ model: BUILTIN_MODEL.id, messages, stream: true, stream_options: { include_usage: true }, chat_template_kwargs: { enable_thinking: false } }),
      signal: request.signal,
    })
    if (!response.ok || response.body === null) throw new Error(`The built-in model could not answer (HTTP ${response.status}).`)
    let tokens: { prompt: number; output: number } | undefined
    for await (const event of sse(response.body)) {
      tokens = usageOf(event) ?? tokens
      const choices = field(event, 'choices')
      const delta = Array.isArray(choices) ? field(choices[0], 'delta') : undefined
      const content = field(delta, 'content')
      if (typeof content === 'string' && content !== '') yield { type: 'text', delta: content }
    }
    if (tokens !== undefined) yield { type: 'usage', ...tokens, route: 'builtin' }
  }
}

/**
 * Register the built-in runtime; stop its server when the plugin unloads.
 * @param ctx - plugin context.
 * @param config - plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const engine = new BuiltinEngine(join(config.dataDir, 'local'))
  const runtime = new BuiltinRuntime(engine, () => {
    void ctx.runtimes.refresh()
  })
  ctx.effect(() => ctx.runtimes.add(runtime))
  ctx.effect(() => () => engine.stop())
}
