/** A line longer than this is shown without colors. */
export const LONG_LINE = 2000

export type CodeMark = 'add' | 'remove' | 'hunk' | 'file' | ''

/** The mark of a diff line by its first characters. */
export const diffMark = (line: string): CodeMark =>
  line.startsWith('+++') || line.startsWith('---') ? 'file' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'remove' : line.startsWith('@@') ? 'hunk' : line.startsWith('diff ') ? 'file' : ''

/** The mark of every line of a diff, or of a file with its changed lines. */
export const lineMarks = (text: string, diff: boolean, changedLines?: number[]): CodeMark[] => {
  const changed = diff || !changedLines?.length ? undefined : new Set(changedLines)
  return text.split('\n').map((line, index) => diff ? diffMark(line) : changed?.has(index + 1) ? 'add' : '')
}
