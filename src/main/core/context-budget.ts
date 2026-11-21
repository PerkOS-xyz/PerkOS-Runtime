import type { ContextTrim } from '../../shared/contract'
export type { ContextTrim } from '../../shared/contract'
import type { BotRuntime } from './runtime'
import type { LogFields } from '../../shared/logs'
import type { Log } from './log'

/** The same estimate for every turn, including rendered separators. */
export const contextSize = (text: string): number => Math.ceil(text.length / 4)
export interface ContextPart {
  name: string
  /** Lower numbers survive longer. */
  priority: number
  text: string
  required?: boolean
  count?: number
  /** A complete compact record to use in place of a partial text prefix. */
  shortened?: string
}

export async function modelWindow(runtime: BotRuntime, model: string): Promise<number | undefined> {
  return runtime.contextWindow?.(model) ?? (await runtime.route?.(model))?.contextWindow
}

/** Reserve a quarter for the answer and a quarter for tool output. */
export function buildContext(parts: readonly ContextPart[], window: number | undefined, render: (texts: string[]) => string = texts => texts.join('\n\n'), trimmed?: (data: ContextTrim) => void): string[] {
  const texts = parts.map(part => part.text)
  if (window === undefined || !Number.isFinite(window) || window <= 0) return texts
  const budget = Math.floor(window / 2)
  const cut: ContextTrim['cut'] = []
  const order = parts.map((part, index) => ({ ...part, index })).filter(part => !part.required).sort((a, b) => b.priority - a.priority || a.index - b.index)
  const removed = new Map<number, number>()
  const notices = (): void => {
    const groups = new Map<string, number[]>()
    for (const index of removed.keys()) groups.set(parts[index]!.name, [...(groups.get(parts[index]!.name) ?? []), index])
    for (const [name, indices] of groups) {
      const count = indices.reduce((sum, index) => sum + (parts[index]!.count ?? 1), 0)
      for (const index of indices) texts[index] = parts[index]!.text.slice(0, removed.get(index)!)
      const first = indices[0]!
      texts[first] = [texts[first], `${name} left out: ${count}.`].filter(Boolean).join('\n')
    }
  }
  for (const part of order) {
    if (contextSize(render(texts)) <= budget) break
    if (!part.text) continue
    if (part.shortened !== undefined && part.shortened.length < part.text.length) {
      texts[part.index] = part.shortened
      if (contextSize(render(texts)) <= budget) {
        cut.push({ name: part.name, characters: part.text.length - part.shortened.length })
        break
      }
    }
    removed.set(part.index, 0)
    notices()
    if (part.shortened === undefined && contextSize(render(texts)) <= budget) {
      let low = 0, high = part.text.length
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        removed.set(part.index, mid)
        notices()
        if (contextSize(render(texts)) <= budget) low = mid
        else high = mid - 1
      }
      removed.set(part.index, low)
      notices()
      cut.push({ name: part.name, characters: part.text.length - low })
    } else cut.push({ name: part.name, characters: part.text.length })
  }
  if (cut.length) trimmed?.({ window, budget, cut })
  if (contextSize(render(texts)) > budget) throw new Error('The instructions and current request exceed this model’s context budget. Use a model with a larger window or shorten the request.')
  return texts
}

export function journalTrim(log: Log | undefined, fields: LogFields = {}, chatId?: string): (data: ContextTrim) => void {
  return data => log?.write('info', 'context.trimmed', { ...fields, data: chatId === undefined ? data : { ...data, chatId } })
}


/** Keep all paragraphs of the knowledge brief at the same priority. */
export function contextBriefs(brief: string): string[] {
  const paragraphs = brief.split('\n\n').filter(Boolean)
  const knowledge = paragraphs.findIndex(text => /knowledge notes/.test(text))
  return knowledge < 0 ? paragraphs : [...paragraphs.slice(0, knowledge), paragraphs.slice(knowledge).join('\n\n')]
}
