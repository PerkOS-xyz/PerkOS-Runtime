/**
 * A QR code drawn in a terminal, for the serve console: the person at a
 * computer with no window scans it with their phone to open the sign-in page.
 *
 * Nothing here reads the terminal or prints: it is given what the terminal
 * can do and returns lines. The picture is black on white because a phone's
 * camera reads dark squares on a light ground and most terminals are the
 * other way round. With 256 colours the two are named exactly, whatever the
 * terminal's own colours are; with 16 they are the terminal's own black and
 * white, which a theme may have changed.
 */
import QRCode from 'qrcode'

/** What is known of the terminal the console prints to. */
export interface Screen {
  /** How many columns wide it is. 0 when that is not known, or what is printed does not go to a terminal. */
  columns: number
  /** How many rows tall it is. 0 when that is not known. */
  rows: number
  /** How many colours it can show: 256, 16, or 0 when it is not a terminal or shows none. */
  colors: 0 | 16 | 256
}

/** A stream the console prints to, as much of it as says what it can show. */
export interface Output {
  isTTY?: boolean
  columns?: number
  rows?: number
  hasColors?(count?: number): boolean
}

/**
 * What a stream can show right now.
 * @returns no size and no colours for anything that is not a terminal: a file, a pipe, a service's log.
 */
export function screenOf(out: Output): Screen {
  if (out.isTTY !== true || out.hasColors === undefined) return { columns: 0, rows: 0, colors: 0 }
  return { columns: out.columns ?? 0, rows: out.rows ?? 0, colors: out.hasColors(256) ? 256 : out.hasColors() ? 16 : 0 }
}

/**
 * The light margin around the picture, in squares. The standard asks for four; readers find a code by its
 * three corner marks and in practice take two when the ground is plainly light, which it is here because it is
 * painted. Two keeps the picture inside a window of 24 rows. Not yet tried with a phone held to a screen.
 */
const MARGIN = 2
/** How far the picture stands in from the left edge, in columns. */
const INDENT = 2

/**
 * The squares of a QR code for a text.
 * @returns `squares[row][column]`, true where the square is dark.
 * @throws when the text is too long for a QR code.
 */
export function qrSquares(text: string): boolean[][] {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: 'M' })
  return Array.from({ length: modules.size }, (_row, row) => Array.from({ length: modules.size }, (_column, column) => modules.data[row * modules.size + column] === 1))
}

/** How many columns the picture takes: its squares, its margins and its indent. */
export const qrWidth = (squares: boolean[][]): number => INDENT + squares.length + 2 * MARGIN

/** How many lines the picture takes: two rows of squares to a line. */
export const qrHeight = (squares: boolean[][]): number => Math.ceil((squares.length + 2 * MARGIN) / 2)

/** Why a terminal cannot show the picture, or undefined when it can. */
export type NoPicture = 'no-colours' | 'unknown-size' | 'narrow' | 'short'

/**
 * Whether a terminal can show the picture whole.
 *
 * It needs colours, to set black on white; a width that leaves no line of the picture wrapping; and a height
 * that keeps the picture on screen with what is printed under it and the line the cursor then stands on. A
 * picture whose top has scrolled away is one no camera reads.
 *
 * What is under the picture is counted in rows, not in lines: a line wider than the window goes on to the next
 * row, and pushes the picture up as one more line would.
 *
 * @param under - the lines printed after the picture, as they are printed: plain text, a column to a character.
 */
export function cannotDraw(screen: Screen | undefined, squares: boolean[][], under: readonly string[]): NoPicture | undefined {
  if (screen === undefined || screen.colors === 0) return 'no-colours'
  if (!(screen.columns > 0) || !(screen.rows > 0)) return 'unknown-size'
  if (screen.columns < qrWidth(squares) + 2) return 'narrow'
  const { columns } = screen
  const below = under.reduce((rows, line) => rows + Math.max(1, Math.ceil(line.length / columns)), 0)
  if (screen.rows < qrHeight(squares) + below + 1) return 'short'
  return undefined
}

/**
 * The picture as lines of text. One line holds two rows of squares, drawn with half blocks, so the squares come
 * out about as wide as they are tall.
 * @param colors - how many colours the terminal has: it decides how black and white are written.
 */
export function qrLines(squares: boolean[][], colors: 16 | 256): string[] {
  const size = squares.length + 2 * MARGIN
  const dark = (row: number, column: number): boolean => squares[row - MARGIN]?.[column - MARGIN] === true
  // Black letters on a white ground. With 256 colours the two are named exactly; with 16 they are the terminal's
  // own black and white.
  const on = colors === 256 ? '\x1b[38;5;16m\x1b[48;5;231m' : '\x1b[30m\x1b[47m'
  const lines: string[] = []
  for (let row = 0; row < size; row += 2) {
    let line = ''
    for (let column = 0; column < size; column += 1) {
      const top = dark(row, column)
      const bottom = dark(row + 1, column)
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' '
    }
    lines.push(`${' '.repeat(INDENT)}${on}${line}\x1b[0m`)
  }
  return lines
}
