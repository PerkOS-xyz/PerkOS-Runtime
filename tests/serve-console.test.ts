import { describe, expect, it } from 'vitest'
import type { RuntimeStatus } from '../src/shared/contract'
import { type ConsoleRuntimes, HELP, parseCommand, runCommand, statusLine, testLine } from '../src/server/console'

/** A subscription's status, signed in and connected unless told otherwise. */
function sub(id: string, cli: Partial<NonNullable<RuntimeStatus['cli']>> = {}, state: RuntimeStatus['state'] = 'ready'): RuntimeStatus {
  return {
    id, label: id === 'claude-code' ? 'Claude Code' : id, where: 'Your plan', local: false, subscription: true,
    state, detail: 'Install it first.', models: [], defaultModel: '', actions: [],
    cli: { installed: true, signedIn: true, connected: true, login: `${id} login`, ...cli },
  }
}

/** Runtimes that record the actions run, and apply connect, disconnect and test to their statuses. */
function fakeRuntimes(statuses: RuntimeStatus[]): ConsoleRuntimes & { acted: string[] } {
  const acted: string[] = []
  return {
    acted,
    statuses: async () => statuses,
    act: async (id, action) => {
      acted.push(`${id} ${action}`)
      const cli = statuses.find(status => status.id === id)?.cli
      if (cli === undefined) return
      if (action === 'connect' || action === 'disconnect') cli.connected = action === 'connect'
      if (action === 'test') cli.tested = { ok: true, text: 'Tested just now: it answered in 1.2 s.' }
    },
  }
}

/** Every line a command prints. */
async function run(line: string, runtimes: ConsoleRuntimes): Promise<string[]> {
  const lines: string[] = []
  await runCommand(parseCommand(line), runtimes, text => lines.push(text))
  return lines
}

describe('parseCommand', () => {
  it('reads an empty line as a new pairing code', () => {
    expect(parseCommand('')).toEqual({ name: 'code' })
    expect(parseCommand('   ')).toEqual({ name: 'code' })
  })

  it('reads the commands, in any case and spacing', () => {
    expect(parseCommand('help')).toEqual({ name: 'help' })
    expect(parseCommand(' STATUS ')).toEqual({ name: 'status' })
    expect(parseCommand('connect  claude-code')).toEqual({ name: 'connect', id: 'claude-code' })
    expect(parseCommand('Disconnect codex')).toEqual({ name: 'disconnect', id: 'codex' })
    expect(parseCommand('test grok')).toEqual({ name: 'test', id: 'grok' })
  })

  it('asks for an id, and points unknown words to help', () => {
    expect(parseCommand('connect')).toEqual({ name: 'error', text: 'Type connect <id>, with an id from status.' })
    expect(parseCommand('test a b')).toMatchObject({ name: 'error' })
    expect(parseCommand('login claude-code')).toEqual({ name: 'error', text: 'Unknown command "login claude-code". Type help for the list.' })
  })
})

describe('statusLine', () => {
  it('says installed, signed in and connected in one line', () => {
    expect(statusLine(sub('claude-code'))).toBe('claude-code (Claude Code): installed, signed in, connected')
  })

  it('gives the vendor login command when not signed in', () => {
    expect(statusLine(sub('codex', { signedIn: false, connected: false }, 'needs-setup')))
      .toBe('codex (codex): installed, not signed in, not connected. To sign in, run in a terminal: codex login')
  })

  it('has no login command when the CLI is not installed, and marks a busy one', () => {
    expect(statusLine(sub('grok', { installed: false, signedIn: false, connected: false }, 'unavailable'))).toBe('grok (grok): not installed, not signed in, not connected')
    expect(statusLine(sub('grok', {}, 'busy'))).toBe('grok (grok): installed, signed in, connected (busy)')
  })
})

describe('testLine', () => {
  it('says whether the test passed', () => {
    expect(testLine(sub('codex', { tested: { ok: true, text: 'Tested just now.' } }))).toBe('codex: test passed. Tested just now.')
    expect(testLine(sub('codex', { tested: { ok: false, text: 'No answer.' } }))).toBe('codex: test failed. No answer.')
    expect(testLine(sub('codex'))).toBe('codex: no test result.')
  })
})

describe('runCommand', () => {
  it('lists every subscription, and only subscriptions', async () => {
    const other: RuntimeStatus = { ...sub('ollama'), subscription: false }
    delete other.cli
    const runtimes = fakeRuntimes([sub('claude-code'), sub('codex', { connected: false }), other])
    expect(await run('status', runtimes)).toEqual([
      'claude-code (Claude Code): installed, signed in, connected',
      'codex (codex): installed, signed in, not connected',
    ])
  })

  it('connects and disconnects, then prints the new status line', async () => {
    const runtimes = fakeRuntimes([sub('codex', { connected: false })])
    expect(await run('connect codex', runtimes)).toEqual(['codex (codex): installed, signed in, connected'])
    expect(await run('disconnect codex', runtimes)).toEqual(['codex (codex): installed, signed in, not connected'])
    expect(runtimes.acted).toEqual(['codex connect', 'codex disconnect'])
  })

  it('does not connect a subscription that is not signed in, and never runs the login', async () => {
    const runtimes = fakeRuntimes([sub('codex', { signedIn: false, connected: false })])
    expect(await run('connect codex', runtimes)).toEqual(['codex is not signed in. Run this in a terminal on this computer, then type connect codex again: codex login'])
    expect(runtimes.acted).toEqual([])
  })

  it('does not connect a CLI that is not installed', async () => {
    const runtimes = fakeRuntimes([sub('grok', { installed: false, signedIn: false, connected: false }, 'unavailable')])
    expect(await run('connect grok', runtimes)).toEqual(['grok is not installed on this computer. Install it first.'])
    expect(runtimes.acted).toEqual([])
  })

  it('tests a connected subscription and prints the result', async () => {
    const runtimes = fakeRuntimes([sub('claude-code')])
    expect(await run('test claude-code', runtimes)).toEqual([
      'Testing Claude Code: asking it for a one-word answer...',
      'Claude Code: test passed. Tested just now: it answered in 1.2 s.',
    ])
    expect(runtimes.acted).toEqual(['claude-code test'])
  })

  it('asks to connect before testing', async () => {
    const runtimes = fakeRuntimes([sub('codex', { connected: false })])
    expect(await run('test codex', runtimes)).toEqual(['codex is not connected. Type connect codex first.'])
    expect(runtimes.acted).toEqual([])
  })

  it('names an unknown id, prints help and parse errors', async () => {
    const runtimes = fakeRuntimes([sub('codex')])
    expect(await run('connect nope', runtimes)).toEqual(['No subscription "nope". Type status to see them.'])
    expect(await run('help', runtimes)).toEqual([...HELP])
    expect(await run('connect', runtimes)).toEqual(['Type connect <id>, with an id from status.'])
    expect(await run('status', fakeRuntimes([]))).toEqual(['No subscriptions on this computer.'])
  })
})
