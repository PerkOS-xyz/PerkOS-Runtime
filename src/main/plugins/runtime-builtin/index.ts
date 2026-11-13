/**
 * The built-in local model: the first model a person gets, with no Ollama,
 * no account and no key. Sparky runs on it to help set everything else up.
 * The server starts the first time a bot talks and stops with the app.
 *
 * Which model it is depends on the computer. The app offers the largest one
 * that fits (catalog.ts), the person accepts it or picks another, and the
 * pick is remembered (choice.ts). From here a person can get the offered
 * model, switch to another that is already on the computer, and delete one
 * that is not in use. Nothing is downloaded, switched or deleted by itself.
 */
import { statfsSync } from 'node:fs'
import { totalmem } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { RuntimeAction, RuntimeStatus } from '../../../shared/contract'
import { field, usageOf } from '../../core/json'
import type { BotRuntime, EngineRoute, RuntimeChatRequest, RuntimeChunk } from '../../core/runtime'
import { LOCAL_MODELS, offerFor, runsOn, sizeLabel, type Computer, type LocalModel, type Offer } from './catalog'
import { ModelChoice, currentModel } from './choice'
import { BuiltinEngine, unsupportedReason } from './engine'
import { sse } from '../../core/sse'

export const name = 'runtime-builtin'
export const inject = ['runtimes']

export interface Config {
  /** The app's data folder; the engine and model go to `<dataDir>/local`. */
  dataDir: string
  /** Every model the app knows. The catalog, unless a test passes its own. */
  models?: readonly LocalModel[]
  /** What the rule looks at. This computer, unless a test passes a made-up one. */
  computer?: () => Computer
}

/** What the runtime sees when it looks at the computer. */
interface Look {
  /** What this computer is offered. */
  offer: Offer
  /** The model it runs: picked, already here, or offered. */
  current: LocalModel | undefined
  /** Every known model whose file is here. */
  onDisk: LocalModel[]
  /** The offered models this computer has the memory for, whether or not they are here. */
  runnable: LocalModel[]
}

const download = (model: LocalModel): string => `Download ${model.label} (${sizeLabel(model)})`

class BuiltinRuntime implements BotRuntime {
  readonly id = 'builtin'
  /** One model answers for the whole computer, whatever model an agent has written on it. */
  readonly oneModel = true
  private install: { controller: AbortController; model: LocalModel; label: string; percent?: number } | undefined
  private lastError: string | undefined
  private shown = 0

  constructor(
    private readonly engine: BuiltinEngine,
    private readonly choice: ModelChoice,
    private readonly known: readonly LocalModel[],
    private readonly computer: () => Computer,
    private readonly onChange: () => void,
  ) {}

  private look(): Look {
    const offered = this.known.filter(model => model.proven)
    const have = Object.fromEntries(this.known.map(model => [model.id, this.engine.bytesOf(model)]))
    const computer = { ...this.computer(), have }
    const offer = offerFor(computer, offered)
    const onDisk = this.engine.onDisk(this.known)
    return { offer, onDisk, runnable: runsOn(computer, offered), current: currentModel(this.choice.read(), this.known, onDisk, offer) }
  }

  async status(): Promise<RuntimeStatus> {
    const base = { id: this.id, label: 'Built-in model', where: 'On this computer', local: true, models: [] as string[], defaultModel: '' }
    const { platform, arch, memory } = this.computer()
    const reason = unsupportedReason(platform, arch, memory)
    if (reason !== undefined) return { ...base, state: 'unavailable', detail: reason, actions: [] }
    const { offer, current, onDisk, runnable } = this.look()
    // While another model downloads, the one that is here keeps answering.
    const here = current !== undefined && this.engine.installed(current) ? { models: [current.id], defaultModel: current.id } : {}
    if (this.install !== undefined) {
      return {
        ...base,
        ...here,
        state: 'busy',
        detail: `Getting ${this.install.model.label} ready on this computer…`,
        actions: [{ id: 'cancel', label: 'Cancel' }],
        progress: { label: this.install.label, ...(this.install.percent === undefined ? {} : { percent: this.install.percent }) },
      }
    }
    if (current === undefined) {
      return { ...base, state: 'needs-setup', detail: offer.note ?? 'No local model fits this computer yet.', actions: [] }
    }
    if (!this.engine.installed(current)) {
      const others = [offer.model, ...offer.smaller].filter((model): model is LocalModel => model !== undefined && model.id !== current.id)
      return {
        ...base,
        state: 'needs-setup',
        detail: this.lastError ?? [`Run ${current.label} on this computer with no Ollama, no account and no key. Sparky uses it to help you set up.`, ...(offer.note === undefined ? [] : [offer.note])].join(' '),
        actions: [{ id: 'install', label: download(current), primary: true }, ...others.map(model => ({ id: `install:${model.id}`, label: download(model) }))],
      }
    }
    const running = this.engine.running()
    // Largest first, like the offer.
    const idle = onDisk.filter(model => model.id !== current.id).sort((one, other) => other.bytes - one.bytes)
    const actions: RuntimeAction[] = [
      ...(running === undefined ? [] : [{ id: 'stop', label: 'Stop' }]),
      // Another model that is already here is one click away.
      ...idle.filter(model => runnable.some(other => other.id === model.id)).map(model => ({ id: `use:${model.id}`, label: `Use ${model.label}` })),
      // The one this computer is offered, when it is not here yet.
      ...(offer.model !== undefined && offer.model.id !== current.id && !this.engine.has(offer.model) ? [{ id: `install:${offer.model.id}`, label: download(offer.model) }] : []),
      // A model that is not in use only takes room. Deleting it is the person's call.
      ...idle.map(model => ({ id: `remove:${model.id}`, label: `Delete ${model.label} (${sizeLabel(model)})`, confirm: `Yes, delete ${model.label}` })),
    ]
    return {
      ...base,
      ...here,
      state: 'ready',
      detail: this.lastError ?? (running?.model.id === current.id ? `${current.label} is running with a ${running.context.toLocaleString('en-US')}-token context.` : `${current.label} is ready. It starts when an agent talks.`),
      actions,
    }
  }

