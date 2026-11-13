/**
 * The serve console: what the person at a computer with no window types in
 * the terminal that prints the pairing code. An empty line prints a new code;
 * the commands manage the subscriptions, which only the person at the
 * computer may connect. Signing in stays the vendor's own login command,
 * printed for the person to run and never run here.
 *
 * The person's PerkOS account is signed in from here too, with a code: a
 * computer with no window has no browser to open, so it shows a short code
 * and the person approves it on the sign-in page from their phone or another
 * computer. The account is optional, so it is never asked for: the person
 * types `sign-in`.
 */
import type { AccountCode, AccountStatus, AccountView, RuntimeStatus, WalletChain } from '../shared/contract'

/** One line the person typed, read. */
export type Command =
  | { name: 'code' }
  | { name: 'help' }
  | { name: 'status' }
  | { name: 'connect' | 'disconnect' | 'test'; id: string }
  | { name: 'account' | 'sign-in' | 'sign-out' | 'cancel' }
  | { name: 'error'; text: string }

/** The runtimes, as much of them as the console uses. */
export interface ConsoleRuntimes {
  statuses(): Promise<RuntimeStatus[]>
  act(runtimeId: string, actionId: string): Promise<void>
}

/** The person's PerkOS account, as much of it as the console uses. */
export interface ConsoleAccount {
  status(): Promise<AccountStatus>
  signInWithCode(show: (code: AccountCode) => void): Promise<AccountView>
  cancelSignIn(): void
  signOut(): Promise<boolean>
}

