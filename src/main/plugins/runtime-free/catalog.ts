/**
 * Free model providers that speak the OpenAI chat API. The list, base URLs and
 * key pages come from FreeLLMAPI (github.com/tashfeenahmed/freellmapi, MIT),
 * narrowed to providers with a lasting free tier and no card.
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
  /** A prefix the model list adds to ids that chat requests leave out. */
  stripPrefix?: string
  /** Keeps only the models that are free, for providers that also list paid ones. */
  freeOnly?: (model: string) => boolean
  /** Preferred default models, best first. An entry matches exactly, or else as part of an id. */
  prefer: string[]
  headers?: Record<string, string>
  /** The bearer token a keyless provider accepts, for clients that always send one. */
  anonymousKey?: string
  /** Token counts arrive only when a stream asks for them (`stream_options.include_usage`). */
  streamUsage?: boolean
}

/** Ids of speech, embedding, image, safety and other models that cannot hold a chat. */
export const NOT_CHAT = /whisper|tts|guard|embed|rerank|moderation|transcri|speech|audio|voxtral|imagen|veo|aqa|orpheus|playai|ocr|image|live/i

const endsFree = (model: string): boolean => model.endsWith(':free')

export const FREE_PROVIDERS: FreeProvider[] = [
  {
    id: 'kilo',
    label: 'Kilo Gateway',
    summary: 'A few strong open models with no account and no key. Rate limited per computer.',
    caveat: 'Kilo may use messages sent to its free models for training.',
    baseUrl: 'https://api.kilo.ai/api/gateway/v1',
    modelsUrl: 'https://api.kilo.ai/api/gateway/models',
    anonymousKey: 'anonymous',
    freeOnly: endsFree,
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
    prefer: ['gemini-2.5-flash', 'flash'],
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
    freeOnly: endsFree,
    prefer: ['meta-llama/llama-3.3-70b-instruct:free', ':free'],
    headers: { 'HTTP-Referer': 'https://perkos.xyz', 'X-Title': 'PerkOS Agent' },
  },
]

/**
 * @param models - the provider's models.
 * @param prefer - preferred ids, best first.
 * @returns the default model: the first exact match, else the first partial match, else the first model.
 */
export function pickDefault(models: readonly string[], prefer: readonly string[]): string {
  for (const wanted of prefer) if (models.includes(wanted)) return wanted
  for (const wanted of prefer) {
    const found = models.find(model => model.includes(wanted))
    if (found !== undefined) return found
  }
  return models[0] ?? ''
}
