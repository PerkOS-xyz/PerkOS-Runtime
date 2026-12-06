/**
 * `perkos serve`: PerkOS Runtime's core with no window, for a computer the
 * person reaches from their other devices (a Mac mini at home, a Linux box).
 * It serves the same app to any browser on this network or the person's
 * Tailscale network, and prints a one-time code to pair the first device;
 * press Enter for a new code. Where someone can type it also prints a short
 * menu of commands, and where input and output are terminals the arrow keys
 * choose among them (`keyboard.ts`). It starts no sign-in by itself: signing
 * in to PerkOS Cloud is optional and is one of the commands. Typed commands (`help`,
 * `status`, `connect`, `disconnect`, `test`) manage the subscriptions, and
 * `account`, `sign-in`, `yes`, `no`, `cancel` and `sign-out` the person's
 * PerkOS account, see `console.ts`.
 *
 * What the start and an empty line print is decided in `console.ts`, which
 * the tests run. For those this file only reads the process's streams, the
 * data folder, the port and what the core gives, and prints what comes back.
 * Startup errors, the link to open on another device, and the message when a
 * session ends by itself are worded here. Console tests check how the entry
 * point hands over startup and empty-line input and where it prints.
 *
 *   npm run build && npm run serve
 *
 * Settings: PERKOS_DATA_DIR (default ~/.perkos-agent/data), PERKOS_PORT
 * (default 3170), PERKOS_WEB_ROOT (default the built window in out/renderer),
 * PERKOS_KNOWLEDGE_DIR (default the data folder's `knowledge`).
 */
import { readBuildVersion } from '../main/build-version'
import { acquireInstanceLock } from '../main/instance-lock'
import { generateKeyPairSync } from 'node:crypto'
import { createInterface, emitKeypressEvents } from 'node:readline'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { format } from 'node:util'
import { noteStopping, startCore } from '../main/core/app'
import { journalProcessErrors } from '../main/core/process-errors'
import { accountName } from '../main/core/account-name'
import { fileBox } from '../main/core/file-box'
import { setKnowledgeScopePrivacy } from '../main/core/knowledge-keys'
import { closedNotice } from '../main/core/nodes'
import { REMOTE_PORT } from '../main/remote'
import { board } from './board'
import { type Printed, endSignIn, enterLines, knowledgePrivacyConsole, parseCommand, runCommand, startLines } from './console'
import { keyboard } from './keyboard'
import { keyOf } from './menu'
import { type Screen, screenOf } from './qr'

try {
  generateKeyPairSync('ml-kem-768')
} catch {
  console.error('PerkOS Runtime requires ML-KEM-768. Install Node.js 24.22.1 or later with ML-KEM support.')
  process.exit(1)
}

const dataDir = resolve(process.env['PERKOS_DATA_DIR'] ?? join(homedir(), '.perkos-agent', 'data'))
const webRoot = resolve(process.env['PERKOS_WEB_ROOT'] ?? join(import.meta.dirname, '../../out/renderer'))
const port = Number(process.env['PERKOS_PORT'] ?? REMOTE_PORT)

const release = acquireInstanceLock(dataDir)
if (!release) { console.error('PerkOS Runtime is already running for ' + dataDir); process.exit(0) }
process.once('exit', release)

const knowledgeDir = process.env['PERKOS_KNOWLEDGE_DIR']
const { ctx, remote } = await startCore({
  dataDir, headless: true, box: fileBox(dataDir), defaultName: accountName, openUrl: url => console.log(`  Open this link on any device: ${url}`),
  ...(knowledgeDir === undefined ? {} : { knowledgeDir: resolve(knowledgeDir) }),
  build: readBuildVersion(resolve(import.meta.dirname, '../..')),
  remote: { webRoot, port, forceOn: true },
})
// Written before the process exits on an error nobody caught, so the journal says why it ended.
journalProcessErrors(process, () => ctx.get('log'))
await remote.start()

/**
 * What the terminal can show right now. Asked each time a QR code is about to be drawn, and once at the start
 * to word the menu's sign-in row: a window can be resized, and output sent to a file or a service's log is no
 * terminal at all.
 */
const screen = (): Screen => screenOf(process.stdout)
const knowledgePrivacy = process.stdin.isTTY === true
  ? knowledgePrivacyConsole((scope, label, confirm) => setKnowledgeScopePrivacy(ctx, scope, label, { surface: 'serve', confirm }))
  : undefined

/** Prints what the console returns: its lines to the output, a problem to the error output. */
const print = (said: Printed): void => {
  for (const line of said.problem) console.error(line)
  for (const line of said.lines) console.log(line)
}

