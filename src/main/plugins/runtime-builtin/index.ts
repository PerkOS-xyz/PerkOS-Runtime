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
import { cpus, totalmem } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { BuiltinModelView, BuiltinView, NodeLoadSample, RuntimeAction, RuntimeStatus } from '../../../shared/contract'
import { field, usageOf } from '../../core/json'
import type { BotRuntime, EngineRoute, RuntimeChatRequest, RuntimeChunk } from '../../core/runtime'
import { LOCAL_MODELS, MEMORY_SHARE, SMALLEST_MODEL, diskNeededGb, fitsDisk, neededGb, offerFor, runsOn, sizeLabel, type Computer, type LocalModel, type Offer } from './catalog'
import { ModelChoice, currentModel } from './choice'
import { CustomModels } from './custom'
import { ModelSections, SECTION_IDS } from './sections'
import { BuiltinEngine, contextPlan, defaultMemoryProfile, unsupportedReason } from './engine'
import { sse } from '../../core/sse'
import type {} from '../node-load/sampler'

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
  sections: BuiltinView['sections']
  visible: LocalModel[]
  /** The visible models this computer has the memory for. */
  runnable: LocalModel[]
  /** The computer as it was read for this look, with what is on its disk of each model. */
  computer: Computer
}

const GB = 1e9
const GIB = 1024 ** 3
const SYSTEMS: Readonly<Record<string, string>> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }

const download = (model: LocalModel): string => `Download ${model.label} (${sizeLabel(model)})`

class BuiltinRuntime implements BotRuntime {
  readonly boundedChat = true
  readonly id = 'builtin'
  readonly routeClass = 'local' as const
  /** One model answers for the whole computer, whatever model an agent has written on it. */
  readonly oneModel = true
  private install: { controller: AbortController; model: LocalModel; label: string; percent?: number } | undefined
  /** The last download that did not finish: which model, what to say, and whether the person stopped it. */
  private failure: { model: LocalModel; text: string; paused: boolean } | undefined
  private shown = 0
  private visionDownload: AbortController | undefined

  constructor(
    private readonly engine: BuiltinEngine,
    private readonly choice: ModelChoice,
    private readonly sections: ModelSections,
    private readonly catalog: readonly LocalModel[],
    private readonly custom: CustomModels,
    private readonly computer: () => Computer,
    private readonly load: () => NodeLoadSample | undefined,
    private readonly onChange: () => void,
  ) {}

  private look(): Look {
    const known = [...this.catalog, ...this.custom.models]
    const regular = known.filter(model => model.section === 'regular')
    const accepted = this.sections.read()
    const sections = SECTION_IDS.map(id => {
      const acceptedAt = accepted[id]
      return { id, accepted: acceptedAt !== undefined, ...(acceptedAt === undefined ? {} : { acceptedAt }), models: known.filter(model => model.section === id).length }
    })
    const visible = known.filter(model => model.section === 'regular' || model.section === 'custom' || sections.some(section => section.id === model.section && section.accepted))
    const tested = regular.filter(model => model.proven)
    // A file that is here whole counts whole; otherwise what a download that stopped left.
    const have = Object.fromEntries(known.map(model => [model.id, this.engine.has(model) ? model.bytes : this.engine.bytesOf(model)]))
    const computer = { ...this.computer(), have }
    const offer = offerFor(computer, tested)
    const onDisk = this.engine.onDisk(known)
    // Explicit choices may be untested. The on-disk fallback and offer must be tested.
    const picked = this.choice.read()
    // A hidden model already picked and on disk can keep answering.
    const choices = known.filter(model => visible.includes(model) || (model.id === picked && this.engine.installed(model)))
    const current = currentModel(picked, choices, onDisk.filter(model => tested.includes(model)), offer)
    return { offer, onDisk, computer, sections, visible, runnable: runsOn(computer, visible), current }
  }

