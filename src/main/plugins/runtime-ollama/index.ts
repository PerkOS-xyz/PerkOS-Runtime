/**
 * Local models through Ollama.
 *
 * PerkOS Runtime does not ship a model or a model server. When Ollama is
 * installed it uses it: it starts the server if it is not running, offers one
 * recommended model to download, and streams answers from `/api/chat`. When
 * Ollama is not installed it says so and links to the official installer.
 */
import { spawn } from 'node:child_process'
import { launchCli } from '../../core/perf'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { RuntimeAction, RuntimeStatus } from '../../../shared/contract'
import type { BotRuntime, RuntimeChatRequest, RuntimeChunk, EngineRoute } from '../../core/runtime'
import { field } from '../../core/json'
import { ndjson } from './ndjson'

export const name = 'runtime-ollama'
export const inject = ['runtimes']

export interface Config {
  /** Ollama server address. */
  baseUrl?: string
}

/** The model offered to a person with no models yet: small, fast, good with tools. */
export const RECOMMENDED_MODEL = { id: 'qwen3.5:4b', label: 'Qwen3.5 4B', size: '3.3 GB' }
const PROBE_TIMEOUT_MS = 1_500
const POLL_MS = 15_000
const CONTEXT_CAP = 32768

export class PromptContextSizeError extends Error {
  constructor(model: string, window: number) {
    super(`The prompt is too large for ${model}'s ${window}-token context window. Shorten the conversation or review diff and try again.`)
  }

  /** Review results carry the error message across computers. */
  static windowFromMessage(message: string): number | undefined {
    const window = Number(/^The prompt is too large for [^\r\n]+'s ([1-9]\d*)-token context window\. Shorten the conversation or review diff and try again\.$/.exec(message)?.[1])
    return Number.isSafeInteger(window) ? window : undefined
  }
}

/**
 * Where an Ollama binary usually lives on this platform, then every PATH entry.
 * @returns the first existing binary, or undefined.
 */
export function findOllama(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const exe = platform === 'win32' ? 'ollama.exe' : 'ollama'
  const known = platform === 'darwin'
    ? ['/Applications/Ollama.app/Contents/Resources/ollama', '/opt/homebrew/bin/ollama', '/usr/local/bin/ollama']
    : platform === 'win32'
      ? [join(env['LOCALAPPDATA'] ?? '', 'Programs', 'Ollama', exe)]
      : ['/usr/local/bin/ollama', '/usr/bin/ollama']
  const fromPath = (env['PATH'] ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, exe))
  return [...known, ...fromPath].find(candidate => existsSync(candidate))
}

class OllamaRuntime implements BotRuntime {
  readonly id = 'ollama'
  readonly routeClass = 'local' as const
  readonly chatOnly = true
  private pull: { percent?: number; label: string } | undefined
  private starting = false
  private readonly contexts = new Map<string, Promise<number>>()

  constructor(private readonly baseUrl: string, private readonly onChange: () => void, private readonly log: (message: string) => void) {}

