/** The most of Sparky's answer Home shows as its headline. The whole answer stays in the conversation. */
export const HEADLINE_MOST = 180

/**
 * What Home shows of an answer next to Sparky's face: the whole of a short one, and the opening sentences of a long one.
 * @returns the line to show, and whether the answer says more than the line.
 */
export function sparkyHeadline(text: string, most = HEADLINE_MOST): { line: string; more: boolean } {
  const clean = text.trim()
  if (clean.length <= most && clean.split(/\r?\n/).length <= 2) return { line: clean, more: false }
  const first = clean.split(/\r?\n/, 1)[0]!.trim()
  let line = ''
  // Whole sentences from the start, while they fit: a headline never stops mid-sentence unless the first one is too long.
  for (const [sentence] of first.matchAll(/.+?(?:[.?!](?=\s|$)|$)\s*/g)) {
    if ((line + sentence).trimEnd().length > most) break
    line += sentence
  }
  line = line.trimEnd()
  if (line === '') line = `${first.slice(0, most).replace(/\s+\S*$/, '')}…`
  return { line, more: true }
}
