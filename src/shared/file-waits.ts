import type { TaskNote } from './contract'

export function fileWaits(
  files: readonly string[], others: readonly { id: string; files?: readonly string[] }[],
): { id: string; file: string }[] {
  const paths = files.map(file => file.trim())
  return others.flatMap(other => {
    const keys = new Set(other.files?.map(file => file.trim().toLowerCase()))
    const file = paths.find(path => keys.has(path.toLowerCase()))
    return file === undefined ? [] : [{ id: other.id, file }]
  })
}

export function waitReasons(value: unknown, maxLength = 400): Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([ref, quote]) =>
    ref.length <= 200 && typeof quote === 'string' && quote.trim() !== '' && quote.length <= maxLength).slice(0, 50))
}

export function statedWait(quote: string, request: string): boolean {
  const normalize = (text: string) => text.trim().replace(/\s+/g, ' ')
  return normalize(quote) !== '' && normalize(request).includes(normalize(quote))
}

export function statedWaitReason(quote: string): string {
  const words = quote.trim().replace(/\s+/g, ' ')
  return 'the request says “' + words + '”' + (/[.!?]$/.test(words) ? '' : '.')
}

export function waitNote(id: string, text: string, at: number): TaskNote {
  return { id: 'waits-' + id, text, at, author: 'Sparky', state: 'recorded' }
}
