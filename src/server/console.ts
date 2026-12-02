/**
 * The serve console: what `perkos serve` prints when it starts, and what the
 * person at a computer with no window types in the terminal that prints the
 * pairing code. An empty line prints a new code; the commands manage the
 * subscriptions, which only the person at the computer may connect. Signing
 * in stays the vendor's own login command, printed for the person to run and
 * never run here.
 *
 * The start is one print, and all of it is known before its first line:
 * where to open the app, the code that pairs a device, the data folder, who
 * is signed in, and a short menu of commands where someone can type them. It
 * asks PerkOS for nothing, so nothing arrives late among what the person is
 * typing.
 *
 * The person's PerkOS account is signed in from here too, with a code: a
 * computer with no window has no browser to open, so it shows a short code,
 * and a QR code where the terminal can draw one, and the person approves it
 * on the sign-in page from their phone or another computer. Whoever sees
 * that screen could approve the code with a wallet of their own, so the
 * console then shows the whole address of the wallet that approved and signs
 * this computer in only when the person types `yes`.
 *
 * The account is optional, so the console never starts a sign-in by itself:
 * the person types `sign-in` when they want it. The menu says what that
 * command gives, a QR code to scan with a phone, because a line that only
 * named the command was read past.
 */
import { VENDORS } from '../main/plugins/runtime-subscriptions/vendors'
import type { AccountCode, AccountStatus, AccountView, KnowledgePrivacyLabel, RemoteStatus, RuntimeStatus, WalletChain } from '../shared/contract'
import { isPrivacyLabel } from '../shared/knowledge-privacy'
import type { Row } from './menu'
import { cannotDraw, qrLines, qrSquares, type NoPicture, type Screen } from './qr'

/** One line the person typed, read. */
export type Command =
  | { name: 'code' }
  | { name: 'help' }
  | { name: 'status' }
  | { name: 'connect' | 'disconnect' | 'test'; id: string }
  | { name: 'account' | 'sign-in' | 'sign-out' | 'cancel' | 'yes' | 'no' }
  | KnowledgePrivacyCommand
  | { name: 'error'; text: string }

type KnowledgePrivacyCommand = { name: 'knowledge-privacy'; scope: string; label: KnowledgePrivacyLabel; confirmed: boolean }
export type ConsoleKnowledgePrivacy = (command: KnowledgePrivacyCommand, say: (line: string) => void) => Promise<void>

/** The runtimes, as much of them as the console uses. */
export interface ConsoleRuntimes {
  statuses(): Promise<RuntimeStatus[]>
  act(runtimeId: string, actionId: string): Promise<void>
}

/** The person's PerkOS account, as much of it as the console uses. */
export interface ConsoleAccount {
  status(): Promise<AccountStatus>
  /** Who is signed in, read from this computer: it answers at once, with or without a connection. */
  get?(): AccountView | undefined
  signInWithCode(show: (code: AccountCode) => void, ask: (wallet: AccountView, answerBy: number) => void): Promise<AccountView>
  /** The person's answer to whether the wallet that approved is theirs. False when nothing was asked. */
  answerSignIn(mine: boolean): boolean
  cancelSignIn(): void
  /** When the sign-in that waits has ended, however it ends; at once when none waits. */
  settled(): Promise<void>
  signOut(): Promise<boolean>
}

/** What `help` prints. */
export const HELP: readonly string[] = [
  'Commands:',
  '  code               print a new pairing code',
  '  status             PerkOS Cloud and every subscription: signed in, connected',
  '  connect <id>       let agents on this computer use a subscription',
  '  disconnect <id>    stop using a subscription on this computer',
  '  test <id>          ask a subscription for a one-word answer',
  '  account            who is signed in to PerkOS Cloud on this computer',
  '  sign-in            sign in to PerkOS Cloud from your phone (optional)',
  '  yes, no            answer when sign-in asks whether a wallet is yours',
  '  cancel             stop waiting for a sign-in',
  '  sign-out           sign this computer out of PerkOS Cloud',
  '  knowledge-privacy <scope> <open|trusted|private>  set a knowledge scope’s label',
  '  help               this list',
]

