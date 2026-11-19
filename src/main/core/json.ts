/**
 * Read a field from parsed JSON without trusting its shape.
 * @param value - parsed JSON.
 * @param key - field name.
 * @returns the field value, or undefined.
 */
export function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined
}

/**
 * Token counts from an OpenAI-compatible stream event, where the provider sent them.
 * @param event - one parsed event.
 * @returns prompt and output tokens, or undefined.
 */
export function usageOf(event: unknown): { prompt: number; output: number; cached?: number } | undefined {
  const usage = field(event, 'usage') ?? field(field(event, 'x_groq'), 'usage')
  const prompt = field(usage, 'prompt_tokens')
  const output = field(usage, 'completion_tokens')
  const cached = field(field(usage, 'prompt_tokens_details'), 'cached_tokens')
  return typeof prompt === 'number' && typeof output === 'number' ? { prompt, output, ...(typeof cached === 'number' ? { cached } : {}) } : undefined
}
