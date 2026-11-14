/**
 * The keyboard menu of the serve console, as values: a short list of
 * commands that stands under everything the console prints, where the arrow
 * keys move a mark, Enter runs the marked row and any letter starts a typed
 * command.
 *
 * Nothing here reads a key or the terminal, and nothing prints: a key comes
 * in as Node's readline reports it, the menu is a plain value, and what a
 * key asks for comes out for the caller to do. So the tests run every rule
 * with no terminal.
 *
 * The rules that keep one stray key harmless are here. No letter or digit is
 * ever a shortcut: each is typing. The list that answers whether a wallet is
 * the person's starts with no row marked, so Enter by itself answers nothing.
 * The mark is kept by the row's word, never by its number, and goes back to
 * the first row whenever the rows change or something ran, so it never lands
 * on a row by itself. While a code waits the list is folded to one line, and
 * Enter with nothing typed does nothing.
 */
import { printable } from './console'
import type { Screen } from './qr'

/** One key, as the menu takes it. `erase` is Backspace, `stop` is Ctrl+C, `none` is a key that does nothing. */
export type Key =
  | { kind: 'up' } | { kind: 'down' } | { kind: 'enter' } | { kind: 'erase' } | { kind: 'escape' }
  | { kind: 'stop' } | { kind: 'text'; text: string } | { kind: 'none' }

/**
 * What of a key's text is added to the typed line: the characters that can be printed, in their order, and
 * a space as it is typed. The characters `printable` removes are dropped one by one, so that the line the
 * menu draws, and the line a command leaves in the scrollback, hold nothing that moves the cursor or hides
 * text. `printable` also gives nothing for another kind of space by itself (a no-break one): it is dropped
 * with them.
 */
const typable = (text: string): string => [...text].filter(each => each === ' ' || printable(each) !== '').join('')

/**
 * One key as Node's readline reports it (`keypress`: the text, and the key's name and modifiers).
 *
 * Ctrl+C is read first: in raw mode it is a key and no signal, so stopping starts here. A key with a name
 * the menu uses is that key, whatever is held with it. Any other key is typing where it brings text that
 * can be printed, and nothing where it does not: Ctrl+D, Ctrl+Z, Tab, Left, Right, a function key. No
 * letter or digit is anything but typing.
 *
 * Checked: the shapes, by giving Node 24's own reader (`readline.emitKeypressEvents`) the bytes of each key
 * on a stream that is no terminal, as the tests do. Up is `{ name: 'up' }` with no text, for ESC [ A and
 * for ESC O A. Enter is `return` for a carriage return and `enter` for a line feed. Backspace is `backspace`
 * for DEL and for BS. Ctrl+C is `{ name: 'c', ctrl: true }`. A paste comes as one key for each character,
 * and a line end in it as Enter. A lone Esc comes half a second late: Node waits to tell it from the start
 * of an arrow.
 * Not checked: which bytes a real terminal sends in raw mode, on this computer or through SSH, tmux or a
 * Windows console. No terminal was put in raw mode to write this.
 */
export function keyOf(text: string | undefined, key: { name?: string; ctrl?: boolean; meta?: boolean; shift?: boolean; sequence?: string } | undefined): Key {
  const name = key?.name
  if (name === 'c' && key?.ctrl === true) return { kind: 'stop' }
  // Esc and the key pressed within half a second after it come as one key, marked `meta`: Node waits that long
  // to tell Esc from the start of an arrow. The Esc counts and the key after it is dropped, so that Esc then
  // Enter never runs what Esc was pressed to give up.
  if (key?.meta === true && key.sequence?.startsWith('\x1b') === true) return { kind: 'escape' }
  if (name === 'up') return { kind: 'up' }
  if (name === 'down') return { kind: 'down' }
  if (name === 'return' || name === 'enter') return { kind: 'enter' }
  if (name === 'backspace') return { kind: 'erase' }
  if (name === 'escape') return { kind: 'escape' }
  const typed = typable(text ?? '')
  return typed === '' ? { kind: 'none' } : { kind: 'text', text: typed }
}

export interface Row {
  /** The word in the first column; also the row's identity for the mark. */
  word: string
  /** What it does, in the second column. */
  does: string
  /** The command line it runs. Absent for a row that opens a list or goes back. */
  line?: string
  /** The second list it opens. */
  opens?: 'connect' | 'sign-out'
  /** True for the row that goes back to the main list. */
  back?: true
}

export interface Menu {
  /** Which list is shown. */
  list: 'main' | 'connect' | 'sign-out' | 'answer'
  heading: string
  rows: readonly Row[]
  /** The marked row's word: the word of one of `rows`, or empty when no row is marked, see {@link unmarked}. */
  marked: string
  /** What the person is typing. */
  typed: string
  /** One line shown in place of the heading and rows while a sign-in waits. */
  folded?: string
}

/**
 * Where the mark stands whenever the person did not move it there: on the first row. The start and every
 * change of rows put it there, so a row that acts at once is never marked by itself.
 */
const first = (rows: readonly Row[]): string => rows[0]?.word ?? ''

/** A menu showing these rows, the first one marked, nothing typed. */
export function menuOf(list: Menu['list'], heading: string, rows: readonly Row[]): Menu {
  return { list, heading, rows, marked: first(rows), typed: '' }
}

/** The same menu with other rows: the mark goes to the first row, what is typed stays. */
export function withRows(menu: Menu, list: Menu['list'], heading: string, rows: readonly Row[]): Menu {
  const { typed } = menu
  return { list, heading, rows, marked: first(rows), typed }
}

