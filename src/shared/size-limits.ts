/** The size budget Sparky must keep each planned or split task within. */
export function partSizeLine(maxLines: number, maxChars: number): string {
  if (maxLines === 0) return ''
  return `Each task must fit in ${maxLines.toLocaleString('en-US')} changed lines and ${maxChars.toLocaleString('en-US')} characters of diff, tests included. If a piece of work is larger, make it two or more tasks with an order between them.`
}