  /**
   * This computer and the models offered on it, for the screen that lists them.
   * @param look - what was just read.
   * @param blocked - why no local model can run here, when none can.
   */
  private view({ offer, current, runnable, computer, sections, visible }: Look, blocked?: string): BuiltinView {
    const appleSilicon = computer.platform === 'darwin' && computer.arch === 'arm64'
    const profile = this.engine.profile
    const memoryGb = computer.memory / GIB
    const running = this.engine.running()
    const sample = this.load()
    const inUse = current !== undefined && this.engine.installed(current) ? current.id : undefined
    const models = visible.toSorted((one, other) => other.bytes - one.bytes).map((model): BuiltinModelView => {
      const have = computer.have?.[model.id] ?? 0
      const here = this.engine.has(model)
      const fits = runnable.some(each => each.id === model.id)
      const quantization = /(?:^|[-.])((?:I?Q[1-8](?:_[A-Z0-9]+)*|BF16|F16|F32|MXFP4))\.gguf$/i.exec(model.file)?.[1]?.toUpperCase()
      const percent = Math.floor((have / model.bytes) * 100)
      const stopped = this.failure?.model.id === model.id ? this.failure : undefined
      const download: BuiltinModelView['download'] =
        this.install?.model.id === model.id ? { state: 'running', ...(this.install.percent === undefined ? {} : { percent: this.install.percent }) }
        : here ? undefined
        : stopped !== undefined && !stopped.paused ? { state: 'failed', percent, failure: stopped.text }
        // What a download that was stopped left, in this run of the app or an earlier one.
        : stopped !== undefined || have > 0 ? { state: 'paused', percent }
        : undefined
      return {
        id: model.id,
        label: model.label,
        section: model.section,
        source: model.source,
        ...(model.base === undefined ? {} : { base: model.base }),
        ...(quantization === undefined ? {} : { quantization }),
        tested: model.proven,
        sizeGb: model.bytes / GB,
        thinks: model.thinks,
        // Measured with the context a computer with 16 GB or more gets. A smaller one gets half: not measured, not said.
        ...(model.usesGb !== undefined && computer.memory >= 16 * GIB ? { usesGb: model.usesGb } : {}),
        needMemoryGb: neededGb(model),
        needDiskGb: diskNeededGb(model, have),
        haveGb: have / GB,
        onDisk: here,
        inUse: model.id === inUse,
        recommended: offer.model?.id === model.id,
        fitsMemory: fits,
        fitsDisk: fitsDisk(model, computer.freeDisk, have),
        ...(running?.model.id === model.id ? { loaded: { context: running.context } } : {}),
        ...(download === undefined ? {} : { download }),
        ...(fits || here ? {} : { unavailable: !appleSilicon && model.id !== SMALLEST_MODEL.id ? 'system' as const : 'memory' as const }),
      }
    })
    return {
      computer: {
        ...(computer.chip === undefined ? {} : { chip: computer.chip }),
        system: SYSTEMS[computer.platform] ?? computer.platform,
        arch: computer.arch,
        appleSilicon,
        memoryGb,
        budgetGb: memoryGb * MEMORY_SHARE,
        ...(sample?.memoryFreeBytes === undefined ? {} : { freeMemory: { gb: sample.memoryFreeBytes / GIB, at: sample.at } }),
        ...(computer.freeDisk === undefined ? {} : { freeDiskGb: Math.round(computer.freeDisk / GB) }),
        ...(blocked === undefined ? {} : { blocked }),
      },
      execution: {
        profile,
        ...contextPlan(computer.memory, profile),
        pending: running !== undefined && running.profile !== profile,
      },
      busy: this.install !== undefined || this.visionDownload !== undefined,
      ...(current !== undefined && this.engine.installed(current) && this.engine.supportsVision(current) ? {
        vision: this.visionDownload !== undefined ? 'downloading' as const
          : !this.engine.visionInstalled(current) ? 'missing' as const
          : running?.model.id === current.id && running.vision !== true ? 'next-start' as const : 'ready' as const,
      } : {}),
      sections,
      models: blocked === undefined ? models : [],
    }
  }

