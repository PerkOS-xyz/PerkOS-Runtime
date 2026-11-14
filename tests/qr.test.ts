/**
 * The QR code the serve console draws. No test here holds a camera to a
 * screen: what is checked is that the lines, read back square by square, are
 * the picture the QR library made for the text, black on white, with its
 * margin, and that it is drawn only where a terminal can show it.
 */
import QRCode from 'qrcode'
import { describe, expect, it } from 'vitest'
import { type Screen, canDraw, qrLines, qrSquares, qrWidth } from '../src/server/qr'

const LINK = 'https://auth.perkos.xyz/device#KDWP-RTXN'
const BLACK_ON_WHITE = { 256: '\u001b[38;5;16m\u001b[48;5;231m', 16: '\u001b[30m\u001b[47m' } as const
const BACK = '\u001b[0m'

/**
 * Read printed lines back into squares, as a camera would see them: each character is two squares, one above
 * the other, dark where the letter's colour (black) is and light where the ground (white) shows.
 */
function readBack(lines: string[], colors: 16 | 256): boolean[][] {
  const rows: boolean[][] = []
  for (const line of lines) {
    const start = `  ${BLACK_ON_WHITE[colors]}`
    expect(line.startsWith(start), 'a line sets black on white after its indent').toBe(true)
    expect(line.endsWith(BACK), 'a line puts the terminal back as it was').toBe(true)
    const drawn = [...line.slice(start.length, -BACK.length)]
    for (const each of drawn) expect('█▀▄ ', each).toContain(each)
    rows.push(drawn.map(each => each === '█' || each === '▀'))
    rows.push(drawn.map(each => each === '█' || each === '▄'))
  }
  return rows
}

describe('the QR code in a terminal', () => {
  it('holds the squares the QR library makes for the text, with room for error', () => {
    const made = QRCode.create(LINK, { errorCorrectionLevel: 'M' })
    const squares = qrSquares(LINK)
    // The link a computer shows fits the smallest picture a 40-letter address can have at this level.
    expect(LINK).toHaveLength(40)
    expect(made.version).toBe(3)
    expect(squares).toHaveLength(29)
    for (const row of squares) expect(row).toHaveLength(29)
    for (let row = 0; row < 29; row += 1) for (let column = 0; column < 29; column += 1) expect(squares[row]![column], `${row},${column}`).toBe(made.modules.get(row, column) === 1)
    // The three corner marks every QR code has: a dark square at each of these corners, a light one inside it.
    for (const [row, column] of [[0, 0], [0, 28], [28, 0], [6, 6], [0, 22], [22, 0]] as const) expect(squares[row]![column], `${row},${column}`).toBe(true)
    for (const [row, column] of [[1, 1], [1, 27], [27, 1]] as const) expect(squares[row]![column], `${row},${column}`).toBe(false)
    // Another text is another picture.
    expect(qrSquares('https://auth.perkos.xyz/device#BCDF-GHJK')).not.toEqual(squares)
  })

  it('is printed so that, read back square by square, it is that picture with a light margin all round', () => {
    const squares = qrSquares(LINK)
    for (const colors of [256, 16] as const) {
      const lines = qrLines(squares, colors)
      // Two rows of squares to a line: 29 and two of margin above and below make 33 rows, in 17 lines.
      expect(lines).toHaveLength(17)
      const back = readBack(lines, colors)
      expect(back).toHaveLength(34)
      for (const row of back) expect(row).toHaveLength(33)
      for (let row = 0; row < 34; row += 1) {
        for (let column = 0; column < 33; column += 1) {
          const inside = row >= 2 && row < 31 && column >= 2 && column < 31
          expect(back[row]![column], `${colors} colours, ${row},${column}`).toBe(inside ? squares[row - 2]![column - 2] : false)
        }
      }
    }
  })

  it('says how wide it is, and is drawn only where a terminal has colours and room for every line', () => {
    const squares = qrSquares(LINK)
    expect(qrWidth(squares)).toBe(35)
    // The widest line printed is as wide as it says.
    const widest = Math.max(...qrLines(squares, 256).map(line => [...line.replace(/\u001b\[[0-9;]*m/g, '')].length))
    expect(widest).toBe(35)
    const can = (screen: Screen | undefined): boolean => canDraw(screen, squares)
    expect(can({ columns: 80, colors: 256 })).toBe(true)
    expect(can({ columns: 80, colors: 16 })).toBe(true)
    // Two columns to spare, so a terminal that wraps at its last column does not break a line.
    expect(can({ columns: 37, colors: 256 })).toBe(true)
    expect(can({ columns: 36, colors: 256 })).toBe(false)
    // Not a terminal, or one with no colours: black on white cannot be set, so nothing is drawn.
    expect(can({ columns: 200, colors: 0 })).toBe(false)
    expect(can({ columns: 0, colors: 0 })).toBe(false)
    expect(can(undefined)).toBe(false)
  })

  it('needs more room for a longer text, and says so by its width', () => {
    const longer = qrSquares(`https://auth.perkos.xyz/device#${'KDWP-RTXN'.repeat(8)}`)
    expect(longer.length).toBeGreaterThan(29)
    expect(qrWidth(longer)).toBe(longer.length + 6)
    expect(canDraw({ columns: 37, colors: 256 }, longer)).toBe(false)
  })
})