/**
 * Read one line from the console.
 * @param line - what the person typed.
 * @returns the command, or an error to print.
 */
export function parseCommand(line: string): Command {
  const [word = '', id, ...rest] = line.trim().split(/\s+/).filter(part => part !== '')
  const name = word.toLowerCase()
  // The word for it too: where the arrow keys choose, an empty line runs the marked row.
  if (name === '' || (name === 'code' && id === undefined)) return { name: 'code' }
  if ((name === 'help' || name === 'status') && id === undefined) return { name }
  const about = name === 'signin' ? 'sign-in' : name === 'signout' ? 'sign-out' : name
  // The whole word, so one stray key does not answer whether a wallet is the person's.
  if (about === 'account' || about === 'sign-in' || about === 'sign-out' || about === 'cancel' || about === 'yes' || about === 'no') {
    return id === undefined ? { name: about } : { name: 'error', text: `Type ${about} by itself.` }
  }
  if (name === 'knowledge-privacy') {
    const [label, confirmation] = rest
    if (id !== undefined && /^(global|(?:project|business):[A-Za-z0-9_-]+)$/.test(id) && isPrivacyLabel(label)
      && (rest.length === 1 || (rest.length === 2 && confirmation === 'confirm'))) {
      return { name, scope: id, label, confirmed: confirmation === 'confirm' }
    }
    return { name: 'error', text: 'Type knowledge-privacy <scope> <open|trusted|private>.' }
  }
  if (name === 'connect' || name === 'disconnect' || name === 'test') {
    if (id === undefined || rest.length > 0) return { name: 'error', text: `Type ${name} <id>, with an id from status.` }
    return { name, id }
  }
  return { name: 'error', text: `Unknown command "${line.trim()}". Type help for the list.` }
}

/**
 * One subscription in one line: installed, signed in, connected, and how to sign in when it is not.
 * @param status - the runtime's status.
 * @returns the line.
 */
export function statusLine(status: RuntimeStatus): string {
  const cli = status.cli
  if (cli === undefined) return `${status.id} (${status.label}): not a subscription`
  const busy = status.state === 'busy' ? ' (busy)' : ''
  const signIn = cli.installed && !cli.signedIn ? `. To sign in, run in a terminal: ${printable(cli.login)}` : ''
  return `${printable(status.id)} (${printable(status.label)}): ${stateOf(cli)}${busy}${signIn}`
}

/**
 * Whether this computer is signed in to PerkOS Cloud, in one line, for `status`.
 * @param account - who is signed in, or undefined.
 */
export function cloudLine(account: AccountView | undefined): string {
  return account === undefined
    ? 'PerkOS Cloud: not signed in (optional). Type sign-in to sign in.'
    : `PerkOS Cloud: signed in as ${who(account)}.`
}

/** A subscription's state in words: installed, signed in, connected. */
function stateOf(cli: NonNullable<RuntimeStatus['cli']>): string {
  return [
    cli.installed ? 'installed' : 'not installed',
    cli.signedIn ? 'signed in' : 'not signed in',
    cli.connected ? 'connected' : 'not connected',
  ].join(', ')
}

/**
 * The result of the last connection test, in one line.
 * @param status - the runtime's status after the test.
 * @returns the line.
 */
export function testLine(status: RuntimeStatus): string {
  const tested = status.cli?.tested
  if (tested === undefined) return `${status.label}: no test result.`
  // The text is the vendor's own program's: made printable, so nothing in it moves the cursor.
  return tested.ok ? `${printable(status.label)}: test passed. ${printable(tested.text)}` : `${printable(status.label)}: test failed. ${printable(tested.text)}`
}

/** The wallet's family in words people use. */
const FAMILY: Record<WalletChain, string> = { evm: 'Ethereum wallet', solana: 'Solana wallet', stellar: 'Stellar wallet' }

/** A wallet short enough to read: enough of it to tell one's own from another. */
const short = (wallet: string): string => (wallet.length > 14 ? `${wallet.slice(0, 6)}…${wallet.slice(-4)}` : wallet)

/**
 * Who an account is, in a few words. The address is another program's text: it is made printable, as the whole
 * address is, before it is cut short.
 */
