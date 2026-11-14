/**
 * A QR code drawn in a terminal, for the serve console: the person at a
 * computer with no window scans it with their phone to open the sign-in page.
 *
 * Nothing here reads the terminal or prints: it is given what the terminal
 * can do and returns lines. The picture is black on white whatever the
 * terminal's own colours are, because a phone's camera reads dark squares on
 * a light ground and most terminals are the other way round.
 */
import QRCode from 'qrcode'

/** What is known of the terminal the console prints to. */
export interface Screen {
  /** How many columns wide it is. 0 when what is printed does not go to a terminal. */
  columns: number
  /** How many colours it can show: 256, 16, or 0 when it is not a terminal or shows none. */
  colors: 0 | 16 | 256
}

/** The light margin a camera needs around the picture, in squares. Black on white is set explicitly, so two do. */
const MARGIN = 2
/** How far the picture stands in from the left edge, in columns. */
const INDENT = 2

/**
 * The squares of a QR code for a text.
 * @returns `squares[row][column]`, true where the square is dark.
 */
export function qrSquares(text: string): boolean[][] {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: 'M' })
  return Array.from({ length: modules.size }, (_row, row) => Array.from({ length: modules.size }, (_column, column) => modules.data[row * modules.size + column] === 1))
}

/** How many columns the picture takes: its squares, its margins and its indent. */
export const qrWidth = (squares: boolean[][]): number => INDENT + squares.length + 2 * MARGIN

/**
 * Whether a terminal can show the picture: it has colours, to set black on white, and is wide enough that no
 * line of the picture wraps. A wrapped line makes a picture no camera reads.
 */
export const canDraw = (screen: Screen | undefined, squares: boolean[][]): screen is Screen & { colors: 16 | 256 } =>
  screen !== undefined && screen.colors !== 0 && screen.columns >= qrWidth(squares) + 2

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