/** What `help` prints. */
export const HELP: readonly string[] = [
  'Commands:',
  '  (empty line)       print a new pairing code',
  '  status             every subscription: installed, signed in, connected',
  '  connect <id>       connect a subscription so agents on this computer can use it',
  '  disconnect <id>    stop using a subscription on this computer',
  '  test <id>          ask a subscription for a one-word answer',
  '  account            who is signed in to PerkOS on this computer',
  '  sign-in            sign this computer in to PerkOS with a code you approve on your phone (optional)',
  '  cancel             stop waiting for a sign-in',
  '  sign-out           sign this computer out of PerkOS',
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
  if (name === '') return { name: 'code' }
  if ((name === 'help' || name === 'status') && id === undefined) return { name }
  const about = name === 'signin' ? 'sign-in' : name === 'signout' ? 'sign-out' : name
  if (about === 'account' || about === 'sign-in' || about === 'sign-out' || about === 'cancel') {
    return id === undefined ? { name: about } : { name: 'error', text: `Type ${about} by itself.` }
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
  const parts = [
    cli.installed ? 'installed' : 'not installed',
    cli.signedIn ? 'signed in' : 'not signed in',
    cli.connected ? 'connected' : 'not connected',
  ]
  const busy = status.state === 'busy' ? ' (busy)' : ''
  const signIn = cli.installed && !cli.signedIn ? `. To sign in, run in a terminal: ${cli.login}` : ''
  return `${status.id} (${status.label}): ${parts.join(', ')}${busy}${signIn}`
}

/**
 * The result of the last connection test, in one line.
 * @param status - the runtime's status after the test.
 * @returns the line.
 */
export function testLine(status: RuntimeStatus): string {
  const tested = status.cli?.tested
  if (tested === undefined) return `${status.label}: no test result.`
  return tested.ok ? `${status.label}: test passed. ${tested.text}` : `${status.label}: test failed. ${tested.text}`
}

/** The wallet's family in words people use. */
const FAMILY: Record<WalletChain, string> = { evm: 'Ethereum wallet', solana: 'Solana wallet', stellar: 'Stellar wallet' }

/** A wallet short enough to read: enough of it to tell one's own from another. */
const short = (wallet: string): string => (wallet.length > 14 ? `${wallet.slice(0, 6)}…${wallet.slice(-4)}` : wallet)

/** Who an account is, in a few words. */
const who = (account: AccountView): string => `${short(account.wallet)} (${FAMILY[account.chain]})`

/** How long a code still works, in whole minutes, never less than one while it works. */
const minutesLeft = (code: AccountCode, now: number): number => Math.max(1, Math.ceil((code.expiresAt - now) / 60_000))

/**
 * How to approve a code, for the person to read off this screen.
 * @param code - the code and the page to type it on.
 * @param now - the time, to say how long the code still works.
 * @returns the lines.
 */
export function codeLines(code: AccountCode, now: number = Date.now()): string[] {
  const minutes = minutesLeft(code, now)
  return [
    'To sign this computer in to PerkOS:',
    `  1. On your phone or another computer, open  ${code.page}`,
    `  2. Sign in there with your wallet and type this code:  ${code.userCode}`,
    `The code works for ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}. The page shows this computer's name before you approve.`,
    'Type cancel to stop waiting.',
  ]
}

/**
 * Who is signed in to PerkOS on this computer, in one line.
 * @param status - the account's status.
 * @param now - the time, to say how long a waiting code still works.
 * @returns the line.
 */
export function accountLine(status: AccountStatus, now: number = Date.now()): string {
  if (status.account !== undefined) return `Signed in to PerkOS as ${who(status.account)}. Type sign-out to sign this computer out.`
  if (status.code !== undefined) {
    const minutes = minutesLeft(status.code, now)
    return `Waiting for you to approve the code ${status.code.userCode} at ${status.code.page} (${minutes} ${minutes === 1 ? 'minute' : 'minutes'} left). Type cancel to stop.`
  }
  if (status.signingIn) return 'A sign-in to PerkOS is waiting on this computer. Type cancel to stop it.'
  return status.canSignInWithCode
    ? 'Not signed in to PerkOS. It is optional: type sign-in to sign this computer in with a code.'
    : 'Not signed in to PerkOS. Signing in with a code is not available right now.'
}

/**
 * Run one account command, printing as it goes. `sign-in` returns once the code is on the screen, or once it
 * is known there will be none; what happens after is printed when it happens.
 */
async function runAccount(name: 'account' | 'sign-in' | 'sign-out' | 'cancel', account: ConsoleAccount, say: (line: string) => void): Promise<void> {
  const status = await account.status()
  if (name === 'account') return say(accountLine(status))
  if (name === 'cancel') {
    if (!status.signingIn) return say('No sign-in is waiting.')
    // The sign-in that was waiting says it stopped: one line, from one place.
    return account.cancelSignIn()
  }
  if (name === 'sign-out') {
    if (status.account === undefined) return say('Nobody is signed in to PerkOS on this computer.')
    const told = await account.signOut()
    return say(told
      ? 'Signed out of PerkOS on this computer, and the session is ended at PerkOS.'
      : 'Signed out of PerkOS on this computer. PerkOS could not be reached to end the session there: nothing on this computer can use it any more, and it runs out on its own.')
  }
  if (status.account !== undefined) return say(`Already signed in to PerkOS as ${who(status.account)}. Type sign-out first to sign in as someone else.`)
  if (status.code !== undefined) return codeLines(status.code).forEach(line => say(line))
  if (status.signingIn) return say('A sign-in to PerkOS is already waiting on this computer. Type cancel to stop it.')
  if (!status.canSignInWithCode) return say('PerkOS does not offer signing in with a code right now. Try again later.')
  await new Promise<void>(shown => {
    account.signInWithCode(code => { codeLines(code).forEach(line => say(line)); shown() })
      .then(signedIn => say(`Signed in to PerkOS as ${who(signedIn)}.`), (problem: unknown) => say(problem instanceof Error ? problem.message : String(problem)))
      .finally(shown)
  })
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

/**
 * Run one command, printing as it goes.
 * @param command - what the person typed, read.
 * @param runtimes - the core's runtimes.
 * @param say - prints one line.
 * @param account - the person's PerkOS account on this computer; without it the account commands say so.
 */
export async function runCommand(command: Command, runtimes: ConsoleRuntimes, say: (line: string) => void, account?: ConsoleAccount): Promise<void> {
  if (command.name === 'code') return
  if (command.name === 'error') return say(command.text)
  if (command.name === 'help') return HELP.forEach(line => say(line))
  if (command.name === 'status') {
    const all = await subscriptions(runtimes)
    if (all.length === 0) return say('No subscriptions on this computer.')
    return all.forEach(status => say(statusLine(status)))
  }
  // What is left with no id is about the person's PerkOS account.
  if (!('id' in command)) {
    return account === undefined ? say('The PerkOS account is not available on this computer.') : runAccount(command.name, account, say)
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
