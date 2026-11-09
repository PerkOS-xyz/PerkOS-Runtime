/**
 * The serve console: what the person at a computer with no window types in
 * the terminal that prints the pairing code. An empty line prints a new code;
 * the commands manage the subscriptions, which only the person at the
 * computer may connect. Signing in stays the vendor's own login command,
 * printed for the person to run and never run here.
 */
import type { RuntimeStatus } from '../shared/contract'

/** One line the person typed, read. */
export type Command =
  | { name: 'code' }
  | { name: 'help' }
  | { name: 'status' }
  | { name: 'connect' | 'disconnect' | 'test'; id: string }
  | { name: 'error'; text: string }

/** The runtimes, as much of them as the console uses. */
export interface ConsoleRuntimes {
  statuses(): Promise<RuntimeStatus[]>
  act(runtimeId: string, actionId: string): Promise<void>
}

/** What `help` prints. */
export const HELP: readonly string[] = [
  'Commands:',
  '  (empty line)       print a new pairing code',
  '  status             every subscription: installed, signed in, connected',
  '  connect <id>       connect a subscription so agents on this computer can use it',
  '  disconnect <id>    stop using a subscription on this computer',
  '  test <id>          ask a subscription for a one-word answer',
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
 * Run one subscription command, printing as it goes.
 * @param command - what the person typed, read.
 * @param runtimes - the core's runtimes.
 * @param say - prints one line.
 */
export async function runCommand(command: Command, runtimes: ConsoleRuntimes, say: (line: string) => void): Promise<void> {
  if (command.name === 'code') return
  if (command.name === 'error') return say(command.text)
  if (command.name === 'help') return HELP.forEach(line => say(line))
  if (command.name === 'status') {
    const all = await subscriptions(runtimes)
    if (all.length === 0) return say('No subscriptions on this computer.')
    return all.forEach(status => say(statusLine(status)))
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
