/**
 * Free model providers that speak the OpenAI chat API. The list, base URLs and
 * key pages come from FreeLLMAPI (github.com/tashfeenahmed/freellmapi, MIT),
 * primarily providers with a lasting free tier and no card.
 */

export interface FreeProvider {
  id: string
  label: string
  summary: string
  caveat?: string
  /** Where the person creates a key; absent for keyless providers. */
  keyUrl?: string
  keyPlaceholder?: string
  /** OpenAI-compatible root; `/chat/completions` and `/models` are appended. */
  baseUrl: string
  /** The model list, when it is not `<baseUrl>/models`. */
  modelsUrl?: string
  /** An authenticated URL that rejects a bad key, for providers whose model list is public. */
  keyCheckUrl?: string
  /** Native chat endpoint used for a small, authenticated probe on connect. */
  keyChatCheckUrl?: string
  /** A prefix the model list adds to ids that chat requests leave out. */
  stripPrefix?: string
  /**
   * Keeps only the models that are free, for providers that also list paid ones. It reads the model's id and
   * the provider's own entry for it, which says more than a name does: a price, or a free flag.
   */
  freeOnly?: (model: string, entry: unknown) => boolean
  /** Preferred ids, best first, or a selector for the models listed by the connection. */
  prefer: string[] | ((models: readonly string[]) => string)
  headers?: Record<string, string>
  /** The bearer token a keyless provider accepts, for clients that always send one. */
  anonymousKey?: string
  /** Token counts arrive only when a stream asks for them (`stream_options.include_usage`). */
  streamUsage?: boolean
}

/** Ids of speech, embedding, image, safety and other models that cannot hold a chat. */
export const NOT_CHAT = /whisper|tts|guard|embed|rerank|moderation|transcri|speech|audio|voxtral|imagen|veo|aqa|orpheus|playai|ocr|image|live/i

const endsFree = (model: string): boolean => model.endsWith(':free')

const part = (value: unknown, key: string): unknown => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined)

/** @returns whether a provider's entry prices both the prompt and the answer at zero. */
export function zeroPrice(entry: unknown): boolean {
  const pricing = part(entry, 'pricing')
  const zero = (value: unknown): boolean => value === 0 || (typeof value === 'string' && value.trim() !== '' && Number(value) === 0)
  return zero(part(pricing, 'prompt')) && zero(part(pricing, 'completion'))
}

/** @returns false for a model whose entry says it answers with more than text, such as music or images. */
export function answersInText(entry: unknown): boolean {
  const out = part(part(entry, 'architecture'), 'output_modalities')
  return !Array.isArray(out) || (out.length === 1 && out[0] === 'text')
}

/**
 * @returns the context window a provider's entry gives for a model, in tokens; undefined when it gives none.
 * Each provider names it its own way.
 */
export function windowOf(entry: unknown): number | undefined {
  const candidates = [part(entry, 'context_length'), part(entry, 'context_window'), part(entry, 'max_context_length'), part(part(entry, 'top_provider'), 'context_length'), part(entry, 'inputTokenLimit'), part(part(entry, 'limit'), 'context')]
  return candidates.find((value): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0)
}

function preferGemini(models: readonly string[]): string {
  const candidates = models.flatMap(model => {
    const match = /^gemini-(\d+(?:\.\d+)*)-(flash|pro)(?:-|$)/.exec(model)
    const version = match?.[1]
    return version === undefined ? [] : [{ model, version, flash: match?.[2] === 'flash' }]
  })
  candidates.sort((a, b) =>
    Number(b.flash) - Number(a.flash) || b.version.localeCompare(a.version, 'en', { numeric: true }),
  )
  return candidates[0]?.model ?? pickDefault(models, ['gemini-2.5-flash', 'flash'])
}

