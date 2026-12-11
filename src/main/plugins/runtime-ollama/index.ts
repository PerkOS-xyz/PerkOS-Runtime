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
import type { RouteClass, RuntimeAction, RuntimeStatus } from '../../../shared/contract'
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

/** Ollama accepts both the source suffix and its legacy tag spelling. */
function cloudModel(model: string): boolean {
  return /:(?:cloud|[^/:]+-cloud)$/i.test(model.trim())
}

function modelKey(model: string): string {
  return model.replace(/:latest$/i, '')
}

function remoteModel(metadata: unknown): boolean | undefined {
  const fields = [field(metadata, 'remote_model'), field(metadata, 'remote_host')]
  if (fields.some(value => typeof value === 'string' && value.trim() !== '')) return true
  return fields.every(value => value === undefined || typeof value === 'string') ? false : undefined
}

function isLoopback(baseUrl: string): boolean {
  const hostname = URL.parse(baseUrl)?.hostname ?? ''
  return hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname)
}

interface AdvertisedModel {
  name: string
  digest: unknown
  remote: boolean | undefined
}

interface ModelDetails {
  window: number
  remote: boolean | undefined
}

interface ModelProbe {
  result: Promise<ModelDetails>
  remote?: boolean
}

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
  readonly boundedChat = true
  readonly id = 'ollama'
  readonly chatOnly = true
  private pull: { percent?: number; label: string } | undefined
  private starting = false
  private readonly details = new Map<string, ModelProbe>()
  private advertised: Map<string, AdvertisedModel> | undefined
  private readonly loopback: boolean

  constructor(private readonly baseUrl: string, private readonly onChange: () => void, private readonly log: (message: string) => void) {
    this.loopback = isLoopback(baseUrl)
  }

  private async get(path: string): Promise<unknown> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      redirect: this.loopback ? 'error' : 'follow',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`Ollama answered ${path} with HTTP ${response.status}`)
    return response.json() as Promise<unknown>
  }

  private async models(): Promise<AdvertisedModel[] | undefined> {
    // Silent: a refused connection means the server is not running, which the models screen shows.
    const tags = await this.get('/api/tags').catch(() => undefined)
    const list = field(tags, 'models')
    const models = Array.isArray(list) ? list.flatMap(row => {
      const name = field(row, 'name') ?? field(row, 'model')
      return typeof name === 'string' && name !== '' ? [{ name, digest: field(row, 'digest'), remote: remoteModel(row) }] : []
    }) : []
    const advertised = new Map(models.map(model => [modelKey(model.name), model]))
    for (const key of this.details.keys()) {
      const next = advertised.get(key)
      const previous = this.advertised?.get(key)
      // A missing digest cannot establish that /api/show still describes this tag.
      if (this.advertised !== undefined
        && (typeof next?.digest !== 'string' || next.digest === '' || next.digest !== previous?.digest || next.remote !== previous.remote)) this.details.delete(key)
    }
    this.advertised = advertised
    return tags === undefined ? undefined : models
  }

  /**
   * The model's real window, read from Ollama and cached per model, including concurrent lookups.
   * Not named contextWindow: that is the runtime's own synchronous answer, which Ollama cannot give.
   */
  private detailsOf(model: string): ModelProbe {
    const key = modelKey(model)
    const existing = this.details.get(key)
    if (existing !== undefined) return existing
    const probe: ModelProbe = {
      result: this.readModelDetails(model).then(details => {
        probe.remote = details.remote
        return details
      }).catch(error => {
        if (this.details.get(key) === probe) this.details.delete(key)
        throw error
      }),
    }
    this.details.set(key, probe)
    return probe
  }

  private async readModelDetails(model: string): Promise<ModelDetails> {
    const response = await fetch(`${this.baseUrl}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model }),
      redirect: this.loopback ? 'error' : 'follow',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`Ollama could not read the context window for ${model} (HTTP ${response.status}).`)
    const metadata = await response.json()
    const info = field(metadata, 'model_info')
    const lengths = Object.entries(info ?? {}).filter(([key, value]) => key.endsWith('.context_length') && typeof value === 'number' && Number.isSafeInteger(value) && value > 0).map(([, value]) => value as number)
    if (lengths.length === 0) throw new Error(`Ollama did not report a context length for ${model}. Update Ollama or reinstall the model.`)
    return { window: Math.min(CONTEXT_CAP, ...lengths), remote: remoteModel(metadata) }
  }

  private modelClass(model: string): RouteClass | undefined {
    // A cloud tag rules out local inference without identifying a trusted destination.
    if (cloudModel(model)) return undefined
    const key = modelKey(model)
    return this.loopback && this.advertised?.get(key)?.remote === false && this.details.get(key)?.remote === false ? 'local' : undefined
  }

  async route(model: string): Promise<EngineRoute> {
    const { window } = await this.detailsOf(model).result
    return { id: this.id, routeClass: this.modelClass(model), label: 'Ollama', baseURL: `${this.baseUrl}/v1`, apiKey: 'ollama', model, contextWindow: window, maxTokens: 1024 }
  }

  async status(): Promise<RuntimeStatus> {
    const base = { id: this.id, label: 'Ollama', where: 'On this computer', local: true, defaultModel: '', models: [] as string[] }
    const advertised = await this.models()
    if (advertised === undefined) {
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
    const models = advertised.map(model => model.name)
    const defaultModel = models.includes(RECOMMENDED_MODEL.id) ? RECOMMENDED_MODEL.id : (models[0] ?? '')
    if (this.loopback && !cloudModel(defaultModel) && this.advertised?.get(modelKey(defaultModel))?.remote === false) {
      // Silent: an unavailable probe leaves the default route unclassified. Other tags are verified when selected.
      await this.detailsOf(defaultModel).result.catch(() => undefined)
    }
    const modelRouteClasses = Object.fromEntries(models.flatMap(model => {
      const routeClass = this.modelClass(model)
      return routeClass === undefined ? [] : [[model, routeClass], [modelKey(model), routeClass]]
    }))
    const ready = { ...base, models, defaultModel, routeClass: this.modelClass(defaultModel), modelRouteClasses }
    const actions: RuntimeAction[] = []
    if (this.pull === undefined && !models.includes(RECOMMENDED_MODEL.id)) {
      actions.push({ id: 'pull', label: `Download ${RECOMMENDED_MODEL.label} (${RECOMMENDED_MODEL.size})`, primary: models.length === 0 })
    }
    if (this.pull !== undefined) {
      return { ...ready, state: 'busy', detail: `Downloading ${RECOMMENDED_MODEL.label}…`, actions, progress: this.pull }
    }
    if (models.length === 0) {
      return { ...ready, state: 'needs-setup', detail: 'Ollama is running but has no models yet.', actions }
    }
    return { ...ready, state: 'ready', detail: `Ollama is running with ${models.length} model${models.length === 1 ? '' : 's'}.`, actions }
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
    const { window: numCtx } = await this.detailsOf(request.model).result
    if (request.maxOutputTokens !== undefined && this.modelClass(request.model) !== 'local') {
      throw new Error('A bounded reply requires an on-device model.')
    }
    // UTF-8 bytes are a conservative token bound for byte-fallback tokenizers.
    // Include message framing, template overhead and room for the answer.
    // Never discard history to make a request fit.
    const promptBound = messages.reduce((total, message) => total + Buffer.byteLength(message.content, 'utf8') + 32, 256)
    if (promptBound + (request.maxOutputTokens ?? 1024) > numCtx) {
      throw new PromptContextSizeError(request.model, numCtx)
    }
    this.log(`Ollama chat model=${request.model} num_ctx=${numCtx}`)
    const response = await fetch(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: request.model, messages, stream: true, think: false,
        options: { num_ctx: numCtx, ...(request.maxOutputTokens === undefined ? {} : { num_predict: request.maxOutputTokens }) } }),
      redirect: this.loopback ? 'error' : 'follow',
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
