/**
 * Free models online: offers each free provider on the Connections screen and
 * answers agents through the connected ones. A model id is
 * `<provider>/<model>`. When a provider is busy or refuses before any text
 * arrives, the turn can move to a connected provider of the same route class.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { RuntimeStatus } from '../../../shared/contract'
import { ROUTE_CLASS_LABELS } from '../../../shared/model-choice'
import type { ActiveConnection } from '../../core/connections'
import { field } from '../../core/json'
import type { BotRuntime, EngineRoute, RuntimeChatRequest, RuntimeChunk } from '../../core/runtime'
import { textChat } from '../../core/text-chat'
import { answersInText, FREE_PROVIDERS, type FreeProvider, NOT_CHAT, pickDefault, windowOf } from './catalog'

export const name = 'runtime-free'
export const inject = ['runtimes', 'connections']

export interface Config {
  /** The providers to offer; the built-in catalog when absent. */
  providers?: FreeProvider[]
}

/** A provider's refusal, with the HTTP status when there was one. */
class ProviderError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfter?: number) {
    super(message)
  }
}

/** Seconds a provider asked us to wait, from its Retry-After header. */
function retryAfter(response: Response): number | undefined {
  const value = response.headers.get('retry-after')
  if (value === null) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.min(Math.max(seconds, 1), 3600)
  const at = Date.parse(value)
  return Number.isNaN(at) ? undefined : Math.min(Math.max(Math.ceil((at - Date.now()) / 1000), 1), 3600)
}

/** How long a provider rests after it failed, when it does not say. */
const COOL_BUSY_S = 60
const COOL_DOWN_S = 30

const refused = (status: number): boolean => status === 401 || status === 403

/** The provider's own error text from a JSON error body, kept short. */
async function errorText(response: Response, key: string | undefined): Promise<string> {
  // Silent: an unreadable body leaves only the status, which the caller still says.
  const body = await response.text().catch(() => '')
  try {
    const parsed: unknown = JSON.parse(body)
    const error = field(parsed, 'error')
    const message = typeof error === 'string' ? error : field(error, 'message') ?? field(parsed, 'message') ?? field(parsed, 'detail')
    if (typeof message === 'string' && message !== '') {
      return (key ? message.replaceAll(key, '[redacted]') : message).slice(0, 160)
    }
  } catch {
    // Not JSON: the status line says enough.
  }
  return `HTTP ${response.status}`
}

async function request(url: string, provider: FreeProvider, key: string | undefined, signal: AbortSignal, body?: object): Promise<Response> {
  try {
    return await fetch(url, {
      headers: {
        ...provider.headers,
        ...(key === undefined ? {} : { authorization: `Bearer ${key}` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      signal,
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), redirect: 'error' }),
    })
  } catch {
    throw new ProviderError(`Could not reach ${provider.label}. Check the internet connection and try again.`)
  }
}

/**
 * Check a key (or a keyless service) and list the free chat models.
 * @param provider - the provider.
 * @param key - the pasted key, if the provider needs one.
 * @param signal - aborts the check.
 * @returns model ids, as chat requests name them.
 */
export async function listModels(provider: FreeProvider, key: string | undefined, signal: AbortSignal): Promise<string[]> {
  const keyRefused = `${provider.label} did not accept that key. Copy it again from ${provider.label} and paste it here.`
  if (provider.keyCheckUrl !== undefined && key !== undefined) {
    const check = await request(provider.keyCheckUrl, provider, key, signal)
    if (refused(check.status)) throw new ProviderError(keyRefused, check.status)
    if (!check.ok) throw new ProviderError(`${provider.label} answered ${await errorText(check, key)}. Try again in a minute.`, check.status)
  }
  const response = await request(provider.modelsUrl ?? `${provider.baseUrl}/models`, provider, key, signal)
  if (refused(response.status)) throw new ProviderError(keyRefused, response.status)
  if (!response.ok) throw new ProviderError(`${provider.label} answered ${await errorText(response, key)}. Try again in a minute.`, response.status)
  // Silent: a body that is not JSON lists no models, which is handled as an empty list.
  const data = field(await response.json().catch(() => undefined), 'data')
  const sizes = new Map<string, number>()
  const efforts = new Map<string, string[]>()
  const ids = (Array.isArray(data) ? data : [])
    .flatMap(entry => {
      const raw = field(entry, 'id')
      if (typeof raw !== 'string') return []
      const id = provider.stripPrefix !== undefined && raw.startsWith(provider.stripPrefix) ? raw.slice(provider.stripPrefix.length) : raw
      if (!(provider.freeOnly?.(id, entry) ?? true) || NOT_CHAT.test(id) || !answersInText(entry)) return []
      // OpenRouter publishes each model's effort allowlist; absence means no selector.
      if (provider.id === 'openrouter') {
        const supported = field(field(entry, 'reasoning'), 'supported_efforts')
        const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
        const accepted = supported === null ? levels : Array.isArray(supported) ? levels.filter(level => supported.includes(level)) : []
        if (accepted.length) efforts.set(id, accepted)
      }
      const size = windowOf(entry)
      if (size !== undefined) sizes.set(id, size)
      return [id]
    })
  const models = [...new Set(ids)]
  if (models.length === 0) throw new ProviderError(`${provider.label} lists no free chat models right now. Try again later.`)
  windows.set(provider.id, { at: Date.now(), sizes, efforts })
  return models
}