export const FREE_PROVIDERS: FreeProvider[] = [
  {
    id: 'kilo',
    label: 'Kilo Gateway',
    summary: 'A few strong open models with no account and no key. Rate limited per computer.',
    caveat: 'Kilo may use messages sent to its free models for training.',
    baseUrl: 'https://api.kilo.ai/api/gateway/v1',
    modelsUrl: 'https://api.kilo.ai/api/gateway/models',
    anonymousKey: 'anonymous',
    // Kilo marks its free models itself; the suffix covers an entry that lacks the mark.
    freeOnly: (model, entry) => part(entry, 'isFree') === true || endsFree(model),
    prefer: ['nvidia/nemotron-3-ultra-550b-a55b:free', 'nvidia/nemotron-3.5-lightning:free'],
  },
  {
    id: 'groq',
    streamUsage: true,
    label: 'Groq',
    summary: 'Very fast open models such as Llama, Qwen and GPT-OSS. Free key, no card.',
    keyUrl: 'https://console.groq.com/keys',
    keyPlaceholder: 'gsk_…',
    baseUrl: 'https://api.groq.com/openai/v1',
    prefer: ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'qwen/qwen3-32b'],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    summary: 'DeepSeek chat and reasoning models. API usage is billed by DeepSeek.',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    keyPlaceholder: 'sk-…',
    baseUrl: 'https://api.deepseek.com',
    prefer: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'ollama-cloud',
    label: 'Ollama Cloud',
    summary: 'Hosted models from Ollama. Usage is subject to your Ollama plan limits.',
    keyUrl: 'https://ollama.com/settings/keys',
    baseUrl: 'https://ollama.com/v1',
    keyChatCheckUrl: 'https://ollama.com/api/chat',
    prefer: ['kimi-k3.1-pro', 'glm-5.3', 'deepseek-v4.1-flash'],
  },
  {
    id: 'cerebras',
    streamUsage: true,
    label: 'Cerebras',
    summary: 'Fast open models with a daily free allowance. Free key, no card.',
    keyUrl: 'https://cloud.cerebras.ai',
    keyPlaceholder: 'csk-…',
    baseUrl: 'https://api.cerebras.ai/v1',
    prefer: ['gpt-oss-120b', 'llama-3.3-70b', 'qwen-3'],
  },
  {
    id: 'google',
    streamUsage: true,
    label: 'Google AI Studio',
    summary: 'Gemini and Gemma models on the free tier. Sign in with a Google account.',
    caveat: 'On the free tier Google may use your messages to improve its products.',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyPlaceholder: 'AIza…',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    stripPrefix: 'models/',
    freeOnly: model => /^(gemini|gemma)/.test(model),
    prefer: preferGemini,
  },
  {
    id: 'mistral',
    label: 'Mistral',
    summary: 'Mistral models on the free Experiment plan. Needs a phone number, no card.',
    keyUrl: 'https://console.mistral.ai/api-keys/',
    baseUrl: 'https://api.mistral.ai/v1',
    prefer: ['mistral-small-latest', 'mistral-medium-latest'],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    summary: 'Free models from many labs with one key. Only the free ones are listed.',
    caveat: 'Free models have a small daily limit.',
    keyUrl: 'https://openrouter.ai/keys',
    keyPlaceholder: 'sk-or-…',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyCheckUrl: 'https://openrouter.ai/api/v1/key',
    // By its price, so a free model or router that drops the suffix is still listed.
    freeOnly: (model, entry) => endsFree(model) || zeroPrice(entry),
    prefer: ['meta-llama/llama-3.3-70b-instruct:free', ':free'],
    headers: { 'HTTP-Referer': 'https://perkos.xyz', 'X-Title': 'PerkOS Agent' },
  },
]

/**
 * @param models - the provider's models.
 * @param prefer - preferred ids, best first, or a provider-specific selector.
 * @returns the selected model, or for a list of preferences, the first exact match, partial match or listed model.
 */
export function pickDefault(models: readonly string[], prefer: readonly string[] | ((models: readonly string[]) => string)): string {
  if (typeof prefer === 'function') return prefer(models)
  for (const wanted of prefer) if (models.includes(wanted)) return wanted
  for (const wanted of prefer) {
    const found = models.find(model => model.includes(wanted))
    if (found !== undefined) return found
  }
  return models[0] ?? ''
}