  async status(): Promise<RuntimeStatus> {
    const base = { id: this.id, label: 'PerkOS Local', where: 'On this computer', local: true, routeClass: this.routeClass, models: [] as string[], defaultModel: '' }
    const { platform, arch, memory } = this.computer()
    const reason = unsupportedReason(platform, arch, memory)
    const seen = this.look()
    if (reason !== undefined) return { ...base, state: 'unavailable', detail: reason, actions: [], builtin: this.view(seen, reason) }
    const { offer, current, onDisk, runnable, visible } = seen
    const builtin = this.view(seen)
    const failure = this.failure !== undefined && visible.includes(this.failure.model) ? this.failure.text : undefined
    // While another model downloads, the one that is here keeps answering.
    const here = current !== undefined && this.engine.installed(current) ? { models: visible.includes(current) ? [current.id] : [], defaultModel: current.id } : {}
    if (this.install !== undefined) {
      return {
        ...base,
        ...here,
        state: 'busy',
        detail: visible.includes(this.install.model) ? `Getting ${this.install.model.label} ready on this computer…` : 'Getting a local model ready on this computer…',
        actions: [{ id: 'cancel', label: 'Cancel' }],
        progress: { label: this.install.label, ...(this.install.percent === undefined ? {} : { percent: this.install.percent }) },
        builtin,
      }
    }
    if (current === undefined) {
      return { ...base, state: 'needs-setup', detail: offer.note ?? 'No local model fits this computer yet.', actions: [], builtin }
    }
    if (!this.engine.installed(current)) {
      const others = [offer.model, ...offer.smaller].filter((model): model is LocalModel => model !== undefined && model.id !== current.id)
      return {
        ...base,
        state: 'needs-setup',
        detail: failure ?? [`Run ${current.label} on this computer with no Ollama, no account and no key. Sparky uses it to help you set up.`, ...(offer.note === undefined ? [] : [offer.note])].join(' '),
        actions: [{ id: 'install', label: download(current), primary: true }, ...others.map(model => ({ id: `install:${model.id}`, label: download(model) }))],
        builtin,
      }
    }
    const running = this.engine.running()
    // Largest first, like the offer.
    const idle = onDisk.filter(model => model.id !== current.id && visible.includes(model)).sort((one, other) => other.bytes - one.bytes)
    const actions: RuntimeAction[] = [
      ...(running === undefined ? [] : [{ id: 'stop', label: 'Free memory' }]),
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
      detail: failure ?? (running?.model.id === current.id ? `${current.label} is running with a ${running.context.toLocaleString('en-US')}-token context.` : `${current.label} is ready. It starts when an agent talks.`),
      actions,
      builtin,
    }
  }

