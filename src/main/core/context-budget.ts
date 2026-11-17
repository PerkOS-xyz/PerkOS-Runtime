import type { BotRuntime } from './runtime'
import type { Log } from './log'

/** The same estimate for every turn, including rendered separators. */
export const contextSize = (text: string): number => Math.ceil(text.length / 4)
export interface ContextPart {
  name: string
  /** Lower numbers survive longer. */
  priority: number
  text: string
  required?: boolean
}
export interface ContextTrim { window: number; budget: number; cut: Array<{ name: string; characters: number }> }

export async function modelWindow(runtime: BotRuntime, model: string): Promise<number | undefined> {
  return runtime.contextWindow?.(model) ?? (await runtime.route?.(model))?.contextWindow
}

/** Reserve a quarter for the answer and a quarter for tool output. */
export function buildContext(parts: readonly ContextPart[], window: number | undefined, render: (texts: string[]) => string = texts => texts.filter(Boolean).join('\n\n'), trimmed?: (data: ContextTrim) => void): string[] {
  const texts = parts.map(part => part.text)
  if (window === undefined || !Number.isFinite(window) || window <= 0) return texts
  const budget = Math.floor(window / 2)
  const cut: ContextTrim['cut'] = []
  const order = parts.map((part, index) => ({ ...part, index })).filter(part => !part.required).sort((a, b) => b.priority - a.priority || a.index - b.index)
  for (const part of order) {
    if (contextSize(render(texts)) <= budget) break
    if (!part.text) continue
    const notice = `${part.name} left out: 1.`
    texts[part.index] = notice
    if (contextSize(render(texts)) <= budget) {
      let low = 0, high = part.text.length
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        texts[part.index] = `${part.text.slice(0, mid)}\n${notice}`
        if (contextSize(render(texts)) <= budget) low = mid
        else high = mid - 1
      }
      texts[part.index] = low ? `${part.text.slice(0, low)}\n${notice}` : notice
      cut.push({ name: part.name, characters: part.text.length - low })
    } else cut.push({ name: part.name, characters: part.text.length })
  }
  if (cut.length) trimmed?.({ window, budget, cut })
  if (contextSize(render(texts)) > budget) throw new Error('The instructions and current request exceed this model’s context budget. Use a model with a larger window or shorten the request.')
  return texts
}

export function journalTrim(log: Log | undefined, fields: { agentId?: string; taskId?: string; runId?: string } = {}): (data: ContextTrim) => void {
  return data => log?.write('info', 'context.trimmed', { ...fields, data })
}