const who = (account: AccountView): string => `${short(printable(account.wallet))} (${FAMILY[account.chain]})`

/** How long a code still works, in whole minutes, never less than one while it works. */
const minutesLeft = (code: AccountCode, now: number): number => Math.max(1, Math.ceil((code.expiresAt - now) / 60_000))

/**
 * Text another program gave, as it is printed: one line, with no control characters, so that nothing in it moves
 * the cursor or changes the terminal, and without the invisible characters listed here, which hide text or turn
 * the direction it reads in. The list is the sign-in service's own for a computer's name, not every such
 * character there is.
 */
// eslint-disable-next-line no-control-regex
export const printable = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim()

/**
 * The widest a line of the start or about signing in is written: it fits a terminal of 80 columns without
 * wrapping. What is not this file's own text, the data folder and why a port could not be opened, is printed
 * whole, however long it is.
 */
export const WIDEST_LINE = 79

/**
 * A sentence, or a few, as lines no wider than a terminal: broken between words, never inside one. A word that
 * is wider than a line by itself (an address) stands whole on a line of its own.
 */
export function wrapped(text: string, width: number = WIDEST_LINE): string[] {
  const lines: string[] = []
  let line = ''
  for (const word of text.split(' ').filter(each => each !== '')) {
    if (line !== '' && line.length + 1 + word.length > width) { lines.push(line); line = '' }
    line = line === '' ? word : `${line} ${word}`
  }
  if (line !== '') lines.push(line)
  return lines
}

/** A length of time in the words a person uses: whole minutes above one, seconds below. */
const span = (ms: number): string => {
  if (ms > 60_000) { const minutes = Math.ceil(ms / 60_000); return `${minutes} minutes` }
  const seconds = Math.max(1, Math.ceil(ms / 1000))
  return seconds === 60 ? '1 minute' : `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`
}

/** Why there is no picture, said only when the person can do something about it. */
const NO_PICTURE: Partial<Record<NoPicture, string>> = {
  narrow: 'This window is too narrow for a QR code. Widen it and type sign-in for one.',
  short: 'This window is too short for a QR code. Make it taller and type sign-in.',
}

/**
 * How to approve a code, for the person to read off this screen.
 *
 * Where the terminal can show one whole there is a QR code: of the link the service gave, which opens the page
 * with the code filled in, or of the page alone when the service gave none (the person then types the code).
 * The picture comes last, with this computer's name right above it and the code under it, so that the three
 * are on screen together in a window of 24 rows. In a window narrower than the line with the code that line
 * takes more than one row, and the rows it takes are the ones counted.
 * The page and the code are always there as text too, each on a line of its own, for whoever has no camera at
 * hand. No line is wider than 79 columns for a page of up to 74 characters and any code this app takes.
 *
 * @param code - the code, the page to type it on and, when the service gave one, the link that carries it.
 * @param now - the time, to say how long the code still works.
 * @param screen - what the terminal can show. Without it there is no picture.
 * @returns the lines.
 */
export function codeLines(code: AccountCode, now: number = Date.now(), screen?: Screen): string[] {
  const minutes = minutesLeft(code, now)
  const lasts = `The code works for ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}. Type cancel to stop waiting.`
  const name = code.computer === undefined ? '' : printable(code.computer)
  const named = name === '' ? ['The page shows this computer\'s name before you approve.'] : ['Before you approve, the page shows this computer as:', `  ${name}`]
  // What stands under the picture: an empty line and the line with the code.
  const under = ['', code.link !== undefined ? `Approve only if the page shows this code:  ${code.userCode}` : `Then type this code on the page:  ${code.userCode}`]
  // The picture is made only where it may be shown, and a text too long for one is no reason to show no code.
  let squares: boolean[][] | undefined
  let why: NoPicture | undefined = screen === undefined || screen.colors === 0 ? 'no-colours' : undefined
  if (why === undefined) {
    try {
      squares = qrSquares(code.link ?? code.page)
      why = cannotDraw(screen, squares, under)
    } catch { why = 'no-colours' }
  }
  if (squares === undefined || why !== undefined || screen === undefined || screen.colors === 0) {
    const hint = why === undefined ? undefined : NO_PICTURE[why]
    return [
      'To sign this computer in to PerkOS Cloud:',
      '  1. On your phone or another computer, open this page:',
      `     ${code.page}`,
      '  2. Sign in there with your wallet, then type this code:',
      `     ${code.userCode}`,
      ...named,
      ...(hint === undefined ? [] : [hint]),
      lasts,
    ]
  }
  // The name stands right above the picture: a window of 24 rows has room for little more than the picture, and
  // what is printed first scrolls away.
  return [
    'To sign in to PerkOS Cloud, scan the QR code below with your phone.',
    'Sign in on the page that opens, with your wallet.',
    code.link !== undefined ? 'No camera? Open this page and type the code there:' : 'No camera? Open this page on any device:',
    `  ${code.page}`,
    lasts,
    ...named,
    '',
    ...qrLines(squares, screen.colors),
    ...under,
  ]
}