  async act(actionId: string): Promise<void> {
    if (actionId === 'cancel') {
      this.install?.controller.abort()
      return
    }
    if (actionId === 'stop') {
      this.engine.stop()
      this.onChange()
      return
    }
    const cut = actionId.indexOf(':')
    const verb = cut === -1 ? actionId : actionId.slice(0, cut)
    const id = cut === -1 ? undefined : actionId.slice(cut + 1)
    const { offer, current, onDisk, runnable } = this.look()
    if (verb === 'install') {
      const model = id === undefined ? current : [offer.model, ...offer.smaller].find(each => each?.id === id)
      if (model === undefined) throw new Error('That model is not offered for this computer.')
      return this.download(model)
    }
    if (verb === 'use' && id !== undefined) {
      const model = onDisk.find(each => each.id === id && runnable.some(other => other.id === id))
      if (model === undefined) throw new Error('That model is not on this computer.')
      this.choice.write(model.id)
      this.lastError = undefined
      // The one that was running makes room now; the new one starts when an agent talks.
      if (this.engine.running()?.model.id !== model.id) this.engine.stop()
      this.onChange()
      return
    }
    if (verb === 'remove' && id !== undefined) {
      const model = onDisk.find(each => each.id === id)
      if (model === undefined) throw new Error('That model is not on this computer.')
      if (model.id === current?.id) throw new Error(`${model.label} is the model in use. Switch to another one before deleting it.`)
      this.engine.remove(model)
      this.onChange()
      return
    }
    throw new Error(`Unknown action "${actionId}".`)
  }

  private async download(model: LocalModel): Promise<void> {
    if (this.install !== undefined) return
    const controller = new AbortController()
    this.install = { controller, model, label: 'Starting download' }
    this.lastError = undefined
    this.onChange()
    try {
      await this.engine.install(model, (label, percent) => {
        if (this.install === undefined) return
        this.install = { ...this.install, label, ...(percent === undefined ? {} : { percent }) }
        if (Date.now() - this.shown > 400) {
          this.shown = Date.now()
          this.onChange()
        }
      }, controller.signal)
      // The pick counts once the model is here whole. Until then the computer keeps what it had.
      this.choice.write(model.id)
    } catch (error) {
      this.lastError = controller.signal.aborted ? 'Download paused. Download again to resume where it stopped.' : (error instanceof Error ? error.message : String(error))
    } finally {
      this.install = undefined
      this.onChange()
    }
  }

  /** @returns the model this computer runs, when it is here to run. */
  private ready(): LocalModel {
    const { current } = this.look()
    if (current === undefined || !this.engine.installed(current)) throw new Error(`Download ${current?.label ?? 'a local model'} in Settings, under Models, first.`)
    return current
  }

  async route(): Promise<EngineRoute> {
    const model = this.ready()
    const server = await this.engine.start(model)
    this.onChange()
    return { id: 'builtin', label: model.label, baseURL: server.baseURL, apiKey: server.apiKey, model: model.id, contextWindow: server.context, maxTokens: 8192 }
  }

  async *chat(request: RuntimeChatRequest): AsyncGenerator<RuntimeChunk> {
    const model = this.ready()
    if (this.engine.running()?.model.id !== model.id) yield { type: 'status', text: `Starting ${model.label} on this computer…` }
    const server = await this.engine.start(model)
    this.onChange()
    const messages = [
      ...(request.bot.instructions === '' ? [] : [{ role: 'system', content: request.bot.instructions }]),
      ...request.messages.map(message => ({ role: message.role, content: message.content })),
    ]
    const response = await fetch(`${server.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${server.apiKey}` },
      body: JSON.stringify({ model: model.id, messages, stream: true, stream_options: { include_usage: true }, chat_template_kwargs: { enable_thinking: false } }),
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

/** Free bytes on the disk a folder is on, or undefined when it cannot be read. */
function freeDisk(folder: string): number | undefined {
  try {
    const disk = statfsSync(folder)
    return disk.bavail * disk.bsize
  } catch {
    return undefined
  }
}

/**
 * Register the built-in runtime; stop its server when the plugin unloads.
 * @param ctx - plugin context.
 * @param config - plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const root = join(config.dataDir, 'local')
  const engine = new BuiltinEngine(root)
  const computer = config.computer ?? ((): Computer => {
    const free = freeDisk(config.dataDir)
    return { platform: process.platform, arch: process.arch, memory: totalmem(), ...(free === undefined ? {} : { freeDisk: free }) }
  })
  const runtime = new BuiltinRuntime(engine, new ModelChoice(join(root, 'choice.json')), config.models ?? LOCAL_MODELS, computer, () => {
    void ctx.runtimes.refresh()
  })
  ctx.effect(() => ctx.runtimes.add(runtime))
  ctx.effect(() => () => engine.stop())
}
