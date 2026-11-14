/**
 * A small terminal for tests: a window of columns by rows that is fed what a program writes and says what a
 * person would see. It understands what the serve console writes: carriage return, newline, cursor up
 * (ESC [ n A), erase to the end of the screen (ESC [ J), erase to the end of the line (ESC [ K) and colour
 * codes, which it drops. A newline goes to the start of the next row, as a terminal makes of a program's
 * output. A line longer than the window goes on to the next row; past the last row the window scrolls.
 */
export interface FakeTerminal {
  /** Feed it what the program wrote. */
  write(text: string): void
  /** The rows of the window, top to bottom, with trailing spaces removed. Empty rows at the bottom are left out. */
  visible(): string[]
  /** Every row ever written, scrolled away or not. Empty rows at the end are left out. */
  all(): string[]
  /** Where the cursor is in the window: row and column, from 0. */
  cursor(): { row: number; column: number }
  /** What the program is told about the window. */
  screen(): { columns: number; rows: number; colors: 0 | 16 | 256 }
  /**
   * Make the window another size. What was written is laid out again for the new width, as Terminal, iTerm2 and
   * tmux do: a line that no longer fits goes on to the next row. The cursor stays at the end of the last line.
   */
  resize(columns: number, rows: number): void
}

export function fakeTerminal(columns = 80, rows = 24, colors: 0 | 16 | 256 = 0): FakeTerminal {
  let lines: string[][] = [[]]
  /** The rows that go on from the row above, because the line was longer than the window. */
  let carried = new Set<number>()
  let top = 0
  let row = 0
  let column = 0

  const ensure = (at: number): void => { while (lines.length <= at) lines.push([]) }
  const down = (): void => {
    row += 1
    ensure(row)
    if (row > top + rows - 1) top = row - rows + 1
  }
  const trimmed = (all: string[]): string[] => {
    const last = all.findLastIndex(line => line !== '')
    return all.slice(0, last + 1)
  }

  return {
    write(text) {
      let at = 0
      while (at < text.length) {
        const rest = text.slice(at)
        // eslint-disable-next-line no-control-regex
        const code = /^\x1b\[([0-9;]*)([A-Za-z])/.exec(rest)
        if (code !== null) {
          const count = code[1] === '' || code[1] === undefined ? 1 : Number(code[1])
          if (code[2] === 'A') row = Math.max(top, row - count)
          if (code[2] === 'J') {
            ensure(row)
            lines[row] = (lines[row] ?? []).slice(0, column)
            lines = lines.slice(0, row + 1)
            carried = new Set([...carried].filter(each => each <= row))
          }
          if (code[2] === 'K') lines[row] = (lines[row] ?? []).slice(0, column)
          at += code[0].length
          continue
        }
        const each = rest[0] ?? ''
        if (each === '\r') column = 0
        else if (each === '\n') {
          // As a terminal does with a program's output: a newline also goes back to the first column.
          column = 0
          down()
        }
        else {
          if (column >= columns) {
            down()
            column = 0
            carried.add(row)
          }
          ensure(row)
          const line = lines[row] ?? []
          while (line.length < column) line.push(' ')
          line[column] = each
          lines[row] = line
          column += 1
        }
        at += 1
      }
    },
    visible: () => {
      ensure(top + rows - 1)
      return trimmed(lines.slice(top, top + rows).map(line => line.join('').trimEnd()))
    },
    all: () => trimmed(lines.map(line => line.join('').trimEnd())),
    cursor: () => ({ row: row - top, column }),
    screen: () => ({ columns, rows, colors }),
    resize(toColumns, toRows) {
      // The lines as they were written, whole.
      const whole: string[][] = []
      lines.forEach((line, at) => {
        const last = whole.at(-1)
        if (carried.has(at) && last !== undefined) last.push(...line)
        else whole.push([...line])
      })
      columns = toColumns
      rows = toRows
      lines = []
      carried = new Set()
      for (const line of whole) {
        if (line.length === 0) lines.push([])
        for (let at = 0; at < line.length; at += columns) {
          if (at > 0) carried.add(lines.length)
          lines.push(line.slice(at, at + columns))
        }
      }
      if (lines.length === 0) lines.push([])
      row = lines.length - 1
      column = (lines[row] ?? []).length
      top = Math.max(0, row - rows + 1)
    },
  }
}
