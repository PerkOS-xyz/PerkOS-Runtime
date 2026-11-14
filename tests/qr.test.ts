/**
 * The QR code the serve console draws. No test here holds a camera to a
 * screen: what is checked is that the lines, read back square by square, are
 * the picture the QR library made for the text, black on white, with its
 * margin, and that it is drawn only where a terminal can show it.
 */
import QRCode from 'qrcode'
import { describe, expect, it } from 'vitest'
import { type Screen, cannotDraw, qrHeight, qrLines, qrSquares, qrWidth, screenOf } from '../src/server/qr'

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

  it('says how wide and how tall it is, and is drawn only where a terminal has colours and room for all of it', () => {
    const squares = qrSquares(LINK)
    expect(qrWidth(squares)).toBe(35)
    expect(qrHeight(squares)).toBe(qrLines(squares, 256).length)
    expect(qrHeight(squares)).toBe(17)
    // The widest line printed is as wide as it says.
    const widest = Math.max(...qrLines(squares, 256).map(line => [...line.replace(/\u001b\[[0-9;]*m/g, '')].length))
    expect(widest).toBe(35)
    // Under the picture: an empty line and a short one, unless a test says otherwise.
    const why = (screen: Screen | undefined, under: string[] = ['', 'The code']): string | undefined => cannotDraw(screen, squares, under)
    expect(why({ columns: 80, rows: 24, colors: 256 })).toBeUndefined()
    expect(why({ columns: 80, rows: 24, colors: 16 })).toBeUndefined()
    // Two columns to spare, so a terminal that wraps at its last column does not break a line.
    expect(why({ columns: 37, rows: 24, colors: 256 })).toBeUndefined()
    expect(why({ columns: 36, rows: 24, colors: 256 })).toBe('narrow')
    // The picture, what is printed under it, and the line the cursor then stands on: 17 + 2 + 1.
    expect(why({ columns: 80, rows: 20, colors: 256 })).toBeUndefined()
    expect(why({ columns: 80, rows: 19, colors: 256 })).toBe('short')
    expect(why({ columns: 80, rows: 18, colors: 256 }, [])).toBeUndefined()
    expect(why({ columns: 80, rows: 17, colors: 256 }, [])).toBe('short')
    // Not a terminal, or one with no colours: black on white cannot be set, so nothing is drawn.
    expect(why({ columns: 200, rows: 50, colors: 0 })).toBe('no-colours')
    expect(why(undefined)).toBe('no-colours')
    // A terminal that does not say its size: nothing is drawn, and it is not called narrow or short.
    expect(why({ columns: 0, rows: 24, colors: 256 })).toBe('unknown-size')
    expect(why({ columns: 80, rows: 0, colors: 256 })).toBe('unknown-size')
    expect(why({ columns: Number.NaN, rows: 24, colors: 256 })).toBe('unknown-size')
  })

  it('counts what is under the picture in rows: a line wider than the window takes more than one', () => {
    const squares = qrSquares(LINK)
    // The line the console prints under a picture of the link, and the one under a picture of the page alone.
    const withLink = ['', 'Approve only if the page shows this code:  KDWP-RTXN']
    const pageOnly = ['', 'Then type this code on the page:  KDWP-RTXN']
    expect(withLink[1]).toHaveLength(52)
    expect(pageOnly[1]).toHaveLength(43)
    const why = (columns: number, rows: number, under: string[]): string | undefined => cannotDraw({ columns, rows, colors: 256 }, squares, under)
    // 52 columns hold the line in one row: 17 + 1 + 1 and the cursor's are 20 rows.
    expect(why(52, 20, withLink)).toBeUndefined()
    // One column less and it takes two: the picture's top would be off a screen of 20 rows, and is whole on 21.
    expect(why(51, 20, withLink)).toBe('short')
    expect(why(51, 21, withLink)).toBeUndefined()
    expect(why(40, 20, withLink)).toBe('short')
    expect(why(40, 21, withLink)).toBeUndefined()
    // The shorter line fits a narrower window.
    expect(why(43, 20, pageOnly)).toBeUndefined()
    expect(why(42, 20, pageOnly)).toBe('short')
    expect(why(42, 21, pageOnly)).toBeUndefined()
    expect(why(40, 20, pageOnly)).toBe('short')
    // A line three windows wide takes three rows, and an empty one still takes its row.
    expect(why(40, 21, ['', 'x'.repeat(81)])).toBe('short')
    expect(why(40, 22, ['', 'x'.repeat(81)])).toBeUndefined()
    expect(why(40, 19, ['', ''])).toBe('short')
    expect(why(40, 20, ['', ''])).toBeUndefined()
  })

  it('needs more room for a longer text, and says so by its size', () => {
    const longer = qrSquares(`https://auth.perkos.xyz/device#${'KDWP-RTXN'.repeat(8)}`)
    expect(longer.length).toBeGreaterThan(29)
    expect(qrWidth(longer)).toBe(longer.length + 6)
    expect(qrHeight(longer)).toBe(Math.ceil((longer.length + 4) / 2))
    expect(cannotDraw({ columns: 37, rows: 50, colors: 256 }, longer, ['', 'The code'])).toBe('narrow')
    // And a text too long for any QR code is said by a throw, for the caller to fall back on words.
    expect(() => qrSquares('x'.repeat(3000))).toThrow()
  })
})

describe('what a stream can show', () => {
  const stream = (over: Partial<{ isTTY: boolean; columns: number; rows: number; colors: number }>) => ({
    ...(over.isTTY === undefined ? {} : { isTTY: over.isTTY }),
    ...(over.columns === undefined ? {} : { columns: over.columns }),
    ...(over.rows === undefined ? {} : { rows: over.rows }),
    hasColors: (count = 16): boolean => (over.colors ?? 0) >= count,
  })

  it('is its size and its colours when it is a terminal', () => {
    expect(screenOf(stream({ isTTY: true, columns: 120, rows: 40, colors: 256 }))).toEqual({ columns: 120, rows: 40, colors: 256 })
    expect(screenOf(stream({ isTTY: true, columns: 80, rows: 24, colors: 16 }))).toEqual({ columns: 80, rows: 24, colors: 16 })
    expect(screenOf(stream({ isTTY: true, columns: 80, rows: 24, colors: 0 }))).toEqual({ columns: 80, rows: 24, colors: 0 })
    // A terminal that does not say its size is one of size unknown, not of size nothing-known-so-fine.
    expect(screenOf(stream({ isTTY: true, colors: 256 }))).toEqual({ columns: 0, rows: 0, colors: 256 })
  })

  it('is nothing at all when it is a file, a pipe or a log', () => {
    expect(screenOf(stream({ isTTY: false, columns: 80, rows: 24, colors: 256 }))).toEqual({ columns: 0, rows: 0, colors: 0 })
    expect(screenOf(stream({ columns: 80, rows: 24, colors: 256 }))).toEqual({ columns: 0, rows: 0, colors: 0 })
    expect(screenOf({ isTTY: true, columns: 80, rows: 24 })).toEqual({ columns: 0, rows: 0, colors: 0 })
  })
})