/** The wallet that approved, whole, with its family. Two addresses can be made to share their ends. */
const whole = (wallet: AccountView): string => `  ${printable(wallet.wallet)}  (${FAMILY[wallet.chain]})`

/**
 * The question asked before this computer keeps a session a code brought: is the wallet that approved yours?
 * The address is written whole: the short form people are used to is not enough to tell one's own from a
 * stranger's made to look like it.
 * @param wallet - who approved the code on the page.
 * @param answerBy - until when the answer is waited for.
 * @param now - the time, to say how long that still is.
 * @returns the lines.
 */
export function walletLines(wallet: AccountView, answerBy: number, now: number = Date.now()): string[] {
  return [
    'A wallet approved the code. This computer is not signed in yet.',
    whole(wallet),
    'Is that your wallet? Compare the whole address, not only its ends.',
    // An Ethereum address is the same in capitals and small letters, and wallet apps show it with both.
    ...(wallet.chain === 'evm' ? ['Capital and small letters do not matter in this address.'] : []),
    'Type yes to sign this computer in as that wallet, or no if it is not yours.',
    `With no answer in ${span(answerBy - now)}, this computer is not signed in.`,
  ]
}

/**
 * Who is signed in to PerkOS Cloud on this computer, or what a sign-in is waiting for.
 * @param status - the account's status.
 * @param now - the time, to say how long a waiting code still works.
 * @returns the lines: one or two, or a few while a sign-in waits.
 */
export function accountLines(status: AccountStatus, now: number = Date.now()): string[] {
  if (status.account !== undefined) return [`Signed in to PerkOS Cloud as ${who(status.account)}.`, 'Type sign-out to sign this computer out.']
  if (status.finishing === true) return ['A sign-in to PerkOS Cloud is finishing on this computer. Wait a moment.']
  if (status.asked !== undefined) {
    return [
      'A wallet approved the code and waits for your answer:',
      whole(status.asked),
      'Type yes if it is your wallet, or no if it is not.',
    ]
  }
  if (status.code !== undefined) {
    const minutes = minutesLeft(status.code, now)
    return [
      `A code waits to be approved:  ${status.code.userCode}`,
      `  ${status.code.page}`,
      `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} left. Type sign-in to see it again, or cancel to stop.`,
    ]
  }
  if (status.signingIn) return ['A sign-in to PerkOS Cloud is waiting on this computer. Type cancel to stop it.']
  return [status.canSignInWithCode
    ? 'Not signed in to PerkOS Cloud (optional). Type sign-in to sign in.'
    : 'Not signed in to PerkOS Cloud. Signing in with a code is not available now.']
}

/**
 * Before the app stops: give up the sign-in that waits and let it end. A session held for an answer is ended at
 * the sign-in service on the way out, which takes a moment; without the wait the app would be gone first. A
 * service slower than the cap is left with the session: nothing on this computer keeps it, and it then runs out
 * on its own.
 * @param capMs - the longest to wait: the service may not be reachable.
 */
export async function endSignIn(account: Pick<ConsoleAccount, 'cancelSignIn' | 'settled'>, capMs = 5_000): Promise<void> {
  account.cancelSignIn()
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([account.settled(), new Promise<void>(resolve => { timer = setTimeout(resolve, capMs) })])
  clearTimeout(timer)
}

