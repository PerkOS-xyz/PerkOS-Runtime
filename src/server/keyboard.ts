/**
 * The serve console where the arrow keys choose: what a key does, what a
 * choice runs, which rows are offered, and where everything is printed.
 *
 * A chosen row runs through the same `parseCommand` and the same `runCommand`
 * as a typed line, and leaves the command on the screen as if it had been
 * typed, so the two can never differ and the person learns the words.
 *
 * Everything is printed through the board, which takes the menu down, prints
 * and puts it back: the menu is always the last thing on the screen, and a
 * line that arrives by itself (a sign-in's code, a session that ended) cannot
 * print into it.
 *
 * Nothing here reads the terminal or the process: the entry file hands over
 * the board, the window and the core, and passes each key. So the tests run
 * all of it against a terminal of their own.
 */
import type { AccountView } from '../shared/contract'
import type { Board } from './board'
import {
  ANSWER_HEADING, CONNECT_HEADING, MENU_HEADING, SIGN_OUT_HEADING, WAITING_FOR_PHONE,
  answerRows, connectRows, keyboardLines, menuRows, parseCommand, printable, runCommand, signOutRows, wrapped,
  type Command, type ConsoleAccount, type ConsoleKnowledgePrivacy, type ConsoleRuntimes, type Pairing, type Served,
} from './console'
import { folded, frame, menuOf, step, unmarked, withRows, type Key, type Menu } from './menu'
import type { Screen } from './qr'

/** What a sign-in is waiting for: a phone to approve the code, the person's answer about a wallet, or nothing. */
export type Stage = 'code' | 'asked' | 'none'

export interface KeyboardDeps {
  board: Board
  screen: () => Screen
  /** Opens a new pairing code and says where the app is: `remote.pair()`. */
  pair: () => Pairing
  /** The port and the data folder, for the pairing block. */
  served: Served
  /** The subscriptions: the connect list, and the commands. */
  runtimes: ConsoleRuntimes
  knowledgePrivacy?: ConsoleKnowledgePrivacy
  /** The account: the commands, and `get()` for who is signed in, read from this computer. */
  account: ConsoleAccount & { get(): AccountView | undefined }
  /** Stops the program. */
  stop: () => void
  /** Told that a command began and ended: the entry file keeps its sign-out flag with it. */
  ran?: (command: Command, when: 'began' | 'ended') => void
}

export interface Keyboard {
  /** Print the start and show the menu for the first time. */
  open(): void
  /** One key. */
  key(key: Key): void
  /** Someone signed in or out. */
  accountChanged(): void
  /** The sign-in's stage, when something other than the console's own commands knows it. */
  stage(stage: Stage): void
  /** The window changed size. */
  resized(): void
  /** Print lines that are not the console's own layout above the menu: made printable, and broken to a line's width. */
  say(lines: readonly string[]): void
  /** Take the menu down for good. */
  close(): void
}

