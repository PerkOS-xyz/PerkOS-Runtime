import type { RouteClass } from '../../shared/contract'
import { personalDataMatches, type PersonalData } from '../../shared/knowledge-scan'

const labels: Record<PersonalData, string> = {
  'person name': 'PERSON',
  'email address': 'EMAIL',
  'phone number': 'PHONE',
  'wallet address': 'WALLET',
  'government ID': 'ID',
  'street address': 'ADDRESS',
  amount: 'AMOUNT',
}
const placeholder = /\[(?:PERSON|EMAIL|PHONE|WALLET|ID|ADDRESS|AMOUNT|TEXT)_\d+\]/g

/** One model turn owns this map. Pass only masked text to the model and restore only display text. */
export class KnowledgeSanitizer {
  #values = new Map<string, string>()
  #tokens = new Map<string, string>()
  #counts = new Map<string, number>()

  private token(label: string, value: string): string {
    const existing = this.#tokens.get(value)
    if (existing !== undefined) return existing
    const count = (this.#counts.get(label) ?? 0) + 1
    this.#counts.set(label, count)
    const token = '[' + label + '_' + count + ']'
    this.#tokens.set(value, token)
    this.#values.set(token, value)
    return token
  }

  mask(text: string): string {
    const spans = personalDataMatches(text).map(({ kind, start, end }) => ({ label: labels[kind], start, end }))
    // Existing placeholder-shaped note text must stay distinct from tokens issued in this turn.
    for (const { index, 0: match } of text.matchAll(placeholder)) {
      spans.push({ label: 'TEXT', start: index, end: index + match.length })
    }
    spans.sort((a, b) => a.start - b.start || b.end - a.end)
    const merged: typeof spans = []
    for (const span of spans) {
      const previous = merged.at(-1)
      if (previous !== undefined && span.start < previous.end) previous.end = Math.max(previous.end, span.end)
      else merged.push(span)
    }
    let end = 0
    let masked = ''
    for (const span of merged) {
      masked += text.slice(end, span.start) + this.token(span.label, text.slice(span.start, span.end))
      end = span.end
    }
    return masked + text.slice(end)
  }

  restore(answer: string): string {
    return answer.replace(placeholder, token => this.#values.get(token) ?? token)
  }

  /** Forget values for notes that were shortened or dropped before dispatch. */
  retain(prompt: string): void {
    const sent = new Set(Array.from(prompt.matchAll(placeholder), match => match[0]))
    for (const token of this.#values.keys()) {
      if (!sent.has(token)) this.#values.delete(token)
    }
    this.#tokens.clear()
    this.#counts.clear()
  }

  clear(): void {
    this.#values.clear()
    this.#tokens.clear()
    this.#counts.clear()
  }
}

/** Activation is internal and defaults to off until the project setting is introduced. */
export function knowledgeSanitizer(route: RouteClass | undefined, enabled = false): KnowledgeSanitizer | undefined {
  return enabled && route !== 'local' ? new KnowledgeSanitizer() : undefined
}