  async act(actionId: string): Promise<void> {
    if (actionId === 'custom:add' || actionId.startsWith('custom:add:')) {
      await this.custom.add(actionId.slice('custom:add:'.length))
      this.onChange()
      return
    }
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
    const section = SECTION_IDS.find(each => id === `accept:${each}` || id === `hide:${each}`)
    if (verb === 'section' && section !== undefined) {
      this.sections.write(section, id === `accept:${section}`)
      this.onChange()
      return
    }
    const { current, onDisk, runnable, computer, visible } = this.look()
    if (verb === 'profile' && (id === 'balanced' || id === 'low-memory')) {
      this.engine.setProfile(id)
      this.onChange()
      return
    }
    if (verb === 'vision' && id === 'cancel') {
      this.visionDownload?.abort()
      return
    }
    if (verb === 'vision' && id === 'install') {
      if (current === undefined || !this.engine.supportsVision(current)) throw new Error('This model does not support local vision.')
      if (this.install !== undefined || this.visionDownload !== undefined) throw new Error('Wait for the active download to finish.')
      const download = new AbortController()
      this.visionDownload = download
      this.onChange()
      try {
        await this.engine.installVision(current, download.signal)
      } catch (error) {
        if (!download.signal.aborted) throw error
      } finally {
        this.visionDownload = undefined
        this.onChange()
      }
      return
    }
    if (verb === 'install') {
      if (this.visionDownload !== undefined) throw new Error('Wait for vision support to finish downloading.')
      const model = id === undefined ? current : runnable.find(each => each.id === id && fitsDisk(each, computer.freeDisk, computer.have?.[each.id]))
      if (model === undefined || !visible.includes(model)) throw new Error('That model is not offered for this computer.')
      return this.download(model)
    }
    if (verb === 'use' && id !== undefined) {
      const model = onDisk.find(each => each.id === id && runnable.some(other => other.id === id))
      if (model === undefined) throw new Error('That model is not on this computer.')
      this.choice.write(model.id)
      // The one that was running makes room now; the new one starts when an agent talks.
      if (this.engine.running()?.model.id !== model.id) this.engine.stop()
      this.onChange()
      return
    }
    const forget = verb === 'custom' && id?.startsWith('remove:') === true
    if ((verb === 'remove' || forget) && id !== undefined) {
      const model = forget ? this.custom.models.find(each => each.id === id.slice('remove:'.length)) : onDisk.find(each => each.id === id)
      if (model === undefined) throw new Error('That model is not on this computer.')
      if (model.id === current?.id) throw new Error(`${model.label} is the model in use. Switch to another one before deleting it.`)
      if (!visible.includes(model)) throw new Error('That model is not offered for this computer.')
      if (forget && this.install?.model.id === model.id) throw new Error('Cancel the model download before removing it.')
      this.engine.remove(model)
      if (forget) {
        this.custom.remove(model.id)
        if (this.failure?.model.id === model.id) this.failure = undefined
      }
      this.onChange()
      return
    }
    throw new Error(`Unknown action "${actionId}".`)
  }

