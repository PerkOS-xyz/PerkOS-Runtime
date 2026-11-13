import { describe, expect, it } from 'vitest'
import type { AccountCode, AccountStatus, AccountView, RuntimeStatus } from '../src/shared/contract'
import { type ConsoleAccount, type ConsoleRuntimes, HELP, accountLine, codeLines, parseCommand, runCommand, statusLine, testLine } from '../src/server/console'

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

// The person's PerkOS account, signed in from a computer with no window by a code approved somewhere else.

const SOLANA: AccountView = { wallet: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU', chain: 'solana', signedInAt: Date.UTC(2026, 10, 12) }
const CODE: AccountCode = { userCode: 'KDWP-RTXN', page: 'https://auth.perkos.xyz/device', expiresAt: 0 }

/** An account the test drives: it approves, refuses or leaves a code waiting, and records what was asked. */
function fakeAccount(start: Partial<AccountStatus> = {}) {
  let status: AccountStatus = { canSignIn: false, canSignInWithCode: true, signingIn: false, ...start }
  let settle: { resolve(account: AccountView): void; reject(problem: Error): void } | undefined
  const calls: string[] = []
  const account: ConsoleAccount = {
    status: async () => ({ ...status }),
    signInWithCode: show => {
      calls.push('signInWithCode')
      const code = { ...CODE, expiresAt: Date.now() + 600_000 }
      status = { ...status, signingIn: true, code }
      const waiting = new Promise<AccountView>((resolve, reject) => { settle = { resolve, reject } })
      const ended = (): void => { const { code: _gone, ...rest } = status; status = { ...rest, signingIn: false } }
      queueMicrotask(() => show(code))
      return waiting.then(signedIn => { ended(); status = { ...status, account: signedIn }; return signedIn }, problem => { ended(); throw problem })
    },
    cancelSignIn: () => { calls.push('cancelSignIn'); settle?.reject(new Error('The sign-in was cancelled.')) },
    signOut: async () => { calls.push('signOut'); const { account: _gone, ...rest } = status; status = rest; return told },
  }
  let told = true
  return {
    account, calls,
    approve: (who: AccountView = SOLANA): void => settle?.resolve(who),
    refuse: (text: string): void => settle?.reject(new Error(text)),
    unreachable: (): void => { told = false },
  }
}

/** Every line an account command prints, up to the moment the command returns. */
async function type(line: string, account: ConsoleAccount | undefined, lines: string[] = []): Promise<string[]> {
  await runCommand(parseCommand(line), fakeRuntimes([]), text => lines.push(text), account)
  return lines
}

describe('the account commands', () => {
  it('are read in any case, with or without the dash, and by themselves', () => {
    expect(parseCommand('account')).toEqual({ name: 'account' })
    expect(parseCommand('  Sign-In ')).toEqual({ name: 'sign-in' })
    expect(parseCommand('signin')).toEqual({ name: 'sign-in' })
    expect(parseCommand('sign-out')).toEqual({ name: 'sign-out' })
    expect(parseCommand('SIGNOUT')).toEqual({ name: 'sign-out' })
    expect(parseCommand('cancel')).toEqual({ name: 'cancel' })
    expect(parseCommand('sign-in now')).toEqual({ name: 'error', text: 'Type sign-in by itself.' })
    expect(parseCommand('account 0xabc')).toEqual({ name: 'error', text: 'Type account by itself.' })
    for (const word of ['account', 'sign-in', 'cancel', 'sign-out']) expect(HELP.join('\n')).toContain(`  ${word} `)
  })

  it('says who is signed in, that nobody is, or what is waiting', () => {
    const none: AccountStatus = { canSignIn: false, canSignInWithCode: true, signingIn: false }
    expect(accountLine(none)).toBe('Not signed in to PerkOS. It is optional: type sign-in to sign this computer in with a code.')
    expect(accountLine({ ...none, canSignInWithCode: false })).toBe('Not signed in to PerkOS. Signing in with a code is not available right now.')
    expect(accountLine({ ...none, account: SOLANA })).toBe('Signed in to PerkOS as 7xKXtg…gAsU (Solana wallet). Type sign-out to sign this computer out.')
    expect(accountLine({ ...none, signingIn: true, code: { ...CODE, expiresAt: 1_000_000 + 9 * 60_000 + 1 } }, 1_000_000)).toBe('Waiting for you to approve the code KDWP-RTXN at https://auth.perkos.xyz/device (10 minutes left). Type cancel to stop.')
    expect(accountLine({ ...none, signingIn: true, code: { ...CODE, expiresAt: 1_000_000 + 20_000 } }, 1_000_000)).toContain('(1 minute left)')
    expect(accountLine({ ...none, signingIn: true })).toBe('A sign-in to PerkOS is waiting on this computer. Type cancel to stop it.')
  })

  it('tells the person where to go and what to type, in the order they do it', () => {
    expect(codeLines({ ...CODE, expiresAt: 1_000_000 + 600_000 }, 1_000_000)).toEqual([
      'To sign this computer in to PerkOS:',
      '  1. On your phone or another computer, open  https://auth.perkos.xyz/device',
      '  2. Sign in there with your wallet and type this code:  KDWP-RTXN',
      "The code works for 10 minutes. The page shows this computer's name before you approve.",
      'Type cancel to stop waiting.',
    ])
  })

  it('signs in with a code: prints it, returns to the console, and says who signed in when it is approved', async () => {
    const fake = fakeAccount()
    const lines = await type('sign-in', fake.account)
    // The console is back with the code on the screen: the person is not kept waiting to type.
    expect(lines).toHaveLength(5)
    expect(lines[1]).toContain('https://auth.perkos.xyz/device')
    expect(lines[2]).toContain('KDWP-RTXN')
    expect(await type('account', fake.account)).toEqual([expect.stringContaining('Waiting for you to approve the code KDWP-RTXN')])
    // Typing sign-in again shows the same code and asks for no new one.
    expect((await type('sign-in', fake.account))[2]).toContain('KDWP-RTXN')
    expect(fake.calls).toEqual(['signInWithCode'])

    fake.approve()
    await expect.poll(() => lines.at(-1)).toBe('Signed in to PerkOS as 7xKXtg…gAsU (Solana wallet).')
    expect(await type('account', fake.account)).toEqual(['Signed in to PerkOS as 7xKXtg…gAsU (Solana wallet). Type sign-out to sign this computer out.'])
    expect(await type('sign-in', fake.account)).toEqual(['Already signed in to PerkOS as 7xKXtg…gAsU (Solana wallet). Type sign-out first to sign in as someone else.'])
    expect(fake.calls).toEqual(['signInWithCode'])
  })

  it('says why when the code is refused or nobody approves it', async () => {
    const fake = fakeAccount()
    const lines = await type('sign-in', fake.account)
    fake.refuse('The sign-in was refused on the page. Nothing changed on this computer.')
    await expect.poll(() => lines.at(-1)).toBe('The sign-in was refused on the page. Nothing changed on this computer.')
    expect(await type('account', fake.account)).toEqual(['Not signed in to PerkOS. It is optional: type sign-in to sign this computer in with a code.'])
  })

  it('stops waiting on cancel, and says so once', async () => {
    const fake = fakeAccount()
    const lines = await type('sign-in', fake.account)
    expect(await type('cancel', fake.account)).toEqual([])
    await expect.poll(() => lines.at(-1)).toBe('The sign-in was cancelled.')
    expect(lines.filter(line => line === 'The sign-in was cancelled.')).toHaveLength(1)
    expect(await type('cancel', fake.account)).toEqual(['No sign-in is waiting.'])
    expect(fake.calls).toEqual(['signInWithCode', 'cancelSignIn'])
  })

  it('does not start a sign-in that cannot be finished', async () => {
    const off = fakeAccount({ canSignInWithCode: false })
    expect(await type('sign-in', off.account)).toEqual(['PerkOS does not offer signing in with a code right now. Try again later.'])
    const browser = fakeAccount({ signingIn: true })
    expect(await type('sign-in', browser.account)).toEqual(['A sign-in to PerkOS is already waiting on this computer. Type cancel to stop it.'])
    expect([...off.calls, ...browser.calls]).toEqual([])
    // A sign-in that fails before there is a code says why and gives the console back.
    const broken = fakeAccount()
    broken.account.signInWithCode = () => Promise.reject(new Error('Cannot reach PerkOS to start signing in. Check the connection and try again.'))
    expect(await type('sign-in', broken.account)).toEqual(['Cannot reach PerkOS to start signing in. Check the connection and try again.'])
  })

  it('signs out, and says plainly when PerkOS could not be told', async () => {
    const fake = fakeAccount({ account: SOLANA })
    expect(await type('sign-out', fake.account)).toEqual(['Signed out of PerkOS on this computer, and the session is ended at PerkOS.'])
    expect(await type('sign-out', fake.account)).toEqual(['Nobody is signed in to PerkOS on this computer.'])
    expect(fake.calls).toEqual(['signOut'])

    const offline = fakeAccount({ account: SOLANA })
    offline.unreachable()
    expect(await type('sign-out', offline.account)).toEqual(['Signed out of PerkOS on this computer. PerkOS could not be reached to end the session there: nothing on this computer can use it any more, and it runs out on its own.'])
    expect(await type('account', offline.account)).toEqual(['Not signed in to PerkOS. It is optional: type sign-in to sign this computer in with a code.'])
  })

  it('says so on a computer whose account is not there, and leaves the other commands as they were', async () => {
    expect(await type('sign-in', undefined)).toEqual(['The PerkOS account is not available on this computer.'])
    expect(await type('account', undefined)).toEqual(['The PerkOS account is not available on this computer.'])
    expect(await run('status', fakeRuntimes([sub('claude-code')]))).toEqual(['claude-code (Claude Code): installed, signed in, connected'])
  })
})
