import { describe, expect, it } from 'vitest'
import { emitKeypressEvents } from 'node:readline'
import { PassThrough } from 'node:stream'
import { board, rowsTaken } from '../src/server/board'
import { type Key, type Menu, type Row, folded, frame, keyOf, menuOf, step, unmarked, withRows } from '../src/server/menu'
import type { Screen } from '../src/server/qr'
import { fakeTerminal } from './helpers/fake-terminal'

const ROWS: Row[] = [
  { word: 'code', does: 'show a new pairing code', line: 'code' },
  { word: 'sign-in', does: 'sign in', line: 'sign-in' },
  { word: 'connect', does: 'use a subscription', opens: 'connect' },
  { word: 'help', does: 'every command', line: 'help' },
]
const MAIN = menuOf('main', 'Choose:', ROWS)
const PLAIN: Screen = { columns: 80, rows: 24, colors: 0 }
const UP: Key = { kind: 'up' }
const DOWN: Key = { kind: 'down' }
const ENTER: Key = { kind: 'enter' }
const text = (letters: string): Key => ({ kind: 'text', text: letters })
/** The menu after these keys, one after another. */
const after = (menu: Menu, ...keys: Key[]): Menu => keys.reduce((now, key) => step(now, key).menu, menu)

describe('keyOf', () => {
  it('reads the keys the menu uses from what Node reports for them', () => {
    expect(keyOf(undefined, { name: 'up' })).toEqual({ kind: 'up' })
    expect(keyOf(undefined, { name: 'down' })).toEqual({ kind: 'down' })
    expect(keyOf('\r', { name: 'return' })).toEqual({ kind: 'enter' })
    expect(keyOf('\n', { name: 'enter' })).toEqual({ kind: 'enter' })
    expect(keyOf('\x7f', { name: 'backspace' })).toEqual({ kind: 'erase' })
    expect(keyOf('\x1b', { name: 'escape' })).toEqual({ kind: 'escape' })
  })

  it('reads Ctrl+C as stop: where keys are read one by one it is a key and no signal', () => {
    expect(keyOf('\x03', { name: 'c', ctrl: true })).toEqual({ kind: 'stop' })
  })

  it('reads Esc and the key pressed right after it as Esc alone, as Node\'s own reader reports the two: Esc then Enter never runs what Esc gave up', async () => {
    expect(keyOf('\r', { name: 'return', meta: true, sequence: '\x1b\r' })).toEqual({ kind: 'escape' })
    expect(keyOf('y', { name: 'y', meta: true, sequence: '\x1by' })).toEqual({ kind: 'escape' })
    // The same through Node's reader, given the bytes a terminal sends: y, e, s, Esc, Enter.
    const stream = new PassThrough()
    const keys: Key[] = []
    emitKeypressEvents(stream)
    stream.on('keypress', (letters: string | undefined, key: Parameters<typeof keyOf>[1]) => keys.push(keyOf(letters, key)))
    stream.write('yes\x1b\r')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(keys).toEqual([{ kind: 'text', text: 'y' }, { kind: 'text', text: 'e' }, { kind: 'text', text: 's' }, { kind: 'escape' }])
    // And so the typed answer is given up, not sent.
    const asked = unmarked(menuOf('answer', 'Yours?', [{ word: 'no', does: 'not mine', line: 'no' }, { word: 'yes', does: 'mine', line: 'yes' }]))
    const ended = keys.reduce<{ menu: Menu; ran: string[] }>((now, key) => {
      const stepped = step(now.menu, key)
      return { menu: stepped.menu, ran: stepped.run === undefined ? now.ran : [...now.ran, stepped.run] }
    }, { menu: asked, ran: [] })
    expect(ended.ran).toEqual([])
    expect(ended.menu.typed).toBe('')
  })

  it('takes every letter, digit and space as typing, never as a shortcut', () => {
    for (const each of ['y', 'n', '1', 'q', 'j', 'k', ' ']) expect(keyOf(each, { name: each })).toEqual({ kind: 'text', text: each })
    expect(keyOf('connect codex', undefined)).toEqual({ kind: 'text', text: 'connect codex' })
  })

  it('does nothing for a key that brings no text that can be printed', () => {
    expect(keyOf('\x04', { name: 'd', ctrl: true })).toEqual({ kind: 'none' })
    expect(keyOf('\t', { name: 'tab' })).toEqual({ kind: 'none' })
    expect(keyOf(undefined, { name: 'left' })).toEqual({ kind: 'none' })
    expect(keyOf(undefined, undefined)).toEqual({ kind: 'none' })
  })

  it('drops what would move the cursor from pasted text and keeps the rest', () => {
    expect(keyOf(`sta${String.fromCharCode(27)}tus${String.fromCharCode(7)}`, undefined)).toEqual({ kind: 'text', text: 'status' })
  })
})