/**
 * Run one account command, printing as it goes. `sign-in` returns once the code is on the screen, or once it
 * is known there will be none; what happens after is printed when it happens.
 * @param screen - what the terminal can show now, asked each time something is drawn: a window can be resized.
 */
async function runAccount(name: 'account' | 'sign-in' | 'sign-out' | 'cancel' | 'yes' | 'no', account: ConsoleAccount, say: (line: string) => void, screen?: () => Screen): Promise<void> {
  /** A sentence that is not this file's own layout: made printable, and broken to the width of a terminal. */
  const tell = (text: string): void => wrapped(printable(text)).forEach(line => say(line))
  if (name === 'yes' || name === 'no') {
    if (!account.answerSignIn(name === 'yes')) return say('Nothing is waiting for an answer.')
    // How it ended is said by the sign-in that was waiting for the answer. Ending a session takes the service a
    // moment, so that a no is not met with silence.
    if (name === 'no') say('Not signing this computer in. Ending that sign-in at PerkOS Cloud...')
    return
  }
  const status = await account.status()
  if (name === 'account') return accountLines(status).forEach(line => say(line))
  if (name === 'cancel') {
    if (!status.signingIn) return say('No sign-in is waiting.')
    if (status.finishing === true) return say('That sign-in is finishing: there is nothing left to stop.')
    // A wallet that waits for an answer came with a session, and ending it takes the service a moment: as for a
    // no, that is not met with silence.
    if (status.asked !== undefined) say('Stopping. Ending that sign-in at PerkOS Cloud...')
    // The sign-in that was waiting says it stopped: one line, from one place.
    return account.cancelSignIn()
  }
  if (name === 'sign-out') {
    if (status.account === undefined) return say('Nobody is signed in to PerkOS Cloud on this computer.')
    const told = await account.signOut()
    // "Could not be told", as after a code: it is said also when PerkOS was reached and refused.
    return tell(told
      ? 'Signed out of PerkOS Cloud on this computer. The session there is ended too.'
      : 'Signed out of PerkOS Cloud on this computer. PerkOS Cloud could not be told to end the session there: nothing on this computer can use it any more, and it runs out on its own.')
  }
  if (status.account !== undefined) return tell(`Already signed in to PerkOS Cloud as ${who(status.account)}. Type sign-out first to sign in as someone else.`)
  if (status.finishing === true) return say('A sign-in to PerkOS Cloud is finishing on this computer. Wait a moment.')
  if (status.asked !== undefined && status.answerBy !== undefined) return walletLines(status.asked, status.answerBy).forEach(line => say(line))
  if (status.code !== undefined) return codeLines(status.code, Date.now(), screen?.()).forEach(line => say(line))
  if (status.signingIn) return tell('A sign-in to PerkOS Cloud is already waiting on this computer. Type cancel to stop it.')
  if (!status.canSignInWithCode) return say('PerkOS Cloud does not offer signing in with a code right now. Try again later.')
  await new Promise<void>(shown => {
    account.signInWithCode(
      code => { codeLines(code, Date.now(), screen?.()).forEach(line => say(line)); shown() },
      (wallet, answerBy) => walletLines(wallet, answerBy).forEach(line => say(line)),
    )
      .then(signedIn => say(`Signed in to PerkOS Cloud as ${who(signedIn)}.`), (problem: unknown) => tell(problem instanceof Error ? problem.message : String(problem)))
      .finally(shown)
  })
}

/** What the console prints in one go, and where each part goes. */
export interface Printed {
  /** The lines for the output, in order. */
  lines: string[]
  /** The lines for the error output: why other devices cannot reach the app, when they cannot. */
  problem: string[]
}

/** The pairing just opened, as much of it as the console prints. */
export type Pairing = Pick<RemoteStatus, 'urls' | 'pairing' | 'problem'>

/** Where this app listens and keeps its data: what the pairing block names besides the addresses and the code. */
export interface Served {
  port: number
  dataDir: string
}