  private async get(path: string): Promise<unknown> {
    const response = await fetch(`${this.baseUrl}${path}`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    if (!response.ok) throw new Error(`Ollama answered ${path} with HTTP ${response.status}`)
    return response.json() as Promise<unknown>
  }

  private async models(): Promise<string[] | undefined> {
    // Silent: a refused connection means the server is not running, which the models screen shows.
    const tags = await this.get('/api/tags').catch(() => undefined)
    if (tags === undefined) return undefined
    const list = field(tags, 'models')
    return Array.isArray(list) ? list.map(model => field(model, 'name')).filter((n): n is string => typeof n === 'string') : []
  }

  /**
   * The model's real window, read from Ollama and cached per model, including concurrent lookups.
   * Not named contextWindow: that is the runtime's own synchronous answer, which Ollama cannot give.
   */
  private async windowOf(model: string): Promise<number> {
    let pending = this.contexts.get(model)
    if (pending === undefined) {
      pending = this.readContextWindow(model).catch(error => {
        this.contexts.delete(model)
        throw error
      })
      this.contexts.set(model, pending)
    }
    return pending
  }

  private async readContextWindow(model: string): Promise<number> {
    const response = await fetch(`${this.baseUrl}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`Ollama could not read the context window for ${model} (HTTP ${response.status}).`)
    const info = field(await response.json(), 'model_info')
    const lengths = Object.entries(info ?? {}).filter(([key, value]) => key.endsWith('.context_length') && typeof value === 'number' && Number.isSafeInteger(value) && value > 0).map(([, value]) => value as number)
    if (lengths.length === 0) throw new Error(`Ollama did not report a context length for ${model}. Update Ollama or reinstall the model.`)
    return Math.min(...lengths)
  }

  /** The window a chat really gets: what callers size prompts and review diffs for. */
  private async usable(model: string): Promise<number> {
    return Math.min(CONTEXT_CAP, await this.windowOf(model))
  }

  async route(model: string): Promise<EngineRoute> {
    return { id: this.id, routeClass: this.routeClass, label: 'Ollama', baseURL: `${this.baseUrl}/v1`, apiKey: 'ollama', model, contextWindow: await this.usable(model), maxTokens: 1024 }
  }

  async status(): Promise<RuntimeStatus> {
    const base = { id: this.id, label: 'Ollama', where: 'On this computer', local: true, routeClass: this.routeClass, defaultModel: '', models: [] as string[] }
    const models = await this.models()
    if (models === undefined) {
      const binary = findOllama()
      if (binary === undefined) {
        return {
          ...base,
          state: 'unavailable',
          detail: 'Optional. If you use Ollama, your agents can run its models too. The built-in model works without it.',
          actions: [{ id: 'install', label: 'Get Ollama', href: 'https://ollama.com/download' }],
        }
      }
      return {
        ...base,
        state: this.starting ? 'busy' : 'needs-setup',
        detail: this.starting ? 'Starting Ollama…' : 'Ollama is installed but not running.',
        actions: this.starting ? [] : [{ id: 'start', label: 'Start Ollama', primary: true }],
      }
    }
    const defaultModel = models.includes(RECOMMENDED_MODEL.id) ? RECOMMENDED_MODEL.id : (models[0] ?? '')
    const actions: RuntimeAction[] = []
    if (this.pull === undefined && !models.includes(RECOMMENDED_MODEL.id)) {
      actions.push({ id: 'pull', label: `Download ${RECOMMENDED_MODEL.label} (${RECOMMENDED_MODEL.size})`, primary: models.length === 0 })
    }
    if (this.pull !== undefined) {
      return { ...base, models, defaultModel, state: 'busy', detail: `Downloading ${RECOMMENDED_MODEL.label}…`, actions, progress: this.pull }
    }
    if (models.length === 0) {
      return { ...base, models, defaultModel, state: 'needs-setup', detail: 'Ollama is running but has no models yet.', actions }
    }
    return { ...base, models, defaultModel, state: 'ready', detail: `Ollama is running with ${models.length} model${models.length === 1 ? '' : 's'}.`, actions }
  }

  async act(actionId: string): Promise<void> {
    if (actionId === 'start') return this.start()
    if (actionId === 'pull') return this.pullRecommended()
    throw new Error(`Unknown Ollama action "${actionId}".`)
  }

  private async start(): Promise<void> {
    const binary = findOllama()
    if (binary === undefined) throw new Error('Ollama is not installed.')
    this.starting = true
    this.onChange()
    launchCli(this.id, 'serve', () => spawn(binary, ['serve'], { detached: true, stdio: 'ignore', windowsHide: true })).unref()
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline && (await this.models()) === undefined) await new Promise(resolve => setTimeout(resolve, 500))
    this.starting = false
    this.onChange()
  }

  private async pullRecommended(): Promise<void> {
    if (this.pull !== undefined) return
    this.pull = { label: 'Starting download' }
    this.onChange()
    try {
      const response = await fetch(`${this.baseUrl}/api/pull`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: RECOMMENDED_MODEL.id, stream: true }),
      })
      if (!response.ok || response.body === null) throw new Error(`Ollama could not download ${RECOMMENDED_MODEL.id} (HTTP ${response.status}).`)
      let shown = 0
      for await (const line of ndjson(response.body)) {
        const error = field(line, 'error')
        if (typeof error === 'string') throw new Error(error)
        const total = field(line, 'total')
        const completed = field(line, 'completed')
        const status = field(line, 'status')
        const percent = typeof total === 'number' && typeof completed === 'number' && total > 0 ? Math.floor((completed / total) * 100) : undefined
        this.pull = { label: typeof status === 'string' ? status : 'Downloading', ...(percent === undefined ? {} : { percent }) }
        if (Date.now() - shown > 400) {
          shown = Date.now()
          this.onChange()
        }
      }
    } finally {
      this.pull = undefined
      this.onChange()
    }
  }

  async *chat(request: RuntimeChatRequest): AsyncGenerator<RuntimeChunk> {
    if (request.model === '') throw new Error('Ollama has no model yet. Download one in Settings, under Models.')
    let reported: string | undefined
    const messages = [
      ...(request.bot.instructions === '' ? [] : [{ role: 'system', content: request.bot.instructions }]),
      ...request.messages.map(message => ({ role: message.role, content: message.content })),
    ]
    const numCtx = await this.usable(request.model)
    // UTF-8 bytes are a conservative token bound for byte-fallback tokenizers.
    // Include message framing, template overhead and room for the answer.
    // Never discard history to make a request fit.
    const promptBound = messages.reduce((total, message) => total + Buffer.byteLength(message.content, 'utf8') + 32, 256)
    if (promptBound + 1024 > numCtx) {
      throw new PromptContextSizeError(request.model, numCtx)
    }
    this.log(`Ollama chat model=${request.model} num_ctx=${numCtx}`)
    const response = await fetch(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: request.model, messages, stream: true, think: false, options: { num_ctx: numCtx } }),
      signal: request.signal,
    }).catch((error: unknown) => {
      if (request.signal.aborted) throw error
      throw new Error('Ollama is not answering. Start it in Settings, under Models.')
    })
    if (!response.ok || response.body === null) {
      // Silent: an unreadable body leaves only the status, which the error still says.
      const detail = await response.text().catch(() => '')
      throw new Error(`Ollama could not answer with ${request.model} (HTTP ${response.status}). ${detail}`.trim())
    }
    for await (const line of ndjson(response.body)) {
      const model = field(line, 'model')
      if (typeof model === 'string' && model !== '' && model !== reported) { reported = model; yield { type: 'identity', identity: { model } } }
      const error = field(line, 'error')
      if (typeof error === 'string') throw new Error(error)
      const content = field(field(line, 'message'), 'content')
      if (typeof content === 'string' && content !== '') yield { type: 'text', delta: content }
      const prompt = field(line, 'prompt_eval_count')
      const output = field(line, 'eval_count')
      if (field(line, 'done') === true && typeof prompt === 'number' && typeof output === 'number') yield { type: 'usage', prompt, output, route: 'ollama' }
    }
  }
}

/**
 * Register the Ollama runtime and keep its status fresh.
 * @param ctx - plugin context.
 * @param config - plugin config.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const runtime = new OllamaRuntime((config.baseUrl ?? 'http://127.0.0.1:11434').replace(/\/+$/, ''), () => {
    void ctx.runtimes.refresh('ollama')
  }, message => ctx.logger.info(message))
  ctx.effect(() => ctx.runtimes.add(runtime))
  ctx.effect(() => {
    const timer = setInterval(() => {
      void ctx.runtimes.refresh('ollama')
    }, POLL_MS)
    return () => clearInterval(timer)
  })
}