/**
 * The same menu with no row marked: Enter by itself then does nothing, and the first arrow marks a row. For
 * the list that answers whether a wallet is the person's, so that a stray Enter never answers it.
 */
export function unmarked(menu: Menu): Menu {
  return { ...menu, marked: '' }
}

/** The same menu folded to one line, or unfolded when `line` is undefined. The mark goes to the first row. */
export function folded(menu: Menu, line: string | undefined): Menu {
  const { list, heading, rows, typed } = menu
  return { list, heading, rows, marked: first(rows), typed, ...(line === undefined ? {} : { folded: line }) }
}

export interface Stepped {
  menu: Menu
  /** A command line to run. */
  run?: string
  /** A second list to open. */
  open?: 'connect' | 'sign-out'
  /** Go back to the main list. */
  back?: true
  /** Stop the program. */
  stop?: true
}

/**
 * What one key does: the menu after it, and what the caller is to do, if anything.
 *
 * Whatever Enter runs, the line is then empty and the mark is back on the first row: the next Enter never
 * repeats a choice by itself.
 */
export function step(menu: Menu, key: Key): Stepped {
  // In every state, also folded and with letters typed.
  if (key.kind === 'stop') return { menu, stop: true }
  // Typing hides the mark, and the mark is on the first row when the line is empty again, however it is emptied.
  // A list with no row marked stays so.
  if (key.kind === 'text') return { menu: { ...menu, typed: menu.typed + key.text, marked: menu.marked === '' ? '' : first(menu.rows) } }
  // A whole character, not half of one: a character outside the first 65 536 is two units of the string.
  if (key.kind === 'erase') return { menu: { ...menu, typed: [...menu.typed].slice(0, -1).join('') } }
  if (key.kind === 'escape') {
    if (menu.typed !== '') return { menu: { ...menu, typed: '' } }
    return menu.list === 'main' ? { menu } : { menu, back: true }
  }
  if (key.kind === 'up' || key.kind === 'down') {
    // No row is marked while letters are typed, and none is shown while the list is folded: an arrow would
    // move a mark nobody sees.
    if (menu.typed !== '' || menu.folded !== undefined) return { menu }
    const count = menu.rows.length
    const at = menu.rows.findIndex(row => row.word === menu.marked)
    // Round at both ends: down from the last row is the first, up from the first is the last. With no row
    // marked, either arrow marks the first: where the rows are answers, the first is the one that does nothing
    // that cannot be undone.
    const to = menu.rows[at === -1 ? 0 : (at + (key.kind === 'down' ? 1 : count - 1)) % count]
    return to === undefined ? { menu } : { menu: { ...menu, marked: to.word } }
  }
  if (key.kind === 'enter') {
    const rested: Menu = { ...menu, typed: '', marked: menu.marked === '' ? '' : first(menu.rows) }
    // Letters typed: they are the command, as a typed line is, and the marked row is not run.
    // Spaces alone are no command: the line is emptied and nothing runs.
    if (menu.typed !== '') return menu.typed.trim() === '' ? { menu: rested } : { menu: rested, run: menu.typed }
    // Folded, the rows are not on screen: Enter by itself runs nothing, so it never answers for the person.
    if (menu.folded !== undefined) return { menu }
    const row = menu.rows.find(each => each.word === menu.marked)
    if (row === undefined) return { menu }
    return {
      menu: rested,
      ...(row.line === undefined ? {} : { run: row.line }),
      ...(row.opens === undefined ? {} : { open: row.opens }),
      ...(row.back === undefined ? {} : { back: true as const }),
    }
  }
  return { menu }
}

/**
 * The block as lines: an empty line, the heading, the rows with the mark, the typed line. Cut to the window.
 *
 * A row is the mark or two spaces, the word padded to the longest word, two spaces, and what it does. The
 * mark is `> `, and where the terminal has colours the marked row is bold too: the mark never depends on
 * colour. While letters are typed no row is marked. The typed line is two spaces and the letters, and is
 * always the last line: the cursor rests at its end.
 *
 * Every line is cut to the window's width less one and never wraps, so the block takes as many rows as it
 * has lines and the cursor never stands past the last column. A column to a character, as the rest of the
 * console counts: a letter two columns wide is not known here.
 *
 * Folded, the block is the folded line and the typed line. In a window with fewer rows than the block needs
 * plus one, it is the marked row and the typed line: a block taller than the window could not be taken down.
 *
 * @param screen - the window now. The menu is shown only where its width is known.
 */
export function frame(menu: Menu, screen: Screen): string[] {
  const cut = (line: string): string => [...line].slice(0, screen.columns - 1).join('')
  const typed = cut(`  ${menu.typed}`)
  if (menu.folded !== undefined) return [cut(menu.folded), typed]
  const column = Math.max(...menu.rows.map(row => row.word.length)) + 2
  const rows = menu.rows.map(row => {
    const marked = menu.typed === '' && row.word === menu.marked
    const line = cut(`${marked ? '> ' : '  '}${row.word.padEnd(column)}${row.does}`)
    // The codes for bold stand outside the cut: they take no column.
    return { marked, line: marked && screen.colors > 0 ? `\x1b[1m${line}\x1b[0m` : line }
  })
  // An empty line sets the menu apart from what was printed above it.
  const block = ['', cut(menu.heading), ...rows.map(row => row.line), typed]
  if (screen.rows < block.length + 1) return [...rows.filter(row => row.marked).map(row => row.line), typed]
  return block
}