/** What decides the start, besides the pairing just opened. All of it is known before the first line is printed. */
export interface StartAt extends Served {
  /**
   * Who is signed in to PerkOS Cloud, as read from this computer, or undefined. A plain value and never the
   * account service: the start asks PerkOS for nothing, so it waits for nothing.
   */
  account: AccountView | undefined
  /** True where keys reach the program: its input is a terminal. A service's log gets no sentence about typing. */
  typed: boolean
  /** True where the output can draw a QR code at all. It only words the menu's sign-in row. */
  picture: boolean
}

/**
 * The pairing block and what follows it, or the one line that says the port could not be opened and nothing
 * else: no address, code or command would be of use then.
 * @param newCode - how a new code is had where these lines are read, to end the code's line. Not said where
 *   the arrow keys choose: a row of the menu says it there.
 * @param after - the lines that follow the block.
 */
function pairingBlock(status: Pairing, at: Served, newCode: string | undefined, after: readonly string[]): Printed {
  if (status.problem !== undefined) return { lines: [], problem: [`PerkOS Runtime could not open port ${at.port}: ${status.problem}`] }
  return {
    lines: [
      '',
      'PerkOS Runtime is running. Open it on your phone or another computer:',
      ...(status.urls.length === 0 ? [`  (no network found; http://127.0.0.1:${at.port} works on this computer)`] : status.urls.map(url => `  ${url}`)),
      `Pairing code: ${status.pairing?.code ?? ''}  (works once, for 10 minutes${newCode === undefined ? '' : `; ${newCode} for a new one`})`,
      `Data: ${at.dataDir}`,
      ...after,
    ],
    problem: [],
  }
}

/** What each command of the menu does, said once: the typed list and the rows the arrow keys choose share it. */
const DOES = {
  signIn: (picture: boolean): string => (picture
    ? 'show a QR code to sign in to PerkOS Cloud with your phone (optional)'
    : 'sign this computer in to PerkOS Cloud from your phone (optional)'),
  signOut: 'sign this computer out of PerkOS Cloud',
  status: ['PerkOS', ...VENDORS.map(vendor => vendor.label)].join(', '),
  connect: 'let agents here use a subscription',
  help: 'every command',
} as const

/**
 * The menu of the start: the few commands a person needs first, each with what it does. The command column is
 * as wide as the longest word shown plus two spaces.
 *
 * Signing in is optional and is one of the commands. Its row says what the command gives, because a line that
 * only named the command was read past. It stands first while nobody is signed in; signing out, which acts at
 * once, never does.
 *
 * @param signedIn - true when someone is signed in: the row is then `sign-out`.
 * @param picture - true where a QR code can be drawn: elsewhere the row does not promise one.
 */
function menuLines(signedIn: boolean, picture: boolean): string[] {
  const signIn = ['sign-in', DOES.signIn(picture)] as const
  const signOut = ['sign-out', DOES.signOut] as const
  const status = ['status', DOES.status] as const
  const connect = ['connect', `${DOES.connect}, for example: connect codex`] as const
  const help = ['help', DOES.help] as const
  const rows = signedIn ? [status, connect, signOut, help] : [signIn, status, connect, help]
  const column = Math.max(...rows.map(([word]) => word.length)) + 2
  return ['Commands (type one and press Enter):', ...rows.map(([word, does]) => `  ${word.padEnd(column)}${does}`)]
}

/**
 * Everything the console prints when it starts.
 *
 * Where someone can type: the pairing block, who is signed in when someone is, and the menu. Where nobody can
 * (a service's log) the facts only, with no menu and no word about typing or pressing a key, and a restart
 * named as the way to a new code. Nobody signed in is not said: the menu's sign-in row is the invitation.
 *
 * @param status - the pairing just opened: the addresses, the code, or why the port could not be opened.
 * @param at - what else decides the screen.
 */
export function startLines(status: Pairing, at: StartAt): Printed {
  return pairingBlock(status, at, at.typed ? 'press Enter' : 'restart', [
    // The wallet in the form `account` prints it.
    ...(at.account === undefined ? [] : [`Signed in to PerkOS Cloud as ${who(at.account)}.`]),
    ...(at.typed ? ['', ...menuLines(at.account !== undefined, at.picture)] : []),
  ])
}

/**
 * What an empty line (Enter) prints: the pairing block with the new code, then one pointer to the commands. Not
 * the menu again: Enter is the key pressed to see whether a terminal is alive, and each press would push a QR
 * code that waits to be scanned further off the top.
 * @param status - the pairing just opened.
 */
