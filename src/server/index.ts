/**
 * `perkos serve`: PerkOS Runtime's core with no window, for a computer the
 * person reaches from their other devices (a Mac mini at home, a Linux box).
 * It serves the same app to any browser on this network or the person's
 * Tailscale network, and prints a one-time code to pair the first device;
 * press Enter for a new code. Where someone can type it also prints a short
 * menu of commands. It starts no sign-in by itself: signing in to PerkOS
 * Cloud is optional and is one of the commands. Typed commands (`help`,
 * `status`, `connect`, `disconnect`, `test`) manage the subscriptions, and
 * `account`, `sign-in`, `yes`, `no`, `cancel` and `sign-out` the person's
 * PerkOS account, see `console.ts`.
 *
 * What the start and an empty line print is decided in `console.ts`, which
 * the tests run. For those this file only reads the process's streams, the
 * data folder, the port and what the core gives, and prints what comes back.
 * Three sentences are worded here: that the app already runs for this data
 * folder, a link to open on another device, and that a session ended by
 * itself. No test runs this file, so the tests read its text: what it hands
 * over at the start and for an empty line, and each call that prints.
 *
 *   npm run build && npm run serve
 *
 * Settings: PERKOS_DATA_DIR (default ~/.perkos-agent/data), PERKOS_PORT
 * (default 3170), PERKOS_WEB_ROOT (default the built window in out/renderer),
 * PERKOS_KNOWLEDGE_DIR (default the data folder's `knowledge`).
 */
import { acquireInstanceLock } from '../main/instance-lock'
import { createInterface } from 'node:readline'
import { homedir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { startCore } from '../main/core/app'
import { fileBox } from '../main/core/file-box'
import { REMOTE_PORT, RemoteAccess } from '../main/remote'
import { type Printed, endSignIn, enterLines, parseCommand, runCommand, startLines } from './console'
import { type Screen, screenOf } from './qr'

const dataDir = resolve(process.env['PERKOS_DATA_DIR'] ?? join(homedir(), '.perkos-agent', 'data'))
const webRoot = resolve(process.env['PERKOS_WEB_ROOT'] ?? join(import.meta.dirname, '../../out/renderer'))
const port = Number(process.env['PERKOS_PORT'] ?? REMOTE_PORT)

function personName(): string {
  try {
    const name = userInfo().username
    return name.charAt(0).toUpperCase() + name.slice(1)
  } catch {
    return ''
  }
}

const release = acquireInstanceLock(dataDir)
if (!release) { console.error('PerkOS Runtime is already running for ' + dataDir); process.exit(0) }
process.once('exit', release)

const knowledgeDir = process.env['PERKOS_KNOWLEDGE_DIR']
const ctx = await startCore({ dataDir, box: fileBox(dataDir), defaultName: personName(), openUrl: url => console.log(`  Open this link on any device: ${url}`), ...(knowledgeDir === undefined ? {} : { knowledgeDir: resolve(knowledgeDir) }) })
const remote = new RemoteAccess(ctx, { dataDir, webRoot, port, forceOn: true })
await remote.start()

/**
 * What the terminal can show right now. Asked each time a QR code is about to be drawn, and once at the start
 * to word the menu's sign-in row: a window can be resized, and output sent to a file or a service's log is no
 * terminal at all.
 */
const screen = (): Screen => screenOf(process.stdout)

/** Prints what the console returns: its lines to the output, a problem to the error output. */
const print = (said: Printed): void => {
  for (const line of said.problem) console.error(line)
  for (const line of said.lines) console.log(line)
}

// The start, whole, in one print. Who is signed in is read from this computer and PerkOS is asked nothing, so
// no line arrives later, among what the person is typing. Keys reach the program where its input is a terminal:
// with output sent through tee the person still types, and under a service nobody can.
print(startLines(remote.pair(), { port, dataDir, account: ctx.account.get(), typed: process.stdin.isTTY === true, picture: screen().colors > 0 }))

// A session that ends by itself (ended from somewhere else, or run out) is said when it happens. Signing out
// from this console says so itself.
let signingOut = false
ctx.on('account/changed', account => {
  if (account === undefined && !signingOut) console.log('This computer was signed out of PerkOS: its session ended. Type sign-in to sign in again.')
})

// An empty line prints a new code; anything else is a command, run by the person at this computer.
createInterface({ input: process.stdin }).on('line', line => {
  const command = parseCommand(line)
  if (command.name === 'code') return print(enterLines(remote.pair(), { port, dataDir }))
  signingOut = command.name === 'sign-out'
  runCommand(command, ctx.runtimes, text => console.log(text), ctx.account, screen).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
  }).finally(() => { if (command.name === 'sign-out') signingOut = false })
})

const stop = async (): Promise<void> => {
  // A sign-in that waits is given up first, and given a moment to end at the service what it held.
  await endSignIn(ctx.account)
  await remote.dispose()
  await ctx.fiber.dispose()
  process.exit(0)
}
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())
// A terminal window that is closed, or an SSH connection that drops, says so with this one.
process.on('SIGHUP', () => void stop())
