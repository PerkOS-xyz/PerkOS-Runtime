const MARKER = 'PROPOSE:'

/** Hide the protocol, including a prefix that is still streaming. */
export function splitProposal(answer: string): { text: string; json?: string } {
  const match = /^[ \t]*PROPOSE[ \t]*:/im.exec(answer)
  if (match !== null) return { text: answer.slice(0, match.index).trimEnd(), json: answer.slice(match.index + match[0].length).trim() }
  const lines = answer.trimEnd().split('\n')
  const tail = lines.at(-1)?.trim() ?? ''
  return tail.length >= 3 && MARKER.startsWith(tail.toUpperCase())
    ? { text: lines.slice(0, -1).join('\n').trimEnd() }
    : { text: answer }
}

const confirmations = new Set(['yes', 'yes please', 'ok', 'okay', 'do it', 'go ahead', 'confirm', 'sure', 'sí', 'si', 'dale', 'hazlo'])
const refusals = new Set(['no', 'cancel', 'not now', 'stop'])
const graphemes = new Intl.Segmenter()
const emoji = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u

/** Match a standalone reply with optional punctuation and one trailing emoji. */
export function proposalDecision(text: string): boolean | undefined {
  const trimmed = text.normalize('NFC').toLowerCase().trim()
    .replace(/^[¡¿]+/, '').replace(/[\p{P}\s]+$/u, '')
  const last = graphemes.segment(trimmed).containing(trimmed.length - 1)
  const reply = (last && emoji.test(last.segment) ? trimmed.slice(0, last.index) : trimmed)
    .replace(/[\p{P}\s]+$/u, '').trim().replace(/\s+/g, ' ')
  if (confirmations.has(reply)) return true
  if (refusals.has(reply)) return false
  return undefined
}