/** An error as one sentence. */
const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function keyboard(deps: KeyboardDeps): Keyboard {
  let waiting: Stage = 'none'
  let stopping = false
  let closed = false
  /** True while the subscriptions are read for the connect list: keys wait, so the next Enter cannot run another row. */
  let opening = false

  /** The rows as things are now: who is signed in is read from this computer, never asked of PerkOS. */
  const rows = (): ReturnType<typeof menuRows> => menuRows(deps.account.get() !== undefined, deps.screen().colors > 0)
  let menu: Menu = menuOf('main', MENU_HEADING, rows())

  const draw = (): void => { if (!closed) deps.board.show(frame(menu, deps.screen())) }
  // Once the menu is taken down the board has no block, so a line said then is printed as it is.
  const print = (lines: readonly string[]): void => { if (lines.length > 0) deps.board.say(lines) }
  const clean = (lines: readonly string[]): string[] => lines.flatMap(line => wrapped(printable(line)))

  /**
   * The list for things as they are now. The commands, with the mark on the first one since the rows may have
   * changed; folded to one line while a code waits, so the QR code above stays whole; and while the console asks
   * whether a wallet is the person's, the two answers with neither marked, so a stray Enter answers nothing.
   */
  const home = (): void => {
    if (waiting === 'asked') menu = unmarked(withRows(menu, 'answer', ANSWER_HEADING, answerRows()))
    else menu = folded(withRows(menu, 'main', MENU_HEADING, rows()), waiting === 'code' ? WAITING_FOR_PHONE : undefined)
    draw()
  }

  const stage = (next: Stage): void => {
    if (next === waiting) return
    waiting = next
    home()
  }

  /**
   * The account the commands use, with the sign-in's stage heard on the way: the menu folds before the code's
   * lines are printed, so the QR code is drawn above a block of two rows and stays whole.
   */
  const account: ConsoleAccount = {
    status: () => deps.account.status(),
    get: () => deps.account.get(),
    cancelSignIn: () => {
      deps.account.cancelSignIn()
      // The question is given up at once; ending its session at PerkOS takes a moment more.
      if (waiting === 'asked') stage('none')
    },
    settled: () => deps.account.settled(),
    signOut: () => deps.account.signOut(),
    answerSignIn: mine => {
      const taken = deps.account.answerSignIn(mine)
      // Answered: nothing is left to type for it.
      if (taken) stage('none')
      return taken
    },
    signInWithCode: (show, ask) => {
      const done = deps.account.signInWithCode(
        code => { stage('code'); show(code) },
        (wallet, answerBy) => { stage('asked'); ask(wallet, answerBy) },
      )
      const ended = (): void => stage('none')
      done.then(ended, ended)
      return done
    },
  }

  /** The window as the QR code is drawn for: one row shorter, the row the folded menu takes under it. */
  const picture = (): Screen => {
    const window = deps.screen()
    return { ...window, rows: Math.max(0, window.rows - 1) }
  }

  /** The pairing block with a new code, and who is signed in. */
  const facts = (): void => {
    const said = keyboardLines(deps.pair(), { ...deps.served, account: deps.account.get() })
    print([...said.problem, ...said.lines])
  }

  /** Run one line the way a typed line is run, leaving it on the screen as typed. */
  const run = async (line: string): Promise<void> => {
    print([`> ${line.trim()}`])
    const command = parseCommand(line)
    deps.ran?.(command, 'began')
    try {
      if (command.name === 'code') facts()
      else await runCommand(command, deps.runtimes, text => print([text]), account, picture, deps.knowledgePrivacy)
    } catch (error) {
      print(clean([reason(error)]))
    } finally {
      deps.ran?.(command, 'ended')
    }
  }

  /** Show a second list. The subscriptions are read first, which can take a moment: keys wait for it. */
  const open = async (list: 'connect' | 'sign-out'): Promise<void> => {
    if (list === 'sign-out') {
      menu = withRows(menu, 'sign-out', SIGN_OUT_HEADING, signOutRows())
      return draw()
    }
    opening = true
    try {
      const statuses = await deps.runtimes.statuses()
      // A sign-in that began to wait meanwhile keeps the screen: its code or its question is not covered.
      if (stopping || waiting !== 'none') return
      menu = withRows(menu, 'connect', CONNECT_HEADING, connectRows(statuses))
      draw()
    } catch (error) {
      print(clean([reason(error)]))
    } finally {
      opening = false
    }
  }

  return {
    open() {
      facts()
      draw()
    },
    key(key) {
      // While the program stops, keys do nothing: it is already on its way out.
      if (stopping || closed) return
      if (opening && key.kind !== 'stop') return
      const stepped = step(menu, key)
      menu = stepped.menu
      if (stepped.stop === true) {
        stopping = true
        return deps.stop()
      }
      if (stepped.back === true) return home()
      if (stepped.open !== undefined) {
        draw()
        return void open(stepped.open)
      }
      if (stepped.run !== undefined) {
        // Whatever list the row was in, the commands are back under what it prints.
        home()
        return void run(stepped.run)
      }
      draw()
    },
    accountChanged: home,
    stage,
    resized: draw,
    say: lines => print(clean(lines)),
    close() {
      if (closed) return
      deps.board.show([])
      closed = true
    },
  }
}
