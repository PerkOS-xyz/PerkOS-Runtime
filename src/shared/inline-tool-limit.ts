/** Reserve at most a sixteenth of the smallest route window for one tool result. */
export function inlineToolLimit(contextWindows: readonly number[]): number {
  return Math.max(1000, Math.min(12500, Math.floor(Math.min(...contextWindows) / 16)))
}