describe('step', () => {
  it('starts with the first row marked and nothing typed', () => {
    expect(MAIN.marked).toBe('code')
    expect(MAIN.typed).toBe('')
  })

  it('moves the mark with the arrows, round at both ends', () => {
    expect(after(MAIN, DOWN).marked).toBe('sign-in')
    expect(after(MAIN, DOWN, DOWN, DOWN, DOWN).marked).toBe('code')
    expect(after(MAIN, UP).marked).toBe('help')
    expect(after(MAIN, DOWN, UP).marked).toBe('code')
  })

  it('runs the marked row on Enter, and leaves the mark on the first row', () => {
    const chosen = step(after(MAIN, DOWN), ENTER)
    expect(chosen.run).toBe('sign-in')
    expect(chosen.menu.marked).toBe('code')
    expect(step(MAIN, ENTER).run).toBe('code')
  })

  it('opens the list of a row that has one, and goes back from a row that says so', () => {
    expect(step(after(MAIN, DOWN, DOWN), ENTER)).toMatchObject({ open: 'connect' })
    expect(step(after(MAIN, DOWN, DOWN), ENTER).run).toBeUndefined()
    const list = menuOf('connect', 'Which?', [{ word: 'back', does: 'the commands', back: true }, { word: 'codex', does: 'Codex', line: 'connect codex' }])
    expect(step(list, ENTER)).toMatchObject({ back: true })
    expect(step(after(list, DOWN), ENTER).run).toBe('connect codex')
  })

  it('runs what is typed on Enter, not the marked row, and empties the line', () => {
    const typed = after(MAIN, DOWN, text('sta'), text('tus'))
    expect(typed.typed).toBe('status')
    const ran = step(typed, ENTER)
    expect(ran.run).toBe('status')
    expect(ran.menu.typed).toBe('')
    expect(ran.menu.marked).toBe('code')
  })

  it('runs nothing for a line of spaces, and empties it', () => {
    const spaced = step(after(MAIN, DOWN, text('  ')), ENTER)
    expect(spaced.run).toBeUndefined()
    expect(spaced.menu.typed).toBe('')
  })

  it('does not move a mark nobody sees while letters are typed, and has it on the first row when the line is empty again', () => {
    const typing = after(MAIN, DOWN, DOWN, text('x'), DOWN)
    expect(typing.marked).toBe('code')
    expect(after(typing, { kind: 'erase' }).typed).toBe('')
    expect(after(typing, { kind: 'erase' }).marked).toBe('code')
    expect(after(MAIN, text('ab'), { kind: 'escape' }).typed).toBe('')
  })

  it('goes back on Esc from a second list with nothing typed, and does nothing on the first', () => {
    expect(step(menuOf('connect', 'Which?', ROWS), { kind: 'escape' }).back).toBe(true)
    expect(step(MAIN, { kind: 'escape' })).toEqual({ menu: MAIN })
  })

  it('stops on Ctrl+C in every state', () => {
    for (const menu of [MAIN, after(MAIN, text('abc')), folded(MAIN, 'Waiting.'), unmarked(MAIN)]) expect(step(menu, { kind: 'stop' }).stop).toBe(true)
  })

  it('folded, does nothing on the arrows or on Enter by itself, and still runs what is typed', () => {
    const waiting = folded(after(MAIN, DOWN), 'Waiting.')
    expect(waiting.marked).toBe('code')
    expect(step(waiting, DOWN).menu).toEqual(waiting)
    expect(step(waiting, ENTER)).toEqual({ menu: waiting })
    expect(step(after(waiting, text('cancel')), ENTER).run).toBe('cancel')
  })

  it('with no row marked, runs nothing on Enter, marks the first row on either arrow, and stays unmarked after typing', () => {
    const asked = unmarked(menuOf('answer', 'Yours?', [{ word: 'no', does: 'not mine', line: 'no' }, { word: 'yes', does: 'mine', line: 'yes' }]))
    expect(step(asked, ENTER)).toEqual({ menu: asked })
    expect(after(asked, DOWN).marked).toBe('no')
    expect(after(asked, UP).marked).toBe('no')
    expect(step(after(asked, UP), ENTER).run).toBe('no')
    expect(step(after(asked, DOWN, DOWN), ENTER).run).toBe('yes')
    expect(after(asked, text('y'), { kind: 'erase' }).marked).toBe('')
    expect(step(after(asked, text('y'), { kind: 'erase' }), ENTER).run).toBeUndefined()
  })

  it('puts the mark on the first row when the rows change, and keeps what is typed', () => {
    const changed = withRows(after(MAIN, DOWN, DOWN, text('he')), 'main', 'Choose:', [ROWS[0] as Row, ROWS[3] as Row])
    expect(changed.marked).toBe('code')
    expect(changed.typed).toBe('he')
    expect(folded(changed, undefined).folded).toBeUndefined()
  })
})

