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
  let line = 0
  return diff.split('\n').map((row): DiffRowLine | undefined => {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(row)
    if (hunk) { line = Number(hunk[1]); return undefined }
    if (!line) return undefined
    if (row.startsWith('+')) return { kind: 'add', line: line++ }
    if (row.startsWith(' ')) return { kind: 'context', line: line++ }
    if (row.startsWith('-')) return { kind: 'remove', line }
    return undefined
  })
}

/** The lines of the new file that a diff adds, counted from 1. */
export const changedLinesOf = (diff: string): number[] =>
  diffRowLines(diff).flatMap(row => row?.kind === 'add' ? [row.line] : [])
