import { describe, expect, it } from 'vitest'
import type { AccountCode, AccountStatus, AccountView, RuntimeStatus } from '../src/shared/contract'
import { type ConsoleAccount, type ConsoleRuntimes, HELP, WIDEST_LINE, accountLines, codeLines, parseCommand, runCommand, statusLine, testLine, walletLines } from '../src/server/console'
import { type Screen, qrSquares } from '../src/server/qr'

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
const STELLAR: AccountView = { wallet: 'GAS45G7SQ6ZBPL3YFQ2M5HPCXQ4T6V5XKQ2JZB7XWNDVPUYAEXAMPLE56', chain: 'stellar', signedInAt: Date.UTC(2026, 10, 12) }
const CODE: AccountCode = { userCode: 'KDWP-RTXN', page: 'https://auth.perkos.xyz/device', expiresAt: 0 }
const LINK = 'https://auth.perkos.xyz/device#KDWP-RTXN'
/** A terminal wide enough for the picture, with colours; one that is not a terminal; one too narrow. */
const WIDE: Screen = { columns: 80, colors: 256 }
const PIPED: Screen = { columns: 0, colors: 0 }
/** The lines that are part of a picture: they set black on white. */
const drawn = (lines: string[]): string[] => lines.filter(line => line.includes('\u001b['))
/** A line as it is counted on screen: without what sets its colours. */
const seen = (line: string): string => line.replace(/\u001b\[[0-9;]*m/g, '')

/** An account the test drives: it approves, refuses or leaves a code waiting, and records what was asked. */
function fakeAccount(start: Partial<AccountStatus> = {}, code: AccountCode = CODE) {
  let status: AccountStatus = { canSignIn: false, canSignInWithCode: true, signingIn: false, ...start }
  let settle: { resolve(account: AccountView): void; reject(problem: Error): void } | undefined
  let asking: ((wallet: AccountView) => void) | undefined
  let told = true
  const calls: string[] = []
  const account: ConsoleAccount = {
    status: async () => ({ ...status }),
    signInWithCode: (show, ask) => {
      calls.push('signInWithCode')
      const showing = { ...code, expiresAt: Date.now() + 600_000 }
      status = { ...status, signingIn: true, code: showing }
      asking = ask
      const waiting = new Promise<AccountView>((resolve, reject) => { settle = { resolve, reject } })
      const ended = (): void => { const { code: _gone, asked: _answered, ...rest } = status; status = { ...rest, signingIn: false } }
      queueMicrotask(() => show(showing))
      return waiting.then(signedIn => { ended(); status = { ...status, account: signedIn }; return signedIn }, problem => { ended(); throw problem })
    },
    answerSignIn: mine => {
      calls.push(`answerSignIn ${mine}`)
      const asked = status.asked
      if (asked === undefined) return false
      if (mine) settle?.resolve(asked)
      else settle?.reject(new Error('This computer was not signed in. That sign-in was ended at PerkOS.'))
      return true
    },
    cancelSignIn: () => { calls.push('cancelSignIn'); settle?.reject(new Error('The sign-in was cancelled.')) },
    signOut: async () => { calls.push('signOut'); const { account: _gone, ...rest } = status; status = rest; return told },
  }
  return {
    account, calls,
    /** Someone approves the code on the page with this wallet: the computer now asks whether it is the person's. */
    approve: (who: AccountView = SOLANA): void => {
      const { code: _used, ...rest } = status
      status = { ...rest, asked: who }
      asking?.(who)
    },
    refuse: (text: string): void => settle?.reject(new Error(text)),
    unreachable: (): void => { told = false },
  }
}

/** Every line an account command prints, up to the moment the command returns. */
async function type(line: string, account: ConsoleAccount | undefined, lines: string[] = [], screen?: Screen): Promise<string[]> {
  await runCommand(parseCommand(line), fakeRuntimes([]), text => lines.push(text), account, screen === undefined ? undefined : () => screen)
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

  it('take yes and no only as whole words: one stray key does not say a wallet is the person\'s', () => {
    expect(parseCommand('yes')).toEqual({ name: 'yes' })
    expect(parseCommand(' YES ')).toEqual({ name: 'yes' })
    expect(parseCommand('no')).toEqual({ name: 'no' })
    expect(parseCommand('No')).toEqual({ name: 'no' })
    for (const almost of ['y', 'n', 'ye', 'yep', 'yess', 'ok', '1', 'true']) expect(parseCommand(almost).name, almost).toBe('error')
    expect(parseCommand('yes please')).toEqual({ name: 'error', text: 'Type yes by itself.' })
    // An empty line is still a new pairing code, never an answer.
    expect(parseCommand('')).toEqual({ name: 'code' })
    expect(HELP.join('\n')).toContain('  yes, no ')
  })

  it('says who is signed in, that nobody is, or what is waiting', () => {
    const none: AccountStatus = { canSignIn: false, canSignInWithCode: true, signingIn: false }
    expect(accountLines(none)).toEqual(['Not signed in to PerkOS (optional). Type sign-in to do it from your phone.'])
    expect(accountLines({ ...none, canSignInWithCode: false })).toEqual(['Not signed in to PerkOS. Signing in with a code is not available right now.'])
    expect(accountLines({ ...none, account: SOLANA })).toEqual(['Signed in to PerkOS as 7xKXtg…gAsU (Solana wallet). Type sign-out to sign this computer out.'])
    expect(accountLines({ ...none, signingIn: true, code: { ...CODE, expiresAt: 1_000_000 + 9 * 60_000 + 1 } }, 1_000_000)).toEqual([
      'Waiting for you to approve the code KDWP-RTXN at https://auth.perkos.xyz/device',
      '(10 minutes left). Type sign-in to see it again, or cancel to stop.',
    ])
    expect(accountLines({ ...none, signingIn: true, code: { ...CODE, expiresAt: 1_000_000 + 20_000 } }, 1_000_000)[1]).toContain('(1 minute left)')
    expect(accountLines({ ...none, signingIn: true })).toEqual(['A sign-in to PerkOS is waiting on this computer. Type cancel to stop it.'])
    // A wallet that approved and waits for the person's answer is written whole.
    expect(accountLines({ ...none, signingIn: true, asked: SOLANA })).toEqual([
      'A wallet approved the code and waits for your answer:',
      '  7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU  (Solana wallet)',
      'Type yes if it is your wallet, or no if it is not.',
    ])
  })

  it('tells the person where to go and what to type, in the order they do it, where there is no picture', () => {
    const lines = [
      'To sign this computer in to PerkOS:',
      '  1. On your phone or another computer, open  https://auth.perkos.xyz/device',
      '  2. Sign in there with your wallet and type this code:  KDWP-RTXN',
      "The page shows this computer's name before you approve.",
      'The code works for 10 minutes. Type cancel to stop waiting.',
    ]
    // No terminal known, output that goes to a file or a log, a terminal with no colours: words only.
    for (const screen of [undefined, PIPED, { columns: 200, colors: 0 } as Screen]) {
      expect(codeLines({ ...CODE, expiresAt: 1_000_000 + 600_000 }, 1_000_000, screen), JSON.stringify(screen)).toEqual(lines)
      // A link the service gave changes nothing where it cannot be drawn: the person types the code.
      expect(codeLines({ ...CODE, link: LINK, expiresAt: 1_000_000 + 600_000 }, 1_000_000, screen), JSON.stringify(screen)).toEqual(lines)
    }
    // With the name this computer gave, on a line of its own.
    expect(codeLines({ ...CODE, computer: 'Mac mini in the studio', expiresAt: 1_000_000 + 600_000 }, 1_000_000).slice(3, 5)).toEqual([
      'Before you approve, the page shows this computer as:',
      '  Mac mini in the studio',
    ])
    expect(codeLines({ ...CODE, expiresAt: 1_000_000 + 50_000 }, 1_000_000).at(-1)).toBe('The code works for 1 minute. Type cancel to stop waiting.')
  })

  it('draws a QR code of the link where the terminal can, and still gives the page and the code as text', () => {
    const lines = codeLines({ ...CODE, link: LINK, computer: 'Mac mini in the studio', expiresAt: 1_000_000 + 600_000 }, 1_000_000, WIDE)
    const picture = drawn(lines)
    // The picture is of the link, not of the page: 29 squares and two of margin each side, two rows to a line.
    expect(qrSquares(LINK)).toHaveLength(29)
    expect(picture).toHaveLength(17)
    expect(lines.filter(line => !line.includes('\u001b['))).toEqual([
      "To sign this computer in to PerkOS, scan this with your phone's camera:",
      '',
      '',
      'The page that opens already has this code:  KDWP-RTXN',
      'Sign in there with your wallet. Approve only if the page shows that code.',
      'Before you approve, the page shows this computer as:',
      '  Mac mini in the studio',
      'No camera? Open  https://auth.perkos.xyz/device  and type the code there.',
      'The code works for 10 minutes. Type cancel to stop waiting.',
    ])
    // The picture stands between two empty lines, after the first line.
    expect(lines[1]).toBe('')
    expect(lines.slice(2, 19)).toEqual(picture)
    expect(lines[19]).toBe('')
  })

  it('draws a QR code of the page alone when the service gave no link, and then asks for the code to be typed', () => {
    const lines = codeLines({ ...CODE, expiresAt: 1_000_000 + 600_000 }, 1_000_000, WIDE)
    expect(drawn(lines).length).toBeGreaterThan(10)
    expect(drawn(lines)).not.toEqual(drawn(codeLines({ ...CODE, link: LINK, expiresAt: 1_000_000 + 600_000 }, 1_000_000, WIDE)))
    expect(lines.filter(line => !line.includes('\u001b[') && line !== '')).toEqual([
      "To sign this computer in to PerkOS, scan this with your phone's camera:",
      'Sign in there with your wallet and type this code:  KDWP-RTXN',
      "The page shows this computer's name before you approve.",
      'No camera? Open  https://auth.perkos.xyz/device  on any device.',
      'The code works for 10 minutes. Type cancel to stop waiting.',
    ])
  })

  it('draws no picture in a window too narrow for it, and says a wider one would', () => {
    // 29 squares, 4 of margin, 2 of indent and 2 to spare: 37 columns.
    expect(drawn(codeLines({ ...CODE, link: LINK }, 0, { columns: 37, colors: 256 }))).toHaveLength(17)
    const narrow = codeLines({ ...CODE, link: LINK, expiresAt: 1_000_000 + 600_000 }, 1_000_000, { columns: 36, colors: 256 })
    expect(drawn(narrow)).toEqual([])
    expect(narrow).toEqual([
      'To sign this computer in to PerkOS:',
      '  1. On your phone or another computer, open  https://auth.perkos.xyz/device',
      '  2. Sign in there with your wallet and type this code:  KDWP-RTXN',
      "The page shows this computer's name before you approve.",
      'This window is too narrow for a QR code. Widen it and type sign-in for one.',
      'The code works for 10 minutes. Type cancel to stop waiting.',
    ])
  })

  it('writes no line about a sign-in wider than a terminal of 80 columns, and never splits the code or an address', () => {
    expect(WIDEST_LINE).toBe(79)
    const longest: AccountCode = { ...CODE, link: LINK, computer: 'M'.repeat(64), expiresAt: 600_000 }
    const all = [
      ...codeLines(longest, 0), ...codeLines(longest, 0, WIDE), ...codeLines({ ...longest, link: undefined } as unknown as AccountCode, 0, WIDE), ...codeLines(longest, 0, { columns: 20, colors: 16 }),
      ...walletLines(SOLANA), ...walletLines(STELLAR), ...walletLines({ ...SOLANA, wallet: '0x52908400098527886E0F7030069857D2E4169EE7', chain: 'evm' }),
      ...accountLines({ canSignIn: false, canSignInWithCode: true, signingIn: true, code: longest }, 0), ...accountLines({ canSignIn: false, canSignInWithCode: true, signingIn: true, asked: STELLAR }),
      ...accountLines({ canSignIn: false, canSignInWithCode: true, signingIn: false }),
    ]
    for (const line of all) expect(seen(line).length, line).toBeLessThanOrEqual(WIDEST_LINE)
    // The code and the page are each whole on one line wherever they are written.
    for (const lines of [codeLines(longest, 0), codeLines(longest, 0, WIDE)]) {
      expect(lines.filter(line => line.includes('KDWP-RTXN'))).toHaveLength(1)
      expect(lines.filter(line => line.includes('https://auth.perkos.xyz/device'))).toHaveLength(1)
    }
  })

  it('prints nothing of a name that could move the cursor or change the terminal', () => {
    const lines = codeLines({ ...CODE, computer: 'Mac\u001b[2J\u0007 mini\r\n\u009b31m', expiresAt: 600_000 }, 0)
    expect(lines).toContain('  Mac[2J mini31m')
    for (const line of lines) expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
    // A name that is nothing but such characters is no name.
    expect(codeLines({ ...CODE, computer: '\u001b\u0007', expiresAt: 600_000 }, 0)).toContain("The page shows this computer's name before you approve.")
  })

  it('asks whether the wallet that approved is the person\'s, with the whole address', () => {
    expect(walletLines(SOLANA)).toEqual([
      'A wallet approved the code. This computer is not signed in yet.',
      '  7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU  (Solana wallet)',
      'Is that your wallet? Compare the whole address, not only its ends.',
      'Type yes to sign this computer in as that wallet, or no if it is not yours.',
      'With no answer in 2 minutes, this computer is not signed in.',
    ])
    // Never the short form: two addresses can share their ends.
    expect(walletLines(STELLAR).join('\n')).toContain(STELLAR.wallet)
    expect(walletLines(STELLAR).join('\n')).not.toContain('…')
  })

  it('signs in with a code: prints it, returns to the console, asks about the wallet, and signs in on yes', async () => {
    const fake = fakeAccount()
    const lines = await type('sign-in', fake.account)
    // The console is back with the code on the screen: the person is not kept waiting to type.
    expect(lines).toHaveLength(5)
    expect(lines[1]).toContain('https://auth.perkos.xyz/device')
    expect(lines[2]).toContain('KDWP-RTXN')
    expect((await type('account', fake.account))[0]).toBe('Waiting for you to approve the code KDWP-RTXN at https://auth.perkos.xyz/device')
    // Typing sign-in again shows the same code and asks for no new one.
    expect((await type('sign-in', fake.account))[2]).toContain('KDWP-RTXN')
    expect(fake.calls).toEqual(['signInWithCode'])
    // An answer before anything is asked answers nothing.
    expect(await type('yes', fake.account)).toEqual(['Nothing is waiting for an answer.'])

    fake.approve()
    // Approved on the page is not signed in here: the console asks, with the whole address.
    await expect.poll(() => lines.slice(5)).toEqual(walletLines(SOLANA))
    expect(await type('account', fake.account)).toEqual(['A wallet approved the code and waits for your answer:', `  ${SOLANA.wallet}  (Solana wallet)`, 'Type yes if it is your wallet, or no if it is not.'])
    // Typing sign-in again asks the same question again, and starts nothing.
    expect(await type('sign-in', fake.account)).toEqual(walletLines(SOLANA))
    expect(fake.calls).toEqual(['signInWithCode', 'answerSignIn true'])

    expect(await type('yes', fake.account)).toEqual([])
    await expect.poll(() => lines.at(-1)).toBe('Signed in to PerkOS as 7xKXtg…gAsU (Solana wallet).')
    expect(await type('account', fake.account)).toEqual(['Signed in to PerkOS as 7xKXtg…gAsU (Solana wallet). Type sign-out to sign this computer out.'])
    expect(await type('sign-in', fake.account)).toEqual(['Already signed in to PerkOS as 7xKXtg…gAsU (Solana wallet). Type sign-out first to sign in as someone else.'])
    expect(await type('no', fake.account)).toEqual(['Nothing is waiting for an answer.'])
    expect(fake.calls.filter(call => call === 'signInWithCode')).toHaveLength(1)
  })

  it('does not sign in on no, and says so once', async () => {
    const fake = fakeAccount()
    const lines = await type('sign-in', fake.account)
    fake.approve()
    await expect.poll(() => lines.length).toBe(5 + walletLines(SOLANA).length)
    expect(await type('no', fake.account)).toEqual([])
    await expect.poll(() => lines.at(-1)).toBe('This computer was not signed in. That sign-in was ended at PerkOS.')
    expect(lines.filter(line => line.startsWith('This computer was not signed in.'))).toHaveLength(1)
    expect(lines.join('\n')).not.toContain('Signed in to PerkOS as')
    expect(await type('account', fake.account)).toEqual(['Not signed in to PerkOS (optional). Type sign-in to do it from your phone.'])
  })

  it('prints the picture when the code arrives and again when sign-in is typed while it waits, for the terminal as it is then', async () => {
    const fake = fakeAccount({}, { ...CODE, link: LINK })
    const lines = await type('sign-in', fake.account, [], WIDE)
    expect(drawn(lines)).toHaveLength(17)
    expect(lines.join('\n')).toContain('The page that opens already has this code:  KDWP-RTXN')
    // The window was made narrow meanwhile: words only. And wide again: the picture.
    expect(drawn(await type('sign-in', fake.account, [], { columns: 30, colors: 256 }))).toEqual([])
    expect(drawn(await type('sign-in', fake.account, [], WIDE))).toHaveLength(17)
    // With no terminal told, none is drawn.
    expect(drawn(await type('sign-in', fake.account))).toEqual([])
    expect(fake.calls).toEqual(['signInWithCode'])
  })

  it('says why when the code is refused or nobody approves it', async () => {
    const fake = fakeAccount()
    const lines = await type('sign-in', fake.account)
    fake.refuse('The sign-in was refused on the page. Nothing changed on this computer.')
    await expect.poll(() => lines.at(-1)).toBe('The sign-in was refused on the page. Nothing changed on this computer.')
    expect(await type('account', fake.account)).toEqual(['Not signed in to PerkOS (optional). Type sign-in to do it from your phone.'])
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
    expect(await type('account', offline.account)).toEqual(['Not signed in to PerkOS (optional). Type sign-in to do it from your phone.'])
  })

  it('says so on a computer whose account is not there, and leaves the other commands as they were', async () => {
    expect(await type('sign-in', undefined)).toEqual(['The PerkOS account is not available on this computer.'])
    expect(await type('account', undefined)).toEqual(['The PerkOS account is not available on this computer.'])
    expect(await type('yes', undefined)).toEqual(['The PerkOS account is not available on this computer.'])
    expect(await run('status', fakeRuntimes([sub('claude-code')]))).toEqual(['claude-code (Claude Code): installed, signed in, connected'])
  })
})