/** Turns reading keys one by one on or off. False where the terminal cannot: the console then reads lines. */
const rawMode = (on: boolean): boolean => {
  try {
    process.stdin.setRawMode(on)
    return true
  } catch {
    return false
  }
}

// The arrow keys choose only where a person can see a menu and press them: input and output are terminals, the
// window says its size, and keys can be read one by one. Everywhere else the console reads lines, as before.
const keys = process.stdin.isTTY === true && process.stdout.isTTY === true && screen().columns > 0 && rawMode(true)

/** Said when a session ends by itself (ended from somewhere else, or run out). Signing out from here says so itself. */
const ENDED = 'This computer was signed out of PerkOS Cloud: its session ended. Type sign-in to sign in again.'
let signingOut = false
/** Puts the terminal back as it was found. Does something only where the arrow keys choose. */
let restore = (): void => undefined

if (keys) {
  // What a key does, what is printed and where is decided in `keyboard.ts`, which the tests run. Here the
  // process is connected to it: the keys, the window, the core's events, and the ways out.
  const menu = keyboard({
    board: board(text => { process.stdout.write(text) }, screen),
    screen,
    pair: () => remote.pair(),
    served: { port, dataDir },
    runtimes: ctx.runtimes,
    ...(knowledgePrivacy === undefined ? {} : { knowledgePrivacy }),
    account: ctx.account,
    stop: () => void stop(),
    ran: (command, when) => { if (command.name === 'sign-out') signingOut = when === 'began' },
  })
  // The terminal is put back on every way out: a terminal left reading keys one by one shows nothing typed.
  const printing = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug }
  restore = (): void => {
    menu.close()
    rawMode(false)
    Object.assign(console, printing)
  }
  process.once('exit', () => restore())
  const crashed = (error: unknown): void => {
    restore()
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    process.exit(1)
  }
  process.on('uncaughtException', crashed)
  process.on('unhandledRejection', crashed)
  // Whatever else in this process prints goes through the menu's writer, so it cannot print into the rows.
  const routed = (...said: unknown[]): void => menu.say(format(...said).split('\n'))
  console.log = routed
  console.info = routed
  console.warn = routed
  console.error = routed
  console.debug = routed
  ctx.on('account/changed', account => {
    if (account === undefined && !signingOut) menu.say([ENDED])
    menu.accountChanged()
  })
  ctx.on('account/waiting', waiting => { if (!waiting) menu.stage('none') })
  ctx.on('nodes/closed', (name, why) => menu.say([closedNotice(name, why)]))
  process.stdout.on('resize', () => menu.resized())
  emitKeypressEvents(process.stdin)
  process.stdin.on('keypress', (text: string | undefined, key: Parameters<typeof keyOf>[1]) => menu.key(keyOf(text, key)))
  process.stdin.resume()
  menu.open()
} else {
  // The start, whole, in one print. Who is signed in is read from this computer and PerkOS is asked nothing, so
  // no line arrives later, among what the person is typing. Keys reach the program where its input is a
  // terminal: with output sent through tee the person still types, and under a service nobody can.
  print(startLines(remote.pair(), { port, dataDir, account: ctx.account.get(), typed: process.stdin.isTTY === true, picture: screen().colors > 0 }))

  ctx.on('account/changed', account => {
    if (account === undefined && !signingOut) console.log(ENDED)
  })
  ctx.on('nodes/closed', (name, why) => console.log(closedNotice(name, why)))

  // An empty line prints a new code; anything else is a command, run by the person at this computer.
  createInterface({ input: process.stdin }).on('line', line => {
    const command = parseCommand(line)
    if (command.name === 'code') return print(enterLines(remote.pair(), { port, dataDir }))
    signingOut = command.name === 'sign-out'
    runCommand(command, ctx.runtimes, text => console.log(text), ctx.account, screen, knowledgePrivacy).catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error))
    }).finally(() => { if (command.name === 'sign-out') signingOut = false })
  })
}

let stopping = false
const stop = async (): Promise<void> => {
  // Asked a second time while it stops (Ctrl+C again, which is a signal once the terminal is put back): out now.
  if (stopping) process.exit(1)
  stopping = true
  // The menu goes first and the terminal is put back, so the screen says it is stopping and Ctrl+C is a signal again.
  restore()
  if (keys) console.log('Stopping PerkOS Runtime...')
  // A sign-in that waits is given up first, and given a moment to end at the service what it held.
  noteStopping(ctx, 'quit')
  await endSignIn(ctx.account)
  await remote.dispose()
  await ctx.fiber.dispose()
  process.exit(0)
}
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())
// A terminal window that is closed, or an SSH connection that drops, says so with this one.
process.on('SIGHUP', () => void stop())