/** Ollama's public catalog cannot prove a key works. A short chat can. */
async function validateChatKey(url: string, provider: FreeProvider, key: string, models: readonly string[], signal: AbortSignal): Promise<void> {
  const model = models.includes('gemma4:31b') ? 'gemma4:31b' : pickDefault(models, provider.prefer)
  const response = await request(url, provider, key, signal, {
    model, messages: [{ role: 'user', content: 'Reply OK.' }], stream: false, options: { num_predict: 4 },
  })
  if (refused(response.status)) throw new ProviderError(`${provider.label} did not accept that key. Copy it again from ${provider.label} and paste it here.`, response.status)
  if (!response.ok) throw new ProviderError(`${provider.label} answered ${await errorText(response, key)}. Try again in a minute.`, response.status)
  await response.body?.cancel()
}

/** The context window each provider gave for its models, from the last time its list was read. */
const windows = new Map<string, { at: number; sizes: Map<string, number>; efforts: Map<string, string[]> }>()
/** How long a list of windows is good for before it is read again. */
const WINDOWS_MS = 6 * 60 * 60_000
/** What a free model is given when its provider says nothing about its window. */
export const UNKNOWN_WINDOW = 131072

/**
 * @returns a model's context window as its provider gives it. The list is read again when it is old or was
 * never read on this run, and a provider that cannot be reached leaves the default.
 */
export async function modelWindow(provider: FreeProvider, key: string | undefined, model: string): Promise<number> {
  const known = windows.get(provider.id)
  // Silent: a list that cannot be read leaves the default window; the models screen says the provider's error.
  if (known === undefined || Date.now() - known.at > WINDOWS_MS) await listModels(provider, key, AbortSignal.timeout(5_000)).catch(() => undefined)
  return windows.get(provider.id)?.sizes.get(model) ?? UNKNOWN_WINDOW
}

interface Attempt {
  connection: ActiveConnection
  free: FreeProvider
  model: string
}

function routeClass(provider: FreeProvider): 'paid-api' | 'free' {
  return provider.keyUrl === undefined ? 'free' : 'paid-api'
}

/** Cooling can change the default provider within its route class. */
function defaultAttempt(attempts: Attempt[]): Attempt | undefined {
  return attempts.find(attempt => routeClass(attempt.free) === 'paid-api') ?? attempts[0]
}

class FreeRuntime implements BotRuntime {
  readonly id = 'free'
  /** Providers resting after they failed: until when, and why. */
  private readonly cooling = new Map<string, { until: number; reason: string }>()

  constructor(private readonly ctx: Context, private readonly providers: FreeProvider[]) {}

  /** Connected providers, keyed ones first: keyless ones are rate limited per computer. */
  private async connected(): Promise<Attempt[]> {
    const active = await this.ctx.connections.active(this.providers.map(provider => provider.id))
    const attempts = active.flatMap(connection => {
      const free = this.providers.find(provider => provider.id === connection.provider.id)
      return free === undefined ? [] : [{ connection, free, model: pickDefault(connection.models, free.prefer) }]
    })
    const ordered = [...attempts.filter(attempt => attempt.connection.key !== undefined), ...attempts.filter(attempt => attempt.connection.key === undefined)]
    // Resting providers go last: still tried when nothing else can answer.
    return [...ordered.filter(attempt => !this.resting(attempt.free.id)), ...ordered.filter(attempt => this.resting(attempt.free.id))]
  }