describe('frame', () => {
  it('draws an empty line, the heading, each row with its word and what it does, and the typed line', () => {
    expect(frame(after(MAIN, DOWN), PLAIN)).toEqual([
      '',
      'Choose:',
      '  code     show a new pairing code',
      '> sign-in  sign in',
      '  connect  use a subscription',
      '  help     every command',
      '  ',
    ])
  })

  it('marks no row while letters are typed, and shows them on the last line', () => {
    const lines = frame(after(MAIN, text('stat')), PLAIN)
    expect(lines.filter(line => line.startsWith('>'))).toEqual([])
    expect(lines.at(-1)).toBe('  stat')
  })

  it('makes the marked row bold where the terminal has colours, and only there', () => {
    const bold = frame(MAIN, { ...PLAIN, colors: 256 })
    expect(bold[2]).toBe('\x1b[1m> code     show a new pairing code\x1b[0m')
    expect(bold.slice(3).join('')).not.toContain('\x1b')
  })

  it('cuts every line shorter than the window', () => {
    for (const line of frame(MAIN, { ...PLAIN, columns: 20 })) expect(line.length).toBeLessThan(20)
  })

  it('folded, is the one line and the typed line', () => {
    expect(frame(folded(after(MAIN, text('can')), 'Waiting for your phone.'), PLAIN)).toEqual(['Waiting for your phone.', '  can'])
  })

  it('in a window too short for the block, is the marked row and the typed line', () => {
    expect(frame(after(MAIN, DOWN), { ...PLAIN, rows: 6 })).toEqual(['> sign-in  sign in', '  '])
  })
})

describe('the board', () => {
  it('counts the rows lines take, a long line more than one and colour codes none', () => {
    expect(rowsTaken(['abc', '', 'x'.repeat(80), 'x'.repeat(81)], 80)).toBe(5)
    expect(rowsTaken(['\x1b[1mbold\x1b[0m'], 4)).toBe(1)
  })

  it('prints lines with no block shown as they come', () => {
    const terminal = fakeTerminal(40, 10)
    board(terminal.write, terminal.screen).say(['one', 'two'])
    expect(terminal.visible()).toEqual(['one', 'two'])
  })

  it('keeps the block last and whole when lines are said, with the cursor at the end of its last line', () => {
    const terminal = fakeTerminal(40, 10)
    const shown = board(terminal.write, terminal.screen)
    shown.show(['Choose:', '> a', '  b', '  ty'])
    shown.say(['first'])
    shown.say(['second', 'third'])
    expect(terminal.visible()).toEqual(['first', 'second', 'third', 'Choose:', '> a', '  b', '  ty'])
    expect(terminal.cursor()).toEqual({ row: 6, column: 4 })
  })

  it('replaces the block by a shorter or a longer one and leaves nothing of the old one', () => {
    const terminal = fakeTerminal(40, 10)
    const shown = board(terminal.write, terminal.screen)
    shown.say(['above'])
    shown.show(['Choose:', '> a', '  b', '  '])
    shown.show(['Waiting.', '  '])
    expect(terminal.visible()).toEqual(['above', 'Waiting.'])
    shown.show(['Choose:', '  a', '> b', '  c', '  '])
    expect(terminal.visible()).toEqual(['above', 'Choose:', '  a', '> b', '  c'])
    shown.show([])
    expect(terminal.visible()).toEqual(['above'])
    expect(terminal.cursor()).toEqual({ row: 1, column: 0 })
  })

  it('keeps the block whole when more is said than the window holds', () => {
    const terminal = fakeTerminal(40, 6)
    const shown = board(terminal.write, terminal.screen)
    shown.show(['Choose:', '> a', '  '])
    shown.say(Array.from({ length: 12 }, (_, at) => `line ${at + 1}`))
    expect(terminal.visible()).toEqual(['line 10', 'line 11', 'line 12', 'Choose:', '> a'])
  })

  it('takes down exactly the block after a line wider than the window was said', () => {
    const terminal = fakeTerminal(20, 10)
    const shown = board(terminal.write, terminal.screen)
    shown.show(['Choose:', '> a', '  '])
    shown.say(['x'.repeat(45)])
    shown.say(['after'])
    expect(terminal.visible()).toEqual(['x'.repeat(20), 'x'.repeat(20), 'x'.repeat(5), 'after', 'Choose:', '> a'])
  })
})
