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

/** Only a standalone answer in live conversation can confirm a pending card. */
export function spokenProposalDecision(text: string): boolean | undefined {
  const reply = text.normalize('NFC').trim().toLowerCase().replace(/^[¡¿]+|[.!?]+$/g, '').trim().replace(/\s+/g, ' ')
  if (reply === '') return undefined
  return ['yes', 'do it', 'go ahead', 'sí', 'si', 'hazlo', 'adelante'].includes(reply)
}
