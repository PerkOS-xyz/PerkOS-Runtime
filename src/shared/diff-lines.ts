/** Where a row of a unified diff sits in the new version of its file. */
export interface DiffRowLine {
  kind: 'add' | 'context' | 'remove'
  /** The line of the new file this row opens at, counted from 1: the line itself, or for a removed line the nearest one that still exists (the line now standing where it was). */
  line: number
}

/**
 * For each row of a diff (split on newline), the line of the new file it points at, or undefined for rows that
 * are not an added, context or removed line. Lines are counted from the new-side start of each hunk header.
 * The owner computer (changed lines of a file) and the window (jump from a diff) both use this one count.
 */
export function diffRowLines(diff: string): Array<DiffRowLine | undefined> {
  let line = 0, before = 0, after = 0
  return diff.split('\n').map((row): DiffRowLine | undefined => {
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row)
    if (hunk) {
      before = Number(hunk[1] ?? 1)
      line = Number(hunk[2])
      after = Number(hunk[3] ?? 1)
      return undefined
    }
    if (row.startsWith('+') && after > 0) { after--; return { kind: 'add', line: line++ } }
    if (row.startsWith('-') && before > 0) { before--; return { kind: 'remove', line: Math.max(1, line) } }
    if (row.startsWith(' ') && after > 0 && before > 0) {
      before--
      after--
      return { kind: 'context', line: line++ }
    }
    if (!row.startsWith('\\')) { before = 0; after = 0 }
    return undefined
  })
}

/** The lines of the new file that a diff adds, counted from 1. */
export const changedLinesOf = (diff: string): number[] =>
  diffRowLines(diff).flatMap(row => row?.kind === 'add' ? [row.line] : [])
