import { expect, it } from 'vitest'
import { changedLinesOf, diffRowLines } from '../src/shared/diff-lines'

const diff = [
  'diff --git a/a.ts b/a.ts',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1,3 +1,3 @@',
  ' one',
  '-two',
  '+TWO',
  ' three',
  '@@ -10,4 +10,4 @@',
  ' ten',
  '-eleven',
  '-twelve',
  '+ELEVEN',
  ' thirteen',
  '\\ No newline at end of file',
].join('\n')

it('maps added, context and removed lines across two hunks to the new file', () => {
  const rows = diffRowLines(diff)
  expect(rows[0]).toBeUndefined() // file header
  expect(rows[3]).toBeUndefined() // hunk header
  expect(rows[4]).toEqual({ kind: 'context', line: 1 })
  expect(rows[5]).toEqual({ kind: 'remove', line: 2 }) // nearest line that still exists
  expect(rows[6]).toEqual({ kind: 'add', line: 2 })
  expect(rows[7]).toEqual({ kind: 'context', line: 3 })
  expect(rows[9]).toEqual({ kind: 'context', line: 10 })
  expect(rows[10]).toEqual({ kind: 'remove', line: 11 })
  expect(rows[11]).toEqual({ kind: 'remove', line: 11 })
  expect(rows[12]).toEqual({ kind: 'add', line: 11 })
  expect(rows[13]).toEqual({ kind: 'context', line: 12 })
  expect(rows[14]).toBeUndefined() // no-newline marker
})

it('counts changed lines from the same mapping', () => {
  expect(changedLinesOf(diff)).toEqual([2, 11])
  expect(changedLinesOf('')).toEqual([])
})

it('maps a removed file line without accepting content outside a hunk', () => {
  const rows = diffRowLines('--- a/menu.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-Tea\n+Outside the hunk')
  expect(rows).toEqual([undefined, undefined, undefined, { kind: 'remove', line: 1 }, undefined])
})