  private resting(providerId: string): boolean {
    const cool = this.cooling.get(providerId)
    if (cool === undefined) return false
    if (cool.until > Date.now()) return true
    this.cooling.delete(providerId)
    return false
  }

  private async candidates(model: string, avoid: string[] = []): Promise<{ own: Attempt | undefined; eligible: [Attempt, ...Attempt[]] }> {
    const connected = await this.connected()
    const fallback = defaultAttempt(connected)
    if (fallback === undefined) throw new Error('Connect a free provider in Settings, under Models, first.')

    const slash = model.indexOf('/')
    const providerId = slash < 0 ? '' : model.slice(0, slash)
    const selected = this.providers.find(provider => provider.id === providerId)
    // An engine retry of an implicit default keeps the first route's class even if it disconnected.
    const firstTried = this.providers.find(provider => `free-${provider.id}` === avoid[0])
    const choiceClass = routeClass(selected ?? firstTried ?? fallback.free)
    const [first, ...others] = connected.filter(attempt =>
      !avoid.includes(`free-${attempt.free.id}`) && routeClass(attempt.free) === choiceClass)
    if (first === undefined) {
      throw new Error(`No eligible provider can answer on the ${ROUTE_CLASS_LABELS[choiceClass]} route. Check your connections in Settings, under Models.`)
    }
    const eligible: [Attempt, ...Attempt[]] = [first, ...others]
    const own = eligible.find(attempt => attempt.free === selected)
    return { own: own === undefined ? undefined : { ...own, model: model.slice(slash + 1) }, eligible }
  }

  cool(routeId: string, reason: string, seconds = COOL_BUSY_S): void {
    const providerId = routeId.replace(/^free-/, '')
    this.cooling.set(providerId, { until: Date.now() + seconds * 1000, reason })
    void this.ctx.runtimes.refresh()
  }

  async status(): Promise<RuntimeStatus> {
    const attempts = await this.connected()
    const base = {
      id: this.id, label: 'Free models', where: 'Online', local: false, actions: [],
      providerRouteClasses: Object.fromEntries(this.providers.map(provider => [provider.id, routeClass(provider)])),
    }
    const first = defaultAttempt(attempts)
    if (first === undefined) {
      return { ...base, state: 'needs-setup', detail: 'Connect a free provider in Settings, under Models. Most take a minute and no card.', models: [], defaultModel: '' }
    }
    const defaultClass = routeClass(first.free)
    const busy = attempts.every(attempt => routeClass(attempt.free) !== defaultClass || this.resting(attempt.free.id))
    const names = attempts.map(attempt => attempt.free.label).join(', ')
    const cooling = attempts.filter(attempt => this.resting(attempt.free.id)).map(attempt => ({
      label: attempt.free.label,
      until: this.cooling.get(attempt.free.id)?.until ?? 0,
      reason: this.cooling.get(attempt.free.id)?.reason ?? '',
    }))
    return {
      ...base,
      routeClass: defaultClass,
      ...(cooling.length === 0 ? {} : { cooling }),
      state: busy ? 'busy' : 'ready',
      detail: busy ? 'All providers for the default route are resting.' : `Answers come from ${names}, not this computer.`,
      models: attempts.flatMap(attempt => attempt.connection.models.map(model => `${attempt.free.id}/${model}`)),
      defaultModel: `${first.free.id}/${first.model}`,
      modelCatalog: (await Promise.all(attempts.map(async attempt => {
        await modelWindow(attempt.free, attempt.connection.key, attempt.model)
        return attempt.connection.models.map(model => ({
          slug: `${attempt.free.id}/${model}`, displayName: `${attempt.free.id}/${model}`,
          contextWindow: windows.get(attempt.free.id)?.sizes.get(model) ?? UNKNOWN_WINDOW,
          effortLevels: windows.get(attempt.free.id)?.efforts.get(model),
        }))
      }))).flat(),
    }
  }

