/**
 * `perkos serve`: PerkOS Runtime's core with no window, for a computer the
 * person reaches from their other devices (a Mac mini at home, a Linux box).
 * It serves the same app to any browser on this network or the person's
 * Tailscale network, and prints a one-time code to pair the first device;
 * press Enter for a new code. Where nobody is signed in to PerkOS and a person
 * is at the terminal, it also shows a QR code to sign in. Typed commands (`help`, `status`, `connect`,
 * `disconnect`, `test`) manage the subscriptions, and `account`, `sign-in`,
 * `yes`, `no`, `cancel` and `sign-out` the person's PerkOS account, see
 * `console.ts`.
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
import { accountAtStart, endSignIn, parseCommand, runCommand } from './console'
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

const showCode = (): void => {
  const status = remote.pair()
  if (status.problem !== undefined) {
    console.error(`PerkOS Runtime could not open port ${port}: ${status.problem}`)
    return
  }
  console.log('')
  console.log('PerkOS Runtime is running. Open it on your phone or another computer:')
  for (const url of status.urls) console.log(`  ${url}`)
  if (status.urls.length === 0) console.log(`  (no network found; http://127.0.0.1:${port} works on this computer)`)
  console.log(`Pairing code: ${status.pairing?.code ?? ''}  (works once, for 10 minutes; press Enter for a new one)`)
  console.log(`Data: ${dataDir}`)
  console.log('Type help to manage subscriptions (Claude Code, Codex, Grok) from here.')
}
showCode()
// A session that ends by itself (ended from somewhere else, or run out) is said when it happens. Signing out
// from this console says so itself.
let signingOut = false
ctx.on('account/changed', account => {
  if (account === undefined && !signingOut) console.log('This computer was signed out of PerkOS: its session ended. Type sign-in to sign in again.')
})

/**
 * What the terminal can show right now. Asked each time a QR code is about to be drawn: a window can be
 * resized, and output sent to a file or a service's log is no terminal at all.
 */
const screen = (): Screen => screenOf(process.stdout)

// Who is signed in to PerkOS here, once, so the person knows without asking. Where nobody is and a person is at
// this terminal, the QR code to sign in is shown at once: the account is optional, and cancel skips it.
void accountAtStart(ctx.account, line => console.log(line), screen, process.stdin.isTTY === true && process.stdout.isTTY === true).catch(() => undefined)

// An empty line prints a new code; anything else is a command, run by the person at this computer.
createInterface({ input: process.stdin }).on('line', line => {
  const command = parseCommand(line)
  if (command.name === 'code') return showCode()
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