export function enterLines(status: Pairing, at: Served): Printed {
  return pairingBlock(status, at, 'press Enter', ['Type help to see every command.'])
}

/** Said above the rows where the arrow keys choose. */
export const MENU_HEADING = 'Use the arrow keys and press Enter, or type a command:'
/** Said above the list of subscriptions. */
export const CONNECT_HEADING = 'Connect which subscription?'
/** Said above the two rows that ask before signing out, which acts at once. */
export const SIGN_OUT_HEADING = 'Sign this computer out of PerkOS Cloud?'
/** Shown in place of the rows while a code waits to be approved: the QR code above it must stay whole. */
export const WAITING_FOR_PHONE = 'Waiting for your phone. Type cancel to stop.'
/** Said above the two rows that answer whether the wallet that approved is the person's. */
export const ANSWER_HEADING = 'Is that your wallet? Use the arrow keys and press Enter, or type yes or no:'

/** The first row of a second list: back to the commands. It is the marked one, so Enter by itself does nothing more. */
const BACK: Row = { word: 'back', does: 'the list of commands', back: true }

/**
 * The rows the arrow keys choose among. The first is a new pairing code, so that Enter at a quiet terminal
 * means what it always meant and nothing that reaches PerkOS is one stray key away.
 * @param signedIn - true when someone is signed in: the row is then `sign-out`, which asks before it acts.
 * @param picture - true where a QR code can be drawn: elsewhere the row does not promise one.
 */
export function menuRows(signedIn: boolean, picture: boolean): Row[] {
  const code: Row = { word: 'code', does: 'show a new pairing code', line: 'code' }
  const signIn: Row = { word: 'sign-in', does: DOES.signIn(picture), line: 'sign-in' }
  const signOut: Row = { word: 'sign-out', does: DOES.signOut, opens: 'sign-out' }
  const status: Row = { word: 'status', does: DOES.status, line: 'status' }
  const connect: Row = { word: 'connect', does: DOES.connect, opens: 'connect' }
  const help: Row = { word: 'help', does: DOES.help, line: 'help' }
  return signedIn ? [code, status, connect, signOut, help] : [code, signIn, status, connect, help]
}

/**
 * The list `connect` opens: back, then each subscription with its state.
 * @param statuses - the runtimes; those that are not subscriptions are left out.
 */
export function connectRows(statuses: readonly RuntimeStatus[]): Row[] {
  return [BACK, ...statuses.flatMap((status): Row[] => (status.cli === undefined ? [] : [{
    word: printable(status.id),
    does: `${printable(status.label)}: ${stateOf(status.cli)}`,
    line: `connect ${printable(status.id)}`,
  }]))]
}

/**
 * The two rows that answer whether the wallet that approved is the person's. Neither is marked when they
 * appear (the caller sees to that), so Enter by itself answers nothing; `no` stands first, so that it is the
 * one marked whenever the mark comes back by itself.
 */
export function answerRows(): Row[] {
  return [
    { word: 'no', does: 'it is not my wallet: do not sign this computer in', line: 'no' },
    { word: 'yes', does: 'it is my wallet: sign this computer in', line: 'yes' },
  ]
}

/** The list `sign-out` opens: back, then the row that signs out. */
export function signOutRows(): Row[] {
  return [BACK, { word: 'sign-out', does: 'yes, sign out', line: 'sign-out' }]
}

/**
 * What stands above the rows where the arrow keys choose: the pairing block, and who is signed in when someone
 * is. Printed at the start and each time a new code is asked for.
 * @param status - the pairing just opened.
 * @param at - where the app listens and keeps its data, and who is signed in, read from this computer.
 */
export function keyboardLines(status: Pairing, at: Served & Pick<StartAt, 'account'>): Printed {
  return pairingBlock(status, at, undefined, at.account === undefined ? [] : [`Signed in to PerkOS Cloud as ${who(at.account)}.`])
}

/** The subscriptions among the runtimes. */
async function subscriptions(runtimes: ConsoleRuntimes): Promise<RuntimeStatus[]> {
  return (await runtimes.statuses()).filter(status => status.cli !== undefined)
}