  private async download(model: LocalModel): Promise<void> {
    if (this.install !== undefined) {
      if (this.install.model.id === model.id) return
      throw new Error(`${this.install.model.label} is downloading. One download runs at a time: wait for it or cancel it first.`)
    }
    const controller = new AbortController()
    this.install = { controller, model, label: 'Starting download' }
    this.failure = undefined
    // What the person had picked when they asked for this one.
    const picked = this.choice.read()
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
      // The pick counts once the model is here whole. Until then the computer keeps what it had. A person
      // who picked another model while this one came down keeps that pick: this one is then just here to use.
      if (this.choice.read() === picked && this.look().visible.includes(model)) this.choice.write(model.id)
    } catch (error) {
      const paused = controller.signal.aborted
      this.failure = { model, paused, text: paused ? 'Download paused. Download again to resume where it stopped.' : (error instanceof Error ? error.message : String(error)) }
    } finally {
      this.install = undefined
      this.onChange()
    }
  }

  /** @returns the model this computer runs, when it is here to run. */
  private ready(model: string): LocalModel {
    const { current: selected, visible } = this.look()
    const current = model === '' || model === selected?.id ? selected : visible.find(entry => entry.id === model)
    if (current === undefined || !this.engine.installed(current)) throw new Error(`Download ${current?.label ?? 'a local model'} in Settings, under Models, first.`)
    return current
  }

  route(requested = ''): Promise<EngineRoute> {
    return this.openRoute(requested, true)
  }

  reservationRoute(requested: string): Promise<EngineRoute> {
    return this.openRoute(requested, false)
  }

  private async openRoute(requested: string, replaceModel: boolean): Promise<EngineRoute> {
    const model = this.ready(requested)
    const server = await this.engine.start(model, { replaceModel })
    this.onChange()
    // The engine reports one slot's window, not the shared KV pool.
    return { id: this.id, routeClass: this.routeClass, label: model.label, baseURL: server.baseURL, apiKey: server.apiKey,
      model: model.id, contextWindow: server.context, maxTokens: 8192,
      ...(replaceModel ? {} : { reserveSlot: () => this.engine.reserve(server) }) }
  }

  async inspectImage(requested: string, png: Uint8Array, prompt: string, signal: AbortSignal): Promise<string> {
    const model = this.ready(requested)
    if (!this.engine.visionInstalled(model)) throw new Error('Download vision support in Settings → Models first.')
    const server = await this.engine.start(model)
    this.onChange()
    if (server.vision !== true) throw new Error('Vision is ready for the next start. Use Free memory in Settings → Models when the model is idle.')
    const response = await fetch(`${server.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${server.apiKey}` },
      body: JSON.stringify({
        model: model.id, messages: [{ role: 'user', content: [
          { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from(png).toString('base64')}` } },
          { type: 'text', text: prompt },
        ] }],
        max_tokens: 768, chat_template_kwargs: { enable_thinking: false },
      }), signal,
    })
    if (!response.ok) throw new Error(`PerkOS Local could not inspect the image (HTTP ${response.status}).`)
    const reply: unknown = await response.json()
    const choices = field(reply, 'choices')
    const answer = Array.isArray(choices) ? field(field(choices[0], 'message'), 'content') : undefined
    if (typeof answer !== 'string' || answer.trim() === '') throw new Error('PerkOS Local returned an empty image description.')
    return answer.trim()
  }

  async *chat(request: RuntimeChatRequest): AsyncGenerator<RuntimeChunk> {
    const model = this.ready(request.model)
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
      body: JSON.stringify({
        model: model.id, messages, stream: true, stream_options: { include_usage: true },
        chat_template_kwargs: { enable_thinking: false },
        ...(request.maxOutputTokens === undefined ? {} : { max_tokens: request.maxOutputTokens }),
        ...(request.responseSchema === undefined ? {} : { response_format: { type: 'json_object', schema: request.responseSchema } }),
      }),
      signal: request.signal,
    })
    if (!response.ok || response.body === null) throw new Error(`The built-in model could not answer (HTTP ${response.status}).`)
    yield { type: 'identity', identity: { model: model.id, modelSource: 'flag' } }
    let tokens: ReturnType<typeof usageOf> | undefined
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
  const computer = config.computer ?? ((): Computer => {
    const free = freeDisk(config.dataDir)
    const chip = cpus()[0]?.model.trim()
    return { platform: process.platform, arch: process.arch, memory: totalmem(), ...(free === undefined ? {} : { freeDisk: free }), ...(chip === undefined || chip === '' ? {} : { chip }) }
  })
  const engine = new BuiltinEngine(root, undefined, defaultMemoryProfile(computer()))
  ctx.on('node-load/sweep', done => done(engine.sweep()))
  const sweepTimer = setInterval(() => {
    try {
      const stopped = engine.sweep()
      ctx.get('log')?.write('info', 'pressure.sweep', { data: { stopped } })
    } catch (error) {
      ctx.get('log')?.write('warn', 'pressure.sweep_failed', { msg: String(error) })
    }
  }, 10 * 60_000).unref()
  ctx.effect(() => () => clearInterval(sweepTimer))
  const runtime = new BuiltinRuntime(engine, new ModelChoice(join(root, 'choice.json')), new ModelSections(join(root, 'sections.json')), config.models ?? LOCAL_MODELS, new CustomModels(join(root, 'custom-models.json')), computer, () => ctx.get('nodeLoad')?.latest, () => {
    void ctx.runtimes.refresh()
  })
  ctx.effect(() => ctx.runtimes.add(runtime))
  ctx.effect(() => async () => {
    await runtime.act('vision:cancel')
    await engine.close()
  })
}
