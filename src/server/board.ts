/**
 * The one writer of the serve console where the keyboard menu is on.
 *
 * The console stays a scrolling log. The menu is a small block that is
 * always the last thing on the screen, with the cursor at the end of its
 * last line, where the person types. Everything the console prints goes
 * through here: the block is taken down, the lines are printed where it
 * stood, and the block is put back under them. With one writer nothing can
 * print into the middle of the block.
 *
 * Nothing here reads the terminal or the process. It is given a function
 * that writes and one that says what the window is now, and it remembers the
 * block it drew. A terminal cannot be asked how many rows a block took, so
 * that is counted here from the block's lines and the window's width.
 *
 * It counts on a terminal that, when its window is resized, lays its text
 * out again for the new width, as Terminal, iTerm2 and tmux do. One that
 * cuts its lines instead (xterm) would have the block in fewer rows than
 * counted after its window was made narrower, and a line above the block
 * would be erased with it. Not tried here on a real terminal.
 */
import type { Screen } from './qr'

/** A colour code: it changes how the letters after it look and takes no column. */
// eslint-disable-next-line no-control-regex
const COLOUR = /\x1b\[[0-9;]*m/g

/**
 * How many rows these lines take in a window this wide. Colour codes take no column.
 *
 * A line wider than the window goes on to the next row, so it takes a row for each window it fills or starts.
 * A line exactly as wide as the window takes one row: a terminal leaves the cursor waiting at the edge, on the
 * last letter, and moves to the next row only when another letter comes; a newline that comes first takes it
 * down one row, not two. That is how terminals after the VT100 are known to work, and it was not tried here on
 * each of them, so the board is never made to depend on it: the block it is given has every line cut shorter
 * than the window, and what is printed above the block is never counted. Only a window made narrower can leave
 * a drawn line as wide as the window or wider, and then this count is the best there is.
 *
 * Every character is counted as one column, which holds for what the console prints.
 *
 * @param columns - the window's width. For a window that does not say it (0), every line counts as one row.
 */
export function rowsTaken(lines: readonly string[], columns: number): number {
  return lines.reduce((rows, line) => {
    const width = line.replace(COLOUR, '').length
    return rows + (columns > 0 ? Math.max(1, Math.ceil(width / columns)) : 1)
  }, 0)
}

export interface Board {
  /** Print lines above the block. */
  say(lines: readonly string[]): void
  /** Show this block in place of the one on screen. An empty list takes the block down. */
  show(block: readonly string[]): void
  /** The block as it is on screen now. */
  shown(): readonly string[]
}

/**
 * The writer. Each `say` and each `show` reaches the terminal as one piece of text, so the block is never on
 * screen half drawn.
 *
 * The block's lines come cut shorter than the window (see `rowsTaken`); lines printed above it may be any
 * width. Whoever calls passes text of another program through `printable` first: nothing here cleans a line.
 *
 * @param write - writes text to the terminal.
 * @param screen - the window now, asked at every draw.
 */
export function board(write: (text: string) => void, screen: () => Screen): Board {
  /** The block on screen, as it was drawn: a copy, so that it stays what the terminal shows. Empty when none is. */
  let block: readonly string[] = []

  /**
   * The codes that take the block down, or nothing when none is shown. The cursor is at the end of the block's
   * last line: back to the start of that row, up to the block's first row, and erase from there to the end of
   * the screen. The rows are counted in the width the window has now, which is how the terminal shows them.
   */
  const takenDown = (): string => {
    if (block.length === 0) return ''
    const up = rowsTaken(block, screen().columns) - 1
    // A terminal reads "up 0 rows" as "up 1 row", so a block of one row gets no code to go up.
    return `\r${up > 0 ? `\x1b[${up}A` : ''}\x1b[J`
  }

  return {
    say(lines) {
      if (lines.length === 0) return
      // Each printed line ends with a newline. The block's lines have one between them and none after the last,
      // which leaves the cursor at the end of the last line.
      write(`${takenDown()}${lines.map(line => `${line}\n`).join('')}${block.join('\n')}`)
    },
    show(next) {
      const down = takenDown()
      block = [...next]
      write(`${down}${block.join('\n')}`)
    },
    shown: () => block,
  }
}