  /**
   * The engine prefers the selected model and can retry on another provider
   * within its route class.
   */
  async route(model: string, avoid: string[] = []): Promise<EngineRoute> {
    const { own, eligible } = await this.candidates(model, avoid)
    // Prefer the selected model if its provider can answer or every eligible provider is resting.
    const usable = own !== undefined && (!this.resting(own.free.id) || eligible.every(attempt => this.resting(attempt.free.id)))
    const attempt = usable ? own : eligible[0]
    const key = attempt.connection.key ?? attempt.free.anonymousKey
    if (key === undefined) throw new Error(`${attempt.free.label} cannot run an agent with tools yet. Connect a provider with a key, such as Groq.`)
    return {
      id: `free-${attempt.free.id}`,
      routeClass: routeClass(attempt.free),
      label: attempt.free.label,
      baseURL: attempt.free.baseUrl,
      apiKey: key,
      model: attempt.model,
      // The model's own window when its provider gives one: free models run from 65 thousand to a million tokens.
      contextWindow: await modelWindow(attempt.free, attempt.connection.key, attempt.model),
      effortLevels: windows.get(attempt.free.id)?.efforts.get(attempt.model),
      maxTokens: 8192,
      ...(attempt.free.headers === undefined ? {} : { headers: attempt.free.headers }),
    }
  }

  async *chat(request: RuntimeChatRequest): AsyncGenerator<RuntimeChunk> {
    const { own, eligible } = await this.candidates(request.model)
    const attempts = own === undefined
      ? eligible
      : [own, ...eligible.filter(attempt => attempt.free !== own.free)]
    if (own === undefined && request.model !== '') yield { type: 'status', text: `That model's provider is not connected. Using ${eligible[0].free.label}.` }

    const failures: string[] = []
    for (const [index, attempt] of attempts.entries()) {
      if (index > 0) yield { type: 'status', text: `${failures.at(-1)} Trying ${attempt.free.label}…` }
      let started = false
      try {
        yield { type: 'route', route: `free-${attempt.free.id}`, routeClass: routeClass(attempt.free) }
        for await (const chunk of this.stream(attempt, request)) {
          if (chunk.type === 'text') started = true
          yield chunk
        }
        return
      } catch (error) {
        if (request.signal.aborted || started) throw error
        const status = error instanceof ProviderError ? error.status : undefined
        if (status === 429) this.cool(attempt.free.id, 'busy (rate limited)', error instanceof ProviderError ? error.retryAfter : undefined)
        else if (status === undefined || status >= 500) this.cool(attempt.free.id, 'not answering', COOL_DOWN_S)
        if (status !== undefined && refused(status)) {
          this.ctx.connections.fail(attempt.free.id, `${attempt.free.label} stopped accepting the key. Connect it again with a new key.`)
        }
        const reason = status === 429 ? 'is busy right now' : status !== undefined && refused(status) ? 'refused the key' : 'could not answer'
        failures.push(`${attempt.free.label} ${reason}.`)
      }
    }
    throw new Error(`No free provider could answer. ${failures.join(' ')}`)
  }

  private async *stream({ connection, free, model }: Attempt, request: RuntimeChatRequest): AsyncGenerator<RuntimeChunk> {
    yield* textChat({ ...request, model }, { ...free, key: connection.key, id: `free-${free.id}` },
      async response => new ProviderError(await errorText(response, connection.key), response.status, retryAfter(response)),
      message => new ProviderError(message))
  }
}

/**
 * Offer every free provider on the Connections screen and register the `free` runtime.
 * @param ctx - plugin context.
 * @param config - plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const providers = config.providers ?? FREE_PROVIDERS
  for (const provider of providers) {
    ctx.effect(() => ctx.connections.register({
      id: provider.id,
      label: provider.label,
      section: 'free',
      method: provider.keyUrl === undefined ? 'none' : 'key',
      summary: provider.summary,
      ...(provider.keyUrl === undefined ? {} : { keyUrl: provider.keyUrl }),
      ...(provider.keyPlaceholder === undefined ? {} : { keyPlaceholder: provider.keyPlaceholder }),
      ...(provider.caveat === undefined ? {} : { caveat: provider.caveat }),
      check: async (key, signal) => listModels(provider, key, signal),
      ...(provider.keyChatCheckUrl === undefined ? {} : {
        validateKey: (key, models, signal) => validateChatKey(provider.keyChatCheckUrl!, provider, key, models, signal),
      }),
    }))
  }
  ctx.effect(() => ctx.runtimes.add(new FreeRuntime(ctx, providers)))
  ctx.on('connections/changed', () => {
    void ctx.runtimes.refresh()
  })
}