/** One subscription by id, or the line that says it is not there. */
async function find(runtimes: ConsoleRuntimes, id: string): Promise<RuntimeStatus | string> {
  const status = (await subscriptions(runtimes)).find(entry => entry.id === id)
  return status ?? `No subscription "${id}". Type status to see them.`
}

/** Why a subscription cannot be used yet, or undefined when it can. */
function notReady(status: RuntimeStatus, id: string): string | undefined {
  const cli = status.cli
  if (cli === undefined) return undefined
  if (!cli.installed) return `${status.label} is not installed on this computer. ${status.detail}`
  if (!cli.signedIn) return `${status.label} is not signed in. Run this in a terminal on this computer, then type connect ${id} again: ${cli.login}`
  return undefined
}

/** Handles the warning and confirmation in this terminal's own session. */
export function knowledgePrivacyConsole(apply: (
  scope: string, label: KnowledgePrivacyLabel, confirm: (warning: string) => boolean,
) => unknown): ConsoleKnowledgePrivacy {
  let awaiting: { scope: string; label: KnowledgePrivacyLabel; expires: number } | undefined
  return async ({ scope, label, confirmed }, say) => {
    const approved = confirmed && awaiting?.scope === scope && awaiting.label === label && awaiting.expires > Date.now()
    awaiting = undefined
    if (confirmed && !approved) {
      say(`Type knowledge-privacy ${scope} ${label} first to read the warning.`)
      return
    }
    let prompted = false
    await apply(scope, label, warning => {
      if (approved) return true
      prompted = true
      wrapped(warning).forEach(say)
      say(`Type knowledge-privacy ${scope} ${label} confirm to continue.`)
      awaiting = { scope, label, expires: Date.now() + 5 * 60_000 }
      return false
    })
    if (!prompted) say(`Knowledge scope ${scope} is now ${label}.`)
  }
}

/**
 * Run one command, printing as it goes.
 * @param command - what the person typed, read.
 * @param runtimes - the core's runtimes.
 * @param say - prints one line.
 * @param account - the person's PerkOS account on this computer; without it the account commands say so.
 * @param screen - what the terminal can show, asked when a QR code is about to be drawn. Without it none is.
 */
export async function runCommand(command: Command, runtimes: ConsoleRuntimes, say: (line: string) => void, account?: ConsoleAccount, screen?: () => Screen, knowledgePrivacy?: ConsoleKnowledgePrivacy): Promise<void> {
  if (command.name === 'knowledge-privacy') {
    if (!knowledgePrivacy) return say('Change knowledge privacy in an interactive console on this computer.')
    return knowledgePrivacy(command, say)
  }
  if (command.name === 'code') return
  if (command.name === 'error') return say(command.text)
  if (command.name === 'help') return HELP.forEach(line => say(line))
  if (command.name === 'status') {
    // The whole of it in one answer: the person's PerkOS Cloud account first, then each subscription.
    if (account !== undefined) say(cloudLine(account.get === undefined ? (await account.status()).account : account.get()))
    const all = await subscriptions(runtimes)
    if (all.length === 0) return say('No subscriptions on this computer.')
    return all.forEach(status => say(statusLine(status)))
  }
  // What is left with no id is about the person's PerkOS account.
  if (!('id' in command)) {
    return account === undefined ? say('The PerkOS Cloud account is not available on this computer.') : runAccount(command.name, account, say, screen)
  }
  const found = await find(runtimes, command.id)
  if (typeof found === 'string') return say(found)
  if (command.name === 'disconnect') {
    await runtimes.act(command.id, 'disconnect')
  } else {
    const problem = notReady(found, command.id)
    if (problem !== undefined) return say(problem)
    if (command.name === 'test' && found.cli?.connected !== true) return say(`${found.label} is not connected. Type connect ${command.id} first.`)
    if (command.name === 'test') say(`Testing ${found.label}: asking it for a one-word answer...`)
    await runtimes.act(command.id, command.name)
  }
  const after = await find(runtimes, command.id)
  if (typeof after === 'string') return say(after)
  say(command.name === 'test' ? testLine(after) : statusLine(after))
}
